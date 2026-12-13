#!/bin/sh
# =============================================================================
# kids-remote · telemetry.sh — v1.8 遥测聚合（T49b）
# 每 telemetry_interval（默认 300s）发布 kids/{id}/telemetry（QoS1 非 retain，
# ≤4096B，seq 单调）；断网 spool 补传（≤1MB/24h）；事件 spool 也在此处补发。
# 采集口径（隐私最小化）：WAN 状态/IP、在线客户端 MAC（≤32）、接口 rx/tx 字节、
# 可选 app key/类别/Top 域名（域名可关/可哈希）；**不含 URL/聊天/页面内容**。
# 真实 nft/conntrack/nlbwmon 按应用计数属后续增强；本模块接受外部统计文件注入。
# =============================================================================
KIDS_TELEMETRY_LOADED=1
[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}
command -v mqtt_pub_raw >/dev/null 2>&1 || . "$KIDS_LIB_DIR/mqtt.sh"
[ -r "$KIDS_LIB_DIR/event.sh" ] && . "$KIDS_LIB_DIR/event.sh"
[ -r "$KIDS_LIB_DIR/ota.sh" ] && . "$KIDS_LIB_DIR/ota.sh"

TELEMETRY_DIR="$KIDS_RUN_DIR/telemetry"
TELEMETRY_SPOOL="$TELEMETRY_DIR/spool"
TELEMETRY_SEQ_FILE="$TELEMETRY_DIR/seq"
TELEMETRY_RESET_FILE="$TELEMETRY_DIR/reset_at"
TELEMETRY_SPOOL_MAX=${TELEMETRY_SPOOL_MAX:-1048576}
TELEMETRY_DOMAINS=${TELEMETRY_DOMAINS:-0}
TELEMETRY_HASH_DOMAINS=${TELEMETRY_HASH_DOMAINS:-1}

telemetry_ensure_dirs() {
	mkdir -p "$TELEMETRY_SPOOL" 2>/dev/null || return 1
	chmod 700 "$TELEMETRY_DIR" "$TELEMETRY_SPOOL" 2>/dev/null || true
	return 0
}

telemetry_next_seq() {
	telemetry_ensure_dirs || { printf '0'; return 0; }
	_lock="$TELEMETRY_DIR/seq.lock"
	_i=0
	while ! mkdir "$_lock" 2>/dev/null; do
		_i=$((_i + 1))
		[ "$_i" -ge 50 ] && { rm -rf "$_lock" 2>/dev/null; break; }
		sleep 0.02 2>/dev/null || sleep 1
	done
	_seq=0
	[ -s "$TELEMETRY_SEQ_FILE" ] && _seq=$(head -n 1 "$TELEMETRY_SEQ_FILE" 2>/dev/null | tr -d ' \n')
	is_uint "$_seq" || _seq=0
	_seq=$((_seq + 1))
	printf '%s\n' "$_seq" >"$TELEMETRY_SEQ_FILE" 2>/dev/null || true
	chmod 600 "$TELEMETRY_SEQ_FILE" 2>/dev/null || true
	rm -rf "$_lock" 2>/dev/null || true
	printf '%s' "$_seq"
}

telemetry_uptime() {
	_f=${KIDS_TELEMETRY_UPTIME_FILE:-/proc/uptime}
	_v=0
	[ -r "$_f" ] && _v=$(awk '{printf "%d", $1}' "$_f" 2>/dev/null)
	is_uint "$_v" || _v=0
	printf '%s' "$_v"
}

