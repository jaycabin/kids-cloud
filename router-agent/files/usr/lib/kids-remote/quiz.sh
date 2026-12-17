#!/bin/sh
# =============================================================================
# kids-remote · quiz.sh — 本地答题页（uhttpd CGI）公共逻辑（POSIX sh）
#
# 设计要点：
#   * 题目来自服务端题库 JSON（默认 /etc/kids-remote/questions.json，0600），
#     **answer 字段只在服务端判题时读取，绝不出现在 GET 响应/HTML/JS 中**；
#   * GET 出题：随机抽题 + 签发 HMAC-SHA256 会话令牌（quiz.key 600，postinst 随机生成），
#     令牌绑定本题轮题目 id（防换题/伪造），默认 300s 过期；
#   * POST 判题：严格 JSON 白名单解析（不 eval、不拼接 shell），校验令牌签名/过期/一次性
#     nonce、答案题号与顺序，答对 >= quiz_questions_required 后**调用受控动作脚本**
#     actions.d/quiz.unlock.sh --minutes N（复用状态机 / 原子 nft 替换 / 失败回滚），
#     不直接写 state.json（理由见 README §15）；
#   * 每 IP 失败限速（/run/kids-remote/quiz_rate，600），请求体 <= 1KB，错误只回 code
#     不泄露内部路径/题号/答案。
#
# 只被 files/usr/share/kids-remote/cgi-bin/quiz source；也可在测试中 source。
# 依赖：openssl（+openssl-util，HMAC）、jsonfilter、uhttpd（CGI 宿主）。
# =============================================================================
[ "${KIDS_QUIZ_LOADED:-0}" = 1 ] && return 0 2>/dev/null || true

if [ -z "${KIDS_LIB_DIR:-}" ]; then
	KIDS_LIB_DIR=/usr/lib/kids-remote
fi
export KIDS_LIB_DIR
# 复用 lib.sh 的基础原语（now_epoch/is_uint/valid_uint_range/json_escape）
if [ "${KIDS_LIB_LOADED:-0}" != 1 ]; then
	. "$KIDS_LIB_DIR/lib.sh"
fi
[ "${KIDS_STATE_LOADED:-0}" = 1 ] || . "$KIDS_LIB_DIR/state.sh"
KIDS_QUIZ_LOADED=1

# --- 默认值与上限（可在 UCI 覆盖；全部经范围校验） -----------------------------
QUIZ_MAX_BODY=1024
QUIZ_MAX_BANK_BYTES=65536
QUIZ_TOKEN_MIN_TTL=30
QUIZ_TOKEN_MAX_TTL=900
QUIZ_MAX_QUESTIONS_PER_ROUND=20
QUIZ_MAX_RATE_FAILS=100
QUIZ_MAX_RATE_WINDOW=3600

QUIZ_PORTAL_ENABLED=0
QUIZ_PORTAL_PORT=8080
QUIZ_BANK_FILE=/etc/kids-remote/questions.json
QUIZ_BANK_MODE='global'
QUIZ_KEY_FILE=/etc/kids-remote/quiz.key
# P1-1（docs/104）：默认题库随包公开，必须替换并显式确认后才允许答题放行。
QUIZ_BANK_CUSTOMIZED=0
QUIZ_ALLOW_DEFAULT_BANK=0
QUIZ_DEFAULT_BANK_FILE=/usr/share/kids-remote/questions.default.json
QUIZ_UNLOCK_MINUTES=15
QUIZ_MAX_UNLOCK_MINUTES=240
QUIZ_REWARD_MODE='block'
QUIZ_DYNAMIC_MODE='all'
QUIZ_DIFF_ESCALATION='1'
QUIZ_DIFF_MAX_BOOST=4
QUIZ_PER_ROUND=5
# 默认 5：8 题题库随机抽 5 题、需全对才放行（降低猜中率，可 UCI 配置）
QUIZ_REQUIRED=5
QUIZ_TOKEN_TTL=300
QUIZ_RATE_MAX_FAILS=10
QUIZ_RATE_WINDOW=300
# 失败限速加固（T23）：GET 软限速 / 全局失败桶 / 连续失败锁定
QUIZ_GET_MAX_REQUESTS=60
QUIZ_GET_WINDOW=60
QUIZ_GLOBAL_MAX_FAILS=30
QUIZ_GLOBAL_WINDOW=600
QUIZ_LOCK_FAILS=10
QUIZ_LOCK_WINDOW=600
QUIZ_LOCK_MINUTES=30
QUIZ_MAX_GET_REQUESTS=1000
QUIZ_MAX_GET_WINDOW=3600
QUIZ_MAX_GLOBAL_FAILS=1000
QUIZ_MAX_GLOBAL_WINDOW=3600
QUIZ_MAX_LOCK_FAILS=100
QUIZ_MAX_LOCK_WINDOW=3600
QUIZ_MAX_LOCK_MINUTES=1440
QUIZ_RUN_DIR=${KIDS_RUN_DIR:-/run/kids-remote}
QUIZ_ACTION_DIR=${KIDS_ACTION_DIR:-/usr/lib/kids-remote/actions.d}
QUIZ_KEY_HEX=''
QUIZ_HTTP_STATUS=''
QUIZ_HTTP_EXTRA=''
QUIZ_BUCKET='unknown'
QUIZ_LOCK_REMAIN=0

# ---------------------------------------------------------------------------
# CGI 响应（JSON；错误只回 code，不泄露内部路径）
# ---------------------------------------------------------------------------
quiz_status_text() { # code -> "code Reason"
	case "$1" in
		200) printf '200 OK' ;;
		400) printf '400 Bad Request' ;;
		401) printf '401 Unauthorized' ;;
		403) printf '403 Forbidden' ;;
		405) printf '405 Method Not Allowed' ;;
		409) printf '409 Conflict' ;;
		413) printf '413 Payload Too Large' ;;
		415) printf '415 Unsupported Media Type' ;;
		429) printf '429 Too Many Requests' ;;
		500) printf '500 Internal Server Error' ;;
		503) printf '503 Service Unavailable' ;;
		*) printf '500 Internal Server Error' ;;
	esac
}

quiz_emit_headers() { # status [extra-header...]
	_status=$1
	shift
	printf 'Status: %s\r\n' "$(quiz_status_text "$_status")"
	printf 'Content-Type: application/json; charset=utf-8\r\n'
	printf 'Cache-Control: no-store\r\n'
	printf 'X-Content-Type-Options: nosniff\r\n'
	printf 'Referrer-Policy: no-referrer\r\n'
	printf "Content-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\n"
	for _h in "$@"; do
		printf '%s\r\n' "$_h"
	done
	printf '\r\n'
}

quiz_reply() { # status json-body [extra-header...]
	_status=$1
	_body=$2
	shift 2
	quiz_emit_headers "$_status" "$@"
	printf '%s\n' "$_body"
	exit 0
}

quiz_reply_error() { # status code [extra-header...]
	_status=$1
	_code=$2
	shift 2
	quiz_reply "$_status" "{\"ok\":false,\"code\":\"$(_quiz_code_text "$_code")\"}" "$@"
}

# 错误 code 只允许固定白名单（防止把用户输入反射到响应）
_quiz_code_text() {
	case "${1:-}" in
		portal_disabled | invalid_method | invalid_request | invalid_content_type | body_too_large | \
			bad_chars | invalid_token | token_expired | token_reused | not_passed | rate_limited | \
			global_rate_limited | locked_out | nonce_unavailable | random_unavailable | \
			bank_unavailable | bank_invalid | bank_too_small | bank_not_customized | \
			crypto_unavailable | config_invalid | unlock_denied | unlock_failed | lock_unavailable)
			printf '%s' "$1"
			;;
		*) printf 'invalid_request' ;;
	esac
}

# ---------------------------------------------------------------------------
# UCI / 配置
# ---------------------------------------------------------------------------
quiz_uci_get() { # option default
	_key=$1
	_def=$2
	_val=$(uci -q get "kids-remote.main.$_key" 2>/dev/null) || _val=''
	if [ -n "$_val" ]; then printf '%s' "$_val"; else printf '%s' "$_def"; fi
}

# 客户端 MAC：portal 看到的是 REMOTE_ADDR，反查 ARP/邻居表；取不到返回空。
quiz_client_mac() {
	[ -n "${QUIZ_IP:-}" ] || return 1
	case "$QUIZ_IP" in
		unknown | '') return 1 ;;
	esac
	_mac=$(awk -v ip="$QUIZ_IP" '$1==ip && $4!="00:00:00:00:00:00" {print $4; exit}' /proc/net/arp 2>/dev/null)
	[ -n "$_mac" ] || _mac=$(ip neigh show "$QUIZ_IP" 2>/dev/null | awk '/lladdr/ {print $5; exit}')
	valid_mac "$_mac" || return 1
	printf '%s' "$_mac" | tr 'A-F' 'a-f'
}

