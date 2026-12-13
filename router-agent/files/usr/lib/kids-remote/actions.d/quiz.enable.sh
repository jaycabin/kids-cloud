#!/bin/sh
# =============================================================================
# action: quiz.enable — 开启「答题上网」模式（本地判定在答题页完成）
#
# 状态迁移：
#   locked    -> answering（答题白名单放行，其余 forward drop）
#   answering -> answering（幂等）
#   unlocked  -> 保持 unlocked（已放行，只置 quiz_enabled=1）
#
# 参数：无（拒绝任何多余参数，回 1001 invalid）
# 退出码：0 成功；1001 参数非法；1005 内部错误（state/nft）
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
			log_err "quiz.enable: unexpected argument rejected"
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

case "$S_STATE" in
	unlocked)
		# 家长已手动放行：保持放行状态，仅记录答题模式开启
		S_QUIZ_ENABLED=1
		state_write || exit 1005
		;;
	answering)
		: # 幂等
		;;
	*)
		state_set_answering || exit 1005
		;;
esac

state_policy_commit "$S_STATE" || exit $?
log_info 'quiz.enable done'
exit 0
