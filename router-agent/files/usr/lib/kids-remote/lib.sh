#!/bin/sh
# =============================================================================
# kids-remote · lib.sh — 公共常量、校验原语、日志、时钟、退避、锁、UCI 配置
#
# POSIX sh（OpenWrt 23.05 = busybox ash；本机用 dash/bash 测过）。
# 约束（docs/06 §3.6）：本文件及所有来源脚本禁止 eval / sh -c 拼接 / 参数进命令串。
# 测试可覆盖的环境变量：
#   KIDS_RUN_DIR KIDS_STATE_DIR KIDS_LIB_DIR KIDS_SHARE_DIR KIDS_NFT_DIR
#   KIDS_STATE_FILE KIDS_WHITELIST_FILE KIDS_CONFIG_FILE
#   KIDS_NOW_OVERRIDE KIDS_MONO_OVERRIDE KIDS_CLOCK_SYNCED KIDS_JITTER_PCT
#   KIDS_DRY_RUN KIDS_LOG_STDERR KIDS_LOCK_STALE
# =============================================================================

[ "${KIDS_LIB_LOADED:-0}" = 1 ] && return 0 2>/dev/null || true

LC_ALL=C
export LC_ALL

KIDS_VERSION="${KIDS_VERSION:-1.3.1}"
# 镜像构建可用 /etc/kids-remote/version 注入实际发布版本
if [ -r /etc/kids-remote/version ]; then
	_v=$(tr -d " \r\n" </etc/kids-remote/version 2>/dev/null)
	[ -n "$_v" ] && KIDS_VERSION=$_v
fi
KIDS_PROTO_VERSION=1
# v1.8 能力协商（docs/02 §3.2）：新固件统一上报；云端取交集下发
KIDS_CAPABILITIES_DEFAULT="exam.v1 telemetry.v1 event.v1 app.block.v1 category.block.v1 ota.v1"

: "${KIDS_RUN_DIR:=/run/kids-remote}"
: "${KIDS_STATE_DIR:=/etc/kids-remote}"
: "${KIDS_LIB_DIR:=/usr/lib/kids-remote}"
: "${KIDS_ACTION_DIR:=$KIDS_LIB_DIR/actions.d}"
: "${KIDS_SHARE_DIR:=/usr/share/kids-remote}"
: "${KIDS_NFT_DIR:=$KIDS_RUN_DIR/nft}"
: "${KIDS_STATE_FILE:=$KIDS_STATE_DIR/state.json}"
: "${KIDS_WHITELIST_FILE:=$KIDS_STATE_DIR/whitelist.txt}"
: "${KIDS_CONFIG_FILE:=/etc/config/kids-remote}"
: "${KIDS_LOCK_STALE:=120}"
: "${KIDS_DRY_RUN:=0}"

# 本地策略用到的已知动作（动作分发只认这一组；config 的 cmd_whitelist 只能收窄）
KIDS_KNOWN_ACTIONS="quiz.enable quiz.disable quiz.unlock quiz.extend quiz.policy.set quiz.grade.set net.block net.allow net.whitelist.set app.block app.allow category.block category.allow net.domain.block net.domain.allow exam.begin ota.update device.reboot config.resend ota.check"

# 契约 §3.4：payload <=4096，params <=2048，ttl 默认 30，ts 偏差 >120s 丢弃
KIDS_MAX_PAYLOAD=4096
KIDS_MAX_PARAMS=2048
KIDS_MAX_TS_SKEW=120
KIDS_DEFAULT_TTL=30
KIDS_MAX_TTL=300
# 去重缓存（QoS1 可能重复投递；契约 §3.6 / docs/06 踩坑 8）
KIDS_DEDUPE_MAX=1000
KIDS_DEDUPE_TTL=300

KIDS_LIB_LOADED=1

# ---------------------------------------------------------------------------
# 日志（logger → logd；测试用 mock logger 捕获）
# ---------------------------------------------------------------------------
log_msg() { # priority message...
	_prio=$1
	shift
	logger -t "${LOG_TAG:-kids-remote}" -p "daemon.$_prio" "$*" 2>/dev/null || true
	[ "${KIDS_LOG_STDERR:-0}" = 1 ] && printf '%s: %s\n' "$_prio" "$*" >&2
	return 0
}
log_info() { log_msg info "$@"; }
log_warn() { log_msg warning "$@"; }
log_err() { log_msg err "$@"; }

# ---------------------------------------------------------------------------
# 目录与基础工具
# ---------------------------------------------------------------------------
ensure_run_dir() {
	[ -d "$KIDS_RUN_DIR" ] || mkdir -p "$KIDS_RUN_DIR" 2>/dev/null || true
}
ensure_state_dir() {
	[ -d "$KIDS_STATE_DIR" ] || mkdir -p "$KIDS_STATE_DIR" 2>/dev/null || true
}

is_uint() {
	case "${1:-}" in
		'') return 1 ;;
		*[!0-9]*) return 1 ;;
	esac
	return 0
}

valid_uint_range() { # value min max
	is_uint "${1:-}" || return 1
	[ "${#1}" -le 9 ] || return 1
	[ "$1" -ge "$2" ] 2>/dev/null && [ "$1" -le "$3" ] 2>/dev/null
}

valid_action_syntax() { # ^[a-z][a-z0-9._-]*$ <=32
	case "${1:-}" in
		'') return 1 ;;
		[!a-z]*) return 1 ;;
	esac
	case "$1" in
		*[!a-z0-9._-]*) return 1 ;;
	esac
	[ "${#1}" -le 32 ]
}