# 年级解析：grades.map 的 `<mac> <grade>` 优先，其次 `default <grade>`，最后 UCI 默认。
quiz_resolve_grade() { # mac(可空)
	_g=''
	if [ -f "$QUIZ_GRADES_MAP" ] && [ -r "$QUIZ_GRADES_MAP" ]; then
		if [ -n "${1:-}" ]; then
			_g=$(awk -v mac="$1" '$1==mac {print $2; exit}' "$QUIZ_GRADES_MAP" 2>/dev/null)
		fi
		[ -n "$_g" ] || _g=$(awk '$1=="default" && NF>=2 {print $2; exit}' "$QUIZ_GRADES_MAP" 2>/dev/null)
	fi
	[ -n "$_g" ] || _g="$QUIZ_GRADE_DEFAULT"
	valid_grade "$_g" || _g="$QUIZ_GRADE_DEFAULT"
	valid_grade "$_g" || _g='g5'
	printf '%s' "$_g"
}

quiz_config() {
	QUIZ_PORTAL_ENABLED=$(quiz_uci_get quiz_portal_enabled '0')
	case "$QUIZ_PORTAL_ENABLED" in
		1) : ;;
		*) return 1 ;; # 默认关闭：CGI 自身也 fail-closed（不仅是 init.d 不启动 uhttpd）
	esac

	QUIZ_PORTAL_PORT=$(quiz_uci_get quiz_portal_port '8080')
	valid_uint_range "$QUIZ_PORTAL_PORT" 1024 65535 || QUIZ_PORTAL_PORT=8080

	QUIZ_BANK_FILE=$(quiz_uci_get quiz_portal_questions_file '/etc/kids-remote/questions.json')
	QUIZ_KEY_FILE=$(quiz_uci_get quiz_key_file '/etc/kids-remote/quiz.key')
	case "$QUIZ_BANK_FILE" in /*) : ;; *) return 2 ;; esac
	case "$QUIZ_KEY_FILE" in /*) : ;; *) return 2 ;; esac
	QUIZ_BANK_CUSTOMIZED=$(quiz_uci_get quiz_bank_customized '0')
	case "$QUIZ_BANK_CUSTOMIZED" in
		1) : ;;
		*) QUIZ_BANK_CUSTOMIZED=0 ;;
	esac
	QUIZ_ALLOW_DEFAULT_BANK=$(quiz_uci_get quiz_allow_default_bank '0')
	case "$QUIZ_ALLOW_DEFAULT_BANK" in
		1) : ;;
		*) QUIZ_ALLOW_DEFAULT_BANK=0 ;;
	esac
	QUIZ_DEFAULT_BANK_FILE=$(quiz_uci_get quiz_default_questions_file '/usr/share/kids-remote/questions.default.json')
	case "$QUIZ_DEFAULT_BANK_FILE" in /*) : ;; *) return 2 ;; esac

	QUIZ_GRADE_DEFAULT=$(quiz_uci_get quiz_default_grade 'g5')
	valid_grade "$QUIZ_GRADE_DEFAULT" || QUIZ_GRADE_DEFAULT='g5'
	QUIZ_GRADES_MAP=$(quiz_uci_get quiz_grades_map '/etc/kids-remote/grades.map')
	case "$QUIZ_GRADES_MAP" in /*) : ;; *) QUIZ_GRADES_MAP='/etc/kids-remote/grades.map' ;; esac
	QUIZ_BANKS_DIR=$(quiz_uci_get quiz_banks_dir '/etc/kids-remote/banks')
	case "$QUIZ_BANKS_DIR" in /*) : ;; *) QUIZ_BANKS_DIR='/etc/kids-remote/banks' ;; esac

	QUIZ_MAX_UNLOCK_MINUTES=$(quiz_uci_get max_unlock_minutes '240')
	valid_uint_range "$QUIZ_MAX_UNLOCK_MINUTES" 1 1440 || QUIZ_MAX_UNLOCK_MINUTES=240
	QUIZ_UNLOCK_MINUTES=$(quiz_uci_get quiz_unlock_minutes '15')
	# F09：回退默认值必须 <= max_unlock_minutes；否则 portal 发出的 minutes 会被动作拒绝（永久无法解锁）
	if ! valid_uint_range "$QUIZ_UNLOCK_MINUTES" 1 "$QUIZ_MAX_UNLOCK_MINUTES"; then
		if [ "$QUIZ_MAX_UNLOCK_MINUTES" -lt 15 ]; then
			QUIZ_UNLOCK_MINUTES=$QUIZ_MAX_UNLOCK_MINUTES
		else
			QUIZ_UNLOCK_MINUTES=15
		fi
	fi

	QUIZ_REWARD_MODE=$(quiz_uci_get quiz_reward_mode 'block')
	case "$QUIZ_REWARD_MODE" in block | halve) : ;; *) QUIZ_REWARD_MODE='block' ;; esac
	QUIZ_DYNAMIC_MODE=$(quiz_uci_get quiz_dynamic_mode 'all')
	case "$QUIZ_DYNAMIC_MODE" in all | off) : ;; *) QUIZ_DYNAMIC_MODE='all' ;; esac
	QUIZ_DIFF_ESCALATION=$(quiz_uci_get difficulty_escalation '1')
	case "$QUIZ_DIFF_ESCALATION" in 1 | 0) : ;; *) QUIZ_DIFF_ESCALATION='1' ;; esac
	QUIZ_DIFF_MAX_BOOST=$(quiz_uci_get difficulty_max_boost '4')
	valid_uint_range "$QUIZ_DIFF_MAX_BOOST" 0 6 || QUIZ_DIFF_MAX_BOOST=4

	QUIZ_PER_ROUND=$(quiz_uci_get quiz_questions_per_round '5')
	valid_uint_range "$QUIZ_PER_ROUND" 1 "$QUIZ_MAX_QUESTIONS_PER_ROUND" || QUIZ_PER_ROUND=5
	QUIZ_REQUIRED=$(quiz_uci_get quiz_questions_required '5')
	valid_uint_range "$QUIZ_REQUIRED" 1 "$QUIZ_PER_ROUND" || QUIZ_REQUIRED=$QUIZ_PER_ROUND

	QUIZ_TOKEN_TTL=$(quiz_uci_get quiz_token_ttl '300')
	valid_uint_range "$QUIZ_TOKEN_TTL" "$QUIZ_TOKEN_MIN_TTL" "$QUIZ_TOKEN_MAX_TTL" || QUIZ_TOKEN_TTL=300

	QUIZ_RATE_MAX_FAILS=$(quiz_uci_get quiz_rate_max_fails '10')
	valid_uint_range "$QUIZ_RATE_MAX_FAILS" 1 "$QUIZ_MAX_RATE_FAILS" || QUIZ_RATE_MAX_FAILS=10
	QUIZ_RATE_WINDOW=$(quiz_uci_get quiz_rate_window '300')
	valid_uint_range "$QUIZ_RATE_WINDOW" 30 "$QUIZ_MAX_RATE_WINDOW" || QUIZ_RATE_WINDOW=300

	QUIZ_GET_MAX_REQUESTS=$(quiz_uci_get quiz_get_max_requests '60')
	valid_uint_range "$QUIZ_GET_MAX_REQUESTS" 1 "$QUIZ_MAX_GET_REQUESTS" || QUIZ_GET_MAX_REQUESTS=60
	QUIZ_GET_WINDOW=$(quiz_uci_get quiz_get_window '60')
	valid_uint_range "$QUIZ_GET_WINDOW" 10 "$QUIZ_MAX_GET_WINDOW" || QUIZ_GET_WINDOW=60
	QUIZ_GLOBAL_MAX_FAILS=$(quiz_uci_get quiz_global_max_fails '30')
	valid_uint_range "$QUIZ_GLOBAL_MAX_FAILS" 1 "$QUIZ_MAX_GLOBAL_FAILS" || QUIZ_GLOBAL_MAX_FAILS=30
	QUIZ_GLOBAL_WINDOW=$(quiz_uci_get quiz_global_window '600')
	valid_uint_range "$QUIZ_GLOBAL_WINDOW" 60 "$QUIZ_MAX_GLOBAL_WINDOW" || QUIZ_GLOBAL_WINDOW=600
	QUIZ_LOCK_FAILS=$(quiz_uci_get quiz_lock_fails '10')
	valid_uint_range "$QUIZ_LOCK_FAILS" 1 "$QUIZ_MAX_LOCK_FAILS" || QUIZ_LOCK_FAILS=10
	QUIZ_LOCK_WINDOW=$(quiz_uci_get quiz_lock_window '600')
	valid_uint_range "$QUIZ_LOCK_WINDOW" 60 "$QUIZ_MAX_LOCK_WINDOW" || QUIZ_LOCK_WINDOW=600
	QUIZ_LOCK_MINUTES=$(quiz_uci_get quiz_lock_minutes '30')
	valid_uint_range "$QUIZ_LOCK_MINUTES" 1 "$QUIZ_MAX_LOCK_MINUTES" || QUIZ_LOCK_MINUTES=30

	QUIZ_RUN_DIR=${KIDS_RUN_DIR:-/run/kids-remote}
	QUIZ_ACTION_DIR=${KIDS_ACTION_DIR:-/usr/lib/kids-remote/actions.d}
	QUIZ_IP=${REMOTE_ADDR:-unknown}
	# 只接受 IP 字符集；其余归一为 unknown（不把任意字符串塞进文件名/日志）
	case "$QUIZ_IP" in
		'' | *[!0-9A-Fa-f:.]*) QUIZ_IP='unknown' ;;
	esac
	[ "${#QUIZ_IP}" -le 45 ] || QUIZ_IP='unknown'
	quiz_ip_bucket

	# 年级题库：云端 quiz.grade.set 写 grades.map，按 MAC 绑定；无绑定用默认年级。
	# 对应年级库存在则用它，否则回退全局题库（quiz_portal_questions_file）。
	QUIZ_CLIENT_MAC=$(quiz_client_mac 2>/dev/null || true)
	QUIZ_GRADE=$(quiz_resolve_grade "$QUIZ_CLIENT_MAC")
	if [ -f "$QUIZ_BANKS_DIR/questions.$QUIZ_GRADE.json" ]; then
		QUIZ_BANK_FILE="$QUIZ_BANKS_DIR/questions.$QUIZ_GRADE.json"
		QUIZ_BANK_MODE='grade'
	fi
	return 0
}

# ---------------------------------------------------------------------------
# 运行目录 / 失败限速（/run 下 600；IPv4 按地址、IPv6 按 /64 聚合）
# ---------------------------------------------------------------------------
quiz_ensure_run_dirs() {
	[ -d "$QUIZ_RUN_DIR" ] || mkdir -p "$QUIZ_RUN_DIR" 2>/dev/null || return 1
	chmod 700 "$QUIZ_RUN_DIR" 2>/dev/null || true
	for _d in quiz_rate quiz_get quiz_global quiz_lock quiz_lockfail quiz_used locks; do
		[ -d "$QUIZ_RUN_DIR/$_d" ] || mkdir -p "$QUIZ_RUN_DIR/$_d" 2>/dev/null || return 1
		chmod 700 "$QUIZ_RUN_DIR/$_d" 2>/dev/null || true
	done
	return 0
}

# 并发串行化（P1-2）：GET 软限速 / POST 失败计数的「检查窗口 + 记录」必须在同一临界区，
# 否则 uhttpd 32 并发下多个请求会同时读到旧计数，导致限速/锁定被绕过。
# 用原子 mkdir 锁（/run 下 700），带陈旧锁清理与超时；持有者退出时由 trap 释放。
# 陈旧判定（T33）：mtime（started）超时 **且** 持有者 pid 已不存在（kill -0 失败）才抢占；
# pid 存活则无论多久都等待（低端机长 POST 不会被并发抢锁），超时 fail-closed。
QUIZ_LOCK_HELD=0
QUIZ_RATE_LOCK_STALE=${QUIZ_RATE_LOCK_STALE:-10}
QUIZ_RATE_LOCK_TRIES=${QUIZ_RATE_LOCK_TRIES:-300}
quiz_lock_acquire() {
	quiz_ensure_run_dirs || return 1
	_ld="$QUIZ_RUN_DIR/locks"
	mkdir -p "$_ld" 2>/dev/null || return 1
	chmod 700 "$_ld" 2>/dev/null || true
	_lk="$_ld/rate.lock"
	_tries=0
	while ! mkdir "$_lk" 2>/dev/null; do
		_tries=$((_tries + 1))
		_started=$(sed -n '1p' "$_lk/started" 2>/dev/null | tr -d ' \n')
		_pid=$(sed -n '1p' "$_lk/pid" 2>/dev/null | tr -d ' \n')
		_now=$(now_epoch)
		_stale=0
		if is_uint "${_started:-}" && [ "$_started" -gt 0 ] &&
			[ $((_now - _started)) -gt "$QUIZ_RATE_LOCK_STALE" ]; then
			_stale=1
		fi
		# pid 存活 → 绝不抢占（长 POST 场景）；仅 mtime 超时 + pid 不存活才清理
		if [ "$_stale" = 1 ] && ! { is_uint "${_pid:-}" && kill -0 "$_pid" 2>/dev/null; }; then
			log_warn 'removing stale rate lock (pid gone, mtime timeout)'
			rm -rf "$_lk" 2>/dev/null || true
			continue
		fi
		[ "$_tries" -ge "$QUIZ_RATE_LOCK_TRIES" ] && return 1
		# 用真实 sleep（测试 PATH 中的 mock sleep 会立即返回，锁等待会失效）
		command -p sleep 0.05 2>/dev/null || command -p sleep 1 2>/dev/null || sleep 1
	done
	printf '%s\n' "$(now_epoch)" >"$_lk/started" 2>/dev/null || true
	printf '%s\n' "$$" >"$_lk/pid" 2>/dev/null || true
	QUIZ_LOCK_HELD=1
	return 0
}

quiz_lock_release() {
	[ "$QUIZ_LOCK_HELD" = 1 ] || return 0
	rm -rf "$QUIZ_RUN_DIR/locks/rate.lock" 2>/dev/null || true
	QUIZ_LOCK_HELD=0
	return 0
}

# IPv6 展开为 8 组并取前 4 组（/64）；输出 "h1:h2:h3:h4"，失败 rc1
quiz_ipv6_prefix64() {
	printf '%s' "$1" | awk -F: '
		{
			ip = $0
			if (ip == "") exit 1
			gsub(/^\[/, "", ip)
			gsub(/\]$/, "", ip)
			if (index(ip, "::")) {
				n = split(ip, p, "::")
				if (n != 2) exit 1
				lc = (p[1] == "" ? 0 : split(p[1], la, ":"))
				rc = (p[2] == "" ? 0 : split(p[2], ra, ":"))
				if (lc + rc > 8) exit 1
				cnt = 1
				for (i = 1; i <= lc; i++) g[cnt++] = la[i]
				for (i = 0; i < 8 - lc - rc; i++) g[cnt++] = "0"
				for (i = 1; i <= rc; i++) g[cnt++] = ra[i]
			} else {
				if (split(ip, g, ":") != 8) exit 1
			}
			out = ""
			for (i = 1; i <= 4; i++) {
				h = tolower(g[i])
				sub(/^0+/, "", h)
				if (h == "") h = "0"
				if (h !~ /^[0-9a-f][0-9a-f]?[0-9a-f]?[0-9a-f]?$/) exit 1
				out = out (i > 1 ? ":" : "") h
			}
			print out
		}
	'
}

# 限速桶：IPv4 → 完整地址；IPv6 → /64 前缀聚合（换后 64 位无法清零计数）；
# 非法/缺失 → unknown（共享桶，宁严勿松）。
quiz_ip_bucket() {
	_ip=${QUIZ_IP:-unknown}
	QUIZ_BUCKET='unknown'
	case "$_ip" in
		'' | unknown) return 0 ;;
	esac
	case "$_ip" in
		*%*) _ip=${_ip%%%*} ;;
	esac
	# IPv4-mapped / 带点分四段的 IPv6：按末尾 IPv4 聚合（避免 IPv6 桶过大）
	case "$_ip" in
		*.*)
			_v4=${_ip##*:}
			case "$_v4" in
				'' | *[!0-9.]*) : ;;
				*) QUIZ_BUCKET="v4:$_v4"; return 0 ;;
			esac
			;;
	esac
	case "$_ip" in
		*:*)
			_p=$(quiz_ipv6_prefix64 "$_ip") || {
				QUIZ_BUCKET='unknown'
				return 0
			}
			QUIZ_BUCKET="v6:$_p"
			;;
		*)
			QUIZ_BUCKET="v4:$_ip"
			;;
	esac
	return 0
}

quiz_bucket_hash() {
	if command -v sha256sum >/dev/null 2>&1; then
		printf '%s' "$QUIZ_BUCKET" | sha256sum 2>/dev/null | cut -c1-24
	elif command -v md5sum >/dev/null 2>&1; then
		printf '%s' "$QUIZ_BUCKET" | md5sum 2>/dev/null | cut -c1-24
	else
		printf '%s' "$QUIZ_BUCKET" | tr -c 'A-Za-z0-9' '_'
	fi
}

# --- 通用时间窗口计数（文件每行一个 epoch；600） --------------------------
_quiz_prune_file() { # file window
	_f=$1
	_win=$2
	[ -f "$_f" ] || return 0
	_now=$(now_epoch)
	awk -v now="$_now" -v win="$_win" '$1 ~ /^[0-9]+$/ && (now - $1) <= win' "$_f" >"$_f.tmp.$$" 2>/dev/null || {
		rm -f "$_f.tmp.$$" 2>/dev/null
		return 0
	}
	mv -f "$_f.tmp.$$" "$_f" 2>/dev/null || rm -f "$_f.tmp.$$" 2>/dev/null
	chmod 600 "$_f" 2>/dev/null || true
}

_quiz_count_file() {
	_n=0
	[ -f "$1" ] && _n=$(wc -l <"$1" 2>/dev/null | tr -d ' ')
	if is_uint "${_n:-0}"; then printf '%s' "$_n"; else printf '0'; fi
}

_quiz_append_ts() { # file [window]
	_f=$1
	mkdir -p "$(dirname "$_f")" 2>/dev/null || true
	printf '%s\n' "$(now_epoch)" >>"$_f" 2>/dev/null || true
	chmod 600 "$_f" 2>/dev/null || true
	[ -n "${2:-}" ] && _quiz_prune_file "$_f" "$2"
	return 0
}

# --- 每 IP 失败限速（窗口内失败达到阈值 → 429） ---------------------------
quiz_rate_allow() {
	quiz_ensure_run_dirs || return 0
	_f="$QUIZ_RUN_DIR/quiz_rate/$(quiz_bucket_hash)"
	_quiz_prune_file "$_f" "$QUIZ_RATE_WINDOW"
	[ "$(_quiz_count_file "$_f")" -lt "$QUIZ_RATE_MAX_FAILS" ]
}

# --- GET 出题软限速（防刷题池探测） --------------------------------------
quiz_get_rate_allow() {
	quiz_ensure_run_dirs || return 0
	_f="$QUIZ_RUN_DIR/quiz_get/$(quiz_bucket_hash)"
	_quiz_prune_file "$_f" "$QUIZ_GET_WINDOW"
	[ "$(_quiz_count_file "$_f")" -lt "$QUIZ_GET_MAX_REQUESTS" ]
}

quiz_get_rate_record() {
	_quiz_append_ts "$QUIZ_RUN_DIR/quiz_get/$(quiz_bucket_hash)"
}

# --- 全局失败桶（防换 IP 分布式刷题） ------------------------------------
quiz_global_fail_count() {
	_f="$QUIZ_RUN_DIR/quiz_global/fails"
	_quiz_prune_file "$_f" "$QUIZ_GLOBAL_WINDOW"
	_quiz_count_file "$_f"
}

quiz_global_allow() {
	quiz_ensure_run_dirs || return 0
	[ "$(quiz_global_fail_count)" -lt "$QUIZ_GLOBAL_MAX_FAILS" ]
}

# --- 连续失败锁定（窗口内失败达到阈值 → 锁 N 分钟；期间 GET/POST 均拒绝） --
quiz_lock_remaining() { # rc0=locked（QUIZ_LOCK_REMAIN 秒），rc1=未锁
	_f="$QUIZ_RUN_DIR/quiz_lock/$(quiz_bucket_hash)"
	[ -s "$_f" ] || return 1
	_until=$(sed -n '1p' "$_f" 2>/dev/null | tr -d ' \n')
	is_uint "$_until" || {
		rm -f "$_f" 2>/dev/null
		return 1
	}
	_now=$(now_epoch)
	if [ "$_until" -gt "$_now" ]; then
		QUIZ_LOCK_REMAIN=$((_until - _now))
		return 0
	fi
	rm -f "$_f" 2>/dev/null
	return 1
}

# 记一次失败（每 IP 桶 + 连续失败窗口 + 全局桶）；返回 1 表示刚触发锁定
quiz_record_failure() {
	quiz_ensure_run_dirs || return 0
	_now=$(now_epoch)
	_h=$(quiz_bucket_hash)
	_quiz_append_ts "$QUIZ_RUN_DIR/quiz_rate/$_h"
	_lf="$QUIZ_RUN_DIR/quiz_lockfail/$_h"
	_quiz_append_ts "$_lf"
	_quiz_prune_file "$_lf" "$QUIZ_LOCK_WINDOW"
	_quiz_append_ts "$QUIZ_RUN_DIR/quiz_global/fails"
	_quiz_prune_file "$QUIZ_RUN_DIR/quiz_global/fails" "$QUIZ_GLOBAL_WINDOW"
	if [ "$(_quiz_count_file "$_lf")" -ge "$QUIZ_LOCK_FAILS" ]; then
		_until=$((_now + QUIZ_LOCK_MINUTES * 60))
		printf '%s\n' "$_until" >"$QUIZ_RUN_DIR/quiz_lock/$_h" 2>/dev/null || true
		chmod 600 "$QUIZ_RUN_DIR/quiz_lock/$_h" 2>/dev/null || true
		# 保留 lockfail 计数（不删除）：并发测试可断言计数恰为阈值；过期后由 prune 清理
		QUIZ_LOCK_REMAIN=$((_until - _now))
		logger -t kids-remote "quiz portal: too many failures; locked ${QUIZ_LOCK_MINUTES}m" 2>/dev/null || true
		return 1
	fi
	return 0
}

# 失败响应：未达锁阈值返回原错误码；刚触发锁定则改回 429 locked_out + Retry-After
quiz_fail() { # status code
	_status=$1
	_code=$2
	shift 2
	if quiz_record_failure; then
		quiz_reply_error "$_status" "$_code" "$@"
	fi
	quiz_reply_error 429 locked_out "Retry-After: $QUIZ_LOCK_REMAIN"
}

# 通过后清理该桶的每 IP/连续失败计数（全局桶不清，跨 IP 生效）
quiz_success_reset() {
	_h=$(quiz_bucket_hash)
	rm -f "$QUIZ_RUN_DIR/quiz_rate/$_h" "$QUIZ_RUN_DIR/quiz_lockfail/$_h" 2>/dev/null || true
}


# ---------------------------------------------------------------------------
# 题库（答案只在服务端；GET 路径绝不读取 answer 字段）
# ---------------------------------------------------------------------------
quiz_bank_load() {
	QUIZ_BANK_ERR='bank_unavailable'
	[ -f "$QUIZ_BANK_FILE" ] && [ -r "$QUIZ_BANK_FILE" ] || return 1
	QUIZ_BANK_ERR='bank_invalid'
	_size=$(wc -c <"$QUIZ_BANK_FILE" 2>/dev/null | tr -d ' ')
	is_uint "$_size" || return 1
	[ "$_size" -gt 0 ] && [ "$_size" -le "$QUIZ_MAX_BANK_BYTES" ] || return 1
	# P2-1：用 -i 从文件读取（不要把题库内容放到 jsonfilter argv，答案不落 /proc cmdline）
	_ver=$(jsonfilter -i "$QUIZ_BANK_FILE" -e '@.version' 2>/dev/null)
	[ "$_ver" = "1" ] || return 1
	QUIZ_IDS=$(jsonfilter -i "$QUIZ_BANK_FILE" -e '@.questions[*].id' 2>/dev/null) || return 1
	[ -n "$QUIZ_IDS" ] || return 1
	_total=0
	for _id in $QUIZ_IDS; do
		_quiz_valid_id "$_id" || return 1
		_total=$((_total + 1))
	done
	[ "$_total" -le 200 ] || return 1
	_unique=$(printf '%s\n' "$QUIZ_IDS" | sort -u | wc -l | tr -d ' ')
	[ "$_unique" = "$_total" ] || return 1
	QUIZ_TOTAL=$_total
	QUIZ_BANK_ERR=''
	return 0
}

_quiz_valid_id() {
	case "${1:-}" in
		'' | *[!a-z0-9]*) return 1 ;;
	esac
	[ "${#1}" -ge 1 ] && [ "${#1}" -le 16 ]
}

quiz_bank_count() { # prints total or empty
	quiz_bank_load || return 1
	printf '%s' "$QUIZ_TOTAL"
}

quiz_bank_field() { # index field（-i 读文件：题库内容/答案不进 argv）
	jsonfilter -i "$QUIZ_BANK_FILE" -e "@.questions[$1].$2" 2>/dev/null
}

# 两文件是否字节相同：rc0 相同 / rc1 不同 / rc2 无法判定（工具缺失）
quiz_files_equal() {
	if command -v sha256sum >/dev/null 2>&1; then
		_a=$(sha256sum "$1" 2>/dev/null | cut -c1-64)
		_b=$(sha256sum "$2" 2>/dev/null | cut -c1-64)
		[ -n "$_a" ] && [ -n "$_b" ] || return 2
		[ "$_a" = "$_b" ] && return 0
		return 1
	fi
	if command -v cmp >/dev/null 2>&1; then
		cmp -s "$1" "$2" && return 0
		return 1
	fi
	return 2
}

# P1-1 默认题库门禁：
#   * quiz_allow_default_bank=1 → 仅演示环境放行（无论题库）；
#   * 否则必须 quiz_bank_customized=1 且 题库与随包默认不同；任一不满足 → bank_not_customized。
#   题库缺失/无法比对 → 可读错误（bank_unavailable），绝不放行。
quiz_bank_gate() {
	QUIZ_BANK_ERR='bank_not_customized'
	if [ "$QUIZ_ALLOW_DEFAULT_BANK" = 1 ]; then
		logger -t kids-remote 'quiz portal: WARNING quiz_allow_default_bank=1 (demo only; replace bank for production)' 2>/dev/null || true
		return 0
	fi
	[ -f "$QUIZ_BANK_FILE" ] && [ -r "$QUIZ_BANK_FILE" ] || {
		QUIZ_BANK_ERR='bank_unavailable'
		return 1
	}
	[ "$QUIZ_BANK_CUSTOMIZED" = 1 ] || return 1
	# 分级库：构建时已通过 validate_bank.py 并随镜像发布，不与随包默认题库做字节比对；
	# 但若参考副本存在且内容仍等于默认题库（例如误把默认库拷进 banks/），仍拒绝。
	if [ "$QUIZ_BANK_MODE" = 'grade' ]; then
		if [ -f "$QUIZ_DEFAULT_BANK_FILE" ] && [ -r "$QUIZ_DEFAULT_BANK_FILE" ]; then
			quiz_files_equal "$QUIZ_BANK_FILE" "$QUIZ_DEFAULT_BANK_FILE"
			_rc=$?
			case "$_rc" in
				0)
					QUIZ_BANK_ERR='bank_not_customized'
					return 1
					;;
				1) : ;;
				*)
					# F10：比对工具缺失/执行失败（rc=2 等）必须 fail-closed，不能当作“不同题库”放行
					QUIZ_BANK_ERR='bank_unavailable'
					return 1
					;;
			esac
		fi
		return 0
	fi
	[ -f "$QUIZ_DEFAULT_BANK_FILE" ] && [ -r "$QUIZ_DEFAULT_BANK_FILE" ] || {
		QUIZ_BANK_ERR='bank_unavailable'
		return 1
	}
	quiz_files_equal "$QUIZ_BANK_FILE" "$QUIZ_DEFAULT_BANK_FILE"
	_rc=$?
	if [ "$_rc" -eq 0 ]; then
		# 与随包默认题库字节相同：即使置了 customized=1 也不放行
		QUIZ_BANK_ERR='bank_not_customized'
		return 1
	fi
	[ "$_rc" -eq 1 ] || {
		QUIZ_BANK_ERR='bank_unavailable'
		return 1
	}
	return 0
}

# 从 /dev/urandom 取随机字节做 Fisher-Yates；失败返回 1（调用方 fail-closed）
quiz_pick_indices() { # total round
	_total=$1
	_round=$2
	[ "$_round" -le "$_total" ] || _round=$_total
	_bytes=$(od -An -N128 -tu1 /dev/urandom 2>/dev/null) || return 1
	[ -n "$_bytes" ] || return 1
	printf '%s\n' "$_bytes" | awk -v n="$_total" -v k="$_round" '
		{
			for (i = 1; i <= NF; i++) r[++m] = $i
		}
		END {
			if (m < 1 || n < 1 || k < 1) exit 1
			for (i = 0; i < n; i++) a[i] = i
			ri = 1
			for (i = n - 1; i > 0; i--) {
				j = r[ri] % (i + 1)
				ri = (ri >= m) ? 1 : ri + 1
				t = a[i]; a[i] = a[j]; a[j] = t
			}
			for (i = 0; i < k; i++) print a[i]
		}
	'
}

# 服务端 JSON 转义：复用 lib.sh 的 json_escape；题目/选项在 quiz_question_json
# 中已拒绝换行/回车，因此不会破坏 JSON 响应。
quiz_escape() {
	json_escape "${1:-}"
}

# 输出一道题的 JSON（不含 answer）
quiz_question_json() { # index
	_i=$1
	_id=$(quiz_bank_field "$_i" id) || return 1
	_quiz_valid_id "$_id" || return 1
	_text=$(quiz_bank_field "$_i" text) || return 1
	[ -n "$_text" ] && [ "${#_text}" -le 600 ] || return 1
	_text_nocr=$(printf '%s' "$_text" | tr -d '\r\n')
	[ "${#_text}" -eq "${#_text_nocr}" ] || return 1
	_o0=$(quiz_bank_field "$_i" 'options[0]') || return 1
	_o1=$(quiz_bank_field "$_i" 'options[1]') || return 1
	_o2=$(quiz_bank_field "$_i" 'options[2]') || return 1
	_o3=$(quiz_bank_field "$_i" 'options[3]') || return 1
	for _o in "$_o0" "$_o1" "$_o2" "$_o3"; do
		[ "${#_o}" -le 300 ] || return 1
		_o_nocr=$(printf '%s' "$_o" | tr -d '\r\n')
		[ "${#_o}" -eq "${#_o_nocr}" ] || return 1
	done
	# 第 5 个选项必须为空（明确拒绝非 4 选项题库）
	_o4=$(quiz_bank_field "$_i" 'options[4]')
	[ -z "$_o4" ] || return 1
	printf '{"id":"%s","text":"%s","options":["%s","%s","%s","%s"]}' \
		"$_id" "$(quiz_escape "$_text")" \
		"$(quiz_escape "$_o0")" "$(quiz_escape "$_o1")" \
		"$(quiz_escape "$_o2")" "$(quiz_escape "$_o3")"
}

# 查找题库中 id 的下标（找不到输出空）
quiz_find_index() { # qid
	_i=0
	while [ "$_i" -lt "$QUIZ_TOTAL" ]; do
		_id=$(quiz_bank_field "$_i" id) || return 0
		if [ "$_id" = "$1" ]; then printf '%s' "$_i"; return 0; fi
		_i=$((_i + 1))
	done
	return 0
}

# ---------------------------------------------------------------------------
# HMAC-SHA256 会话令牌
#   token = v1.<issued>.<expires>.<nonce16hex>.<qid-qid-...>.<sig64hex>
#   sig   = HMAC-SHA256(key, "v1.|issued|expires|nonce|qids")
# ---------------------------------------------------------------------------
quiz_key_load() {
	[ -f "$QUIZ_KEY_FILE" ] && [ -r "$QUIZ_KEY_FILE" ] || return 1
	QUIZ_KEY_HEX=$(tr -d ' \t\r\n' <"$QUIZ_KEY_FILE" 2>/dev/null)
	[ "${#QUIZ_KEY_HEX}" -eq 64 ] || return 1
	case "$QUIZ_KEY_HEX" in *[!0-9a-f]*) return 1 ;; esac
	command -v openssl >/dev/null 2>&1 || return 1
	return 0
}

quiz_hmac_hex() { # message -> hex digest (stdout) ; rc!=0 on failure
	printf '%s' "$1" | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$QUIZ_KEY_HEX" 2>/dev/null |
		sed -n 's/^.*= //p'
}

quiz_rand_hex() { # bytes -> 2*N hex
	# shellcheck disable=SC2005
	printf '%s' "$(od -An -N"$1" -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
}

quiz_issue_token() { # qids (dash-joined)
	_qids=$1
	_issued=$(now_epoch)
	_expires=$((_issued + QUIZ_TOKEN_TTL))
	_nonce=$(quiz_rand_hex 8)
	[ "${#_nonce}" -eq 16 ] || return 1
	_payload="v1.$_issued.$_expires.$_nonce.$_qids"
	_sig=$(quiz_hmac_hex "$_payload")
	[ "${#_sig}" -eq 64 ] || return 1
	printf '%s.%s' "$_payload" "$_sig"
}

quiz_token_check() { # token -> rc0 ok (TOKEN_* set) ; rc1 with QUIZ_TOKEN_ERR
	QUIZ_TOKEN_ERR='invalid_token'
	_t=$1
	[ "${#_t}" -ge 40 ] && [ "${#_t}" -le 512 ] || return 1
	case "$_t" in *[!A-Za-z0-9._-]*) return 1 ;; esac
	# 恰好 6 段，按 '.' 切分（不使用 eval / 不拼命令）
	_oifs=$IFS
	IFS='.'
	# shellcheck disable=SC2086
	set -- $_t
	IFS=$_oifs
	[ $# -eq 6 ] || return 1
	_ver=$1; _issued=$2; _expires=$3; _nonce=$4; _qids=$5; _sig=$6
	[ "$_ver" = v1 ] || return 1
	is_uint "$_issued" && is_uint "$_expires" || return 1
	[ "${#_issued}" -le 12 ] && [ "${#_expires}" -le 12 ] || return 1
	[ "${#_nonce}" -eq 16 ] || return 1
	case "$_nonce" in *[!0-9a-f]*) return 1 ;; esac
	[ "${#_sig}" -eq 64 ] || return 1
	case "$_sig" in *[!0-9a-f]*) return 1 ;; esac
	[ "${#_qids}" -ge 1 ] && [ "${#_qids}" -le 200 ] || return 1
	case "$_qids" in *[!a-z0-9-]*) return 1 ;; esac
	_now=$(now_epoch)
	[ "$_expires" -ge "$_now" ] || {
		QUIZ_TOKEN_ERR='token_expired'
		return 1
	}
	[ "$_issued" -le "$_now" ] || return 1
	[ $((_expires - _issued)) -le $((QUIZ_TOKEN_MAX_TTL + 5)) ] || return 1
	_expect=$(quiz_hmac_hex "v1.$_issued.$_expires.$_nonce.$_qids") || return 1
	[ "${#_expect}" -eq 64 ] || return 1
	# 定长比较：长度/字符集已校验，比较不包含用户可控格式串；失败即拒绝
	[ "$_sig" = "$_expect" ] || return 1
	TOKEN_ISSUED=$_issued
	TOKEN_EXPIRES=$_expires
	TOKEN_NONCE=$_nonce
	TOKEN_QIDS=$_qids
	QUIZ_TOKEN_ERR=''
	return 0
}

# 一次性 nonce（/run，700 目录 + 原子 mkdir 占位，防同 token 重放/并发双提交）
# 失败必须 fail-closed：mkdir 因权限/IO 等失败 → nonce_unavailable（拒绝，不放行）。
quiz_nonce_used() { # nonce expires
	_d="$QUIZ_RUN_DIR/quiz_used"
	[ -d "$_d" ] || mkdir -p "$_d" 2>/dev/null || {
		QUIZ_TOKEN_ERR='nonce_unavailable'
		return 1
	}
	chmod 700 "$_d" 2>/dev/null || true
	_f="$_d/$(printf '%s' "$2").$(printf '%s' "$1")"
	if ! mkdir "$_f" 2>/dev/null; then
		if [ -e "$_f" ]; then
			QUIZ_TOKEN_ERR='token_reused'
		else
			QUIZ_TOKEN_ERR='nonce_unavailable'
		fi
		return 1
	fi
	chmod 700 "$_f" 2>/dev/null || true
	return 0
}

quiz_nonce_prune() {
	_d="$QUIZ_RUN_DIR/quiz_used"
	[ -d "$_d" ] || return 0
	_now=$(now_epoch)
	for _f in "$_d"/*; do
		[ -d "$_f" ] || continue
		_b=${_f##*/}
		_ts=${_b%%.*}
		is_uint "$_ts" || continue
		[ $((_now - _ts)) -gt 3600 ] && rm -rf "$_f" 2>/dev/null
	done
}

