#!/bin/sh
# =============================================================================
# action: quiz.policy.set — 家长/APP 调整答题奖励规则
#   --mode block|halve   放行期间：block=不可再答（到期后完整奖励）；halve=可再答，奖励依次减半
#   --minutes N          可选，基础奖励分钟数（1..max_unlock_minutes，默认 30）
#   --dry-run            只校验不写入
# 退出码：0 成功；1001 参数非法；1004 忙；1005 写入失败
# =============================================================================
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"

KIDS_DRY_RUN=${KIDS_DRY_RUN:-0}
MODE=''
MINUTES=''
while [ $# -gt 0 ]; do
	case "$1" in
		--mode)
			shift
			MODE=${1:-}
			;;
		--minutes)
			shift
			MINUTES=${1:-}
			;;
		--dry-run) KIDS_DRY_RUN=1 ;;
		*)
			log_err 'quiz.policy.set: unexpected argument rejected'
			exit 1001
			;;
	esac
	shift
done
export KIDS_DRY_RUN

case "$MODE" in
	block | halve) : ;;
	*)
		log_err 'quiz.policy.set: --mode must be block or halve'
		exit 1001
		;;
esac

config_load
if [ -n "$MINUTES" ]; then
	valid_uint_range "$MINUTES" 1 "${MAX_UNLOCK_MINUTES:-240}" || {
		log_err 'quiz.policy.set: minutes out of range'
		exit 1001
	}
fi

if [ "$KIDS_DRY_RUN" = 1 ]; then
	log_info "dry-run quiz.policy.set mode=$MODE minutes=${MINUTES:-unchanged}"
	exit 0
fi

uci set "kids-remote.main.quiz_reward_mode=$MODE" || exit 1005
if [ -n "$MINUTES" ]; then
	uci set "kids-remote.main.quiz_unlock_minutes=$MINUTES" || exit 1005
fi
uci commit kids-remote || exit 1005
log_info "quiz.policy.set done (mode=$MODE minutes=${MINUTES:-unchanged})"
exit 0