valid_id() { # 8–64 位 hex，或 uuid（契约 §3.2）
	_v=${1:-}
	[ "${#_v}" -ge 8 ] && [ "${#_v}" -le 64 ] || return 1
	case "$_v" in
		*[!0-9a-f-]*) return 1 ;;
	esac
	# 纯 hex
	case "$_v" in
		*[!0-9a-f]*) : ;; # 含 '-'，继续按 uuid 校验
		*) return 0 ;;
	esac
	case "$_v" in
		[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) return 0 ;;
	esac
	return 1
}

valid_device_id() { # 用于 MQTT 主题：只允许安全字符，长度受限
	_v=${1:-}
	[ "${#_v}" -ge 1 ] && [ "${#_v}" -le 64 ] || return 1
	case "$_v" in
		[A-Za-z0-9]* ) : ;;
		*) return 1 ;;
	esac
	case "$_v" in
		*[!A-Za-z0-9._-]*) return 1 ;;
	esac
	return 0
}

valid_host() {
	_v=${1:-}
	[ "${#_v}" -ge 1 ] && [ "${#_v}" -le 253 ] || return 1
	case "$_v" in
		*[!A-Za-z0-9.:_-]*) return 1 ;;
	esac
	case "$_v" in
		-*|*..*) return 1 ;;
	esac
	return 0
}

valid_ipv4() {
	case "${1:-}" in
		'' | *[!0-9.]*) return 1 ;;
	esac
	_oifs=$IFS
	IFS=.
	# shellcheck disable=SC2086
	set -- $1
	IFS=$_oifs
	[ $# -eq 4 ] || return 1
	for _oct in "$@"; do
		is_uint "$_oct" || return 1
		[ "$_oct" -le 255 ] || return 1
	done
	return 0
}

valid_ipv6() {
	_v=${1:-}
	case "$_v" in
		'' | *[!0-9a-fA-F:]*) return 1 ;;
	esac
	[ "${#_v}" -le 39 ] || return 1
	case "$_v" in
		*:::* ) return 1 ;;
	esac
	case "$_v" in
		*::*) _dbl=1 ;;
		*) _dbl=0 ;;
	esac
	_colons=$(printf '%s' "$_v" | tr -cd ':' | wc -c)
	if [ "$_dbl" = 1 ]; then
		[ "$_colons" -ge 2 ] && [ "$_colons" -le 8 ] || return 1
	else
		[ "$_colons" -eq 7 ] || return 1
	fi
	_oifs=$IFS
	IFS=:
	# shellcheck disable=SC2086
	set -- $_v
	IFS=$_oifs
	for _g in "$@"; do
		[ -z "$_g" ] && continue
		[ "${#_g}" -le 4 ] || return 1
	done
	return 0
}

valid_cidr() { # IP 或 CIDR（nftables set 只能写 IP/CIDR，不能写域名）
	_v=${1:-}
	[ "${#_v}" -ge 1 ] && [ "${#_v}" -le 64 ] || return 1
	case "$_v" in
		*[!A-Za-z0-9.:/-]*) return 1 ;;
	esac
	case "$_v" in
		*/*/*) return 1 ;;
	esac
	_host=${_v%%/*}
	_prefix=''
	case "$_v" in
		*/*) _prefix=${_v#*/} ;;
	esac
	if [ -n "$_prefix" ]; then
		is_uint "$_prefix" || return 1
	fi
	case "$_host" in
		*:*)
			valid_ipv6 "$_host" || return 1
			[ -z "$_prefix" ] || [ "$_prefix" -le 128 ] || return 1
			;;
		*)
			valid_ipv4 "$_host" || return 1
			[ -z "$_prefix" ] || [ "$_prefix" -le 32 ] || return 1
			;;
	esac
	return 0
}

# 年级标识：g1..g12（小学 1 年级 → 高三）+ guest（访客/成人常识库）
valid_grade() {
	case "${1:-}" in
		g1 | g2 | g3 | g4 | g5 | g6 | g7 | g8 | g9 | g10 | g11 | g12 | guest) return 0 ;;
	esac
	return 1
}

# 设备 MAC：aa:bb:cc:dd:ee:ff（大小写均可，存储时统一小写）
valid_mac() {
	printf '%s' "${1:-}" | grep -Eq '^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$'
}

# shell 退出码只有 8 bit（exit 1001 -> 233）。动作脚本语义化地 exit 1001..1006，
# agent 负责映射回契约 result code；0 保持 0。
exit_status_code() { # shell exit status -> 契约 code
	case "${1:-}" in
		0) printf '0' ;;
		233) printf '1001' ;;
		234) printf '1002' ;;
		235) printf '1003' ;;
		236) printf '1004' ;;
		237) printf '1005' ;;
		238) printf '1006' ;;
		*) printf '1005' ;;
	esac
}

code_exit_status() { # 契约 code -> shell exit status（动作脚本可直接 exit 使用）
	case "${1:-0}" in
		0) printf '0' ;;
		*) printf '%s' "$(( $1 & 255 ))" ;;
	esac
}

# JSON 字符串转义（只用于我们自己生成且已校验的字段；不接受任意二进制）
json_escape() {
	printf '%s' "${1:-}" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/	/\\t/g' -e 's/\r/\\r/g'
}

