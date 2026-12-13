#!/bin/sh
# =============================================================================
# kids-remote · result.sh — cmd/result 发布（契约 §3.2）
#
# 结果 JSON：
#   {"v":1,"id":"<cmd id>","device_id":"<id>","code":<0|1001..1006>,
#    "msg":"<code 名>","ts":<unix>,"data":{...}}
# 发布 QoS1，retain=false；topic = kids/{device_id}/cmd/result。
# 无论成功/失败/非法，只要 id 可解析就必须回 result（APP 靠它配对/超时）。
# =============================================================================

[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}
command -v mqtt_pub_raw >/dev/null 2>&1 || . "$KIDS_LIB_DIR/mqtt.sh"

result_code_msg() { # code -> 稳定 msg（契约 §3.2 / docs/06 §4.6）
	case "${1:-}" in
		0) printf 'ok' ;;
		1001) printf 'invalid_payload' ;;
		1002) printf 'unsupported_action' ;;
		1003) printf 'expired' ;;
		1004) printf 'busy' ;;
		1005) printf 'internal_error' ;;
		1006) printf 'permission_denied' ;;
		*) printf 'internal_error' ;;
	esac
}

result_code_valid() {
	case "${1:-}" in
		0 | 1001 | 1002 | 1003 | 1004 | 1005 | 1006) return 0 ;;
	esac
	return 1
}

result_json() { # id code [data_json]
	_id=$1
	_code=${2:-1005}
	_data=${3:-}
	[ -n "$_data" ] || _data='{}'
	result_code_valid "$_code" || _code=1005
	printf '{"v":%s,"id":"%s","device_id":"%s","code":%s,"msg":"%s","ts":%s,"data":%s}' \
		"$KIDS_PROTO_VERSION" \
		"$(json_escape "$_id")" \
		"$(json_escape "${DEVICE_ID:-}")" \
		"$_code" \
		"$(result_code_msg "$_code")" \
		"$(now_epoch)" \
		"$_data"
}

result_publish() { # id code [data_json]
	_payload=$(result_json "$@")
	_rc=$?
	[ "$_rc" -eq 0 ] || return 1
	if [ "${KIDS_DRY_RUN:-0}" = 1 ]; then
		log_info "dry-run result: $_payload"
		printf '%s\n' "$_payload"
		return 0
	fi
	if mqtt_pub_raw "$(kids_topic_result)" "$_payload" 0; then
		log_info "result published id=$1 code=${2:-1005}"
		return 0
	fi
	log_err "result publish failed id=$1 code=${2:-1005}"
	return 1
}

# 直接执行：result.sh <id> <code> [data_json] —— 排障时手工发一条 result
case "${0##*/}" in
	result.sh)
		config_load
		[ $# -ge 2 ] || {
			printf 'usage: %s <id> <code> [data_json]\n' "$0" >&2
			exit 2
		}
		if [ "${KIDS_DRY_RUN:-0}" = 1 ]; then
			result_json "$@"
			printf '\n'
			exit 0
		fi
		result_publish "$@"
		exit $?
		;;
esac
