#!/bin/sh
# =============================================================================
# kids-remote · exam.sh — v1.8 100 分卷 / 本地权威判分（T49a）
#
# 流程（docs/02 v1.8 §9.1/A24/A28，安全修订：答案不下发浏览器）：
#   1. 路由器设备 JWT：POST {exam_api_base}/api/device/token（device_id+secret）
#   2. GET {exam_api_base}/api/exam/papers/current → paper_json（题干 + answers_cipher + answers_key）
#      只缓存到设备（/etc/kids-remote/exam/paper.json 0600）；浏览器永远拿不到答案/密钥
#   3. GET /cgi-bin/exam?op=paper → 仅返回 questions/token/时限 → 浏览器作答
#   4. POST /cgi-bin/exam?op=submit {paper_id,paper_token,answers[]}
#      路由器解密 answers_cipher（AES-256-GCM）、本地重算 100 分制、校验时长/次数/冷却/
#      quiz_enabled → score>=60 才 quiz.unlock --from-portal（source=portal）→ 上报结果。
#   云端不判分、不依赖在线；无网时缓存答题/判分/放行，缓存空回退本地题库（bank 模式）。
# 安全：客户端 score/pass 一律忽略；paper_token 单次（attempt 文件+sha256）；答案密钥
#      0600、交卷即删、不进日志/argv/遥测；GCM tag 校验失败拒绝；net.block 后不放行。
# =============================================================================

KIDS_EXAM_LOADED=1
[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}
. "$KIDS_LIB_DIR/state.sh"
. "$KIDS_LIB_DIR/quiz.sh"
[ -r "$KIDS_LIB_DIR/event.sh" ] && . "$KIDS_LIB_DIR/event.sh"

EXAM_STATE_DIR="$KIDS_STATE_DIR/exam"
EXAM_RUN_DIR="$KIDS_RUN_DIR/exam"
EXAM_PAPER_CACHE="$EXAM_STATE_DIR/paper.json"
EXAM_PAPER_META="$EXAM_STATE_DIR/paper.meta"
EXAM_TOKEN_FILE="$EXAM_STATE_DIR/device.jwt"
EXAM_TOKEN_EXP="$EXAM_STATE_DIR/device.jwt.exp"
EXAM_RESULTS_DIR="$EXAM_STATE_DIR/results"
EXAM_ATTEMPTS_DIR="$EXAM_RUN_DIR/attempts"
EXAM_USED_DIR="$EXAM_RUN_DIR/used"
EXAM_COOLDOWN_FILE="$EXAM_RUN_DIR/cooldown_until"
EXAM_DAILY_DIR="$EXAM_RUN_DIR/daily"
EXAM_TMP_DIR="$EXAM_RUN_DIR/tmp"
EXAM_GHASH_AWK="$KIDS_SHARE_DIR/gcm-ghash.awk"
EXAM_ERROR='internal_error'

exam_ensure_dirs() {
	mkdir -p "$EXAM_STATE_DIR" "$EXAM_RESULTS_DIR" "$EXAM_RUN_DIR" "$EXAM_ATTEMPTS_DIR" "$EXAM_USED_DIR" "$EXAM_DAILY_DIR" "$EXAM_TMP_DIR" 2>/dev/null || return 1
	chmod 700 "$EXAM_STATE_DIR" "$EXAM_RESULTS_DIR" "$EXAM_RUN_DIR" "$EXAM_ATTEMPTS_DIR" "$EXAM_USED_DIR" "$EXAM_DAILY_DIR" "$EXAM_TMP_DIR" 2>/dev/null
	return 0
}

exam_reply() { # status body
	printf 'Status: %s\r\nContent-Type: application/json; charset=utf-8\r\n' "$1"
	printf 'Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n%s\n' "$2"
	exit 0
}
exam_error() { # http code
	_http=$1
	_code=$2
	exam_reply "$_http" "{\"ok\":false,\"code\":\"$(json_escape "$_code")\"}"
}

exam_uci_get() { # option default
	_key=$1
	_def=$2
	_val=$(uci -q get "kids-remote.main.$_key" 2>/dev/null) || _val=''
	if [ -n "$_val" ]; then printf '%s' "$_val"; else printf '%s' "$_def"; fi
}

exam_now() { now_epoch; }
exam_day_bucket() { printf '%s' "$(( $(exam_now) / 86400 ))"; }

# 每日次数（跨 UTC 日；只保留当天文件）
exam_daily_file() { printf '%s' "$EXAM_DAILY_DIR/day.$(exam_day_bucket)"; }
exam_daily_count() {
	_f=$(exam_daily_file)
	[ -s "$_f" ] || { printf '0'; return 0; }
	wc -l <"$_f" 2>/dev/null | tr -d ' '
}
exam_daily_inc() {
	_f=$(exam_daily_file)
	echo "$(exam_now)" >>"$_f" 2>/dev/null || return 1
	chmod 600 "$_f" 2>/dev/null || true
	# 清理历史日文件（保留当天）
	for _old in "$EXAM_DAILY_DIR"/day.*; do
		[ -e "$_old" ] || continue
		[ "$_old" = "$_f" ] && continue
		rm -f "$_old" 2>/dev/null || true
	done
	return 0
}
exam_cooldown_until() {
	[ -r "$EXAM_COOLDOWN_FILE" ] || { printf '0'; return 0; }
	_v=$(head -n 1 "$EXAM_COOLDOWN_FILE" 2>/dev/null | tr -d ' \n')
	is_uint "$_v" && printf '%s' "$_v" || printf '0'
}
exam_set_cooldown() { # seconds
	ensure_state_dir
	_cd="$(exam_now)"
	{
		printf '%s\n' "$((_cd + $1))"
	} >"$EXAM_COOLDOWN_FILE" 2>/dev/null || return 1
	chmod 600 "$EXAM_COOLDOWN_FILE" 2>/dev/null || true
	return 0
}
exam_clear_cooldown() { rm -f "$EXAM_COOLDOWN_FILE" 2>/dev/null || true; }