telemetry_wan() { # -> "state ip"（测试可用 KIDS_TELEMETRY_WAN_FILE 覆盖）
	if [ -n "${KIDS_TELEMETRY_WAN_FILE:-}" ] && [ -r "$KIDS_TELEMETRY_WAN_FILE" ]; then
		_s=$(sed -n 's/^state=//p' "$KIDS_TELEMETRY_WAN_FILE" 2>/dev/null | head -n1)
		_ip=$(sed -n 's/^ip=//p' "$KIDS_TELEMETRY_WAN_FILE" 2>/dev/null | head -n1)
	else
		_s='unknown'
		_ip=''
		if command -v ubus >/dev/null 2>&1; then
			_s=$(ubus call network.interface.wan status 2>/dev/null | jsonfilter -e '@.up' 2>/dev/null | head -n1)
			[ "$_s" = 'true' ] && _s='up' || _s='down'
			_ip=$(ubus call network.interface.wan status 2>/dev/null | jsonfilter -e '@["ipv4-address"][0].address' 2>/dev/null | head -n1)
		elif [ -r /tmp/kids-remote/wan.status ]; then
			_s=$(sed -n 's/^state=//p' /tmp/kids-remote/wan.status | head -n1)
			_ip=$(sed -n 's/^ip=//p' /tmp/kids-remote/wan.status | head -n1)
		fi
	fi
	case "$_s" in up | down | unknown) : ;; *) _s='unknown' ;; esac
	case "$_ip" in *[!0-9A-Fa-f:.]*) _ip='' ;; esac
	printf '%s %s' "${_s:-unknown}" "${_ip:-}"
}

telemetry_clients() { # -> lines "<mac> <name>"，≤32
	_f=${KIDS_TELEMETRY_LEASES_FILE:-/tmp/dhcp.leases}
	[ -r "$_f" ] || return 0
	# dnsmasq leases: <expiry> <mac> <ip> <hostname> <clientid>
	awk 'NF>=3 {m=tolower($2); c=gsub(/:/, "", m); if (c==5 && length(m)==12 && m ~ /^[0-9a-f]+$/) {name=""; if (NF>=4 && $4!="*") name=$4; printf "%s %s\n", $2, name}}' "$_f" 2>/dev/null | awk '!seen[tolower($1)]++' | head -n 32
}

telemetry_traffic() { # -> "rx tx"
	_f=${KIDS_TELEMETRY_NETDEV_FILE:-/proc/net/dev}
	_if=${KIDS_TELEMETRY_WAN_IF:-wan}
	[ -r "$_f" ] || { printf '0 0'; return 0; }
	awk -v ifc="$_if" '$1 ~ ifc":" {gsub(":", "", $1); printf "%s %s", $2, $10; exit}' "$_f" 2>/dev/null || printf '0 0'
}

telemetry_opt_pairs() { # file -> "key bytes" lines（外部统计/测试注入）
	[ -n "$1" ] && [ -r "$1" ] || return 0
	awk 'NF>=2 && length($1)>=1 && length($1)<=64 && $1 ~ /^[A-Za-z0-9._-]+$/ && $2 ~ /^[0-9]+$/ {printf "%s %s\n", $1, $2}' "$1" 2>/dev/null | head -n 20
}

