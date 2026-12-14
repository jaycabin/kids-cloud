#!/bin/sh
# =============================================================================
# kids-remote · watchdog.sh — 本地策略守护（procd 第二实例）
#
# 职责（与 agent 解耦，避免「没有指令到达」时 unlock 永不过期）：
#   1) 周期检查 unlocked 是否到期；到期自动回 locked 并应用 blocked nft 规则；
#   2) agent 心跳（/run/kids-remote/heartbeat）陈旧时告警（不重启 agent，
#      由 procd 负责 respawn；这里只做可见性，避免双重重启）。
#
# 用法：watchdog.sh [--once] [--interval N]
#   --once 执行一次 tick 后退出（测试/排障用）
# =============================================================================
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$SELF_DIR}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/state.sh"
[ -r "$KIDS_LIB_DIR/block.sh" ] && . "$KIDS_LIB_DIR/block.sh"

WATCH_INTERVAL=30
WATCH_ONCE=0
WATCH_STOP=0
HB_WARN_INTERVAL=600

_watchdog_signal() {
	WATCH_STOP=1
}

watchdog_tick() {
	config_load
	state_init || {
		log_err 'watchdog: state init failed'
		return 1
	}
	# 1) 到期自动回 locked（state_reconcile 内部会应用 blocked 策略）
	if state_reconcile; then
		log_info 'watchdog: unlock expired, internet re-locked'
		[ -r "$KIDS_LIB_DIR/event.sh" ] && . "$KIDS_LIB_DIR/event.sh" && event_emit unlock.expire low '{}' unlock.expire >/dev/null 2>&1 || true
	fi
	# 1b) 上次 nft 应用失败（例如 nft -f 报错）→ 周期补偿重试；期间旧规则保持 fail-closed
	if state_policy_pending; then
		if state_apply_current_policy; then
			log_info 'watchdog: pending nft policy applied successfully after earlier failure'
		else
			log_warn 'watchdog: nft policy still failing; will retry next tick (old rules kept)'
		fi
	fi
	# 1c) F05：应用/类别/域名临时阻断到期清理（每次 tick 无条件执行，不依赖迁移）
	if [ -r "$KIDS_LIB_DIR/block.sh" ]; then
		block_expire >/dev/null 2>&1 || true
	fi
	# 2) 心跳陈旧告警（最多每 10 分钟一次，避免刷屏）
	_age=$(heartbeat_age)
	if [ "$_age" -ge 0 ] && [ "$_age" -gt 300 ]; then
		_now=$(now_epoch)
		_last=$(cat "$KIDS_RUN_DIR/hb_warn_at" 2>/dev/null || printf '0')
		is_uint "$_last" || _last=0
		if [ $((_now - _last)) -ge "$HB_WARN_INTERVAL" ]; then
			log_warn "watchdog: agent heartbeat stale (${_age}s), MQTT agent may be down"
			printf '%s\n' "$_now" >"$KIDS_RUN_DIR/hb_warn_at" 2>/dev/null || true
		fi
	fi
	return 0
}

watchdog_main() {
	while [ $# -gt 0 ]; do
		case "$1" in
			--once) WATCH_ONCE=1 ;;
			--interval)
				shift
				WATCH_INTERVAL=${1:-30}
				is_uint "$WATCH_INTERVAL" || WATCH_INTERVAL=30
				[ "$WATCH_INTERVAL" -lt 5 ] && WATCH_INTERVAL=5
				;;
			-h | --help)
				printf 'usage: watchdog.sh [--once] [--interval SECONDS]\n'
				exit 0
				;;
			*)
				printf 'unknown argument: %s\n' "$1" >&2
				exit 2
				;;
		esac
		shift
	done
	trap _watchdog_signal INT TERM HUP
	log_info "watchdog starting (interval=${WATCH_INTERVAL}s)"
	while :; do
		[ "$WATCH_STOP" = 1 ] && break
		if lock_acquire; then
			watchdog_tick
			lock_release
		else
			log_info 'watchdog: action lock busy, skipping tick'
		fi
		[ "$WATCH_ONCE" = 1 ] && break
		sleep "$WATCH_INTERVAL"
	done
	log_info 'watchdog stopped'
	return 0
}

case "${0##*/}" in
	watchdog.sh)
		watchdog_main "$@"
		exit $?
		;;
esac