# ---------------------------------------------------------------------------
# 请求体读取（严格长度；只读一次）
# ---------------------------------------------------------------------------
quiz_read_body() {
	_len=${CONTENT_LENGTH:-0}
	is_uint "$_len" || {
		QUIZ_BODY_ERR='invalid_request'
		return 1
	}
	[ "$_len" -le "$QUIZ_MAX_BODY" ] || {
		QUIZ_BODY_ERR='body_too_large'
		return 1
	}
	QUIZ_BODY=$(dd bs=1 count="$_len" 2>/dev/null) || QUIZ_BODY=''
	[ "${#QUIZ_BODY}" -eq "$_len" ] || {
		QUIZ_BODY_ERR='invalid_request'
		return 1
	}
	return 0
}

# 严格解析 {"token":"...","answers":"qid:A,qid:B"}（字符集白名单 + 重建比对）
quiz_parse_post() {
	_body=$QUIZ_BODY
	[ -n "$_body" ] || {
		QUIZ_BODY_ERR='invalid_request'
		return 1
	}
	# 只允许 JSON 结构所需字符（拒绝控制字符/百分号/反斜杠等注入载体）
	printf '%s' "$_body" | LC_ALL=C grep -Eq '^[A-Za-z0-9{} ":,._-]*$' || {
		QUIZ_BODY_ERR='bad_chars'
		return 1
	}
	_token=$(printf '%s' "$_body" | sed -n 's/^.*"token":"\([A-Za-z0-9._-]*\)".*$/\1/p')
	_answers=$(printf '%s' "$_body" | sed -n 's/^.*"answers":"\([A-Za-z0-9:,_-]*\)".*$/\1/p')
	[ -n "$_token" ] && [ -n "$_answers" ] || {
		QUIZ_BODY_ERR='invalid_request'
		return 1
	}
	[ "${#_token}" -ge 40 ] && [ "${#_token}" -le 512 ] || {
		QUIZ_BODY_ERR='invalid_request'
		return 1
	}
	[ "${#_answers}" -le 1000 ] || {
		QUIZ_BODY_ERR='invalid_request'
		return 1
	}
	_rebuilt="{\"token\":\"$_token\",\"answers\":\"$_answers\"}"
	[ "$_body" = "$_rebuilt" ] || {
		QUIZ_BODY_ERR='invalid_request'
		return 1
	}
	POST_TOKEN=$_token
	POST_ANSWERS=$_answers
	return 0
}