# ---------------------------------------------------------------------------
# 时钟（契约 §3.2：ts 偏差 >120s 丢弃；NTP 未同步时用单调时间兜底）
# ---------------------------------------------------------------------------
now_epoch() {
	if [ -n "${KIDS_NOW_OVERRIDE:-}" ]; then
		printf '%s' "$KIDS_NOW_OVERRIDE"
		return 0
	fi
	date +%s 2>/dev/null || printf '0'
}

mono_seconds() { # 单调时间（不受系统改时影响）
	if [ -n "${KIDS_MONO_OVERRIDE:-}" ]; then
		printf '%s' "$KIDS_MONO_OVERRIDE"
		return 0
	fi
	awk '{print int($1)}' /proc/uptime 2>/dev/null || printf '0'
}

CLOCK_SYNCED=0
CLOCK_SOURCE='unknown'

clock_synced() { [ "${CLOCK_SYNCED:-0}" = 1 ]; }

clock_check() { # rc0=已同步；rc1=未同步（调用方告警，继续用单调时间兜底）
	CLOCK_SYNCED=0
	CLOCK_SOURCE='unknown'
	case "${KIDS_CLOCK_SYNCED:-}" in
		0) CLOCK_SOURCE='forced-unsynced'; return 1 ;;
		1) CLOCK_SYNCED=1; CLOCK_SOURCE='forced-synced'; return 0 ;;
	esac
	if command -v chronyc >/dev/null 2>&1; then
		if chronyc -n tracking 2>/dev/null | grep -q 'Leap status.*Normal'; then
			CLOCK_SYNCED=1
			CLOCK_SOURCE='chronyc'
			return 0
		fi
	fi
	if command -v ntpctl >/dev/null 2>&1; then
		if ntpctl -s status 2>/dev/null | grep -q 'clock is synced'; then
			CLOCK_SYNCED=1
			CLOCK_SOURCE='ntpctl'
			return 0
		fi
	fi
	_now=$(now_epoch)
	is_uint "$_now" || _now=0
	if [ "$_now" -ge 1704067200 ]; then # 2024-01-01：epoch 明显合理，视为已校时
		CLOCK_SYNCED=1
		CLOCK_SOURCE='plausible-epoch'
		return 0
	fi
	CLOCK_SOURCE='unsynced'
	return 1
}

clock_try_oneshot() { # 仅当未同步且有 ntpd 时尝试一次（best effort，不阻塞主流程语义）
	clock_synced && return 0
	if ! command -v ntpd >/dev/null 2>&1; then
		log_info 'ntpd not available; relying on monotonic clock fallback'
		return 1
	fi
	if [ -n "${NTP_SERVER:-}" ]; then
		log_info "attempting one-shot NTP sync via $NTP_SERVER"
		ntpd -q -n -p "$NTP_SERVER" >/dev/null 2>&1 || {
			log_warn 'one-shot NTP sync failed'
			return 1
		}
	else
		log_info 'attempting one-shot NTP sync (default servers)'
		ntpd -q -n >/dev/null 2>&1 || {
			log_warn 'one-shot NTP sync failed'
			return 1
		}
	fi
	clock_check >/dev/null 2>&1 || true
	return 0
}

# ---------------------------------------------------------------------------
# 重连退避（docs/06 §3.5）：delay = min(max, min*2^attempt) * (0.5+jitter/2)
# ---------------------------------------------------------------------------
rand_pct() { # 0..99，KIDS_JITTER_PCT 可固定用于测试
	if [ -n "${KIDS_JITTER_PCT:-}" ]; then
		case "$KIDS_JITTER_PCT" in
			'' | *[!0-9]*) printf '50' ;;
			*)
				_p=$KIDS_JITTER_PCT
				[ "$_p" -gt 99 ] && _p=99
				printf '%s' "$_p"
				;;
		esac
		return 0
	fi
	_r=$(od -An -N1 -tu1 /dev/urandom 2>/dev/null | tr -d ' \n')
	case "${_r:-}" in
		'' | *[!0-9]*) _r=128 ;;
	esac
	_r=$((_r * 100 / 256))
	[ "$_r" -gt 99 ] && _r=99
	printf '%s' "$_r"
}

_backoff_next() { # current max -> 翻倍封顶
	_cur=$1
	_max=$2
	_cur=$((_cur * 2))
	[ "$_cur" -gt "$_max" ] && _cur=$_max
	printf '%s' "$_cur"
}

backoff_delay() { # attempt -> 秒（带抖动，有上限）
	_attempt=${1:-0}
	is_uint "$_attempt" || _attempt=0
	[ "$_attempt" -gt 20 ] && _attempt=20
	_base=${BACKOFF_MIN:-1}
	is_uint "$_base" || _base=1
	[ "$_base" -lt 1 ] && _base=1
	_max=${BACKOFF_MAX:-60}
	is_uint "$_max" || _max=60
	[ "$_max" -lt "$_base" ] && _max=$_base
	_i=0
	while [ "$_i" -lt "$_attempt" ]; do
		_base=$(_backoff_next "$_base" "$_max")
		_i=$((_i + 1))
	done
	_p=$(rand_pct)
	_d=$((_base * (50 + _p) / 100))
	[ "$_d" -lt 1 ] && _d=1
	printf '%s' "$_d"
}

