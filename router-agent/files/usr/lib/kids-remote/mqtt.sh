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
MQTT_ERR_GATE_PID=''
MQTT_SUB_READY_FILE=''
MQTT_ERR_FILE=''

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

# 读取 stderr FIFO 的看门进程：SUBACK 前保留全部诊断行并写 ready 标记；
# SUBACK 后丢弃 mosquitto 的 'Client ...' 调试行，避免 -d 输出把 errfile 无限撑大。
mqtt_pid_ready() { # pid errfile
	_pid=$1
	_errf=$2
	[ -f "${_errf}.ready" ] && return 0
	if ! kill -0 "$_pid" 2>/dev/null; then
		# 子进程已退出：等看门进程读完 stderr 并刷新 SUBACK 标记（无 sleep，避免污染退避日志），再判定
		mqtt_wait_err_gate
		[ -f "${_errf}.ready" ] && return 0
		return 1
	fi
	return 2
}

# 等待订阅连接完成 CONNECT + SUBSCRIBE（收到 SUBACK）后才允许发 retained online。
# 返回 0=已确认；1=进程已退出（调用方 wait 取 rc 并分类）；2=超时未确认（调用方不得当作在线）。
mqtt_wait_sub_ready() { # pid errfile [timeout_s]
	_pid=$1
	_errf=$2
	_to=${3:-${MQTT_SUB_READY_TIMEOUT:-20}}
	_n=0
	while :; do
		mqtt_pid_ready "$_pid" "$_errf"
		_prc=$?
		[ "$_prc" -eq 0 ] && return 0
		[ "$_prc" -eq 1 ] && return 1
		# N23：不再以“进程存活”代替 SUBACK 确认；真实 mosquitto_sub 的 -d 调试行走 stdout，
		# 由 mqtt_start_sub 的 stdout 过滤器写 ready 标记。超时按失败返回，由 agent 退避重试。
		if [ "$_n" -ge "$_to" ]; then
			log_warn "SUBACK not observed in ${_to}s; failing this attempt"
			return 2
		fi
		sleep 1 2>/dev/null || true
		_n=$((_n + 1))
	done
}

# 启动订阅长连接（后台）。stdout → fifo（逐行 "topic payload"），stderr → 看门进程。
# LWT 参数：mosquitto_sub >= 2.0 支持（已核对 2.0.21 手册）。
# -d：用于确认 CONNACK/SUBACK 已建立；订阅确认后才发布 retained online（F02）。
mqtt_start_sub() { # fifo errfile
	_fifo=$1
	_errfile=$2
	mqtt_check || return 1
	_will_topic=$(kids_topic_status)
	_will_payload=$(lwt_payload)
	_errpipe="${_errfile}.pipe"
	_rawfifo="${_errfile}.raw"
	rm -f "$_errpipe" "$_rawfifo" "${_errfile}.ready" 2>/dev/null || true
	: >"$_errfile" 2>/dev/null || true
	if ! mkfifo "$_errpipe" 2>/dev/null || ! mkfifo "$_rawfifo" 2>/dev/null; then
		log_err 'mqtt: cannot create subscriber fifo'
		return 1
	fi
	# N23：mosquitto_sub -d 的调试行走 stdout。过滤器把非消息行截住、遇 SUBACK 写 ready，
	# 只把 "topic payload" 行送入 agent FIFO；不再让调试行污染 FIFO，也不再用 liveness 兜底。
	(
		while IFS= read -r _line; do
			case "$_line" in
				*SUBACK*) : >"${_errfile}.ready" 2>/dev/null || true; continue ;;
				Client\ *|Subscribed\ *|Unsubscribed\ *) continue ;;
			esac
			printf '%s\n' "$_line"
		done <"$_rawfifo"
	) >"$_fifo" &
	MQTT_FILTER_PID=$!
	# 说明：-k keepalive；-q 1 订阅 QoS；-v 输出 "topic payload"；-d 调试用于 SUBACK 确认；
	#       -i/-u 均按契约用 dev:{device_id}；-P 即一次性 secret。
	mosquitto_sub \
		-h "$MQTT_HOST" -p "$MQTT_PORT" \
		--cafile "$CA_FILE" --tls-version "$TLS_VERSION" \
		-V mqttv311 -k "$KEEPALIVE" -q 1 -d \
		-i "$MQTT_CLIENTID" -u "$MQTT_USERNAME" -P "$MQTT_SECRET" \
		-t "$(kids_topic_cmd)" -v \
		--will-topic "$_will_topic" \
		--will-payload "$_will_payload" \
		--will-qos 1 --will-retain \
		>"$_rawfifo" 2>"$_errpipe" &
	MQTT_SUB_PID=$!
	MQTT_ERR_FILE=$_errfile
	MQTT_SUB_READY_FILE="${_errfile}.ready"
	(
		_seen=0
		while IFS= read -r _line; do
			case "$_line" in
				*SUBACK*)
					_seen=1
					: >"${_errfile}.ready" 2>/dev/null || true
					;;
			esac
			if [ "$_seen" = 1 ]; then
				case "$_line" in
					Client\ *) continue ;;
				esac
			fi
			printf '%s\n' "$_line" >>"$_errfile" 2>/dev/null || true
		done <"$_errpipe"
	) &
	MQTT_ERR_GATE_PID=$!
	return 0
}

mqtt_wait_err_gate() {
	if [ -n "${MQTT_ERR_GATE_PID:-}" ]; then
		wait "$MQTT_ERR_GATE_PID" 2>/dev/null || true
		MQTT_ERR_GATE_PID=''
	fi
	if [ -n "${MQTT_ERR_FILE:-}" ]; then
		rm -f "${MQTT_ERR_FILE}.pipe" "${MQTT_ERR_FILE}.raw" 2>/dev/null || true
	fi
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