# ---------------------------------------------------------------------------
# 业务：GET / POST
# ---------------------------------------------------------------------------
# 难度递增：当天成功通过的轮数 → 下一轮难度加成（默认每轮 +1 级，最多 +4，次日重置）
quiz_difficulty_state_file() { printf '%s' "${KIDS_STATE_DIR:-/etc/kids-remote}/difficulty.state"; }

quiz_difficulty_load() { # sets DIFF_DAY DIFF_COUNT DIFF_BOOST
	DIFF_DAY=$(date +%Y%m%d 2>/dev/null || echo 0)
	DIFF_COUNT=0
	DIFF_BOOST=0
	[ "$QUIZ_DIFF_ESCALATION" = 1 ] || return 0
	_f=$(quiz_difficulty_state_file)
	if [ -r "$_f" ]; then
		_d=$(sed -n 's/^day=//p' "$_f" 2>/dev/null | head -n 1)
		_c=$(sed -n 's/^count=//p' "$_f" 2>/dev/null | head -n 1)
		if [ "$_d" = "$DIFF_DAY" ] && is_uint "$_c"; then DIFF_COUNT=$_c; fi
	fi
	[ "$DIFF_COUNT" -le 10000 ] || DIFF_COUNT=10000
	DIFF_BOOST=$DIFF_COUNT
	[ "$DIFF_BOOST" -le "$QUIZ_DIFF_MAX_BOOST" ] || DIFF_BOOST=$QUIZ_DIFF_MAX_BOOST
	return 0
}

