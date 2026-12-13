#!/bin/sh
# =============================================================================
# kids-remote · mqtt.sh — mosquitto_sub / mosquitto_pub 封装（TLS / will / QoS1）
#
# 只做两件事：
#   mqtt_start_sub <fifo> <errfile>   启动长连接订阅（后台），LWT 随 CONNECT 注册
#   mqtt_pub_raw <topic> <payload> <retain 0|1>   发布（cmd/result 与 status）
#
# 安全（docs/06 §3.4）：
#   * secret 通过 -P 传给 mosquitto，会出现在 /proc/PID/cmdline；要求 root-only +
#     /proc hidepid=2 或独立运行账号；本脚本/日志绝不打印 secret。
#   * 订阅只有一条精确主题 kids/{device_id}/cmd；禁止 +/#/$share/$SYS。
#   * 证书只信 --cafile 指定的 CA 链，不关闭主机名校验（禁止 --insecure）。
#   * **clientid 隔离（P0 修复）**：一次性 mosquitto_pub 用独立 clientid
#     （MQTT_PUB_CLIENTID，默认裸 device_id），长连接订阅用 dev:{device_id}。
#     两者必须不同，否则 MQTT 3.1.1 §3.1.4 会话接管会让每次 result 发布
#     踢掉自己的订阅连接（LWT offline 抖动 + 重连窗口丢指令）。
# =============================================================================

[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}
command -v lwt_payload >/dev/null 2>&1 || . "$KIDS_LIB_DIR/lwt.sh"

MQTT_SUB_PID=''

# 连接参数自检（fail-closed：不满足就不建连）
mqtt_check() {
	[ -n "${MQTT_HOST:-}" ] || {
		log_err 'mqtt: mqtt_host is empty'
		return 1
	}
	[ -n "${DEVICE_ID:-}" ] || {
		log_err 'mqtt: device_id is empty'
		return 1
	}
	[ -f "${CA_FILE:-}" ] || {
		log_err "mqtt: CA chain not found: ${CA_FILE:-}"
		return 1
	}
	[ -n "${MQTT_SECRET:-}" ] || {
		log_err 'mqtt: secret not provisioned'
		return 1
	}
	return 0
}

# 发布：result（cmd/result，retain=0）与 status（retain=1）
# 注意：-i 用 MQTT_PUB_CLIENTID（一次性连接），绝不能与长连接 MQTT_CLIENTID 相同。
mqtt_pub_raw() { # topic payload retain(0/1)
	_topic=$1
	_payload=$2
	_retain=${3:-0}
	mqtt_check || return 1
	if [ -z "${MQTT_PUB_CLIENTID:-}" ] || [ "${MQTT_PUB_CLIENTID}" = "${MQTT_CLIENTID:-}" ]; then
		# 防御：配置层已自愈；这里再兜底，避免任何路径复用长连接 clientid
		log_err 'mqtt: refusing publish with long-lived clientid (session takeover risk)'
		return 1
	fi
	if [ "$_retain" = 1 ]; then
		mosquitto_pub \
			-h "$MQTT_HOST" -p "$MQTT_PORT" \
			--cafile "$CA_FILE" --tls-version "$TLS_VERSION" \
			-V mqttv311 -q "${RESULT_QOS:-1}" \
			-i "${MQTT_PUB_CLIENTID}" -u "$MQTT_USERNAME" -P "$MQTT_SECRET" \
			-t "$_topic" -m "$_payload" -r
	else
		mosquitto_pub \
			-h "$MQTT_HOST" -p "$MQTT_PORT" \
			--cafile "$CA_FILE" --tls-version "$TLS_VERSION" \
			-V mqttv311 -q "${RESULT_QOS:-1}" \
			-i "${MQTT_PUB_CLIENTID}" -u "$MQTT_USERNAME" -P "$MQTT_SECRET" \
			-t "$_topic" -m "$_payload"
	fi
}

# 启动订阅长连接（后台）。stdout → fifo（逐行 "topic payload"），stderr → errfile。
# LWT 参数：mosquitto_sub >= 2.0 支持（已核对 2.0.21 手册）。
mqtt_start_sub() { # fifo errfile
	_fifo=$1
	_errfile=$2
	mqtt_check || return 1
	_will_topic=$(kids_topic_status)
	_will_payload=$(lwt_payload)
	# 说明：-k keepalive；-q 1 订阅 QoS；-v 输出 "topic payload"；
	#       -i/-u 均按契约用 dev:{device_id}；-P 即一次性 secret。
	mosquitto_sub \
		-h "$MQTT_HOST" -p "$MQTT_PORT" \
		--cafile "$CA_FILE" --tls-version "$TLS_VERSION" \
		-V mqttv311 -k "$KEEPALIVE" -q 1 \
		-i "$MQTT_CLIENTID" -u "$MQTT_USERNAME" -P "$MQTT_SECRET" \
		-t "$(kids_topic_cmd)" -v \
		--will-topic "$_will_topic" \
		--will-payload "$_will_payload" \
		--will-qos 1 --will-retain \
		>"$_fifo" 2>"$_errfile" &
	MQTT_SUB_PID=$!
	return 0
}

mqtt_sub_running() {
	[ -n "${MQTT_SUB_PID:-}" ] && kill -0 "$MQTT_SUB_PID" 2>/dev/null
}

mqtt_stop_sub() {
	if mqtt_sub_running; then
		kill -TERM "$MQTT_SUB_PID" 2>/dev/null || true
	fi
	return 0
}

# 判定失败类型：auth（认证/授权拒绝，需长退避避免触发 EMQX 锁定）/ network / other
# mosquitto_sub 退出码：CONNACK reason code（v3.1.1: 4=bad user/pass, 5=not authorized；
# docs/06 §3.4 与 mosquitto_sub(1) EXIT STATUS）。
MQTT_FAIL_KIND=''
mqtt_classify_failure() { # rc errfile
	_rc=${1:-0}
	_errf=${2:-}
	MQTT_FAIL_KIND='other'
	case "$_rc" in
		4 | 5)
			MQTT_FAIL_KIND='auth'
			return 0
			;;
		0) MQTT_FAIL_KIND='eof' ; return 0 ;;
		27) MQTT_FAIL_KIND='timeout' ; return 0 ;;
	esac
	if [ -f "$_errf" ] && grep -Eqi 'not authori[sz]ed|bad username|authentication|CONNACK.*[45]' "$_errf" 2>/dev/null; then
		MQTT_FAIL_KIND='auth'
	fi
	return 0
}