auth_backoff_delay() { # 认证失败专用：抖动只加不减，避免触发 EMQX 10 次/5min 锁定
	_attempt=${1:-0}
	is_uint "$_attempt" || _attempt=0
	[ "$_attempt" -gt 20 ] && _attempt=20
	_base=${AUTH_BACKOFF_MIN:-30}
	is_uint "$_base" || _base=30
	[ "$_base" -lt 1 ] && _base=1
	_max=${AUTH_BACKOFF_MAX:-300}
	is_uint "$_max" || _max=300
	[ "$_max" -lt "$_base" ] && _max=$_base
	_i=0
	while [ "$_i" -lt "$_attempt" ]; do
		_base=$(_backoff_next "$_base" "$_max")
		_i=$((_i + 1))
	done
	_p=$(rand_pct)
	printf '%s' "$((_base + _base * _p / 100))"
}

# ---------------------------------------------------------------------------
# 执行互斥（契约 §3.6-6：同一时刻只跑一个动作，冲突回 1004 busy）
# ---------------------------------------------------------------------------
# v1.8：设备型号（镜像/内核可覆盖；UCI device_model 优先）
detect_model() {
	_m=''
	[ -r /tmp/sysinfo/model ] && _m=$(head -n 1 /tmp/sysinfo/model 2>/dev/null)
	[ -n "$_m" ] || _m=$(uname -m 2>/dev/null || printf 'unknown')
	printf '%s' "$_m" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-32
}

# capabilities 归一化：只保留白名单能力，去重，snake 顺序无关（上报用空格串）
normalize_capabilities() {
	_out=''
	for _c in $1; do
		case " $KIDS_CAPABILITIES_DEFAULT " in
			*" $_c "*) : ;;
			*) continue ;;
		esac
		case " $_out " in *" $_c "*) continue ;; esac
		_out="${_out}${_out:+ }$_c"
	done
	printf '%s' "$_out"
}

# 空格能力列表 -> JSON 数组（顺序稳定）
capabilities_json() {
	printf '['
	_first=1
	for _c in ${CAPABILITIES:-$KIDS_CAPABILITIES_DEFAULT}; do
		[ "$_first" = 1 ] || printf ','
		_first=0
		printf '"%s"' "$(json_escape "$_c")"
	done
	printf ']'
}

LOCK_DIR() { printf '%s/action.lock' "$KIDS_RUN_DIR"; }

# 写锁元数据（started=epoch，pid=持有者）；长动作期间 pid 存活即不可被抢占
_lock_write_meta() {
	printf '%s\n' "$(now_epoch)" >"$1/started" 2>/dev/null || true
	printf '%s\n' "$$" >"$1/pid" 2>/dev/null || true
}

lock_acquire() {
	ensure_run_dir
	_lk=$(LOCK_DIR)
	if mkdir "$_lk" 2>/dev/null; then
		_lock_write_meta "$_lk"
		return 0
	fi
	_started=$(cat "$_lk/started" 2>/dev/null || printf '0')
	is_uint "$_started" || _started=0
	_pid=$(cat "$_lk/pid" 2>/dev/null | tr -d ' \n')
	_now=$(now_epoch)
	# 持有者 pid 仍存活 → 无论锁多老都不抢占（长动作/低端机慢 POST 场景，fail-closed busy）。
	# 注意：pid 复用/权限不足时 kill -0 可能失败，此时按"不存活"处理（需同时满足 mtime 超时）。
	if is_uint "${_pid:-}" && kill -0 "$_pid" 2>/dev/null; then
		return 1
	fi
	# 只有 mtime（started）超时 **且** pid 不存活，才判定为陈旧锁并抢占
	if [ "$_started" -gt 0 ] && [ $((_now - _started)) -le "$KIDS_LOCK_STALE" ]; then
		return 1
	fi
	log_warn 'removing stale action lock (pid gone, mtime timeout)'
	rm -rf "$_lk" 2>/dev/null || true
	mkdir "$_lk" 2>/dev/null || return 1
	_lock_write_meta "$_lk"
	return 0
}

lock_release() {
	_lk=$(LOCK_DIR)
	[ -d "$_lk" ] && rm -rf "$_lk" 2>/dev/null
	return 0
}

heartbeat_write() {
	ensure_run_dir
	printf '%s\n' "$(now_epoch)" >"$KIDS_RUN_DIR/heartbeat" 2>/dev/null || true
}

heartbeat_age() { # 秒；无心跳输出 -1
	_hb_file=$KIDS_RUN_DIR/heartbeat
	[ -f "$_hb_file" ] || {
		printf '%s' '-1'
		return 0
	}
	_hb=$(cat "$_hb_file" 2>/dev/null || printf '0')
	is_uint "$_hb" || _hb=0
	[ "$_hb" -eq 0 ] && {
		printf '%s' '-1'
		return 0
	}
	printf '%s' "$(($(now_epoch) - _hb))"
}

# ---------------------------------------------------------------------------
# UCI 配置加载（缺失/非法值 → 安全默认 + CFG_ERRORS；agent 用 config_check 决定是否连接）
# ---------------------------------------------------------------------------
CFG_ERRORS=''
CFG_WARNINGS=''

cfg_err() {
	CFG_ERRORS="${CFG_ERRORS}${CFG_ERRORS:+; }$1"
	log_err "config: $1"
}
cfg_warn() {
	CFG_WARNINGS="${CFG_WARNINGS}${CFG_WARNINGS:+; }$1"
	log_warn "config: $1"
}