quiz_difficulty_inc() { # 成功通过一轮后 +1（仅动态出题且开启递增）
	[ "$QUIZ_DYNAMIC_MODE" = 'all' ] || return 0
	[ "$QUIZ_DIFF_ESCALATION" = 1 ] || return 0
	_f=$(quiz_difficulty_state_file)
	_day=$(date +%Y%m%d 2>/dev/null || echo 0)
	_cnt=0
	if [ -r "$_f" ]; then
		_d=$(sed -n 's/^day=//p' "$_f" 2>/dev/null | head -n 1)
		_c=$(sed -n 's/^count=//p' "$_f" 2>/dev/null | head -n 1)
		if [ "$_d" = "$_day" ] && is_uint "$_c"; then _cnt=$_c; fi
	fi
	[ "$_cnt" -lt 10000 ] || return 0
	_cnt=$((_cnt + 1))
	_tmp="$_f.tmp.$$"
	printf 'day=%s\ncount=%s\n' "$_day" "$_cnt" >"$_tmp" 2>/dev/null || { rm -f "$_tmp" 2>/dev/null; return 1; }
	chmod 600 "$_tmp" 2>/dev/null || true
	mv -f "$_tmp" "$_f" 2>/dev/null || { rm -f "$_tmp" 2>/dev/null; return 1; }
	return 0
}