telemetry_payload() {
	_seq=$(telemetry_next_seq)
	_ts=$(now_epoch)
	_uptime=$(telemetry_uptime)
	_wanv=$(telemetry_wan)
	_wan_state=${_wanv%% *}
	_wan_ip=${_wanv#* }
	_clients=$(telemetry_clients)
	_traffic=$(telemetry_traffic)
	_rx=${_traffic%% *}
	_tx=${_traffic#* }
	is_uint "$_rx" || _rx=0
	is_uint "$_tx" || _tx=0
	_cn=0
	_online=''
	while IFS=' ' read -r _mac _name; do
		[ -n "$_mac" ] || continue
		_cn=$((_cn + 1))
		_online="$_online${_online:+,}\"$(json_escape "$_mac")\""
	done <<EOF
$_clients
EOF
	_apps=''
	if [ "${TELEMETRY_APPS_ENABLED:-0}" = 1 ]; then
		for _line in $(telemetry_opt_pairs "${KIDS_TELEMETRY_APPS_FILE:-}"); do :; done
		_apps=$(telemetry_opt_pairs "${KIDS_TELEMETRY_APPS_FILE:-}" | awk '{printf "%s\"%s\":%s", (n++?",":""), $1, $2}')
	fi
	_cats=''
	if [ "${TELEMETRY_CATEGORIES_ENABLED:-0}" = 1 ]; then
		_cats=$(telemetry_opt_pairs "${KIDS_TELEMETRY_CATEGORIES_FILE:-}" | awk '{printf "%s\"%s\":%s", (n++?",":""), $1, $2}')
	fi
	_domains=''
	if [ "${TELEMETRY_DOMAINS:-0}" = 1 ]; then
		_td=$(telemetry_opt_pairs "${KIDS_TELEMETRY_DOMAINS_FILE:-}" | head -n 10)
		if [ -n "$_td" ]; then
			if [ "${TELEMETRY_HASH_DOMAINS:-1}" = 1 ]; then
				_domains=$(printf '%s\n' "$_td" | while read -r _d _b; do
					_h=$(printf '%s' "$_d" | sha256sum 2>/dev/null | cut -c1-16)
					printf '%s "%s":%s' '' "$_h" "$_b"
				done | awk '{printf "%s%s", (n++?",":""), $2 ":" $3}')
				_domains=",\"domains\":{$_domains}"
			else
				_domains=$(printf '%s\n' "$_td" | awk '{printf "%s\"%s\":%s", (n++?",":""), $1, $2}')
				_domains=",\"domains\":{$_domains}"
			fi
		fi
	fi
	_payload=$(printf '{"v":%s,"device_id":"%s","seq":%s,"ts":%s,"uptime":%s,"wan":{"state":"%s","ip":"%s"},"clients":{"total":%s,"online":[%s]},"traffic":{"rx_bytes":%s,"tx_bytes":%s},"fw":"%s","queue":{"pending":%s}%s%s%s}' \
		"$KIDS_PROTO_VERSION" "$(json_escape "$DEVICE_ID")" "$_seq" "$_ts" "$_uptime" \
		"$_wan_state" "$(json_escape "$_wan_ip")" "$_cn" "$_online" "$_rx" "$_tx" "$KIDS_VERSION" \
		"$(telemetry_spool_count)" "${_apps:+,\"apps\":{$_apps\}}" "${_cats:+,\"categories\":{$_cats\}}" "$_domains")
	# 超过 4096B：逐级裁剪（先 apps/categories/domains，再 online 列表）
	if [ "${#_payload}" -gt 4096 ]; then
		_payload=$(printf '{"v":%s,"device_id":"%s","seq":%s,"ts":%s,"uptime":%s,"wan":{"state":"%s","ip":"%s"},"clients":{"total":%s,"online":[]},"traffic":{"rx_bytes":%s,"tx_bytes":%s},"fw":"%s","queue":{"pending":%s}}' \
			"$KIDS_PROTO_VERSION" "$(json_escape "$DEVICE_ID")" "$_seq" "$_ts" "$_uptime" \
			"$_wan_state" "$(json_escape "$_wan_ip")" "$_cn" "$_rx" "$_tx" "$KIDS_VERSION" "$(telemetry_spool_count)")
	fi
	printf '%s' "$_payload"
}

telemetry_detect_clients() {
	[ -r "$KIDS_LIB_DIR/event.sh" ] || return 0
	telemetry_ensure_dirs || return 0
	_seen_file="$TELEMETRY_DIR/clients.seen"
	_now=$(now_epoch)
	_day=$((_now / 86400))
	: >"$_seen_file.new" 2>/dev/null || return 0
	_clients=$(telemetry_clients)
	while IFS=' ' read -r _mac _name; do
		[ -n "$_mac" ] || continue
		printf '%s %s\n' "$_mac" "$_now" >>"$_seen_file.new"
		_old=$(awk -v m="$_mac" '$1 == m {print $2; exit}' "$_seen_file" 2>/dev/null)
		if [ -z "$_old" ] || [ $((_now - _old)) -ge 86400 ]; then
			case " ${PARENT_MACS:-} " in
				*" $_mac "*) : ;; # 家长设备豁免
				*)
					event_emit wifi.connect low "{\"mac\":\"$_mac\",\"name\":\"$(json_escape "$_name")\"}" "wifi.$_mac" >/dev/null 2>&1 || true
					if event_is_night; then
						event_emit night.connect high "{\"mac\":\"$_mac\",\"name\":\"$(json_escape "$_name")\"}" "night.$_mac.$_day" >/dev/null 2>&1 || true
					fi
					;;
			esac
		fi
	done <<EOF
$_clients
EOF
	awk -v now="$_now" '$2 >= now - 86400 {print}' "$_seen_file" 2>/dev/null >>"$_seen_file.new"
	mv -f "$_seen_file.new" "$_seen_file" 2>/dev/null || rm -f "$_seen_file.new"
	chmod 600 "$_seen_file" 2>/dev/null || true
	return 0
}