uci_get() { # option default
	_key=$1
	_def=$2
	_val=$(uci -q get "kids-remote.main.$_key" 2>/dev/null) || _val=''
	if [ -n "$_val" ]; then
		printf '%s' "$_val"
	else
		printf '%s' "$_def"
	fi
}

config_load() {
	CFG_ERRORS=''
	CFG_WARNINGS=''
	ensure_run_dir
	ensure_state_dir

	CFG_ENABLED=$(uci_get enabled '1')
	LOG_TAG=$(uci_get log_tag 'kids-remote')
	[ -n "$LOG_TAG" ] || LOG_TAG='kids-remote'

	MQTT_HOST=$(uci_get mqtt_host '')
	MQTT_PORT=$(uci_get mqtt_port '8883')
	TLS_VERSION=$(uci_get tls_version 'tlsv1.2')
	CA_FILE=$(uci_get ca_file '/etc/kids-remote/client-ca.crt')
	DEVICE_ID=$(uci_get device_id '')
	MQTT_CLIENTID=$(uci_get clientid '')
	MQTT_PUB_CLIENTID=$(uci_get pub_clientid '')
	MQTT_USERNAME=$(uci_get username '')
	MQTT_SECRET=$(uci_get secret '')
	KEEPALIVE=$(uci_get keepalive '45')

	BACKOFF_MIN=$(uci_get backoff_min '1')
	BACKOFF_MAX=$(uci_get backoff_max '60')
	AUTH_BACKOFF_MIN=$(uci_get auth_backoff_min '30')
	AUTH_BACKOFF_MAX=$(uci_get auth_backoff_max '300')
	NTP_SERVER=$(uci_get ntp_server '')

	QUIZ_ENABLED=$(uci_get quiz_enabled '0')
	QUIZ_UNLOCK_MINUTES=$(uci_get quiz_unlock_minutes '15')
	MAX_UNLOCK_MINUTES=$(uci_get max_unlock_minutes '240')
	QUIZ_WHITELIST=$(uci_get quiz_whitelist '203.0.113.0/24 2001:db8::/32')
	# 本地答题页（默认关闭）与可选 captive redirect（默认关闭）
	QUIZ_PORTAL_ENABLED=$(uci_get quiz_portal_enabled '0')
	QUIZ_PORTAL_PORT=$(uci_get quiz_portal_port '8080')
	QUIZ_CAPTIVE_REDIRECT=$(uci_get quiz_captive_redirect '0')
	QUIZ_CAPTIVE_IF=$(uci_get quiz_captive_if 'br-lan')

	CMD_WHITELIST=$(uci_get cmd_whitelist "$KIDS_KNOWN_ACTIONS")
	RESULT_QOS=$(uci_get result_qos '1')

	# 本地 APP 直连 API（T39）：默认开（仅 portal uhttpd 存在时可达）；
	# 配对密钥必须显式配置（pair_key）或显式开启 Wi-Fi 密码回退（仅演示）。
	LOCAL_API_ENABLED=$(uci_get local_api_enabled '1')
	case "$LOCAL_API_ENABLED" in
		0) LOCAL_API_ENABLED=0 ;;
		*) LOCAL_API_ENABLED=1 ;;
	esac
	PAIR_KEY=$(uci_get pair_key '')
	PAIR_ALLOW_WIFI_KEY=$(uci_get pair_allow_wifi_key '0')
	case "$PAIR_ALLOW_WIFI_KEY" in
		1) PAIR_ALLOW_WIFI_KEY=1 ;;
		*) PAIR_ALLOW_WIFI_KEY=0 ;;
	esac

	# --- v1.8（T49a）：exam paper mode / CNA / walled garden / capabilities ---
	# 注意：缺项时的默认值必须是 legacy 安全值（bank/15min/portal 关），
	# 这样存量设备升级（conffiles 保留旧 config）不会被强制改变行为；
	# 新出厂镜像由随包 config 显式写入 paper/30min/portal 开（A28/D15）。
	DEVICE_MODEL=$(uci_get device_model '')
	[ -n "$DEVICE_MODEL" ] || DEVICE_MODEL=$(detect_model)
	case "$DEVICE_MODEL" in
		'' | *[!A-Za-z0-9._-]*)
			cfg_warn 'device_model invalid, fallback unknown'
			DEVICE_MODEL='unknown'
			;;
	esac
	[ "${#DEVICE_MODEL}" -le 32 ] || DEVICE_MODEL='unknown'
	CAPABILITIES=$(uci_get capabilities "$KIDS_CAPABILITIES_DEFAULT")
	CAPABILITIES=$(normalize_capabilities "$CAPABILITIES")
	EXAM_MODE=$(uci_get exam_mode 'bank')
	EXAM_QUESTION_COUNT=$(uci_get exam_question_count '10')
	EXAM_TOTAL_SCORE=$(uci_get exam_total_score '100')
	EXAM_PASS_SCORE=$(uci_get exam_pass_score '60')
	EXAM_DURATION_SEC=$(uci_get exam_duration_sec '1800')
	EXAM_UNLOCK_MINUTES=$(uci_get exam_unlock_minutes '30')
	EXAM_COOLDOWN_MINUTES=$(uci_get exam_cooldown_minutes '10')
	EXAM_MAX_ATTEMPTS_PER_DAY=$(uci_get exam_max_attempts_per_day '3')
	PORTAL_MODE=$(uci_get portal_mode 'both')
	WALLED_GARDEN_VERSION=$(uci_get walled_garden_version '0')
	EXAM_CLOUD_ENABLED=$(uci_get exam_cloud_enabled '0')
	EXAM_API_BASE=$(uci_get exam_api_base '')
	TELEMETRY_ENABLED=$(uci_get telemetry_enabled '0')
	TELEMETRY_INTERVAL=$(uci_get telemetry_interval '300')
	TELEMETRY_DOMAINS=$(uci_get telemetry_domains '0')
	TELEMETRY_HASH_DOMAINS=$(uci_get telemetry_hash_domains '1')
	EVENT_ENABLED=$(uci_get event_enabled '0')
	EVENT_NIGHT_START=$(uci_get event_night_start '22:00')
	EVENT_NIGHT_END=$(uci_get event_night_end '06:00')
	PARENT_MACS=$(uci_get parent_macs '')
	APP_CATALOG_FILE=$(uci_get app_catalog_file '/etc/kids-remote/app-catalog.json')
	KIDS_DNSMASQ_DIR=$(uci_get dnsmasq_dir '/etc/dnsmasq.d')
	OTA_ENABLED=$(uci_get ota_enabled '0')
	OTA_CHANNEL=$(uci_get ota_channel 'stable')
	OTA_CHECK_INTERVAL=$(uci_get ota_check_interval '86400')
	OTA_WINDOW_START=$(uci_get ota_window_start '03:00')
	OTA_WINDOW_END=$(uci_get ota_window_end '05:00')
	OTA_PUBKEY_FILE=$(uci_get ota_pubkey_file '/etc/kids-remote/ota.pub')
	OTA_AUTO_INSTALL=$(uci_get ota_auto_install '0')

	# --- 校验与收敛（非法输入一律 fail-safe，不执行动作、不拼命令） ---
	if ! valid_host "$MQTT_HOST"; then
		cfg_err "mqtt_host invalid or empty (need DNS/IP)"
	fi
	if ! valid_uint_range "$MQTT_PORT" 1 65535; then
		cfg_warn "mqtt_port invalid, fallback 8883"
		MQTT_PORT=8883
	fi
	case "$TLS_VERSION" in
		tlsv1.2 | tlsv1.3) : ;;
		*)
			cfg_warn "tls_version must be tlsv1.2/tlsv1.3, fallback tlsv1.2 (contract A15)"
			TLS_VERSION=tlsv1.2
			;;
	esac
	case "$CA_FILE" in
		/*) : ;;
		*)
			cfg_err 'ca_file must be an absolute path'
			CA_FILE='/etc/kids-remote/client-ca.crt'
			;;
	esac
	case "$CA_FILE" in
		*[!A-Za-z0-9._/-]*) cfg_err 'ca_file contains unsupported characters' ;;
	esac
	if ! valid_uint_range "$KEEPALIVE" 30 60; then
		cfg_warn "keepalive outside 30-60s (contract §2.1), clamped"
		is_uint "$KEEPALIVE" || KEEPALIVE=45
		[ "$KEEPALIVE" -lt 30 ] && KEEPALIVE=30
		[ "$KEEPALIVE" -gt 60 ] && KEEPALIVE=60
	fi
	if ! valid_uint_range "$BACKOFF_MIN" 1 3600; then
		cfg_warn 'backoff_min invalid, fallback 1'
		BACKOFF_MIN=1
	fi
	if ! valid_uint_range "$BACKOFF_MAX" 1 3600; then
		cfg_warn 'backoff_max invalid, fallback 60'
		BACKOFF_MAX=60
	fi
	[ "$BACKOFF_MAX" -lt "$BACKOFF_MIN" ] && BACKOFF_MAX=$BACKOFF_MIN
	if ! valid_uint_range "$AUTH_BACKOFF_MIN" 1 3600; then
		AUTH_BACKOFF_MIN=30
	fi
	if ! valid_uint_range "$AUTH_BACKOFF_MAX" 1 3600; then
		AUTH_BACKOFF_MAX=300
	fi
	[ "$AUTH_BACKOFF_MAX" -lt "$AUTH_BACKOFF_MIN" ] && AUTH_BACKOFF_MAX=$AUTH_BACKOFF_MIN

	if ! valid_device_id "$DEVICE_ID"; then
		cfg_err "device_id invalid or empty (allowed: [A-Za-z0-9._-], <=64)"
	fi
	[ -n "$MQTT_CLIENTID" ] || MQTT_CLIENTID="dev:$DEVICE_ID"
	[ -n "$MQTT_USERNAME" ] || MQTT_USERNAME="dev:$DEVICE_ID"
	case "$MQTT_CLIENTID" in
		*[!A-Za-z0-9._:-]*) cfg_err 'clientid contains unsupported characters' ;;
	esac
	case "$MQTT_CLIENTID" in
		*[+\#]*) cfg_err 'clientid must not contain wildcard characters' ;;
	esac
	# 一次性发布连接使用独立 clientid（MQTT 3.1.1 §3.1.4：同 clientid 新连接会踢掉旧会话）。
	# 默认裸 device_id（契约 §2.1 兼容旧端形式；bind-api 按 legacy 放行）。
	[ -n "$MQTT_PUB_CLIENTID" ] || MQTT_PUB_CLIENTID="$DEVICE_ID"
	case "$MQTT_PUB_CLIENTID" in
		*[!A-Za-z0-9._:-]*) cfg_err 'pub_clientid contains unsupported characters' ;;
	esac
	case "$MQTT_PUB_CLIENTID" in
		*[+\#]*) cfg_err 'pub_clientid must not contain wildcard characters' ;;
	esac
	if [ "$MQTT_PUB_CLIENTID" = "$MQTT_CLIENTID" ]; then
		# 自愈：冲突时退回裸 device_id（仍冲突则加 :pub 后缀并告警）
		if [ "$DEVICE_ID" != "$MQTT_CLIENTID" ]; then
			MQTT_PUB_CLIENTID="$DEVICE_ID"
		else
			MQTT_PUB_CLIENTID="dev:$DEVICE_ID:pub"
		fi
		cfg_warn "pub_clientid must differ from clientid (session takeover); fallback to '$MQTT_PUB_CLIENTID'"
	fi
	case "$MQTT_USERNAME" in
		*[!A-Za-z0-9._:-]*) cfg_err 'username contains unsupported characters' ;;
	esac

	case "$QUIZ_ENABLED" in
		0 | 1) : ;;
		*) cfg_warn 'quiz_enabled must be 0/1, fallback 0'; QUIZ_ENABLED=0 ;;
	esac
	if ! valid_uint_range "$MAX_UNLOCK_MINUTES" 1 1440; then
		cfg_warn 'max_unlock_minutes invalid, fallback 240'
		MAX_UNLOCK_MINUTES=240
	fi
	if ! valid_uint_range "$QUIZ_UNLOCK_MINUTES" 1 "$MAX_UNLOCK_MINUTES"; then
		cfg_warn "quiz_unlock_minutes invalid, fallback 15"
		QUIZ_UNLOCK_MINUTES=15
		[ "$QUIZ_UNLOCK_MINUTES" -gt "$MAX_UNLOCK_MINUTES" ] && QUIZ_UNLOCK_MINUTES=$MAX_UNLOCK_MINUTES
	fi
	case "$RESULT_QOS" in
		0 | 1) : ;;
		*) cfg_warn 'result_qos must be 0/1, fallback 1'; RESULT_QOS=1 ;;
	esac

	# 答题页 / captive redirect：非法值一律回落默认，不阻断主服务
	case "$QUIZ_PORTAL_ENABLED" in
		0 | 1) : ;;
		*) cfg_warn 'quiz_portal_enabled must be 0/1, fallback 0'; QUIZ_PORTAL_ENABLED=0 ;;
	esac
	if ! valid_uint_range "$QUIZ_PORTAL_PORT" 1024 65535; then
		cfg_warn 'quiz_portal_port invalid, fallback 8080'
		QUIZ_PORTAL_PORT=8080
	fi
	case "$QUIZ_CAPTIVE_REDIRECT" in
		0 | 1) : ;;
		*) cfg_warn 'quiz_captive_redirect must be 0/1, fallback 0'; QUIZ_CAPTIVE_REDIRECT=0 ;;
	esac
	case "$QUIZ_CAPTIVE_IF" in
		'' | *[!A-Za-z0-9._-]*)
			cfg_warn 'quiz_captive_if invalid, fallback br-lan'
			QUIZ_CAPTIVE_IF='br-lan'
			;;
	esac
	[ "${#QUIZ_CAPTIVE_IF}" -le 15 ] || {
		cfg_warn 'quiz_captive_if too long, fallback br-lan'
		QUIZ_CAPTIVE_IF='br-lan'
	}

	# exam/capabilities 校验（非法值回落 legacy 安全默认）
	case "$EXAM_MODE" in
		paper | bank) : ;;
		*) cfg_warn 'exam_mode must be paper|bank, fallback bank'; EXAM_MODE='bank' ;;
	esac
	valid_uint_range "$EXAM_QUESTION_COUNT" 1 20 || {
		cfg_warn 'exam_question_count invalid, fallback 10'
		EXAM_QUESTION_COUNT=10
	}
	case "$EXAM_TOTAL_SCORE" in
		100) : ;;
		*) cfg_warn 'exam_total_score must be 100, fallback 100'; EXAM_TOTAL_SCORE=100 ;;
	esac
	valid_uint_range "$EXAM_PASS_SCORE" 1 100 || {
		cfg_warn 'exam_pass_score invalid, fallback 60'
		EXAM_PASS_SCORE=60
	}
	valid_uint_range "$EXAM_DURATION_SEC" 60 7200 || {
		cfg_warn 'exam_duration_sec invalid, fallback 1800'
		EXAM_DURATION_SEC=1800
	}
	valid_uint_range "$EXAM_UNLOCK_MINUTES" 1 "$MAX_UNLOCK_MINUTES" || {
		cfg_warn 'exam_unlock_minutes invalid, fallback 30'
		EXAM_UNLOCK_MINUTES=30
		[ "$EXAM_UNLOCK_MINUTES" -gt "$MAX_UNLOCK_MINUTES" ] && EXAM_UNLOCK_MINUTES=$MAX_UNLOCK_MINUTES
	}
	valid_uint_range "$EXAM_COOLDOWN_MINUTES" 0 60 || {
		cfg_warn 'exam_cooldown_minutes invalid, fallback 10'
		EXAM_COOLDOWN_MINUTES=10
	}
	valid_uint_range "$EXAM_MAX_ATTEMPTS_PER_DAY" 1 20 || {
		cfg_warn 'exam_max_attempts_per_day invalid, fallback 3'
		EXAM_MAX_ATTEMPTS_PER_DAY=3
	}
	case "$PORTAL_MODE" in
		cna | http302 | both) : ;;
		*) cfg_warn 'portal_mode must be cna|http302|both, fallback both'; PORTAL_MODE='both' ;;
	esac
	valid_uint_range "$WALLED_GARDEN_VERSION" 0 65535 || {
		cfg_warn 'walled_garden_version invalid, fallback 0'
		WALLED_GARDEN_VERSION=0
	}
	case "$EXAM_CLOUD_ENABLED" in
		0 | 1) : ;;
		*) cfg_warn 'exam_cloud_enabled must be 0/1, fallback 0'; EXAM_CLOUD_ENABLED=0 ;;
	esac
	case "$EXAM_API_BASE" in
		'') : ;;
		http://* | https://*) : ;;
		*) cfg_warn 'exam_api_base must be absolute http(s) URL, disabled'; EXAM_API_BASE='' ;;
	esac
	[ "${#EXAM_API_BASE}" -le 200 ] || {
		cfg_warn 'exam_api_base too long, disabled'
		EXAM_API_BASE=''
	}

	case "$TELEMETRY_ENABLED" in 0|1) : ;; *) cfg_warn 'telemetry_enabled invalid, fallback 0'; TELEMETRY_ENABLED=0 ;; esac
	valid_uint_range "$TELEMETRY_INTERVAL" 30 3600 || { cfg_warn 'telemetry_interval invalid, fallback 300'; TELEMETRY_INTERVAL=300; }
	case "$TELEMETRY_DOMAINS" in 0|1) : ;; *) TELEMETRY_DOMAINS=0 ;; esac
	case "$TELEMETRY_HASH_DOMAINS" in 0|1) : ;; *) TELEMETRY_HASH_DOMAINS=1 ;; esac
	case "$EVENT_ENABLED" in 0|1) : ;; *) cfg_warn 'event_enabled invalid, fallback 0'; EVENT_ENABLED=0 ;; esac
	case "$EVENT_NIGHT_START" in [0-2][0-9]:[0-5][0-9]) : ;; *) EVENT_NIGHT_START='22:00' ;; esac
	case "$EVENT_NIGHT_END" in [0-2][0-9]:[0-5][0-9]) : ;; *) EVENT_NIGHT_END='06:00' ;; esac
	case "$OTA_ENABLED" in 0|1) : ;; *) cfg_warn 'ota_enabled invalid, fallback 0'; OTA_ENABLED=0 ;; esac
	case "$OTA_CHANNEL" in stable|beta|canary) : ;; *) OTA_CHANNEL='stable' ;; esac
	valid_uint_range "$OTA_CHECK_INTERVAL" 3600 604800 || OTA_CHECK_INTERVAL=86400
	case "$OTA_WINDOW_START" in [0-2][0-9]:[0-5][0-9]) : ;; *) OTA_WINDOW_START='03:00' ;; esac
	case "$OTA_WINDOW_END" in [0-2][0-9]:[0-5][0-9]) : ;; *) OTA_WINDOW_END='05:00' ;; esac
	case "$OTA_AUTO_INSTALL" in 0|1) : ;; *) OTA_AUTO_INSTALL=0 ;; esac
	case "$APP_CATALOG_FILE" in /*) : ;; *) APP_CATALOG_FILE='/etc/kids-remote/app-catalog.json' ;; esac

	# 白名单只保留「已知动作」，防止配置层被注入任意命令名
	_filtered=''
	for _a in $CMD_WHITELIST; do
		valid_action_syntax "$_a" || {
			cfg_warn "cmd_whitelist entry rejected: (invalid syntax)"
			continue
		}
		case " $KIDS_KNOWN_ACTIONS " in
			*" $_a "*) _filtered="${_filtered}${_filtered:+ }$_a" ;;
			*) cfg_warn "cmd_whitelist entry not a known action: $_a" ;;
		esac
	done
	CMD_WHITELIST=$_filtered

	# 主题 = kids/{device_id}/...，device_id 已严格校验；这里再挡一次通配符
	case "$DEVICE_ID" in
		*[+\#/]*) cfg_err 'device_id must not contain wildcard/slash' ;;
	esac
	return 0
}

config_check() { # 连接前置条件；失败返回 1（fail-closed，不连接、不执行）
	_ok=1
	[ -n "$MQTT_HOST" ] || _ok=0
	valid_device_id "$DEVICE_ID" || _ok=0
	[ -n "$MQTT_SECRET" ] || {
		log_err 'config: secret not provisioned (write it on-device with chmod 600; never commit)'
		_ok=0
	}
	[ -f "$CA_FILE" ] || {
		log_err "config: CA chain not found: $CA_FILE (deploy CA chain, not leaf certificate)"
		_ok=0
	}
	[ "$CFG_ERRORS" = '' ] || _ok=0
	[ "$_ok" = 1 ] && return 0
	return 1
}

# 供 result.sh/状态汇总复用
kids_topic_cmd() { printf 'kids/%s/cmd' "$DEVICE_ID"; }
kids_topic_result() { printf 'kids/%s/cmd/result' "$DEVICE_ID"; }
kids_topic_status() { printf 'kids/%s/status' "$DEVICE_ID"; }
kids_topic_telemetry() { printf 'kids/%s/telemetry' "$DEVICE_ID"; }
kids_topic_event() { printf 'kids/%s/event' "$DEVICE_ID"; }