# 动态出题：生成一轮新题到 /run/kids-remote/rounds/round.<rid>.json（0600，仅本轮使用）
quiz_dynamic_generate() { # round
	_round=$1
	_gen="${QUIZ_GEN_SH:-${QUIZ_ACTION_DIR%/actions.d}/genquiz.sh}"
	[ -r "$_gen" ] || return 1
	quiz_ensure_run_dirs || return 1
	_rdir="$QUIZ_RUN_DIR/rounds"
	mkdir -p "$_rdir" 2>/dev/null && chmod 700 "$_rdir" 2>/dev/null || return 1
	# 只保留最近 200 个轮次文件（token TTL 5 分钟，轮次文件用完即弃）
	ls -t "$_rdir" 2>/dev/null | awk 'NR>200{print}' | while IFS= read -r _old; do rm -f "$_rdir/$_old" 2>/dev/null || true; done
	_rid=$(od -An -N4 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')
	printf '%s' "$_rid" | grep -Eq '^[0-9a-f]{8}$' || return 1
	_qf="$_rdir/round.$_rid.json"
	if ! sh "$_gen" --grade "$QUIZ_GRADE" --count "$_round" --out "$_qf" --prefix "d$_rid" --boost "${DIFF_BOOST:-0}"; then
		rm -f "$_qf" 2>/dev/null
		return 1
	fi
	chmod 600 "$_qf" 2>/dev/null || true
	GEN_ROUND_ID=$_rid
	GEN_BANK_FILE=$_qf
	return 0
}

quiz_dynamic_round_from_qids() { # qids -> rc0 + QUIZ_DYNAMIC_ROUND
	_first=${1%%-*}
	case "$_first" in d*q*) : ;; *) return 1 ;; esac
	_rid=${_first#d}
	_rid=${_rid%%q*}
	printf '%s' "$_rid" | grep -Eq '^[0-9a-f]{8}$' || return 1
	for _q in $(printf '%s' "$1" | tr '-' ' '); do
		case "$_q" in
			"d${_rid}q"*)
				_s=${_q#d${_rid}q}
				case "$_s" in '' | *[!0-9]*) return 1 ;; esac
				;;
			*) return 1 ;;
		esac
	done
	QUIZ_DYNAMIC_ROUND=$_rid
	return 0
}

