#!/bin/sh
# =============================================================================
# kids-remote · pub_status.sh — 在线状态发布（契约 §3.2）
#
# 连接成功（agent 侧以「订阅进程存活 + online 发布成功」近似 CONNACK）后发布
# retained online:true；异常断开由 LWT 发 online:false（retain）。优雅停止
# （SIGTERM/ctrl-c）时 mosquitto_sub 正常关闭不会触发 LWT，因此 agent 显式发布
# online:false，避免 APP 长期误显示在线（docs/06 踩坑 9）。
# =============================================================================

[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}
command -v mqtt_pub_raw >/dev/null 2>&1 || . "$KIDS_LIB_DIR/mqtt.sh"

status_payload() { # online(1|0)
	case "${1:-1}" in
		1 | true | online) _online='true' ;;
		*) _online='false' ;;
	esac
	# v1.8：旧字段保持不变，新增 model/capabilities（云端按交集下发新能力）
	printf '{"v":%s,"device_id":"%s","online":%s,"fw":"%s","model":"%s","ts":%s,"capabilities":%s}' \
		"$KIDS_PROTO_VERSION" \
		"$(json_escape "$DEVICE_ID")" \
		"$_online" \
		"$KIDS_VERSION" \
		"$(json_escape "${DEVICE_MODEL:-unknown}")" \
		"$(now_epoch)" \
		"$(capabilities_json)"
}

status_publish() { # online(1|0)
	_payload=$(status_payload "$1")
	if [ "${KIDS_DRY_RUN:-0}" = 1 ]; then
		log_info "dry-run status: $_payload"
		printf '%s\n' "$_payload"
		return 0
	fi
	mqtt_pub_raw "$(kids_topic_status)" "$_payload" 1
	_rc=$?
	if [ "$_rc" -eq 0 ]; then
		case "${1:-1}" in
			1 | true | online) log_info 'published retained status online=true' ;;
			*) log_info 'published retained status online=false' ;;
		esac
		return 0
	fi
	log_warn "publish status failed (rc=$_rc; retrying on next connect)"
	return "$_rc"
}

# 直接执行：pub_status.sh online|offline [--dry-run]
case "${0##*/}" in
	pub_status.sh)
		_online=1
		case "${1:-}" in
			offline | 0 | false) _online=0 ;;
			online | 1 | true | '') _online=1 ;;
			*)
				printf 'usage: %s online|offline [--dry-run]\n' "$0" >&2
				exit 2
				;;
		esac
		case "${2:-}" in
			--dry-run) KIDS_DRY_RUN=1 ;;
		esac
		config_load
		status_publish "$_online"
		exit $?
		;;
esac
