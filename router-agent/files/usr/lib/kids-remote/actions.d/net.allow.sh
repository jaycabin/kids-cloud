#!/bin/sh
# =============================================================================
# action: net.allow — 直接放行（不经过答题），可限时
#
# 状态迁移：任意 -> unlocked；--minutes N 时到期自动回 locked，
#           不带 --minutes（0）为不限时放行，直到 net.block / quiz.disable。
# 参数：--minutes N（可选；0 或省略 = 不限时；1..max_unlock_minutes 为限时）
# 退出码：0 成功；1001 参数非法；1005 内部错误
# =============================================================================
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/state.sh"

KIDS_DRY_RUN=${KIDS_DRY_RUN:-0}
MINUTES=0
while [ $# -gt 0 ]; do
	case "$1" in
		--minutes)
			shift
			MINUTES=${1:-}
			[ -n "$MINUTES" ] || {
				log_err 'net.allow: --minutes requires a value'
				exit 1001
			}
			;;
		--dry-run) KIDS_DRY_RUN=1 ;;
		*)
			log_err 'net.allow: unexpected argument rejected'
			exit 1001
			;;
	esac
	shift
done
export KIDS_DRY_RUN

config_load
if [ "$MINUTES" != 0 ]; then
	valid_uint_range "$MINUTES" 1 "$MAX_UNLOCK_MINUTES" || {
		log_err 'net.allow: minutes out of range'
		exit 1001
	}
fi

state_init || exit 1005
state_load
state_snapshot
state_set_unlocked $((MINUTES * 60)) || exit 1005
state_policy_commit unlocked || exit $?
log_info "net.allow done (${MINUTES}m, 0=unlimited)"
exit 0