quiz_get() {
	# 1) 失败锁定期间不出题（429 + Retry-After；锁定期绝不因换题/重试而放行）
	if quiz_lock_remaining; then
		quiz_reply_error 429 locked_out "Retry-After: $QUIZ_LOCK_REMAIN"
	fi
	# 2) GET 软限速（每桶/窗口；防刷题池探测）
	if ! quiz_get_rate_allow; then
		quiz_reply_error 429 rate_limited "Retry-After: $QUIZ_GET_WINDOW"
	fi
	quiz_get_rate_record
	# 奖励策略：放行期间按策略阻止或减半；state_reconcile 顺带处理已过期放行
	state_init >/dev/null 2>&1 || true
	state_reconcile >/dev/null 2>&1 || true
	state_load 2>/dev/null
	quiz_reward_decide "$QUIZ_UNLOCK_MINUTES" "$QUIZ_REWARD_MODE"
	if [ "$REWARD_KIND" = blocked ]; then
		quiz_reply 409 "{\"ok\":false,\"code\":\"already_unlocked\",\"expires_at\":$S_EXPIRES_AT,\"unlock_minutes\":$QUIZ_UNLOCK_MINUTES,\"reward_mode\":\"$QUIZ_REWARD_MODE\"}"
	fi
	# P1-1：默认题库必须替换（否则 503 bank_not_customized，绝不出题/放行）
	if [ "$QUIZ_DYNAMIC_MODE" = 'all' ]; then
		quiz_difficulty_load
		_round=$QUIZ_PER_ROUND
		[ "$_round" -ge 1 ] && [ "$_round" -le "$QUIZ_MAX_QUESTIONS_PER_ROUND" ] || _round=5
		[ "$_round" -ge "$QUIZ_REQUIRED" ] || _round=$QUIZ_REQUIRED
		if ! quiz_dynamic_generate "$_round"; then
			logger -t kids-remote 'quiz portal: dynamic generator failed' 2>/dev/null || true
			quiz_reply_error 503 random_unavailable
		fi
		_saved_bank="$QUIZ_BANK_FILE"
		QUIZ_BANK_FILE="$GEN_BANK_FILE"
		if ! quiz_bank_load || [ "$QUIZ_TOTAL" -lt "$QUIZ_REQUIRED" ]; then
			rm -f "$GEN_BANK_FILE" 2>/dev/null
			QUIZ_BANK_FILE="$_saved_bank"
			quiz_reply_error 503 random_unavailable
		fi
		_qjson=''
		_qids=''
		_i=0
		while [ "$_i" -lt "$QUIZ_TOTAL" ]; do
			_q=$(quiz_question_json "$_i") || {
				rm -f "$GEN_BANK_FILE" 2>/dev/null
				QUIZ_BANK_FILE="$_saved_bank"
				quiz_reply_error 503 random_unavailable
			}
			_qjson="${_qjson}${_qjson:+,}$_q"
			_id=$(quiz_bank_field "$_i" id) || {
				rm -f "$GEN_BANK_FILE" 2>/dev/null
				QUIZ_BANK_FILE="$_saved_bank"
				quiz_reply_error 503 random_unavailable
			}
			_qids="${_qids}${_qids:+-}$_id"
			_i=$((_i + 1))
		done
		QUIZ_BANK_FILE="$_saved_bank"
		quiz_key_load || quiz_reply_error 503 crypto_unavailable
		_token=$(quiz_issue_token "$_qids") || quiz_reply_error 500 crypto_unavailable
		_emin=$(( (REWARD_SECONDS + 59) / 60 ))
		quiz_reply 200 "{\"ok\":true,\"token\":\"$_token\",\"expires_in\":$QUIZ_TOKEN_TTL,\"required\":$QUIZ_REQUIRED,\"question_count\":$QUIZ_TOTAL,\"unlock_minutes\":$_emin,\"reward_mode\":\"$QUIZ_REWARD_MODE\",\"reward_kind\":\"$REWARD_KIND\",\"reward_seconds\":$REWARD_SECONDS,\"generated\":true,\"difficulty_boost\":$DIFF_BOOST,\"difficulty_count\":$DIFF_COUNT,\"questions\":[${_qjson}]}"
		return 0
	fi
	if ! quiz_bank_gate; then
		quiz_reply_error 503 "${QUIZ_BANK_ERR:-bank_not_customized}"
	fi
	if ! quiz_bank_load; then
		quiz_reply_error 503 "${QUIZ_BANK_ERR:-bank_unavailable}"
	fi
	if [ "$QUIZ_TOTAL" -lt "$QUIZ_REQUIRED" ]; then
		quiz_reply_error 503 bank_too_small
	fi
	_round=$QUIZ_PER_ROUND
	[ "$_round" -gt "$QUIZ_TOTAL" ] && _round=$QUIZ_TOTAL
	[ "$_round" -lt "$QUIZ_REQUIRED" ] && _round=$QUIZ_REQUIRED
	_indices=$(quiz_pick_indices "$QUIZ_TOTAL" "$_round") || quiz_reply_error 503 random_unavailable
	_qjson=''
	_qids=''
	for _idx in $_indices; do
		_q=$(quiz_question_json "$_idx") || quiz_reply_error 503 bank_invalid
		_qjson="${_qjson}${_qjson:+,}$_q"
		_id=$(quiz_bank_field "$_idx" id) || quiz_reply_error 503 bank_invalid
		_qids="${_qids}${_qids:+-}$_id"
	done
	quiz_key_load || quiz_reply_error 503 crypto_unavailable
	_token=$(quiz_issue_token "$_qids") || quiz_reply_error 500 crypto_unavailable
	_emin=$(( (REWARD_SECONDS + 59) / 60 ))
	quiz_reply 200 "{\"ok\":true,\"token\":\"$_token\",\"expires_in\":$QUIZ_TOKEN_TTL,\"required\":$QUIZ_REQUIRED,\"question_count\":$_round,\"unlock_minutes\":$_emin,\"reward_mode\":\"$QUIZ_REWARD_MODE\",\"reward_kind\":\"$REWARD_KIND\",\"reward_seconds\":$REWARD_SECONDS,\"questions\":[${_qjson}]}"
}