# 简易限速：每桶文件（/run 700），窗口内请求数达上限 → 返回 1
exam_rate_allow() { # kind max window
	_rd="$EXAM_RUN_DIR/rate"
	mkdir -p "$_rd" 2>/dev/null || return 1
	chmod 700 "$_rd" 2>/dev/null || true
	_key=$(printf '%s' "${QUIZ_BUCKET:-unknown}" | tr -c '0-9A-Za-z_' '_')
	_f="$_rd/$1.$_key"
	_now=$(exam_now)
	: >"$_f.new" 2>/dev/null || return 1
	_c=0
	if [ -f "$_f" ]; then
		while IFS= read -r _t; do
			is_uint "$_t" || continue
			[ $((_now - _t)) -le "$3" ] || continue
			printf '%s\n' "$_t" >>"$_f.new"
			_c=$((_c + 1))
		done <"$_f"
	fi
	if [ "$_c" -ge "$2" ]; then
		rm -f "$_f.new" 2>/dev/null
		return 1
	fi
	printf '%s\n' "$_now" >>"$_f.new"
	mv -f "$_f.new" "$_f" 2>/dev/null || return 1
	chmod 600 "$_f" 2>/dev/null || true
	return 0
}

# --- HTTP（uclient-fetch 优先；curl 兜底；测试用 PATH mock） -------------------
exam_http() { # method url token bodyfile outfile
	_m=$1
	_url=$2
	_tok=$3
	_bf=$4
	_of=$5
	[ -n "$_url" ] || return 2
	if command -v uclient-fetch >/dev/null 2>&1; then
		if [ "$_m" = POST ]; then
			uclient-fetch -q -T 12 -O "$_of" --header "Authorization: Bearer $_tok" --post-file "$_bf" "$_url" >/dev/null 2>&1
		else
			uclient-fetch -q -T 12 -O "$_of" --header "Authorization: Bearer $_tok" "$_url" >/dev/null 2>&1
		fi
		return $?
	fi
	if command -v curl >/dev/null 2>&1; then
		if [ "$_m" = POST ]; then
			curl -fsS --max-time 12 -o "$_of" -H "Authorization: Bearer $_tok" --data-binary @"$_bf" "$_url" >/dev/null 2>&1
		else
			curl -fsS --max-time 12 -o "$_of" -H "Authorization: Bearer $_tok" "$_url" >/dev/null 2>&1
		fi
		return $?
	fi
	return 127
}

exam_device_token() {
	[ "${EXAM_CLOUD_ENABLED:-0}" = 1 ] || return 1
	[ -n "${EXAM_API_BASE:-}" ] || return 1
	[ -n "${MQTT_SECRET:-}" ] || return 1
	_now=$(exam_now)
	if [ -s "$EXAM_TOKEN_FILE" ] && [ -s "$EXAM_TOKEN_EXP" ]; then
		_exp=$(head -n 1 "$EXAM_TOKEN_EXP" 2>/dev/null | tr -d ' \n')
		is_uint "$_exp" && [ "$_exp" -gt $((_now + 30)) ] && {
			_cat=$(tr -d ' \r\n' <"$EXAM_TOKEN_FILE" 2>/dev/null)
			case "$_cat" in
				'' | *[!A-Za-z0-9._-]*) : ;;
				*) printf '%s' "$_cat"; return 0 ;;
			esac
		}
	fi
	_body="$EXAM_TMP_DIR/token.body.$$"
	_out="$EXAM_TMP_DIR/token.out.$$"
	{
		printf '{"device_id":"%s","secret":"%s"}' "$(json_escape "$DEVICE_ID")" "$(json_escape "$MQTT_SECRET")"
	} >"$_body" 2>/dev/null || return 1
	chmod 600 "$_body" 2>/dev/null || true
	exam_http POST "${EXAM_API_BASE%/}/api/device/token" '' "$_body" "$_out" || {
		rm -f "$_body" "$_out" 2>/dev/null
		return 1
	}
	rm -f "$_body" 2>/dev/null
	_tok=$(jsonfilter -i "$_out" -e '@.token' 2>/dev/null | head -n 1)
	_exp_in=$(jsonfilter -i "$_out" -e '@.expires_in' 2>/dev/null | head -n 1)
	rm -f "$_out" 2>/dev/null
	case "$_tok" in
		'' | *[!A-Za-z0-9._-]*) return 1 ;;
	esac
	[ "${#_tok}" -le 2048 ] || return 1
	is_uint "$_exp_in" || _exp_in=900
	printf '%s\n' "$_tok" >"$EXAM_TOKEN_FILE" 2>/dev/null || return 1
	chmod 600 "$EXAM_TOKEN_FILE" 2>/dev/null || true
	printf '%s\n' "$((_now + _exp_in))" >"$EXAM_TOKEN_EXP" 2>/dev/null || true
	chmod 600 "$EXAM_TOKEN_EXP" 2>/dev/null || true
	printf '%s' "$_tok"
	return 0
}

