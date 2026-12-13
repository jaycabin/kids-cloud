#!/bin/sh
# =============================================================================
# action: quiz.disable — 关闭「答题上网」模式（= 直接放行，冻结语义）
#
# 语义依据：docs/06 §2.1 冻结动作表 —— "quiz.disable | 无 | 关闭答题模式（直接放行）"。
# 状态迁移：任意 -> unlocked（quiz_enabled=0、不限时；直到 quiz.enable / net.block /
#           重启从 state.json 恢复）。
# 与 quiz.enable 对称：enable=进入答题受限态（answering），disable=退出答题并放行。
# 参数：无（拒绝任何多余参数，回 1001 invalid）
# 退出码：0 成功；1001 参数非法；1005 内部错误（state/nft；nft 失败会回滚状态）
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
			log_err 'quiz.disable: unexpected argument rejected'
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
state_set_quiz_disabled || exit 1005
state_policy_commit unlocked || exit $?
log_info 'quiz.disable done (quiz mode off => internet allowed)'
exit 0
