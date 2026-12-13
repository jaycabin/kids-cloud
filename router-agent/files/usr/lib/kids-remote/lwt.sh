#!/bin/sh
# =============================================================================
# kids-remote · lwt.sh — MQTT Last Will（离线状态）与连接参数自检
#
# 契约 §3.2：LWT = {"v":1,"device_id":"...","online":false,"ts":...}，retain=true，QoS1。
# 注意：LWT payload 在 CONNECT 时固定，ts 只是连接时刻，不代表断开时刻
#       （APP 以 online 字段为准，docs/06 §3.4）。
#
# LWT 载体选型（详见 README「LWT / 客户端选型」）：
#   mosquitto_sub 2.x 支持 --will-topic/--will-payload/--will-qos/--will-retain
#   （已核对 mosquitto 2.0.21 mosquitto_sub(1) 手册「WILLS」节；OpenWrt 23.05
#   的 mosquitto 为 2.0.x）。因此 agent 用单条 mosquitto_sub 长连接即可同时
#   完成「订阅 cmd」与「注册 LWT」，无需额外 C 客户端。
# =============================================================================

[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}

lwt_payload() {
	printf '{"v":%s,"device_id":"%s","online":false,"ts":%s}' \
		"$KIDS_PROTO_VERSION" \
		"$(json_escape "$DEVICE_ID")" \
		"$(now_epoch)"
}

# 运行时自检：当前 mosquitto_sub 是否接受 --will-*（2.0+ 才支持；
# 若为旧版/精简构建，README 给出替代与风险说明）。
lwt_check_support() {
	# 先完整读取 --help 再匹配：避免 `| grep -q` 提前关闭管道时 mosquitto_sub
	# 收到 SIGPIPE（在 set -o pipefail 的调用方会误判为"不支持"）。
	_help=$(mosquitto_sub --help 2>&1) || true
	case "$_help" in
		*will-topic*) return 0 ;;
	esac
	log_err 'mosquitto_sub does not support --will-topic: LWT unavailable; check mosquitto >= 2.0 (README LWT section)'
	return 1
}

# 直接执行时：打印 LWT payload（排障用）
case "${0##*/}" in
	lwt.sh)
		if [ "$1" = '--check' ]; then
			lwt_check_support
			exit $?
		fi
		config_load
		lwt_payload
		printf '\n'
		;;
esac
