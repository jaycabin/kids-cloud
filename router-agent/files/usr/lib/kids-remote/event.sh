#!/bin/sh
# =============================================================================
# kids-remote · event.sh — v1.8 离散事件（T49b）
# 发布 kids/{id}/event（QoS1 非 retain），event_id 端侧 24h 去重；断网 spool 补传。
# 事件类型：wifi.connect/portal.enter/exam.start/pass/fail/unlock.expire/night.connect/
#          device.online/offline/net.block/app_block/ota.progress/ota.result
# 隐私：只含 mac/主机名/应用 key/类别/计数，不含 URL/聊天/页面内容。
# =============================================================================
KIDS_EVENT_LOADED=1
[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}
command -v mqtt_pub_raw >/dev/null 2>&1 || . "$KIDS_LIB_DIR/mqtt.sh"

EVENT_DIR="$KIDS_RUN_DIR/events"
EVENT_SEEN_DIR="$EVENT_DIR/seen"
EVENT_SPOOL_DIR="$EVENT_DIR/spool"
EVENT_SEEN_TTL=${EVENT_SEEN_TTL:-86400}
EVENT_SPOOL_MAX=${EVENT_SPOOL_MAX:-1048576}

event_ensure_dirs() {
	mkdir -p "$EVENT_SEEN_DIR" "$EVENT_SPOOL_DIR" 2>/dev/null || return 1
	chmod 700 "$EVENT_DIR" "$EVENT_SEEN_DIR" "$EVENT_SPOOL_DIR" 2>/dev/null || true
	return 0
}

event_valid_type() {
	case "${1:-}" in
		wifi.connect | portal.enter | exam.start | exam.pass | exam.fail | unlock.expire | \
			night.connect | device.online | device.offline | net.block | app_block | \
			ota.progress | ota.result) return 0 ;;
	esac
	return 1
}

# event_emit <type> <severity> <data-json> [dedupe-key]
# 返回 0=published/queued, 2=deduped(24h), 1=失败(spool 也失败)
event_emit() {
	_type=$1
	_sev=${2:-low}
	_data=${3:-}
	_key=${4:-}
	[ "${EVENT_ENABLED:-1}" = 1 ] || return 0
	event_valid_type "$_type" || {
		log_warn "event: unknown type rejected: $_type"
		return 1
	}
	event_ensure_dirs || return 1
	case "$_data" in
		'') _data='{}' ;;
		'{'*) : ;;
		*) log_warn 'event: data must be JSON object'; return 1 ;;
	esac
	_ts=$(now_epoch)
	_seed="$_type|${_key:-}"
	_hash=$(printf '%s|%s|%s' "$DEVICE_ID" "$_seed" "$(printf '%s' "$_ts" | cut -c1-8)" | sha256sum 2>/dev/null | cut -c1-16)
	[ -n "$_hash" ] || _hash="e$(printf '%s' "$_ts" | tail -c 9)"
	# 24h 去重：同一 type+key 在 TTL 内只发一次（event_id 稳定=hash(type|key|day)）
	_day=$((_ts / EVENT_SEEN_TTL))
	_eid=$(printf '%s|%s|%s|%s' "$DEVICE_ID" "$_type" "${_key:-}" "$_day" | sha256sum 2>/dev/null | cut -c1-32)
	[ -n "$_eid" ] || _eid="ev$(printf '%s' "$_ts" | tail -c 9)"
	_seen="$EVENT_SEEN_DIR/$_eid"
	if [ -e "$_seen" ]; then
		# TTL 内重复：丢弃；超过 TTL 的旧标记先清后发
		_age=$((_ts - $(stat -c %Y "$_seen" 2>/dev/null || printf '0')))
		[ "$_age" -ge 0 ] && [ "$_age" -lt "$EVENT_SEEN_TTL" ] && return 2
		rm -f "$_seen" 2>/dev/null
	fi
	# 空闲时清理过期 seen 标记
	find "$EVENT_SEEN_DIR" -type f -mmin +$((EVENT_SEEN_TTL / 60)) -delete 2>/dev/null || true
	_payload=$(printf '{"v":%s,"event_id":"%s","device_id":"%s","ts":%s,"type":"%s","severity":"%s","data":%s}' \
		"$KIDS_PROTO_VERSION" "$_eid" "$(json_escape "$DEVICE_ID")" "$_ts" "$(json_escape "$_type")" "$(json_escape "$_sev")" "$_data")
	# 先记 seen（防并发重复），发布失败只 spool 不重发 seen
	: >"$_seen" 2>/dev/null || true
	touch -d "@$_ts" "$_seen" 2>/dev/null || touch "$_seen" 2>/dev/null || true
	chmod 600 "$_seen" 2>/dev/null || true
	event_publish_payload "$_payload" || {
		event_spool_write "$_payload" || return 1
		return 0
	}
	return 0
}

