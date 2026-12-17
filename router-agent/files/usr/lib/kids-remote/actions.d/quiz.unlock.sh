#!/bin/sh
# =============================================================================
# action: quiz.unlock — 答题通过 / 家长远程临时放行（限时）
#
# 状态迁移：locked|answering -> unlocked(expires_at=now+minutes*60)
# 到期由 agent 的 reconcile / watchdog 自动回 locked 并重新 drop。
# 参数：--minutes N（缺省 = UCI quiz_unlock_minutes；1..max_unlock_minutes）
#        --from-portal（P1-3）：本地答题页调用；动作内持状态锁原子校验
#          quiz_enabled=1 且 state∈{locked,answering}，否则 1006 拒绝。
#          APP 远程 unlock 不带该参数，语义不变（家长可随时放行）。
# 退出码：0 成功；1001 参数非法；1004 忙（portal 并发）；1005 内部错误；
#         1006 状态冲突（--from-portal 边界拒绝）
# =============================================================================
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/state.sh"

KIDS_DRY_RUN=${KIDS_DRY_RUN:-0}
MINUTES=''
SECONDS_ARG=''
FROM_PORTAL=0
EXTEND=0
while [ $# -gt 0 ]; do
	case "$1" in
		--from-portal) FROM_PORTAL=1 ;;
		--extend) EXTEND=1 ;;
		--seconds)
			shift
			SECONDS_ARG=${1:-}
			[ -n "$SECONDS_ARG" ] || {
				log_err 'quiz.unlock: --seconds requires a value'
				exit 1001
			}
			;;
		--minutes)
			shift
			MINUTES=${1:-}
			[ -n "$MINUTES" ] || {
				log_err 'quiz.unlock: --minutes requires a value'
				exit 1001
			}
			;;
		--dry-run) KIDS_DRY_RUN=1 ;;
		*)
			log_err 'quiz.unlock: unexpected argument rejected'
			exit 1001
			;;
	esac
	shift
done
export KIDS_DRY_RUN

config_load
if [ -n "$SECONDS_ARG" ]; then
	valid_uint_range "$SECONDS_ARG" 1 86400 || {
		log_err 'quiz.unlock: seconds out of range'
		exit 1001
	}
	_secs=$SECONDS_ARG
else
	[ -n "$MINUTES" ] || MINUTES=$QUIZ_UNLOCK_MINUTES
	valid_uint_range "$MINUTES" 1 "$MAX_UNLOCK_MINUTES" || {
		log_err 'quiz.unlock: minutes out of range'
		exit 1001
	}
	_secs=$((MINUTES * 60))
fi

# P1-3：portal 调用时动作内「加锁 + 校验 + 写入」原子完成（防与 agent/其它动作并发）；
# APP 远程调用时 agent 已持有同一把锁，这里不重复加锁。
if [ "$FROM_PORTAL" = 1 ]; then
	lock_acquire || {
		log_err 'quiz.unlock: busy (portal unlock rejected)'
		exit 1004
	}
	trap 'lock_release' EXIT
fi

state_init || exit 1005
state_snapshot
if [ "$FROM_PORTAL" = 1 ]; then
	[ "$S_QUIZ_ENABLED" = 1 ] || {
		log_err 'quiz.unlock: --from-portal denied (quiz mode disabled by parent net.block)'
		exit 1006
	}
	if [ "$EXTEND" = 1 ]; then
		[ "$S_STATE" = 'unlocked' ] || {
			log_err 'quiz.unlock: --extend requires state unlocked'
			exit 1006
		}
		if [ "$S_EXPIRES_AT" -le 0 ] && [ "$S_EXPIRES_MONO" -le 0 ]; then
			log_err 'quiz.unlock: --extend denied on unlimited unlock'
			exit 1006
		fi
		S_REWARD_SEC=$_secs
		S_REWARD_EXTRA_SEC=$(( ${S_REWARD_EXTRA_SEC:-0} + _secs ))
		[ "$S_REWARD_EXTRA_SEC" -le 86400 ] || { log_err 'quiz.unlock: reward cap exceeded'; exit 1005; }
		state_extend "$_secs" || exit 1005
		log_info "quiz.unlock extended by portal (+${_secs}s)"
		exit 0
	fi
	# 只允许「答题模式开启且仍处于受限态」时由本地答题页放行；
	# 家长 net.block 已把 quiz_enabled 置 0（权威断网），portal 不得撤销。
	case "$S_STATE" in
		locked | answering) : ;;
		*)
			log_err 'quiz.unlock: --from-portal requires state locked|answering'
			exit 1006
			;;
	esac
	state_set_unlocked "$_secs" || exit 1005
	S_REWARD_SEC=$_secs
	S_REWARD_EXTRA_SEC=0
	state_write || exit 1005
	state_policy_commit unlocked || exit $?
	log_info "quiz.unlock done (${_secs}s)"
	exit 0
fi
state_set_unlocked "$_secs" || exit 1005
# 家长/APP 放行：把本次放行时长记为“上一次奖励”，halve 模式下首次提前再答 = 一半
S_REWARD_SEC=$_secs
S_REWARD_EXTRA_SEC=0
state_write || exit 1005
state_policy_commit unlocked || exit $?
log_info "quiz.unlock done (${_secs}s)"
exit 0