# 校验 paper_json：题目字段/无明文答案/answers_cipher 结构；合法返回 0
exam_validate_paper() { # file
	_f=$1
	[ -s "$_f" ] || return 1
	_v=$(jsonfilter -i "$_f" -e '@.v' 2>/dev/null | head -n 1)
	[ "$_v" = '1' ] || return 1
	_pid=$(jsonfilter -i "$_f" -e '@.paper_id' 2>/dev/null | head -n 1)
	case "$_pid" in '' | *[!A-Za-z0-9_-]*) return 1 ;; esac
	[ "${#_pid}" -le 32 ] || return 1
	_ptok=$(jsonfilter -i "$_f" -e '@.paper_token' 2>/dev/null | head -n 1)
	case "$_ptok" in '' | *[!A-Za-z0-9._-]*) return 1 ;; esac
	[ "${#_ptok}" -le 256 ] || return 1
	# 禁止明文答案/解析字段进入设备缓存与页面
	_plain=$(jsonfilter -i "$_f" -e '@.questions[*].answer' 2>/dev/null)
	[ -z "$_plain" ] || return 1
	_plain=$(jsonfilter -i "$_f" -e '@.questions[*].explain' 2>/dev/null)
	[ -z "$_plain" ] || return 1
	_qids=$(jsonfilter -i "$_f" -e '@.questions[*].id' 2>/dev/null) || return 1
	[ -n "$_qids" ] || return 1
	_qn=$(printf '%s\n' "$_qids" | wc -l | tr -d ' ')
	[ "$_qn" -ge 1 ] && [ "$_qn" -le 20 ] || return 1
	for _id in $_qids; do
		case "$_id" in '' | *[!a-z0-9]*) return 1 ;; esac
		[ "${#_id}" -ge 1 ] && [ "${#_id}" -le 16 ] || return 1
	done
	_uniq=$(printf '%s\n' "$_qids" | sort -u | wc -l | tr -d ' ')
	[ "$_uniq" = "$_qn" ] || return 1
	_scores=$(jsonfilter -i "$_f" -e '@.questions[*].score' 2>/dev/null)
	_sum=0
	_n=0
	for _s in $_scores; do
		is_uint "$_s" || return 1
		[ "$_s" -ge 1 ] && [ "$_s" -le 100 ] || return 1
		_sum=$((_sum + _s))
		_n=$((_n + 1))
	done
	[ "$_n" = "$_qn" ] || return 1
	[ "$_sum" = "${EXAM_TOTAL_SCORE:-100}" ] || return 1
	# answers_cipher: {alg:AES-256-GCM, iv:hex24, data:hex, tag:hex}
	_alg=$(jsonfilter -i "$_f" -e '@.answers_cipher.alg' 2>/dev/null | head -n 1)
	[ "$_alg" = 'AES-256-GCM' ] || return 1
	_iv=$(jsonfilter -i "$_f" -e '@.answers_cipher.iv' 2>/dev/null | head -n 1)
	_ct=$(jsonfilter -i "$_f" -e '@.answers_cipher.data' 2>/dev/null | head -n 1)
	_tag=$(jsonfilter -i "$_f" -e '@.answers_cipher.tag' 2>/dev/null | head -n 1)
	_key=$(jsonfilter -i "$_f" -e '@.answers_key' 2>/dev/null | head -n 1)
	case "$_iv" in '' | *[!0-9a-f]*) return 1 ;; esac
	case "$_ct" in '' | *[!0-9a-f]*) return 1 ;; esac
	case "$_tag" in '' | *[!0-9a-f]*) return 1 ;; esac
	case "$_key" in '' | *[!0-9a-f]*) return 1 ;; esac
	[ "${#_iv}" = 24 ] || return 1
	[ "${#_tag}" = 32 ] || return 1
	[ "${#_key}" = 64 ] || return 1
	[ $(( ${#_ct} % 2 )) -eq 0 ] || return 1
	return 0
}

exam_fetch_paper() { # force(0/1) -> 0=paper ready, 2=no paper(offline cache empty)
	_force=${1:-0}
	_now=$(exam_now)
	if [ "$_force" != 1 ] && [ -s "$EXAM_PAPER_CACHE" ] && exam_validate_paper "$EXAM_PAPER_CACHE"; then
		_exp=0
		[ -r "$EXAM_PAPER_META" ] && _exp=$(sed -n 's/^expires_at=//p' "$EXAM_PAPER_META" 2>/dev/null | head -n 1)
		is_uint "$_exp" || _exp=0
		if [ "$_exp" -eq 0 ] || [ "$_exp" -gt "$_now" ]; then
			return 0
		fi
	fi
	if [ "${EXAM_CLOUD_ENABLED:-0}" = 1 ] && [ -n "${EXAM_API_BASE:-}" ]; then
		_tok=$(exam_device_token 2>/dev/null) || _tok=''
		if [ -n "$_tok" ]; then
			_out="$EXAM_TMP_DIR/paper.out.$$"
			if exam_http GET "${EXAM_API_BASE%/}/api/exam/papers/current" "$_tok" '' "$_out"; then
				if exam_validate_paper "$_out"; then
					chmod 600 "$_out" 2>/dev/null || true
					mv -f "$_out" "$EXAM_PAPER_CACHE" 2>/dev/null || {
						rm -f "$_out" 2>/dev/null
						return 2
					}
					chmod 600 "$EXAM_PAPER_CACHE" 2>/dev/null || true
					_expiry=$(jsonfilter -i "$EXAM_PAPER_CACHE" -e '@.expires_at' 2>/dev/null | head -n 1)
					is_uint "$_expiry" || _expiry=$((_now + 3600))
					{
						printf 'paper_id=%s\n' "$(jsonfilter -i "$EXAM_PAPER_CACHE" -e '@.paper_id' 2>/dev/null | head -n 1)"
						printf 'fetched_at=%s\n' "$_now"
						printf 'expires_at=%s\n' "$_expiry"
					} >"$EXAM_PAPER_META" 2>/dev/null || true
					chmod 600 "$EXAM_PAPER_META" 2>/dev/null || true
					return 0
				fi
				rm -f "$_out" 2>/dev/null
			fi
		fi
	fi
	# 离线回退：有缓存就用（即使已过期，家庭场景可离线答题）
	if [ -s "$EXAM_PAPER_CACHE" ] && exam_validate_paper "$EXAM_PAPER_CACHE"; then
		return 0
	fi
	return 2
}

# --- AES-256-GCM 解密（openssl CTR + awk GHASH；algo 与云/浏览器约定一致） ------
exam_hex2bin() { # hex outfile
	awk -v h="$1" 'function hx(c){return index("0123456789abcdef",c)-1}
		BEGIN{n=length(h);for(i=1;i<=n;i+=2)printf "%c",hx(substr(h,i,1))*16+hx(substr(h,i+1,1))}' >"$2" 2>/dev/null
}
exam_bin2hex() { od -An -tx1 <"$1" 2>/dev/null | tr -d ' \n'; }
exam_hex_xor() { # a b
	awk -v a="$1" -v b="$2" 'function hx(c){return index("0123456789abcdef",c)-1}
		BEGIN{n=length(a);for(i=1;i<=n;i+=2){x=hx(substr(a,i,1))*16+hx(substr(a,i+1,1));y=hx(substr(b,i,1))*16+hx(substr(b,i+1,1));z=0;p=1;for(k=0;k<8;k++){if((int(x/p)%2)!=(int(y/p)%2))z+=p;p*=2}printf "%02x",z}}'
}
exam_gcm_decrypt() { # keyhex ivhex cthex taghex aadhex outfile -> 0 ok / 1 bad-json / 2 tag mismatch / 3 crypto missing
	_key=$1; _iv=$2; _ct=$3; _tag=$4; _aad=$5; _out=$6
	command -v openssl >/dev/null 2>&1 || return 3
	[ -f "$EXAM_GHASH_AWK" ] || return 3
	_t="$EXAM_TMP_DIR/gcm.$$"
	: >"$_t.ct" 2>/dev/null || return 3
	exam_hex2bin "$_ct" "$_t.ct" || { rm -f "$_t".*; return 3; }
	# CTR 首块 = inc32(J0) = iv||00000002
	openssl enc -d -aes-256-ctr -K "$_key" -iv "${_iv}00000002" -nopad -in "$_t.ct" -out "$_t.pt" 2>/dev/null || {
		rm -f "$_t".* 2>/dev/null
		return 3
	}
	# H = E(K, 0^128)
	head -c 16 /dev/zero >"$_t.zero" 2>/dev/null || return 3
	openssl enc -aes-256-ecb -K "$_key" -nopad -in "$_t.zero" -out "$_t.hbin" 2>/dev/null || {
		rm -f "$_t".* 2>/dev/null
		return 3
	}
	_h=$(exam_bin2hex "$_t.hbin")
	# E(K, J0)
	exam_hex2bin "${_iv}00000001" "$_t.j0" || { rm -f "$_t".*; return 3; }
	openssl enc -aes-256-ecb -K "$_key" -nopad -in "$_t.j0" -out "$_t.ej0bin" 2>/dev/null || {
		rm -f "$_t".* 2>/dev/null
		return 3
	}
	_ej0=$(exam_bin2hex "$_t.ej0bin")
	_gh=$(awk -v h="$_h" -v a="$_aad" -v c="$_ct" -f "$EXAM_GHASH_AWK" 2>/dev/null)
	[ "${#_gh}" = 32 ] || { rm -f "$_t".* 2>/dev/null; return 3; }
	_calc=$(exam_hex_xor "$_gh" "$_ej0")
	_tag_ok=0
	[ "$(printf '%s' "$_calc" | tr 'A-F' 'a-f')" = "$(printf '%s' "$_tag" | tr 'A-F' 'a-f')" ] && _tag_ok=1
	if [ "$_tag_ok" -ne 1 ]; then
		rm -f "$_t".* 2>/dev/null
		return 2
	fi
	cp "$_t.pt" "$_out" 2>/dev/null || { rm -f "$_t".* 2>/dev/null; return 3; }
	rm -f "$_t".* 2>/dev/null
	return 0
}

exam_str_hex() { printf '%s' "$1" | od -An -tx1 | tr -d ' \n'; }

# 解密 answers_cipher → 答案 JSON（{qid:"A"} 形式）；AAD = paper_id|device_id
exam_decrypt_answers() { # paper_file out_json -> 0 ok
	_p=$1
	_out=$2
	_pid=$(jsonfilter -i "$_p" -e '@.paper_id' 2>/dev/null | head -n 1)
	_iv=$(jsonfilter -i "$_p" -e '@.answers_cipher.iv' 2>/dev/null | head -n 1)
	_ct=$(jsonfilter -i "$_p" -e '@.answers_cipher.data' 2>/dev/null | head -n 1)
	_tag=$(jsonfilter -i "$_p" -e '@.answers_cipher.tag' 2>/dev/null | head -n 1)
	_key=$(jsonfilter -i "$_p" -e '@.answers_key' 2>/dev/null | head -n 1)
	_aad=$(exam_str_hex "${_pid}|${DEVICE_ID}")
	exam_gcm_decrypt "$_key" "$_iv" "$_ct" "$_tag" "$_aad" "$_out"
	_rc=$?
	[ "$_rc" -eq 0 ] || return "$_rc"
	# 明文必须是 {qid:letter} JSON；用 jsonfilter 逐题读校验
	return 0
}

# 评分（本地权威）：answers 数组按题目顺序；返回 score
exam_score() { # paper_file chosen_file answers_plain_file
	_p=$1
	_chosen=$2
	_plain=$3
	_qids=$(jsonfilter -i "$_p" -e '@.questions[*].id' 2>/dev/null)
	_scores=$(jsonfilter -i "$_p" -e '@.questions[*].score' 2>/dev/null)
	_total=0
	_i=0
	for _qid in $_qids; do
		_i=$((_i + 1))
		_lead=$(sed -n "${_i}p" "$_chosen" 2>/dev/null | tr -d ' \r\n')
		case "$_lead" in '' | *[!A-Da-d]*) _lead='' ;; esac
		_ans=$(jsonfilter -i "$_plain" -e "@.${_qid}" 2>/dev/null | head -n 1)
		case "$_ans" in '' | *[!A-Da-d]*) _ans='' ;; esac
		_ans=$(printf '%s' "$_ans" | tr 'a-d' 'A-D')
		# answers 数组是权威输入（浏览器逐题选择）；解密答案作为正确答案
		_pick=$(printf '%s' "$_lead" | tr 'a-d' 'A-D')
		[ -n "$_pick" ] || _pick='?'
		_sc=$(printf '%s\n' "$_scores" | sed -n "${_i}p")
		is_uint "$_sc" || _sc=0
		# 正确答案按 qid 取
		if [ -n "$_ans" ] && [ "$_pick" = "$_ans" ]; then
			_total=$((_total + _sc))
		fi
	done
	printf '%s' "$_total"
}

exam_attempt_path() { # paper_token：按「token + 客户端 IP」隔离（F11：同卷多考生互不共享/刷新不重置）
	printf '%s' "$EXAM_ATTEMPTS_DIR/$(printf '%s|%s' "$1" "${QUIZ_IP:-unknown}" | sha256sum | cut -c1-32)"
}

exam_attempt_create() { # paper_token paper_id -> prints attempt dir（F11：客户端隔离 + 未过期复用）
	_ctok=$1
	_cpid=$2
	_dir=$(exam_attempt_path "$_ctok")
	# 已有未过期且同卷 attempt：直接复用（刷新不重置 started/expires）；过期/异卷/损坏才重建
	if [ -d "$_dir" ]; then
		if exam_attempt_load "$_dir" && [ "$_pid" = "$_cpid" ] && [ "$(exam_now)" -le "$_expires" ]; then
			if [ ! -s "$_dir/paper.json" ] && [ -s "$EXAM_PAPER_CACHE" ]; then
				cp "$EXAM_PAPER_CACHE" "$_dir/paper.json" 2>/dev/null && chmod 600 "$_dir/paper.json" 2>/dev/null || true
			fi
			printf '%s' "$_dir"
			return 0
		fi
		rm -rf "$_dir" 2>/dev/null || true
	fi
	mkdir -p "$_dir" 2>/dev/null || return 1
	chmod 700 "$_dir" 2>/dev/null || true
	_now=$(exam_now)
	printf '%s\n' "$_now" >"$_dir/started" 2>/dev/null || return 1
	printf '%s\n' "$((_now + EXAM_DURATION_SEC))" >"$_dir/expires" 2>/dev/null || return 1
	printf '%s\n' "$_cpid" >"$_dir/paper_id" 2>/dev/null || return 1
	printf '%s\n' "${QUIZ_IP:-unknown}" >"$_dir/client" 2>/dev/null || true
	# 试卷/答案密钥快照绑定 attempt：并发交卷/全局缓存删除后仍可判分；consume 时随 attempt 清除
	if [ -s "$EXAM_PAPER_CACHE" ]; then
		cp "$EXAM_PAPER_CACHE" "$_dir/paper.json" 2>/dev/null || { rm -rf "$_dir"; return 1; }
	fi
	chmod 600 "$_dir"/* 2>/dev/null || true
	printf '%s' "$_dir"
	return 0
}

exam_attempt_load() { # dir -> sets _started/_expires/_pid
	_d=$1
	[ -d "$_d" ] || return 1
	_started=$(head -n 1 "$_d/started" 2>/dev/null | tr -d ' \n')
	_expires=$(head -n 1 "$_d/expires" 2>/dev/null | tr -d ' \n')
	_pid=$(head -n 1 "$_d/paper_id" 2>/dev/null | tr -d ' \n')
	is_uint "$_started" && is_uint "$_expires" && [ -n "$_pid" ] || return 1
	return 0
}

exam_attempt_consume() { # dir（F11/F14：先移除答案快照再归档，used 中不留 key/cipher）
	_d=$1
	[ -d "$_d" ] || return 1
	rm -f "$_d/paper.json" 2>/dev/null || true
	rm -rf "$EXAM_USED_DIR/$(basename "$_d")" 2>/dev/null
	mv -f "$_d" "$EXAM_USED_DIR/" 2>/dev/null || return 1
	rm -f "$EXAM_USED_DIR/$(basename "$_d")/paper.json" 2>/dev/null || true
	return 0
}

# --- 上报（云端只记录，不判分；离线 spool 补报） ------------------------------
exam_report_result() { # paper_id score pass
	_json="{\"v\":1,\"device_id\":\"$(json_escape "$DEVICE_ID")\",\"paper_id\":\"$(json_escape "$1")\",\"score\":$2,\"pass\":$3,\"ts\":$(exam_now)}"
	_rf="$EXAM_RESULTS_DIR/pending-$(exam_now)-$$.json"
	{
		printf '%s\n' "$_json"
	} >"$_rf" 2>/dev/null || return 1
	chmod 600 "$_rf" 2>/dev/null || true
	exam_report_flush
	return 0
}
exam_report_flush() {
	[ -n "${EXAM_API_BASE:-}" ] || return 0
	[ "${EXAM_CLOUD_ENABLED:-0}" = 1 ] || return 0
	for _f in "$EXAM_RESULTS_DIR"/pending-*.json; do
		[ -e "$_f" ] || continue
		_tok=$(exam_device_token 2>/dev/null) || continue
		[ -n "$_tok" ] || continue
		_out="$EXAM_TMP_DIR/report.out.$$"
		if exam_http POST "${EXAM_API_BASE%/}/api/exam/results" "$_tok" "$_f" "$_out" >/dev/null 2>&1; then
			rm -f "$_f" "$_out" 2>/dev/null
		else
			rm -f "$_out" 2>/dev/null
			return 0
		fi
	done
	return 0
}

exam_config_json() {
	_cd=$(exam_cooldown_until)
	_now=$(exam_now)
	_cd=$((_cd > _now ? _cd - _now : 0))
	_cnt=$(exam_daily_count)
	_left=$((EXAM_MAX_ATTEMPTS_PER_DAY - _cnt))
	[ "$_left" -ge 0 ] || _left=0
	printf '{"ok":true,"mode":"paper","exam_mode":"%s","portal_mode":"%s","question_count":%s,"total_score":%s,"pass_score":%s,"duration_sec":%s,"unlock_minutes":%s,"cooldown_minutes":%s,"max_attempts_per_day":%s,"attempts_today":%s,"attempts_left":%s,"cooldown_seconds":%s,"paper_cached":%s,"model":"%s","fw":"%s","capabilities":%s}' \
		"$EXAM_MODE" "$PORTAL_MODE" "$EXAM_QUESTION_COUNT" "$EXAM_TOTAL_SCORE" "$EXAM_PASS_SCORE" \
		"$EXAM_DURATION_SEC" "$EXAM_UNLOCK_MINUTES" "$EXAM_COOLDOWN_MINUTES" "$EXAM_MAX_ATTEMPTS_PER_DAY" \
		"$_cnt" "$_left" "$_cd" \
		"$([ -s "$EXAM_PAPER_CACHE" ] && exam_validate_paper "$EXAM_PAPER_CACHE" && printf true || printf false)" \
		"$(json_escape "${DEVICE_MODEL:-unknown}")" "$KIDS_VERSION" "$(capabilities_json)"
}

exam_handle_config() {
	state_init >/dev/null 2>&1 || true
	state_reconcile >/dev/null 2>&1 || true
	state_load 2>/dev/null
	_ep_mode=$(uci -q get kids-remote.main.quiz_reward_mode 2>/dev/null || echo block)
	quiz_reward_decide "$EXAM_UNLOCK_MINUTES" "$_ep_mode"
	if [ "$REWARD_KIND" = blocked ]; then
		exam_reply 409 "{\"ok\":false,\"code\":\"already_unlocked\",\"expires_at\":$S_EXPIRES_AT,\"unlock_minutes\":$EXAM_UNLOCK_MINUTES,\"reward_mode\":\"$REWARD_MODE\"}"
	fi
	[ -r "$KIDS_LIB_DIR/event.sh" ] && event_emit portal.enter low "{\"ip\":\"$(json_escape "$QUIZ_IP")\"}" "portal.$QUIZ_IP" >/dev/null 2>&1 || true
	exam_reply 200 "$(exam_config_json)"
}

exam_handle_paper() {
	state_init >/dev/null 2>&1 || true
	state_reconcile >/dev/null 2>&1 || true
	state_load 2>/dev/null
	_ep_mode=$(uci -q get kids-remote.main.quiz_reward_mode 2>/dev/null || echo block)
	quiz_reward_decide "$EXAM_UNLOCK_MINUTES" "$_ep_mode"
	if [ "$REWARD_KIND" = blocked ]; then
		exam_reply 409 "{\"ok\":false,\"code\":\"already_unlocked\",\"expires_at\":$S_EXPIRES_AT,\"unlock_minutes\":$EXAM_UNLOCK_MINUTES,\"reward_mode\":\"$REWARD_MODE\"}"
	fi
	_now=$(exam_now)
	_cd=$(exam_cooldown_until)
	if [ "$_cd" -gt "$_now" ]; then
		exam_error 429 'cooldown'
	fi
	if [ "$(exam_daily_count)" -ge "$EXAM_MAX_ATTEMPTS_PER_DAY" ]; then
		exam_error 429 'daily_limit'
	fi
	exam_rate_allow paper 10 60 || exam_error 429 'rate_limited'
	exam_fetch_paper 0
	_rc=$?
	if [ "$_rc" -ne 0 ]; then
		# 缓存空 → 回退本地题库（保留 bank_customized 门禁；由 portal JS 切到 legacy quiz CGI）
		exam_reply 200 '{"ok":false,"code":"bank_fallback","mode":"bank"}'
	fi
	_pid=$(jsonfilter -i "$EXAM_PAPER_CACHE" -e '@.paper_id' 2>/dev/null | head -n 1)
	_ptok=$(jsonfilter -i "$EXAM_PAPER_CACHE" -e '@.paper_token' 2>/dev/null | head -n 1)
	_adir=$(exam_attempt_create "$_ptok" "$_pid") || exam_error 503 'internal_error'
	[ -r "$KIDS_LIB_DIR/event.sh" ] && event_emit exam.start low "{\"paper_id\":\"$(json_escape "$_pid")\",\"ip\":\"$(json_escape "$QUIZ_IP")\"}" "exam.start.$_pid" >/dev/null 2>&1 || true
	exam_attempt_load "$_adir" || exam_error 503 'internal_error'
	# F12/F13：题目与题数取本次 attempt 绑定的试卷快照（并发拉卷/轮换时不串卷）；
	# 题数以真实试卷为准（合法云卷 1..20 题均可交卷，不再硬比 exam_question_count）。
	_qsrc="$_adir/paper.json"
	[ -s "$_qsrc" ] || _qsrc="$EXAM_PAPER_CACHE"
	_qjson=$(jsonfilter -i "$_qsrc" -e '@.questions' 2>/dev/null)
	[ -n "$_qjson" ] || exam_error 503 'paper_invalid'
	_qn=$(jsonfilter -i "$_qsrc" -e '@.questions[*].id' 2>/dev/null | wc -l | tr -d ' ')
	is_uint "$_qn" || _qn=0
	[ "$_qn" -ge 1 ] && [ "$_qn" -le 20 ] || exam_error 503 'paper_invalid'
	exam_reply 200 "$(printf '{"ok":true,"mode":"paper","paper_id":"%s","paper_token":"%s","started_at":%s,"expires_at":%s,"duration_sec":%s,"question_count":%s,"total_score":%s,"pass_score":%s,"unlock_minutes":%s,"questions":%s}' \
		"$(json_escape "$_pid")" "$(json_escape "$_ptok")" "$_started" "$_expires" "$EXAM_DURATION_SEC" \
		"$_qn" "$EXAM_TOTAL_SCORE" "$EXAM_PASS_SCORE" "$EXAM_UNLOCK_MINUTES" "$_qjson")"
}

exam_handle_submit() {
	_now=$(exam_now)
	exam_rate_allow submit 30 60 || exam_error 429 'rate_limited'
	_body="$EXAM_TMP_DIR/submit.$$"
	if [ "${CONTENT_LENGTH:-0}" -gt 8192 ] 2>/dev/null; then
		exam_error 413 'body_too_large'
	fi
	head -c "${CONTENT_LENGTH:-0}" >"$_body" 2>/dev/null || true
	chmod 600 "$_body" 2>/dev/null || true
	_pid=$(jsonfilter -i "$_body" -e '@.paper_id' 2>/dev/null | head -n 1)
	_ptok=$(jsonfilter -i "$_body" -e '@.paper_token' 2>/dev/null | head -n 1)
	[ -n "$_pid" ] && [ -n "$_ptok" ] || {
		rm -f "$_body" 2>/dev/null
		exam_error 400 'invalid_request'
	}
	case "$_ptok" in '' | *[!A-Za-z0-9._-]*) rm -f "$_body"; exam_error 400 'invalid_request' ;; esac
	_adir=$(exam_attempt_path "$_ptok")
	if ! exam_attempt_load "$_adir"; then
		rm -f "$_body" 2>/dev/null
		exam_error 409 'replay'
	fi
	_saved_pid=$(head -n 1 "$_adir/paper_id" 2>/dev/null | tr -d ' \n')
	[ "$_saved_pid" = "$_pid" ] || {
		rm -f "$_body" 2>/dev/null
		exam_error 409 'replay'
	}
	# F11/F12：判分优先使用 attempt 绑定的试卷快照；旧 attempt 无快照时用全局缓存补齐（升级兼容）
	_paperf="$_adir/paper.json"
	if [ ! -s "$_paperf" ] && [ -s "$EXAM_PAPER_CACHE" ]; then
		cp "$EXAM_PAPER_CACHE" "$_paperf" 2>/dev/null && chmod 600 "$_paperf" 2>/dev/null || true
	fi
	[ -s "$_paperf" ] || {
		rm -f "$_body" 2>/dev/null
		exam_error 503 'paper_invalid'
	}
	if [ "$_now" -gt "$_expires" ]; then
		exam_attempt_consume "$_adir" >/dev/null 2>&1 || true
		rm -f "$_body" 2>/dev/null
		exam_error 408 'expired'
	fi
	_cd=$(exam_cooldown_until)
	if [ "$_cd" -gt "$_now" ]; then
		rm -f "$_body" 2>/dev/null
		exam_error 429 'cooldown'
	fi
	if [ "$(exam_daily_count)" -ge "$EXAM_MAX_ATTEMPTS_PER_DAY" ]; then
		exam_attempt_consume "$_adir" >/dev/null 2>&1 || true
		rm -f "$_body" 2>/dev/null
		exam_error 429 'daily_limit'
	fi
	# F12：判分前确认 attempt 快照仍是合法试卷；F13：以真实题数（1..20）校验答案数量
	exam_validate_paper "$_paperf" || {
		rm -f "$_body" 2>/dev/null
		exam_error 503 'paper_invalid'
	}
	_qcount=$(jsonfilter -i "$_paperf" -e '@.questions[*].id' 2>/dev/null | wc -l | tr -d ' ')
	is_uint "$_qcount" || _qcount=0
	[ "$_qcount" -ge 1 ] && [ "$_qcount" -le 20 ] || {
		rm -f "$_body" 2>/dev/null
		exam_error 503 'paper_invalid'
	}
	# answers 数组（必填；浏览器逐题提交，客户端 score/pass 字段被忽略）
	_ans_n=$(jsonfilter -i "$_body" -e '@.answers[*]' 2>/dev/null | wc -l | tr -d ' ')
	[ "$_ans_n" -eq "$_qcount" ] || {
		rm -f "$_body" 2>/dev/null
		exam_error 400 'invalid_request'
	}
	# 解密答案（浏览器/日志/遥测永远拿不到 key/cipher）
	_ans_plain="$EXAM_TMP_DIR/answers.$$"
	exam_decrypt_answers "$_paperf" "$_ans_plain"
	_rc=$?
	if [ "$_rc" -eq 2 ] || [ "$_rc" -eq 3 ]; then
		rm -f "$_body" "$_ans_plain" 2>/dev/null
		exam_error 503 'paper_invalid'
	fi
	# 把浏览器 answers[] 写到临时行文件，交给 exam_score（与 qids 顺序一致）
	_leadf="$EXAM_TMP_DIR/chosen.$$"
	jsonfilter -i "$_body" -e '@.answers[*]' 2>/dev/null >"$_leadf" || true
	_score=$(exam_score "$_paperf" "$_leadf" "$_ans_plain")
	is_uint "$_score" || _score=0
	[ "$_score" -le "$EXAM_TOTAL_SCORE" ] || _score=0
	rm -f "$_body" "$_ans_plain" "$_leadf" 2>/dev/null
	_pass=0
	[ "$_score" -ge "$EXAM_PASS_SCORE" ] && _pass=1

	if [ "$_pass" -ne 1 ]; then
		# 未通过：消费 attempt + 当日计数 + 清缓存 + 上报/冷却（与既有语义一致）
		exam_attempt_consume "$_adir" >/dev/null 2>&1 || true
		exam_daily_inc >/dev/null 2>&1 || true
		rm -f "$EXAM_PAPER_CACHE" "$EXAM_PAPER_META" 2>/dev/null
		_attempts_used=$(exam_daily_count)
		_attempts_left=$((EXAM_MAX_ATTEMPTS_PER_DAY - _attempts_used))
		exam_report_result "$_pid" "$_score" 0 >/dev/null 2>&1 || true
		if [ -r "$KIDS_LIB_DIR/event.sh" ]; then
			event_emit exam.fail low "{\"paper_id\":\"$(json_escape "$_pid")\",\"score\":$_score}" "exam.$_pid" >/dev/null 2>&1 || true
		fi
		exam_set_cooldown $((EXAM_COOLDOWN_MINUTES * 60)) >/dev/null 2>&1 || true
		exam_attempt_cleanup_old
		exam_reply 200 "{\"ok\":false,\"code\":\"not_passed\",\"score\":$_score,\"required\":$EXAM_PASS_SCORE,\"cooldown_seconds\":$((EXAM_COOLDOWN_MINUTES * 60)),\"attempts_left\":$_attempts_left}"
	fi

	# F14：通过时先解锁，解锁成功后才消费 attempt / 计数 / 删缓存 / 上报。
	# 解锁失败（net.block 导致 quiz_enabled=0、动作锁 busy、nft 失败等）保留 attempt 与答案快照，
	# 请求方可用同一 paper_token 重试（不会出现“已通过但未放行且不可重试”）。
	# 本地权威判分通过：动作内原子校验 quiz_enabled=1 && state∈{locked,answering}
	state_init >/dev/null 2>&1 || exam_reply 500 '{"ok":false,"code":"unlock_failed","retryable":true}'
	state_reconcile >/dev/null 2>&1 || true
	state_load 2>/dev/null
	_ep_mode=$(uci -q get kids-remote.main.quiz_reward_mode 2>/dev/null || echo block)
	quiz_reward_decide "$EXAM_UNLOCK_MINUTES" "$_ep_mode"
	if [ "$REWARD_KIND" = blocked ]; then
		exam_reply 409 "{\"ok\":false,\"code\":\"already_unlocked\",\"expires_at\":$S_EXPIRES_AT,\"unlock_minutes\":$EXAM_UNLOCK_MINUTES,\"reward_mode\":\"$REWARD_MODE\",\"score\":$_score,\"required\":$EXAM_PASS_SCORE,\"retryable\":true}"
	fi
	_arc=0
	if [ "$REWARD_KIND" = halve ] && [ "$REWARD_SECONDS" -le 0 ]; then
		_arc=0
	elif [ "$REWARD_KIND" = halve ]; then
		sh "$KIDS_ACTION_DIR/quiz.unlock.sh" --from-portal --extend --seconds "$REWARD_SECONDS" >/dev/null 2>&1
		_arc=$?
	else
		sh "$KIDS_ACTION_DIR/quiz.unlock.sh" --from-portal --seconds "$REWARD_SECONDS" >/dev/null 2>&1
		_arc=$?
	fi
	if [ "$_arc" -eq 236 ] || [ "$_arc" -eq 238 ]; then
		exam_reply 409 "{\"ok\":false,\"code\":\"unlock_denied\",\"score\":$_score,\"required\":$EXAM_PASS_SCORE,\"retryable\":true}"
	fi
	if [ "$_arc" -ne 0 ]; then
		exam_reply 500 "{\"ok\":false,\"code\":\"unlock_failed\",\"score\":$_score,\"retryable\":true}"
	fi

	# 解锁成功：消费 attempt（快照随 used 清除）、计数、清答案缓存、上报/事件
	exam_attempt_consume "$_adir" >/dev/null 2>&1 || log_warn 'exam: unlock succeeded but attempt consume failed (replay will be rejected by state)'
	exam_daily_inc >/dev/null 2>&1 || true
	rm -f "$EXAM_PAPER_CACHE" "$EXAM_PAPER_META" 2>/dev/null
	_attempts_used=$(exam_daily_count)
	_attempts_left=$((EXAM_MAX_ATTEMPTS_PER_DAY - _attempts_used))
	exam_report_result "$_pid" "$_score" 1 >/dev/null 2>&1 || true
	if [ -r "$KIDS_LIB_DIR/event.sh" ]; then
		event_emit exam.pass low "{\"paper_id\":\"$(json_escape "$_pid")\",\"score\":$_score}" "exam.$_pid" >/dev/null 2>&1 || true
	fi
	exam_clear_cooldown
	exam_attempt_cleanup_old
	_ex=$(sed -n 's/^.*"expires_at":\([0-9][0-9]*\).*$/\1/p' "${KIDS_STATE_FILE:-/etc/kids-remote/state.json}" 2>/dev/null | head -n 1)
	is_uint "$_ex" || _ex=0
	exam_reply 200 "{\"ok\":true,\"passed\":true,\"score\":$_score,\"required\":$EXAM_PASS_SCORE,\"unlock_minutes\":$EXAM_UNLOCK_MINUTES,\"expires_at\":$_ex,\"attempts_left\":$_attempts_left}"
}

exam_attempt_cleanup_old() {
	_now=$(exam_now)
	for _d in "$EXAM_ATTEMPTS_DIR"/*; do
		[ -d "$_d" ] || continue
		_e=$(head -n 1 "$_d/expires" 2>/dev/null | tr -d ' \n')
		is_uint "$_e" || _e=0
		[ "$_e" -lt $((_now - 86400)) ] && rm -rf "$_d" 2>/dev/null
	done
	return 0
}

exam_main() {
	config_load
	quiz_config
	_cfg=$?
	if [ "$_cfg" -eq 1 ] || [ "${QUIZ_PORTAL_ENABLED:-0}" != 1 ]; then
		exam_error 403 'portal_disabled'
	elif [ "$_cfg" -ne 0 ]; then
		exam_error 503 'config_invalid'
	fi
	exam_ensure_dirs || exam_error 503 'internal_error'
	case "${REQUEST_METHOD:-}" in
		GET | POST)
			quiz_lock_acquire || exam_error 503 'lock_unavailable'
			trap 'quiz_lock_release' EXIT
			;;
	esac
	_query=${QUERY_STRING:-}
	_op=''
	case "$_query" in
		op=*) _op=${_query#op=}; _op=${_op%%&*} ;;
	esac
	case "${REQUEST_METHOD:-}" in
		GET)
			case "$_op" in
				config) exam_handle_config ;;
				paper) exam_handle_paper ;;
				'') exam_handle_config ;;
				*) exam_error 404 'invalid_op' ;;
			esac
			;;
		POST)
			case "$_op" in
				submit) exam_handle_submit ;;
				*) exam_error 404 'invalid_op' ;;
			esac
			;;
		*) exam_error 405 'invalid_method' ;;
	esac
}
