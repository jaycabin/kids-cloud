#!/bin/sh
# =============================================================================
# action: quiz.extend — 延长当前放行时间
#
# 前置：当前状态必须是 unlocked（否则回 1006 permission_denied，本地策略拒绝）
# 参数：--minutes N（必填；1..max_unlock_minutes）
# 幂等：QoS1 重复投递由 agent 的 id 去重拦截，不会重复延长。
# 退出码：0 成功；1001 参数非法；1005 内部错误；1006 状态不允许
# =============================================================================
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/state.sh"

KIDS_DRY_RUN=${KIDS_DRY_RUN:-0}
MINUTES=''
while [ $# -gt 0 ]; do
	case "$1" in
		--minutes)
			shift
			MINUTES=${1:-}
			[ -n "$MINUTES" ] || {
				log_err 'quiz.extend: --minutes requires a value'
				exit 1001
			}
			;;
		--dry-run) KIDS_DRY_RUN=1 ;;
		*)
			log_err 'quiz.extend: unexpected argument rejected'
			exit 1001
			;;
	esac
	shift
done
export KIDS_DRY_RUN

config_load
valid_uint_range "$MINUTES" 1 "$MAX_UNLOCK_MINUTES" || {
	log_err 'quiz.extend: minutes out of range'
	exit 1001
}

state_init || exit 1005
state_load
state_snapshot
if [ "$S_STATE" != 'unlocked' ]; then
	log_warn "quiz.extend rejected: current state=$S_STATE (not unlocked)"
	exit 1006
fi
state_extend $((MINUTES * 60)) || exit 1005
state_policy_commit unlocked || exit $?
log_info "quiz.extend done (+${MINUTES}m)"
exit 0