# 本地夜间时段判定（22:00–06:00，支持跨午夜；测试可覆盖 KIDS_EVENT_NOW_HHMM）
event_is_night() {
	_now=${KIDS_EVENT_NOW_HHMM:-$(date +%H:%M 2>/dev/null)}
	case "$_now" in [0-9][0-9]:[0-9][0-9]) : ;; *) return 1 ;; esac
	_h=${_now%:*}; _h=$((10#${_h#0})); _m=${_now#*:}; _m=$((10#${_m#0}))
	_cur=$((_h * 60 + _m))
	_s=${EVENT_NIGHT_START:-22:00}; _e=${EVENT_NIGHT_END:-06:00}
	_sh=${_s%:*}; _sh=$((10#${_sh#0})); _sm=${_s#*:}; _sm=$((10#${_sm#0}))
	_eh=${_e%:*}; _eh=$((10#${_eh#0})); _em=${_e#*:}; _em=$((10#${_em#0}))
	_start=$((_sh * 60 + _sm)); _end=$((_eh * 60 + _em))
	if [ "$_start" -le "$_end" ]; then [ "$_cur" -ge "$_start" ] && [ "$_cur" -lt "$_end" ]; else [ "$_cur" -ge "$_start" ] || [ "$_cur" -lt "$_end" ]; fi
}

event_publish_payload() { # payload
	if [ "${KIDS_DRY_RUN:-0}" = 1 ]; then
		log_info "dry-run event: $1"
		return 0
	fi
	mqtt_pub_raw "$(kids_topic_event)" "$1" 0 >/dev/null 2>&1
}

event_spool_write() { # payload
	event_ensure_dirs || return 1
	_n=$(ls "$EVENT_SPOOL_DIR" 2>/dev/null | wc -l | tr -d ' ')
	[ "$_n" -lt 256 ] || {
		log_warn 'event: spool full, drop oldest'
		rm -f "$(ls -t "$EVENT_SPOOL_DIR"/* 2>/dev/null | tail -n 1)" 2>/dev/null
	}
	_f="$EVENT_SPOOL_DIR/$(now_epoch)-$$-$RANDOM.json"
	printf '%s\n' "$1" >"$_f" 2>/dev/null || return 1
	chmod 600 "$_f" 2>/dev/null || true
	# 总量上限（超限丢最旧）
	_du=$(du -sk "$EVENT_SPOOL_DIR" 2>/dev/null | awk '{print $1 * 1024}')
	case "$_du" in '' | *[!0-9]*) _du=0 ;; esac
	while [ "$_du" -gt "$EVENT_SPOOL_MAX" ]; do
		_old=$(ls -t "$EVENT_SPOOL_DIR"/* 2>/dev/null | tail -n 1)
		[ -n "$_old" ] || break
		rm -f "$_old" 2>/dev/null
		_du=$(du -sk "$EVENT_SPOOL_DIR" 2>/dev/null | awk '{print $1 * 1024}')
		case "$_du" in '' | *[!0-9]*) _du=0 ;; esac
	done
	return 0
}

event_flush_spool() {
	event_ensure_dirs || return 1
	for _f in "$EVENT_SPOOL_DIR"/*; do
		[ -f "$_f" ] || continue
		_p=$(cat "$_f" 2>/dev/null)
		[ -n "$_p" ] || { rm -f "$_f"; continue; }
		if event_publish_payload "$_p"; then
			rm -f "$_f" 2>/dev/null
		else
			return 0
		fi
	done
	return 0
}