telemetry_spool_count() { ls "$TELEMETRY_SPOOL" 2>/dev/null | wc -l | tr -d ' '; }

telemetry_spool_write() { # payload
	telemetry_ensure_dirs || return 1
	_n=$(telemetry_spool_count)
	[ "$_n" -lt 288 ] || rm -f "$(ls -t "$TELEMETRY_SPOOL"/* 2>/dev/null | tail -n1)" 2>/dev/null
	_f="$TELEMETRY_SPOOL/$(now_epoch)-$$-$RANDOM.json"
	printf '%s\n' "$1" >"$_f" 2>/dev/null || return 1
	chmod 600 "$_f" 2>/dev/null || true
	_du=$(du -sk "$TELEMETRY_SPOOL" 2>/dev/null | awk '{print $1 * 1024}')
	case "$_du" in '' | *[!0-9]*) _du=0 ;; esac
	while [ "$_du" -gt "$TELEMETRY_SPOOL_MAX" ]; do
		_old=$(ls -t "$TELEMETRY_SPOOL"/* 2>/dev/null | tail -n1)
		[ -n "$_old" ] || break
		rm -f "$_old" 2>/dev/null
		_du=$(du -sk "$TELEMETRY_SPOOL" 2>/dev/null | awk '{print $1 * 1024}')
		case "$_du" in '' | *[!0-9]*) _du=0 ;; esac
	done
	return 0
}

telemetry_flush_spool() {
	telemetry_ensure_dirs || return 1
	for _f in "$TELEMETRY_SPOOL"/*; do
		[ -f "$_f" ] || continue
		_p=$(cat "$_f" 2>/dev/null)
		[ -n "$_p" ] || { rm -f "$_f"; continue; }
		if [ "${KIDS_DRY_RUN:-0}" = 1 ]; then
			log_info "dry-run telemetry flush: $_p"
			rm -f "$_f" 2>/dev/null
			continue
		fi
		if mqtt_pub_raw "$(kids_topic_telemetry)" "$_p" 0 >/dev/null 2>&1; then
			rm -f "$_f" 2>/dev/null
		else
			return 0
		fi
	done
	return 0
}

telemetry_once() {
	[ "${TELEMETRY_ENABLED:-0}" = 1 ] || return 0
	telemetry_ensure_dirs || return 1
	telemetry_detect_clients >/dev/null 2>&1 || true
	# 先补传历史帧（保持 seq 单调；旧帧补传后继续）
	telemetry_flush_spool
	[ -r "$KIDS_LIB_DIR/event.sh" ] && event_flush_spool >/dev/null 2>&1 || true
	_p=$(telemetry_payload)
	if [ "${KIDS_DRY_RUN:-0}" = 1 ]; then
		log_info "dry-run telemetry: $_p"
		return 0
	fi
	if mqtt_pub_raw "$(kids_topic_telemetry)" "$_p" 0 >/dev/null 2>&1; then
		return 0
	fi
	telemetry_spool_write "$_p" || return 1
	return 0
}

telemetry_daemon() {
	_interval=${TELEMETRY_INTERVAL:-300}
	is_uint "$_interval" && [ "$_interval" -ge 30 ] || _interval=300
	log_info "telemetry daemon start interval=${_interval}s"
	trap 'exit 0' TERM INT
	while :; do
		telemetry_once >/dev/null 2>&1 || true
		[ -r "$KIDS_LIB_DIR/ota.sh" ] && ota_tick >/dev/null 2>&1 || true
		_sleep=60
		_elapsed=0
		while [ "$_elapsed" -lt "$_interval" ]; do
			sleep "$_sleep" 2>/dev/null || sleep 60
			_elapsed=$((_elapsed + _sleep))
		done
	done
}

case "${0##*/}" in
	telemetry.sh)
		config_load
		case "${1:-once}" in
			once) telemetry_once; exit $? ;;
			daemon) telemetry_daemon ;;
			payload) telemetry_payload; printf '\n' ;;
			*) printf 'usage: %s once|daemon|payload\n' "$0" >&2; exit 2 ;;
		esac
		;;
esac