quiz_post() {
	# 1) 失败锁定：锁定期间 GET/POST 均拒绝，且绝不放行
	if quiz_lock_remaining; then
		quiz_reply_error 429 locked_out "Retry-After: $QUIZ_LOCK_REMAIN"
	fi
	# 2) 全局失败桶（防换 IP 分布式刷题；全局 429）
	if ! quiz_global_allow; then
		quiz_reply_error 429 global_rate_limited "Retry-After: $QUIZ_GLOBAL_WINDOW"
	fi
	# 3) 每桶（IPv4 地址 / IPv6 /64）失败限速
	if ! quiz_rate_allow; then
		quiz_reply_error 429 rate_limited "Retry-After: $QUIZ_RATE_WINDOW"
	fi
	# P1-1：默认题库必须替换；未替换时连判题都不做（绝不放行）
	if [ "$QUIZ_DYNAMIC_MODE" != 'all' ]; then
		if ! quiz_bank_gate; then
			quiz_reply_error 503 "${QUIZ_BANK_ERR:-bank_not_customized}"
		fi
	fi
	case "${CONTENT_TYPE:-}" in
		application/json*) : ;;
		*) quiz_reply_error 415 invalid_content_type ;;
	esac
	if ! quiz_read_body; then
		case "$QUIZ_BODY_ERR" in
			body_too_large) quiz_reply_error 413 body_too_large ;;
			*) quiz_reply_error 400 invalid_request ;;
		esac
	fi
	quiz_parse_post || quiz_reply_error 400 "$QUIZ_BODY_ERR"

	quiz_key_load || quiz_reply_error 503 crypto_unavailable
	if ! quiz_token_check "$POST_TOKEN"; then
		case "$QUIZ_TOKEN_ERR" in
			token_expired) quiz_fail 401 token_expired ;;
			*) quiz_fail 401 invalid_token ;;
		esac
	fi
	if ! quiz_nonce_used "$TOKEN_NONCE" "$TOKEN_EXPIRES"; then
		case "$QUIZ_TOKEN_ERR" in
			token_reused) quiz_fail 409 token_reused ;;
			*) quiz_reply_error 500 nonce_unavailable ;;
		esac
	fi
	quiz_nonce_prune

	if [ "$QUIZ_DYNAMIC_MODE" = 'all' ]; then
		if ! quiz_dynamic_round_from_qids "$TOKEN_QIDS"; then
			quiz_fail 401 invalid_token
		fi
		QUIZ_BANK_FILE="$QUIZ_RUN_DIR/rounds/round.$QUIZ_DYNAMIC_ROUND.json"
		[ -f "$QUIZ_BANK_FILE" ] && [ -r "$QUIZ_BANK_FILE" ] || quiz_reply_error 503 random_unavailable
	fi
	if ! quiz_bank_load; then
		quiz_reply_error 503 "${QUIZ_BANK_ERR:-bank_unavailable}"
	fi
	if [ "$QUIZ_TOTAL" -lt "$QUIZ_REQUIRED" ]; then
		quiz_reply_error 503 bank_too_small
	fi

	# 答案必须与令牌题目一一对应（顺序、题号、选项字母全部严格校验）
	_qid_list=$(printf '%s' "$TOKEN_QIDS" | tr '-' ' ')
	_ans_count=$(printf '%s' "$POST_ANSWERS" | awk -F',' '{print NF}')
	_qid_count=$(printf '%s' "$_qid_list" | wc -w | tr -d ' ')
	[ "$_ans_count" = "$_qid_count" ] || quiz_reply_error 400 invalid_request
	_correct=0
	_totalq=0
	_oifs=$IFS
	IFS=','
	# shellcheck disable=SC2086
	set -- $POST_ANSWERS
	IFS=$_oifs
	_i=1
	for _pair in "$@"; do
		_pqid=${_pair%%:*}
		_pans=${_pair#*:}
		[ "$_pans" != "$_pair" ] || quiz_reply_error 400 invalid_request
		[ "${#_pans}" -eq 1 ] || quiz_reply_error 400 invalid_request
		case "$_pans" in [A-D]) : ;; *) quiz_reply_error 400 invalid_request ;; esac
		_exp_qid=$(printf '%s' "$_qid_list" | awk -v i="$_i" '{print $i}')
		[ "$_pqid" = "$_exp_qid" ] || quiz_reply_error 400 invalid_request
		_idx=$(quiz_find_index "$_pqid")
		[ -n "$_idx" ] || quiz_reply_error 503 bank_invalid
		_expected=$(quiz_bank_field "$_idx" answer) || quiz_reply_error 503 bank_invalid
		case "$_expected" in [A-D]) : ;; *) quiz_reply_error 503 bank_invalid ;; esac
		[ "$_pans" = "$_expected" ] && _correct=$((_correct + 1))
		_totalq=$((_totalq + 1))
		_i=$((_i + 1))
	done
	[ "$_totalq" = "$_qid_count" ] || quiz_reply_error 400 invalid_request

	if [ "$_correct" -lt "$QUIZ_REQUIRED" ]; then
		if quiz_record_failure; then
			quiz_reply 200 "{\"ok\":false,\"code\":\"not_passed\",\"correct\":$_correct,\"required\":$QUIZ_REQUIRED,\"total\":$_totalq}"
		fi
		quiz_reply_error 429 locked_out "Retry-After: $QUIZ_LOCK_REMAIN"
	fi

	# 奖励策略：动作锁内重新计算（GET 与 POST 之间状态可能变化）
	state_init >/dev/null 2>&1 || quiz_reply_error 500 unlock_failed
	state_reconcile >/dev/null 2>&1 || true
	state_load 2>/dev/null
	quiz_reward_decide "$QUIZ_UNLOCK_MINUTES" "$QUIZ_REWARD_MODE"
	_action="$QUIZ_ACTION_DIR/quiz.unlock.sh"
	if [ ! -f "$_action" ] || [ ! -r "$_action" ]; then
		logger -t kids-remote 'quiz portal: unlock action missing; refusing to unlock' 2>/dev/null || true
		quiz_reply_error 500 unlock_failed
	fi
	if [ "$REWARD_KIND" = blocked ]; then
		quiz_reply 409 "{\"ok\":false,\"code\":\"already_unlocked\",\"expires_at\":$S_EXPIRES_AT,\"unlock_minutes\":$QUIZ_UNLOCK_MINUTES,\"reward_mode\":\"$QUIZ_REWARD_MODE\"}"
	fi
	_reward_sec=$REWARD_SECONDS
	if [ "$REWARD_KIND" = halve ] && [ "$_reward_sec" -le 0 ]; then
		# 本轮奖励总额已达上限：不再延长，但本次通过仍生效
		quiz_success_reset
		quiz_difficulty_inc >/dev/null 2>&1 || true
		_expires_at=$S_EXPIRES_AT
		is_uint "$_expires_at" || _expires_at=0
		quiz_reply 200 "{\"ok\":true,\"correct\":$_correct,\"required\":$QUIZ_REQUIRED,\"total\":$_totalq,\"unlock_minutes\":0,\"expires_at\":$_expires_at,\"reward_mode\":\"$QUIZ_REWARD_MODE\",\"reward_kind\":\"halve\",\"reward_seconds\":0,\"capped\":true}"
	fi
	if [ "$REWARD_KIND" = halve ]; then
		sh "$_action" --from-portal --extend --seconds "$_reward_sec" >/dev/null 2>&1
	else
		sh "$_action" --from-portal --seconds "$_reward_sec" >/dev/null 2>&1
	fi
	_action_rc=$?
	if [ "$_action_rc" -ne 0 ]; then
		# 236=1004 忙；238=1006 状态冲突（net.block / 状态已变）
		if [ "$_action_rc" -eq 236 ] || [ "$_action_rc" -eq 238 ]; then
			quiz_reply_error 409 unlock_denied
		fi
		logger -t kids-remote "quiz portal: unlock action failed rc=$_action_rc" 2>/dev/null || true
		quiz_reply_error 500 unlock_failed
	fi
	quiz_success_reset
	quiz_difficulty_inc >/dev/null 2>&1 || true
	_expires_at=$(sed -n 's/^.*"expires_at":\([0-9][0-9]*\).*$/\1/p' \
		"${KIDS_STATE_FILE:-/etc/kids-remote/state.json}" 2>/dev/null | head -n 1)
	is_uint "$_expires_at" || _expires_at=0
	_emin=$(( (_reward_sec + 59) / 60 ))
	quiz_reply 200 "{\"ok\":true,\"correct\":$_correct,\"required\":$QUIZ_REQUIRED,\"total\":$_totalq,\"unlock_minutes\":$_emin,\"expires_at\":$_expires_at,\"reward_mode\":\"$QUIZ_REWARD_MODE\",\"reward_kind\":\"$REWARD_KIND\",\"reward_seconds\":$_reward_sec,\"capped\":false}"
}

# ---------------------------------------------------------------------------
# 入口（cgi-bin/quiz 调用；测试也可直接调用）
# ---------------------------------------------------------------------------
quiz_main() {
	quiz_config
	_cfg_rc=$?
	if [ "$_cfg_rc" -eq 1 ]; then
		quiz_reply_error 403 portal_disabled
	elif [ "$_cfg_rc" -ne 0 ]; then
		quiz_reply_error 503 config_invalid
	fi
	case "${REQUEST_METHOD:-}" in
		GET | POST)
			# P1-2：所有限速「检查+记录」、nonce、判题在同一边界内串行执行，防并发放大
			quiz_lock_acquire || quiz_reply_error 503 lock_unavailable
			trap 'quiz_lock_release' EXIT
			;;
	esac
	case "${REQUEST_METHOD:-}" in
		GET) quiz_get ;;
		POST) quiz_post ;;
		*) quiz_reply_error 405 invalid_method 'Allow: GET, POST' ;;
	esac
}
