#!/bin/sh
# =============================================================================
# action: net.block — 立即断网（恢复 locked；家长的「立即断网」是权威开关）
#
# 状态迁移：任意 -> locked，且 quiz_enabled=0（P1-3：本地答题页不得撤销家长断网；
#           需要重新允许答题时由 quiz.enable 恢复 quiz_enabled=1）
# 参数：无
# 退出码：0 成功；1001 参数非法；1005 内部错误
# =============================================================================
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/state.sh"

KIDS_DRY_RUN=${KIDS_DRY_RUN:-0}
while [ $# -gt 0 ]; do
	case "$1" in
		--dry-run) KIDS_DRY_RUN=1 ;;
		*)
			log_err 'net.block: unexpected argument rejected'
			exit 1001
			;;
	esac
	shift
done
export KIDS_DRY_RUN

config_load
state_init || exit 1005
state_load
state_snapshot
# quiz_enabled=0：家长断网权威；portal 的 --from-portal 解锁会因此被拒绝
state_set_locked 0 || exit 1005
state_policy_commit locked || exit $?
log_info 'net.block done'
exit 0
