#!/usr/bin/env bash
# =============================================================================
# kids-remote · 本地答题页（M4b / quiz portal）测试
#
# 本文件由 tests/run-tests.sh source（共享其断言/环境辅助/begin_test env），
# 覆盖：
#   * portal 默认关闭时 CGI 拒绝（403，防"仅为端口不启动但 CGI 可被绕过"）；
#   * GET 出题：无 answer 字段、题数/通过阈值、HMAC 令牌与题目 id 绑定；
#   * POST 判题：正确答案 → 受控动作 quiz.unlock → state unlocked + nft allowed；
#     错误答案 → 不解锁、失败计数、/run 限速文件 600；
#   * 令牌篡改/过期/重放 → 401/409；超长/非法参数/错误方法 → 413/400/405/415；
#   * 每 IP 失败限速 429（窗口过后恢复）；题库缺失/损坏/过小 → 可读错误且不解锁；
#     quiz.key 缺失 → fail-closed（crypto_unavailable）；
#   * captive redirect 开关：默认 nft 无 redirect 规则，开启后 locked 态有受控
#     `tcp dport 80 ... redirect to :8080`，放行态不残留；
#   * 静态资源/默认题库/init.d/Makefile 打包接线。
# =============================================================================

QUIZ_CGI="$ROOT/files/usr/share/kids-remote/cgi-bin/quiz"
QUIZ_WEB="$ROOT/files/usr/share/kids-remote/www"
QUIZ_PORTAL_CGI_OUT=''
QUIZ_PORTAL_CGI_RC=0
QUIZ_PORTAL_STATUS=''
QUIZ_PORTAL_BODY=''

# ---------------------------------------------------------------------------
# 辅助
# ---------------------------------------------------------------------------
write_quiz_key() {
	if command -v openssl >/dev/null 2>&1; then
		openssl rand -hex 32 >"$T/quiz.key" 2>/dev/null
	fi
	[ -s "$T/quiz.key" ] || printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n' >"$T/quiz.key"
	chmod 600 "$T/quiz.key"
}

write_quiz_bank() { # 默认 6 题，答案 A A A B C D（可传 6 个字母覆盖）
	local letters=${1:-AAABCD}
	[ "${#letters}" -ge 6 ] || letters='AAABCD'
	{
		printf '{"version":1,"questions":[\n'
		local i qid letter
		for i in 0 1 2 3 4 5; do
			qid="q$((i + 1))"
			letter=$(printf '%s' "$letters" | cut -c$((i + 1)))
			case "$letter" in [A-D]) : ;; *) letter=A ;; esac
			[ "$i" -gt 0 ] && printf ',\n'
			printf '{"id":"%s","text":"测试题 %s","options":["甲","乙","丙","丁"],"answer":"%s"}' \
				"$qid" "$((i + 1))" "$letter"
		done
		printf '\n]}\n'
	} >"$T/questions.json"
	chmod 600 "$T/questions.json"
}

enable_portal() { # [answers-letters]
	write_quiz_key
	write_quiz_bank "${1:-AAABCD}"
	set_uci quiz_portal_enabled 1
	# P1-1：题库为测试自建题库，需显式确认已替换（默认题库演示另见 allow-default 用例）
	set_uci quiz_bank_customized 1
	set_uci quiz_allow_default_bank 0
	set_uci quiz_portal_questions_file "$T/questions.json"
	enable_quiz_mode_state
}

quiz_answer_for() { # qid -> 默认题库正确答案（与 write_quiz_bank 默认 AAABCD 对齐）
	case "$1" in
		q4) printf B ;;
		q5) printf C ;;
		q6) printf D ;;
		*) printf A ;;
	esac
}

wrong_answer_for() { # qid -> 一个不等于正确答案的字母
	case "$(quiz_answer_for "$1")" in
		A) printf B ;;
		*) printf A ;;
	esac
}

quiz_token_qids() { printf '%s' "$1" | cut -d. -f5; }

build_answers() { # token correct|wrong
	local token=$1 mode=$2 qid letter out=''
	for qid in $(quiz_token_qids "$token" | tr '-' ' '); do
		if [ "$mode" = correct ]; then
			letter=$(quiz_answer_for "$qid")
		else
			letter=$(wrong_answer_for "$qid")
		fi
		out="${out}${out:+,}${qid}:${letter}"
	done
	printf '%s' "$out"
}

quiz_post_body() { # token answers
	printf '{"token":"%s","answers":"%s"}' "$1" "$2"
}

run_cgi() { # method [content-type] [body]
	local method=$1 ctype=${2:-} body=${3:-}
	(
		cd "$T" || exit 1
		export REQUEST_METHOD="$method" CONTENT_TYPE="$ctype" CONTENT_LENGTH="${#body}" \
			REMOTE_ADDR="${CGI_REMOTE_ADDR:-192.0.2.10}" REQUEST_URI='/' \
			SERVER_PROTOCOL='HTTP/1.1' GATEWAY_INTERFACE='CGI/1.1'
		printf '%s' "$body" | timeout 60 sh "$QUIZ_CGI" >"$T/cgi.out" 2>"$T/cgi.err"
	)
	QUIZ_PORTAL_CGI_RC=$?
	QUIZ_PORTAL_CGI_OUT=$(cat "$T/cgi.out" 2>/dev/null)
	QUIZ_PORTAL_STATUS=$(printf '%s\n' "$QUIZ_PORTAL_CGI_OUT" | head -n 1)
	QUIZ_PORTAL_BODY=$(printf '%s\n' "$QUIZ_PORTAL_CGI_OUT" | tail -n 1)
}

cgi_json_has() { # fragment label
	case "$QUIZ_PORTAL_BODY" in
		*"$1"*) return 0 ;;
	esac
	tfail "$2: body missing [$1]: $QUIZ_PORTAL_BODY"
}

cgi_json_lacks() { # fragment label
	case "$QUIZ_PORTAL_BODY" in
		*"$1"*) tfail "$2: body should not contain [$1]: $QUIZ_PORTAL_BODY" ;;
	esac
	return 0
}

cgi_code_is() { # expected label
	case "$QUIZ_PORTAL_BODY" in
		*"\"code\":\"$1\""*) return 0 ;;
	esac
	tfail "$2: expected code [$1], body=$QUIZ_PORTAL_BODY"
}

cgi_status_is() { # expected label
	case "$QUIZ_PORTAL_STATUS" in
		"Status: $1"*) return 0 ;;
	esac
	tfail "$2: expected status [$1], got [$QUIZ_PORTAL_STATUS]"
}

cgi_get_token() { printf '%s\n' "$QUIZ_PORTAL_CGI_OUT" | sed -n 's/.*"token":"\([A-Za-z0-9._-]*\)".*/\1/p'; }

# 直接写入「答题模式开启（answering, quiz_enabled=1）」状态文件（不触发 nft），
# 供 portal 放行路径测试使用；P1-3 要求 quiz_enabled=1 才允许 --from-portal 解锁。
enable_quiz_mode_state() {
	printf '{"v":%s,"state":"answering","quiz_enabled":%s,"expires_at":0,"expires_mono":0,"updated_at":%s}\n' \
		"1" "1" "1765500000" >"$KIDS_STATE_FILE" 2>/dev/null || true
	chmod 600 "$KIDS_STATE_FILE" 2>/dev/null || true
}

# 后台并发执行 CGI（用于 P1-2 并发限速测试）；body 通过 stdin 传入
run_cgi_bg() { # outfile method content-type body
	local _out=$1 _m=$2 _ct=$3 _b=$4
	(
		cd "$T" || exit 1
		export REQUEST_METHOD="$_m" CONTENT_TYPE="$_ct" CONTENT_LENGTH="${#_b}" \
			REMOTE_ADDR="${CGI_REMOTE_ADDR:-192.0.2.10}" REQUEST_URI='/' \
			SERVER_PROTOCOL='HTTP/1.1' GATEWAY_INTERFACE='CGI/1.1'
		printf '%s' "$_b" | timeout 60 sh "$QUIZ_CGI" >"$_out" 2>&1
	) &
}

# 按指定题库 JSON + token 的 qids 生成全对答案串（P1-1 演示题库用例）
build_answers_from_bank() { # token bankfile
	node -e '
		const fs = require("fs")
		const token = process.argv[1]
		const bank = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
		const byId = Object.fromEntries(bank.questions.map((q) => [q.id, q.answer]))
		const qids = token.split(".")[4].split("-")
		process.stdout.write(qids.map((q) => q + ":" + byId[q]).join(","))
	' "$1" "$2"
}

quiz_state_json() { cat "$KIDS_STATE_FILE" 2>/dev/null || true; }

quiz_state_field() { # field
	sed -n "s/.*\"$1\":\(\"[^\"]*\"\|[0-9]*\).*/\1/p" "$KIDS_STATE_FILE" 2>/dev/null | head -n 1 | tr -d '"'
}

# ---------------------------------------------------------------------------
# 测试
# ---------------------------------------------------------------------------
test_quiz_portal_disabled_by_default() {
	# 未 enable：init.d 不会起 uhttpd，CGI 自身也必须 fail-closed
	run_cgi GET
	cgi_status_is '403' 'portal disabled GET status'
	cgi_code_is 'portal_disabled' 'portal disabled GET code'
	run_cgi POST 'application/json' '{"token":"x","answers":"y"}'
	cgi_code_is 'portal_disabled' 'portal disabled POST code'
	tassert_eq 0 "$(nft_f_count)" 'portal disabled: no nft calls'
	[ -f "$KIDS_STATE_FILE" ] && tfail 'portal disabled: state file must not be created'
	return 0
}

test_quiz_get_no_answers_and_token_bound() {
	enable_portal
	run_cgi GET
	cgi_status_is '200' 'GET status'
	cgi_json_has '"ok":true' 'GET ok'
	cgi_json_has '"required":5' 'GET required (default 5, all-correct to pass)'
	cgi_json_has '"question_count":5' 'GET question_count'
	cgi_json_lacks '"answer"' 'GET must not leak answer field'
	cgi_json_lacks 'answer' 'GET must not mention answer at all'
	local token
	token=$(cgi_get_token)
	[ -n "$token" ] || {
		tfail 'GET token missing'
		return 0
	}
	# 令牌结构：v1.issued.expires.nonce.qids.sig
	local ver issued expires nonce qids sig
	IFS='.' read -r ver issued expires nonce qids sig <<<"$token"
	tassert_eq 'v1' "$ver" 'token version'
	tassert_eq 16 "${#nonce}" 'token nonce length'
	tassert_eq 64 "${#sig}" 'token sig length'
	case "$sig" in *[!0-9a-f]*) tfail 'token sig not hex' ;; esac
	tassert_eq 5 "$(printf '%s' "$qids" | awk -F- '{print NF}')" 'token binds 5 question ids'
	# 响应题目 id 顺序必须与令牌绑定一致（防换题）
	local ids
	ids=$(printf '%s' "$QUIZ_PORTAL_BODY" | grep -o '"id":"[a-z0-9]*"' | sed -e 's/"id":"//' -e 's/"$//' | tr '\n' ' ')
	tassert_eq "$(printf '%s' "$qids" | tr '-' ' ') " "$ids" 'GET question ids equal token qids'
	# 独立重算 HMAC，验证签名确由 quiz.key 产生（不是随便字符串）
	local expect
	expect=$(printf '%s' "v1.$issued.$expires.$nonce.$qids" |
		openssl dgst -sha256 -mac HMAC -macopt "hexkey:$(cat "$T/quiz.key")" 2>/dev/null |
		sed -n 's/^.*= //p')
	tassert_eq "$expect" "$sig" 'token HMAC verified with quiz.key'
	tassert_eq 0 "$(nft_f_count)" 'GET must not touch nft'
	# 静态页/JS 本身也不能含答案字段
	tassert_file_not_contains "$QUIZ_WEB/app.js" '"answer"' 'app.js must not contain an answer field'
	tassert_file_not_contains "$QUIZ_WEB/index.html" '"answer"' 'index.html must not contain an answer field'
}

test_quiz_post_correct_unlocks() {
	enable_portal
	run_cgi GET
	local token answers body
	token=$(cgi_get_token)
	answers=$(build_answers "$token" correct)
	body=$(quiz_post_body "$token" "$answers")
	run_cgi POST 'application/json' "$body"
	cgi_status_is '200' 'correct POST status'
	cgi_json_has '"ok":true' 'correct POST ok'
	cgi_json_has '"correct":5' 'correct POST correct=5'
	cgi_json_has '"expires_at":1765500900' 'correct POST expires_at'
	# state：unlocked，expires_at = now + quiz_unlock_minutes(15)*60
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'correct POST -> state unlocked'
	tassert_eq $((1765500000 + 900)) "$S_EXPIRES_AT" 'correct POST -> expiry = now + 15m'
	# nft：最近一次 -f 的是 allowed 模板（无 drop 规则）
	[ -f "$KIDS_NFT_DIR/active.nft" ] || {
		tfail 'correct POST: active.nft not rendered'
		return 0
	}
	tassert_file_not_contains "$KIDS_NFT_DIR/active.nft" 'forward drop' 'unlocked ruleset has no drop'
	tassert_file_contains "$KIDS_NFT_DIR/active.nft" 'policy accept' 'unlocked ruleset accepts'
	# 受控动作确实被调用（HTTP 层与动作层隔离）
	logger_has 'quiz.unlock done' || tfail 'CGI did not invoke quiz.unlock action'
}

test_quiz_post_wrong_does_not_unlock() {
	enable_portal
	run_cgi GET
	local token answers body
	token=$(cgi_get_token)
	answers=$(build_answers "$token" wrong)
	body=$(quiz_post_body "$token" "$answers")
	run_cgi POST 'application/json' "$body"
	cgi_status_is '200' 'wrong POST status'
	cgi_json_has '"code":"not_passed"' 'wrong POST code'
	cgi_json_has '"correct":0' 'wrong POST correct=0'
	state_load
	tassert_eq 'answering' "$S_STATE" 'wrong POST keeps answering (no unlock)'
	tassert_eq 0 "$(nft_f_count)" 'wrong POST: no nft calls'
	local unlocked_logs
	unlocked_logs=$(grep -c 'quiz.unlock done' "$MOCK_LOGGER_LOG" 2>/dev/null || true)
	tassert_eq 0 "${unlocked_logs:-0}" 'wrong POST: action not invoked'
	# 失败计数写入 /run，且文件 600
	local ratef mode
	ratef=$(ls "$KIDS_RUN_DIR/quiz_rate"/* 2>/dev/null | head -n 1)
	[ -n "$ratef" ] || {
		tfail 'wrong POST: rate file missing'
		return 0
	}
	mode=$(stat -c '%a' "$ratef" 2>/dev/null)
	tassert_eq 600 "$mode" 'rate file mode 600'
}

test_quiz_token_tamper_rejected() {
	enable_portal
	run_cgi GET
	local token last new tampered body
	token=$(cgi_get_token)
	last=${token: -1}
	if [ "$last" = 0 ]; then new=1; else new=0; fi
	tampered="${token%?}$new"
	body=$(quiz_post_body "$tampered" "$(build_answers "$token" correct)")
	run_cgi POST 'application/json' "$body"
	cgi_status_is '401' 'tampered token status'
	cgi_code_is 'invalid_token' 'tampered token code'
	state_load
	tassert_eq 'answering' "$S_STATE" 'tampered token keeps answering (no unlock)'
	tassert_eq 0 "$(nft_f_count)" 'tampered token: no nft calls'
	# 结构可解析但签名是假的（全 0 sig）→ 401
	local issued expires nonce qids _sig zero_sig
	IFS='.' read -r _v issued expires nonce qids _sig <<<"$token"
	zero_sig=$(printf '0%.0s' $(seq 1 64))
	body=$(quiz_post_body "v1.$issued.$expires.$nonce.$qids.$zero_sig" "$(build_answers "$token" correct)")
	run_cgi POST 'application/json' "$body"
	cgi_status_is '401' 'fake signature status'
	cgi_code_is 'invalid_token' 'fake signature code'
}

test_quiz_token_expired_and_reused() {
	enable_portal
	local saved_now=$KIDS_NOW_OVERRIDE token answers body
	run_cgi GET
	token=$(cgi_get_token)
	answers=$(build_answers "$token" correct)
	# 过期 +301s（token_ttl=300）
	export KIDS_NOW_OVERRIDE=$((saved_now + 301))
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$answers")"
	cgi_status_is '401' 'expired token status'
	cgi_code_is 'token_expired' 'expired token code'
	export KIDS_NOW_OVERRIDE=$saved_now
	# 新令牌首次通过；同一令牌再次提交 → 一次性 nonce 拒绝
	run_cgi GET
	token=$(cgi_get_token)
	answers=$(build_answers "$token" correct)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$answers")"
	cgi_json_has '"ok":true' 'fresh token pass'
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$answers")"
	cgi_status_is '409' 'replayed token status'
	cgi_code_is 'token_reused' 'replayed token code'
}

test_quiz_body_limits_and_methods() {
	enable_portal
	local big
	big=$(printf 'x%.0s' $(seq 1 1500))
	run_cgi POST 'application/json' "$big"
	cgi_status_is '413' 'oversized body status'
	cgi_code_is 'body_too_large' 'oversized body code'
	run_cgi POST 'text/plain' '{"token":"x","answers":"y"}'
	cgi_status_is '415' 'wrong content-type status'
	cgi_code_is 'invalid_content_type' 'wrong content-type code'
	run_cgi PUT
	cgi_status_is '405' 'PUT status'
	cgi_code_is 'invalid_method' 'PUT code'
	run_cgi POST 'application/json' ''
	cgi_status_is '400' 'empty body status'
	cgi_code_is 'invalid_request' 'empty body code'
}

test_quiz_post_invalid_params_rejected() {
	enable_portal
	local token
	# 选项字母越界（每个 case 都用新令牌：合法令牌一旦提交即消耗一次性 nonce）
	run_cgi GET
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" 'q1:Z,q2:A,q3:A,q4:B,q5:C')"
	cgi_status_is '400' 'invalid answer letter status'
	cgi_code_is 'invalid_request' 'invalid answer letter code'
	# 多余字段（严格重建比对）
	run_cgi GET
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "{\"token\":\"$token\",\"answers\":\"q1:A\",\"x\":\"y\"}"
	cgi_status_is '400' 'extra field status'
	cgi_code_is 'invalid_request' 'extra field code'
	# 题号与令牌不一致（交换前两题顺序；确定性构造，避免随机题序恰好匹配）
	run_cgi GET
	token=$(cgi_get_token)
	local qids swapped a b rest
	qids=$(quiz_token_qids "$token")
	a=${qids%%-*}
	rest=${qids#*-}
	b=${rest%%-*}
	swapped="$b-$a"
	[ "$rest" = "$b" ] || swapped="$b-$a-${rest#*-}"
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(printf '%s' "$swapped" | tr '-' ',' | sed 's/,/:A,/g; s/$/:A/')")"
	cgi_status_is '400' 'qid mismatch status'
	state_load
	tassert_eq 'answering' "$S_STATE" 'invalid params keeps answering (no unlock)'
	tassert_eq 0 "$(nft_f_count)" 'invalid params: no nft calls'
}

test_quiz_rate_limit_429_and_prune() {
	enable_portal
	set_uci quiz_rate_max_fails 2
	set_uci quiz_rate_window 300
	local saved_now=$KIDS_NOW_OVERRIDE i token answers
	i=1
	while [ "$i" -le 2 ]; do
		run_cgi GET
		token=$(cgi_get_token)
		answers=$(build_answers "$token" wrong)
		run_cgi POST 'application/json' "$(quiz_post_body "$token" "$answers")"
		cgi_json_has '"code":"not_passed"' "wrong attempt $i"
		i=$((i + 1))
	done
	# 第 3 次（即使带合法新令牌）在限速窗口内直接 429
	run_cgi GET
	token=$(cgi_get_token)
	answers=$(build_answers "$token" wrong)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$answers")"
	cgi_status_is '429' 'rate limited status'
	cgi_code_is 'rate_limited' 'rate limited code'
	tassert_contains "$QUIZ_PORTAL_CGI_OUT" 'Retry-After: 300' 'rate limit Retry-After header'
	# 窗口过后自动恢复（滑动窗口按失败时间过滤）
	export KIDS_NOW_OVERRIDE=$((saved_now + 301))
	run_cgi GET
	token=$(cgi_get_token)
	answers=$(build_answers "$token" wrong)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$answers")"
	cgi_json_has '"code":"not_passed"' 'rate limit window pruned'
	export KIDS_NOW_OVERRIDE=$saved_now
}

test_quiz_bank_missing_or_corrupt() {
	enable_portal
	# 缺失：可读错误 + 不泄露内部路径
	mv "$T/questions.json" "$T/questions.hidden"
	run_cgi GET
	cgi_status_is '503' 'missing bank status'
	cgi_code_is 'bank_unavailable' 'missing bank code'
	case "$QUIZ_PORTAL_BODY" in
		*questions.json* | */etc/*) tfail 'bank error leaks internal path' ;;
	esac
	mv "$T/questions.hidden" "$T/questions.json"
	# 损坏：先拿到合法令牌，再破坏题库，POST 必须 503 且不解锁
	run_cgi GET
	local token
	token=$(cgi_get_token)
	printf '{broken json' >"$T/questions.json"
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" correct)")"
	cgi_status_is '503' 'corrupt bank status'
	cgi_code_is 'bank_invalid' 'corrupt bank code'
	state_load
	tassert_eq 'answering' "$S_STATE" 'corrupt bank keeps answering (no unlock)'
	# 题库过小（< required）也可读报错
	printf '{"version":1,"questions":[{"id":"q1","text":"只有一题","options":["甲","乙","丙","丁"],"answer":"A"}]}\n' >"$T/questions.json"
	run_cgi GET
	cgi_status_is '503' 'small bank status'
	cgi_code_is 'bank_too_small' 'small bank code'
}

test_quiz_key_missing_fails_closed() {
	enable_portal
	rm -f "$T/quiz.key"
	run_cgi GET
	cgi_status_is '503' 'missing quiz.key status'
	cgi_code_is 'crypto_unavailable' 'missing quiz.key code'
	state_load
	tassert_eq 'answering' "$S_STATE" 'missing quiz.key keeps answering (no unlock)'
}

test_captive_redirect_default_off() {
	run_action net.block.sh
	tassert_eq 0 "$ACTION_RC" 'captive off: net.block rc'
	[ -f "$KIDS_NFT_DIR/active.nft" ] || {
		tfail 'captive off: active.nft missing'
		return 0
	}
	tassert_file_not_contains "$KIDS_NFT_DIR/active.nft" 'redirect' 'captive off: no redirect rules'
	tassert_file_not_contains "$KIDS_NFT_DIR/active.nft" 'fib daddr' 'captive off: no fib rule'
	tassert_file_not_contains "$KIDS_NFT_DIR/active.nft" 'captive' 'captive off: no nat chain'
}

test_captive_redirect_enabled_controlled() {
	# T23：captive 渲染要求 portal 同步开启（否则视为误配置，不渲染）
	set_uci quiz_portal_enabled 1
	set_uci quiz_captive_redirect 1
	set_uci quiz_captive_if br-lan
	set_uci quiz_portal_port 8080
	run_action net.block.sh
	tassert_eq 0 "$ACTION_RC" 'captive on: net.block rc'
	[ -f "$KIDS_NFT_DIR/active.nft" ] || {
		tfail 'captive on: active.nft missing'
		return 0
	}
	tassert_file_contains "$KIDS_NFT_DIR/active.nft" 'add chain inet kids_remote captive' 'captive on: nat chain'
	tassert_file_contains "$KIDS_NFT_DIR/active.nft" 'iifname "br-lan" tcp dport 80' 'captive on: LAN iface + tcp/80'
	tassert_file_contains "$KIDS_NFT_DIR/active.nft" 'fib daddr type != local' 'captive on: excludes router-local'
	tassert_file_contains "$KIDS_NFT_DIR/active.nft" 'redirect to :8080' 'captive on: redirect to portal port'
	tassert_file_not_contains "$KIDS_NFT_DIR/active.nft" '@CAPTIVE' 'captive on: placeholders rendered'
	# 放行态不得残留 redirect（避免放行时仍劫持 HTTP）
	run_action net.allow.sh
	tassert_eq 0 "$ACTION_RC" 'captive on: net.allow rc'
	tassert_file_not_contains "$KIDS_NFT_DIR/active.nft" 'redirect' 'unlocked: no redirect residue'
}

test_quiz_portal_assets_and_wiring() {
	local f
	for f in "$QUIZ_WEB/index.html" "$QUIZ_WEB/app.js" "$QUIZ_WEB/style.css" \
		"$QUIZ_WEB/cgi-bin/quiz" "$ROOT/files/usr/share/kids-remote/cgi-bin/quiz" \
		"$ROOT/files/etc/kids-remote/questions.json" \
		"$ROOT/files/etc/uci-defaults/95-kids-quiz-portal"; do
		tassert_file_exists "$f" "portal asset ${f#$ROOT/}"
	done
	tassert_file_contains "$QUIZ_WEB/index.html" 'lang="zh-CN"' 'page zh-CN'
	tassert_file_contains "$QUIZ_WEB/index.html" 'name="viewport"' 'page mobile viewport'
	tassert_file_contains "$QUIZ_WEB/index.html" "default-src 'self'" 'page CSP self-only'
	# 页面不引用外部域名（离线/局域网可用）
	tassert_file_not_contains "$QUIZ_WEB/index.html" 'http://' 'page has no external http asset'
	tassert_file_not_contains "$QUIZ_WEB/index.html" 'https://' 'page has no external https asset'
	# CGI 执行包装：docroot 内的脚本固定 exec 到 docroot 外的真实 CGI
	tassert_file_contains "$QUIZ_WEB/cgi-bin/quiz" 'exec /usr/share/kids-remote/cgi-bin/quiz' 'docroot cgi exec wrapper'
	# init.d：仅 portal_enabled=1 启动独立 uhttpd（不动系统 uhttpd 配置）
	local initd="$ROOT/files/etc/init.d/kids-remote"
	tassert_file_contains "$initd" 'quiz_portal_enabled' 'init.d reads quiz_portal_enabled'
	tassert_file_contains "$initd" 'uhttpd -f -p' 'init.d runs foreground uhttpd with CLI listen addr (24.10 compatible)'
	tassert_file_not_contains "$initd" 'uhttpd -f -c' 'init.d must not use -c (24.10 No sockets bound)'
	tassert_file_contains "$initd" '-x /cgi-bin' 'init.d cgi prefix in CLI args'
	tassert_file_contains "$initd" '-S' 'init.d hardens uhttpd (no symlinks)'
	tassert_file_contains "$initd" '-N 32 -t 30 -T 30' 'init.d preserves max_connections/script/network timeouts'
	tassert_file_contains "$initd" 'quiz_portal_bind' 'init.d honors quiz_portal_bind'
	tassert_file_not_contains "$initd" 'uci set uhttpd' 'init.d must not modify system uhttpd config'
	# v1.8 新出厂镜像默认开启门户/captive（D15）；存量升级靠 conffiles 保留旧值，A28 兼容
	local cfg="$ROOT/files/etc/config/kids-remote"
	tassert_file_contains "$cfg" "option quiz_portal_enabled '1'" 'new image config portal default on'
	tassert_file_contains "$cfg" "option quiz_captive_redirect '1'" 'new image config captive default on'
	tassert_file_contains "$cfg" "option exam_mode 'paper'" 'new image config exam_mode paper'
	tassert_file_contains "$cfg" "option exam_unlock_minutes '30'" 'new image config unlock 30min'
	tassert_file_contains "$cfg" "option exam_cooldown_minutes '10'" 'new image config cooldown 10min'
	tassert_file_contains "$cfg" "option exam_max_attempts_per_day '3'" 'new image config daily attempts 3'
	tassert_file_contains "$cfg" "option quiz_questions_required '5'" 'config required default 5'
	tassert_file_contains "$cfg" "option quiz_portal_bind '0.0.0.0'" 'config portal bind default 0.0.0.0'
	tassert_file_contains "$cfg" "option quiz_global_max_fails '30'" 'config global failure bucket'
	tassert_file_contains "$cfg" "option quiz_lock_minutes '30'" 'config failure lock minutes'
	tassert_file_contains "$cfg" "option quiz_unlock_minutes '15'" 'config unlock minutes'
}

test_quiz_default_bank_valid() {
	local bank="$ROOT/files/etc/kids-remote/questions.json" verdict
	verdict=$(node -e '
		const fs = require("fs")
		const bank = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
		const qs = Array.isArray(bank.questions) ? bank.questions : []
		const ids = new Set(qs.map((q) => q.id))
		const ok = bank.version === 1 &&
			qs.length >= 6 &&
			ids.size === qs.length &&
			qs.every((q) => typeof q.id === "string" && /^[a-z0-9]{1,16}$/.test(q.id) &&
				typeof q.text === "string" && q.text.length > 0 &&
				Array.isArray(q.options) && q.options.length === 4 &&
				["A", "B", "C", "D"].includes(q.answer))
		process.stdout.write(ok ? "ok" : "bad")
	' "$bank" 2>/dev/null)
	tassert_eq 'ok' "$verdict" 'default questions.json valid (>=6 questions, 4 options, answer A-D)'
	# 答案只存在服务端题库：静态资源（www 目录）里不能出现 answer 字段
	local hits
	hits=$(grep -R -l '"answer"' "$QUIZ_WEB" 2>/dev/null | head -n 3)
	tassert_eq '' "$hits" 'www assets contain no answer field'
	# 题库权限（含答案）由打包/uci-defaults 收紧为 600（仓库内至少不得 world-readable）
	[ -r "$bank" ] || tfail 'default bank not readable'
}

# ---------------------------------------------------------------------------
# T23 加固：默认 required=5 / IPv6 /64 聚合 / 全局桶 / GET 限速 / 失败锁定
#           / captive 守卫 / nonce 原子 fail-closed / urandom / bind 配置
# ---------------------------------------------------------------------------
test_quiz_default_required_five() {
	enable_portal
	write_quiz_bank 'AAABCD'
	run_cgi GET
	cgi_json_has '"required":5' 'default required=5'
	cgi_json_has '"question_count":5' 'default round=5 (bank 6)'
	local token answers body i q
	token=$(cgi_get_token)
	# 5 题中答对 4 题 → 不放行（默认口径：5 题全对才放行）
	answers=''
	i=0
	for q in $(quiz_token_qids "$token" | tr '-' ' '); do
		i=$((i + 1))
		if [ "$i" -eq 5 ]; then
			answers="${answers}${answers:+,}${q}:$(wrong_answer_for "$q")"
		else
			answers="${answers}${answers:+,}${q}:$(quiz_answer_for "$q")"
		fi
	done
	body=$(quiz_post_body "$token" "$answers")
	run_cgi POST 'application/json' "$body"
	cgi_json_has '"code":"not_passed"' '4/5 answers not passed'
	cgi_json_has '"correct":4' '4/5 correct count'
	state_load
	tassert_eq 'answering' "$S_STATE" '4/5 keeps answering (no unlock)'
	# 5/5 → 放行
	run_cgi GET
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" correct)")"
	cgi_json_has '"ok":true' '5/5 answers unlock'
}

test_quiz_ipv6_slash64_shared_bucket() {
	enable_portal
	set_uci quiz_lock_fails 2
	set_uci quiz_lock_window 600
	set_uci quiz_lock_minutes 30
	set_uci quiz_rate_max_fails 100
	local saved_ip=${CGI_REMOTE_ADDR:-} token
	# 同一 /64 下两个不同后 64 位地址：失败计数必须同桶，第二次即触发锁定
	export CGI_REMOTE_ADDR='2001:db8:aaaa:bbbb::1'
	run_cgi GET
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" wrong)")"
	cgi_json_has '"code":"not_passed"' 'ipv6 first failure (prefix ::1)'
	export CGI_REMOTE_ADDR='2001:db8:aaaa:bbbb:ffff:ffff:ffff:ffff'
	run_cgi GET
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" wrong)")"
	cgi_status_is '429' 'ipv6 same /64 second failure triggers lock'
	cgi_code_is 'locked_out' 'ipv6 /64 shared-bucket lock code'
	# 同 /64 另一个地址也被锁（换后 64 位不能清零计数）
	export CGI_REMOTE_ADDR='2001:db8:aaaa:bbbb:1:2:3:4'
	run_cgi GET
	cgi_status_is '429' 'ipv6 /64 aggregate GET locked'
	# 不同 /64 不共享桶（全局失败仅 2 次 < 30）
	export CGI_REMOTE_ADDR='2001:db8:cccc:dddd::1'
	run_cgi GET
	cgi_status_is '200' 'different /64 not locked'
	if [ -n "$saved_ip" ]; then export CGI_REMOTE_ADDR="$saved_ip"; else unset CGI_REMOTE_ADDR; fi
}

test_quiz_global_failure_bucket() {
	enable_portal
	set_uci quiz_global_max_fails 3
	set_uci quiz_global_window 600
	set_uci quiz_rate_max_fails 100
	set_uci quiz_lock_fails 100
	local i token
	for i in 1 2 3; do
		export CGI_REMOTE_ADDR="192.0.2.$((10 + i))"
		run_cgi GET
		token=$(cgi_get_token)
		run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" wrong)")"
		cgi_json_has '"code":"not_passed"' "global bucket failure $i"
	done
	# 第 4 个不同 IP：全局失败桶已满 → 全局 429（防分布式换 IP）
	export CGI_REMOTE_ADDR='192.0.2.20'
	run_cgi GET
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" wrong)")"
	cgi_status_is '429' 'global failure bucket 429'
	cgi_code_is 'global_rate_limited' 'global failure bucket code'
	tassert_contains "$QUIZ_PORTAL_CGI_OUT" 'Retry-After: 600' 'global bucket Retry-After'
	unset CGI_REMOTE_ADDR
}

test_quiz_get_soft_rate_limit() {
	enable_portal
	set_uci quiz_get_max_requests 3
	set_uci quiz_get_window 60
	local saved_now=$KIDS_NOW_OVERRIDE i
	export CGI_REMOTE_ADDR='192.0.2.77'
	for i in 1 2 3; do
		run_cgi GET
		cgi_status_is '200' "GET $i allowed"
	done
	run_cgi GET
	cgi_status_is '429' 'GET 4th in window limited'
	cgi_code_is 'rate_limited' 'GET soft limit code'
	tassert_contains "$QUIZ_PORTAL_CGI_OUT" 'Retry-After: 60' 'GET soft limit Retry-After'
	# 窗口过后恢复
	export KIDS_NOW_OVERRIDE=$((saved_now + 61))
	run_cgi GET
	cgi_status_is '200' 'GET allowed after window'
	export KIDS_NOW_OVERRIDE=$saved_now
	unset CGI_REMOTE_ADDR
}

test_quiz_failure_lock_30min() {
	enable_portal
	set_uci quiz_lock_fails 3
	set_uci quiz_lock_window 600
	set_uci quiz_lock_minutes 30
	set_uci quiz_rate_max_fails 100
	local saved_now=$KIDS_NOW_OVERRIDE tokens=() i token
	export CGI_REMOTE_ADDR='192.0.2.88'
	# 锁前预取 4 个令牌（锁定期间 GET 会被拒）
	for i in 1 2 3 4; do
		run_cgi GET
		tokens+=("$(cgi_get_token)")
	done
	for i in 1 2 3; do
		token=${tokens[$((i - 1))]}
		run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" wrong)")"
		if [ "$i" -lt 3 ]; then
			cgi_json_has '"code":"not_passed"' "lock prep failure $i"
		else
			cgi_status_is '429' '3rd failure triggers lock'
			cgi_code_is 'locked_out' 'lock trigger code'
		fi
	done
	# 锁定期间：GET 429；正确答案也拒绝且不解锁
	run_cgi GET
	cgi_status_is '429' 'GET during failure lock'
	token=${tokens[3]}
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" correct)")"
	cgi_status_is '429' 'correct answers rejected during lock'
	cgi_code_is 'locked_out' 'during lock code'
	state_load
	tassert_eq 'answering' "$S_STATE" 'lock period keeps answering (no unlock)'
	# 30 分钟后自动解锁，正确答案可放行
	export KIDS_NOW_OVERRIDE=$((saved_now + 1801))
	run_cgi GET
	cgi_status_is '200' 'GET allowed after lock expiry'
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" correct)")"
	cgi_json_has '"ok":true' 'unlock after lock expiry'
	export KIDS_NOW_OVERRIDE=$saved_now
	unset CGI_REMOTE_ADDR
}

test_captive_redirect_requires_portal() {
	# portal 默认关闭；captive=1 时不得渲染 redirect（否则 LAN→外网 tcp/80 黑洞）
	set_uci quiz_captive_redirect 1
	set_uci quiz_captive_if br-lan
	set_uci quiz_portal_port 8080
	run_action net.block.sh
	tassert_eq 0 "$ACTION_RC" 'captive guard: net.block rc'
	tassert_file_not_contains "$KIDS_NFT_DIR/active.nft" 'redirect' 'captive guard: no redirect when portal disabled'
	tassert_file_not_contains "$KIDS_NFT_DIR/active.nft" 'captive' 'captive guard: no nat chain when portal disabled'
	logger_has 'requires quiz_portal_enabled=1' || tfail 'captive guard: missing WARN log'
}

test_quiz_nonce_atomic_fail_closed() {
	enable_portal
	run_cgi GET
	local token
	token=$(cgi_get_token)
	# 用普通文件顶替 quiz_used 目录：存储异常时请求必须 fail-closed（5xx，绝不放行）
	rm -rf "$KIDS_RUN_DIR/quiz_used"
	printf 'not-a-dir\n' >"$KIDS_RUN_DIR/quiz_used"
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" correct)")"
	case "$QUIZ_PORTAL_STATUS" in
		'Status: 500'* | 'Status: 503'*) : ;;
		*) tfail "nonce storage failure must fail-closed, got [$QUIZ_PORTAL_STATUS]" ;;
	esac
	case "$QUIZ_PORTAL_BODY" in
		*'"code":"nonce_unavailable"'* | *'"code":"lock_unavailable"'*) : ;;
		*) tfail "nonce storage failure code must be fail-closed, got [$QUIZ_PORTAL_BODY]" ;;
	esac
	state_load
	tassert_eq 'answering' "$S_STATE" 'nonce failure keeps answering (no unlock)'
	rm -f "$KIDS_RUN_DIR/quiz_used"
	mkdir -p "$KIDS_RUN_DIR/quiz_used"
	# 直接单测 nonce 原子占位：run 目录不可写、quiz_used 无法创建 → nonce_unavailable（fail-closed）
	local nrun="$T/nonce-run" direct
	mkdir -p "$nrun"
	chmod 500 "$nrun"
	direct=$(KIDS_LIB_DIR="$KIDS_LIB_DIR" KIDS_RUN_DIR="$nrun" KIDS_NOW_OVERRIDE="$KIDS_NOW_OVERRIDE" \
		MOCK_UCI_CONFIG="$MOCK_UCI_CONFIG" PATH="$PATH" sh -c '. "$KIDS_LIB_DIR/quiz.sh"; quiz_nonce_used abcdef0123456789 1765500300; echo "rc=$? err=$QUIZ_TOKEN_ERR"' 2>/dev/null)
	chmod 700 "$nrun"
	case "$direct" in
		*'rc=1 err=nonce_unavailable'*) : ;;
		*) tfail "nonce mkdir failure must be nonce_unavailable (fail-closed), got [$direct]" ;;
	esac
}

test_quiz_random_source_failure() {
	enable_portal
	# 注：$T 在 /tmp（noexec），PATH 里的失败脚本不会被内核执行；因此把失败 od 放在
	# 仓库内可执行目录（测试结束清理）。
	local failbin="$ROOT/tests/.failbin.$$"
	mkdir -p "$failbin"
	printf '#!/bin/sh\nexit 1\n' >"$failbin/od"
	chmod +x "$failbin/od"
	local saved_path=$PATH
	export PATH="$failbin:$PATH"
	run_cgi GET
	cgi_status_is '503' 'random source failure status'
	cgi_code_is 'random_unavailable' 'random source failure fail-closed code'
	export PATH=$saved_path
	rm -rf "$failbin"
}

test_quiz_portal_bind_config() {
	local cfg="$ROOT/files/etc/config/kids-remote"
	local initd="$ROOT/files/etc/init.d/kids-remote"
	tassert_file_contains "$cfg" "option quiz_portal_bind '0.0.0.0'" 'bind default 0.0.0.0'
	tassert_file_contains "$initd" 'quiz_portal_bind' 'init.d reads quiz_portal_bind'
	tassert_file_contains "$initd" 'uhttpd -f -p "$listen_addr"' 'init.d passes CLI listen addr'
	tassert_file_not_contains "$initd" 'uhttpd -f -c' 'init.d avoids -c on 24.10'
	tassert_file_contains "$initd" '-S' 'init.d hardens uhttpd (no symlinks)'
}

# ---------------------------------------------------------------------------
# T29 安全加固：默认题库门禁 / 家长断网权威 / 限速并发串行化 / jsonfilter argv
# ---------------------------------------------------------------------------
test_quiz_default_bank_rejected() {
	# 题库=随包默认：GET/POST 都必须 503 bank_not_customized，绝不放行
	write_quiz_key
	set_uci quiz_portal_enabled 1
	set_uci quiz_bank_customized 0
	set_uci quiz_allow_default_bank 0
	set_uci quiz_portal_questions_file "$ROOT/files/etc/kids-remote/questions.json"
	run_cgi GET
	cgi_status_is '503' 'default bank GET status'
	cgi_code_is 'bank_not_customized' 'default bank GET code'
	cgi_json_lacks '"token"' 'default bank GET no token'
	cgi_json_lacks '"answer"' 'default bank GET no answer'
	[ -f "$KIDS_STATE_FILE" ] && tfail 'default bank must not create state'
	# 只置 quiz_bank_customized=1（未换题库）仍拒绝：防"只改开关"绕过
	set_uci quiz_bank_customized 1
	run_cgi GET
	cgi_status_is '503' 'default bank + flag still rejected'
	cgi_code_is 'bank_not_customized' 'default bank + flag code'
	# POST 同样拒绝（即使请求格式合法也不判题）
	run_cgi POST 'application/json' '{"token":"v1.1765500000.1765500300.0123456789abcdef.q1.0000000000000000000000000000000000000000000000000000000000000000","answers":"q1:A"}'
	cgi_status_is '503' 'default bank POST status'
	cgi_code_is 'bank_not_customized' 'default bank POST code'
	tassert_eq 0 "$(nft_f_count)" 'default bank: no nft calls'
}

test_quiz_allow_default_bank_demo() {
	# 显式 quiz_allow_default_bank=1（仅演示）：默认题库可用，可正常判题放行
	write_quiz_key
	set_uci quiz_portal_enabled 1
	set_uci quiz_bank_customized 0
	set_uci quiz_allow_default_bank 1
	set_uci quiz_portal_questions_file "$ROOT/files/etc/kids-remote/questions.json"
	enable_quiz_mode_state
	run_cgi GET
	cgi_status_is '200' 'allow default bank GET'
	cgi_json_has '"required":5' 'allow default bank required'
	cgi_json_lacks '"answer"' 'allow default bank no answer leak'
	local token
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers_from_bank "$token" "$ROOT/files/etc/kids-remote/questions.json")")"
	cgi_status_is '200' 'allow default bank POST status'
	cgi_json_has '"ok":true' 'demo default bank unlock'
}

test_net_block_disables_quiz_mode_and_portal_cannot_unlock() {
	enable_portal
	# APP 远程 unlock 正常（动作非 --from-portal，语义不变）
	run_action quiz.unlock.sh --minutes 5
	tassert_eq 0 "$ACTION_RC" 'APP remote unlock rc'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'APP remote unlock state'
	# 家长 net.block：locked 且 quiz_enabled=0（权威断网，答题不得撤销）
	run_action net.block.sh
	tassert_eq 0 "$ACTION_RC" 'net.block rc'
	state_load
	tassert_eq 'locked' "$S_STATE" 'net.block -> locked'
	tassert_eq '0' "$S_QUIZ_ENABLED" 'net.block sets quiz_enabled=0'
	# portal 答对：动作 --from-portal 原子校验拒绝，状态仍 locked
	run_cgi GET
	cgi_status_is '200' 'portal GET after net.block'
	local token
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" correct)")"
	cgi_status_is '409' 'portal unlock denied after net.block'
	cgi_code_is 'unlock_denied' 'portal unlock denied code'
	state_load
	tassert_eq 'locked' "$S_STATE" 'net.block authoritative: still locked'
	# APP 远程 unlock 不受 quiz_enabled=0 影响（家长可随时放行）
	run_action quiz.unlock.sh --minutes 5
	tassert_eq 0 "$ACTION_RC" 'APP remote unlock unaffected by quiz_enabled=0'
	# quiz.enable 恢复 quiz_enabled=1，再从 locked 进入 answering → portal 可放行
	run_action net.block.sh
	tassert_eq 0 "$ACTION_RC" 'net.block again rc'
	run_action quiz.enable.sh
	tassert_eq 0 "$ACTION_RC" 'quiz.enable rc'
	state_load
	tassert_eq 'answering' "$S_STATE" 'quiz.enable -> answering'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'quiz.enable restores quiz_enabled=1'
	run_cgi GET
	token=$(cgi_get_token)
	run_cgi POST 'application/json' "$(quiz_post_body "$token" "$(build_answers "$token" correct)")"
	cgi_json_has '"ok":true' 'portal unlock allowed after quiz.enable'
}

test_quiz_rate_concurrency_serialized() {
	enable_portal
	set_uci quiz_lock_fails 8
	set_uci quiz_lock_window 600
	set_uci quiz_rate_max_fails 100
	set_uci quiz_global_max_fails 100
	local saved_ip=${CGI_REMOTE_ADDR:-}
	export CGI_REMOTE_ADDR='192.0.2.99'
	local tokens=() i token body f
	for i in $(seq 1 10); do
		run_cgi GET
		tokens+=("$(cgi_get_token)")
	done
	for i in $(seq 1 10); do
		token=${tokens[$((i - 1))]}
		body=$(quiz_post_body "$token" "$(build_answers "$token" wrong)")
		run_cgi_bg "$T/bg.$i.out" POST 'application/json' "$body"
	done
	wait
	# P1-2：并发 12 个错误 POST，其中恰好 8 个被计入（=锁定阈值），其余被锁/限速拒绝
	local lockf count ratef ratecount s500=0 locked=0
	lockf=$(ls "$KIDS_RUN_DIR/quiz_lockfail"/* 2>/dev/null | head -n 1)
	[ -n "$lockf" ] || {
		tfail 'concurrency: lockfail file missing'
		return 0
	}
	count=$(wc -l <"$lockf" 2>/dev/null | tr -d ' ')
	tassert_eq 8 "$count" 'concurrency: exactly lock threshold failures counted'
	[ -n "$(ls "$KIDS_RUN_DIR/quiz_lock"/* 2>/dev/null | head -n 1)" ] || tfail 'concurrency: lock not created'
	ratef=$(ls "$KIDS_RUN_DIR/quiz_rate"/* 2>/dev/null | head -n 1)
	ratecount=$(wc -l <"$ratef" 2>/dev/null | tr -d ' ')
	tassert_eq 8 "$ratecount" 'concurrency: per-bucket count exactly 8 (no amplification)'
	for f in "$T"/bg.*.out; do
		grep -q 'Status: 500' "$f" && s500=$((s500 + 1))
		grep -q 'Status: 429' "$f" && locked=$((locked + 1))
	done
	tassert_eq 0 "$s500" 'concurrency: no 500 under 10-way parallelism'
	[ "$locked" -gt 0 ] || tfail 'concurrency: expected at least one 429 locked/rate response'
	if [ -n "$saved_ip" ]; then export CGI_REMOTE_ADDR="$saved_ip"; else unset CGI_REMOTE_ADDR; fi
}

test_quiz_jsonfilter_argv_has_no_answers() {
	enable_portal
	run_cgi GET
	cgi_status_is '200' 'argv: GET ok'
	[ -f "$MOCK_JSONFILTER_LOG" ] || {
		tfail 'argv: jsonfilter 调用日志缺失'
		return 0
	}
	# P2-1：题库内容/答案不得出现在 jsonfilter argv（改为 -i 读文件）
	tassert_file_not_contains "$MOCK_JSONFILTER_LOG" '"answer"' 'argv: no answer field'
	tassert_file_not_contains "$MOCK_JSONFILTER_LOG" '测试题 1' 'argv: no question text'
	tassert_file_not_contains "$MOCK_JSONFILTER_LOG" ' 甲 ' 'argv: no option content'
	tassert_file_contains "$MOCK_JSONFILTER_LOG" '-i ' 'argv: jsonfilter uses -i file'
}

test_quiz_required_missing_defaults_five() {
	enable_portal
	# 删除 UCI quiz_questions_required → CGI 兜底默认 5（P2 缺项兜底）
	sed -i '/option quiz_questions_required/d' "$T/kids.config"
	run_cgi GET
	cgi_status_is '200' 'required fallback GET'
	cgi_json_has '"required":5' 'required fallback defaults to 5'
}

# ---------------------------------------------------------------------------
# T33：锁陈旧判定必须同时满足「mtime 超时 + pid 不存活」，长 POST（pid 存活）不得被抢
# ---------------------------------------------------------------------------
test_action_lock_stale_pid_aware() {
	local saved_stale=$KIDS_LOCK_STALE L="$KIDS_RUN_DIR/action.lock" nt rc holder
	export KIDS_LOCK_STALE=2
	nt=$(now_epoch)
	# 1) 新锁 + pid 不存在 → 未超时，不抢（fail-closed busy）
	mkdir -p "$L"
	printf '%s\n' "$nt" >"$L/started"
	printf '999999\n' >"$L/pid"
	lock_acquire
	rc=$?
	tassert_rc 1 "$rc" 'action lock: recent dead-pid lock not stolen'
	[ -d "$L" ] || tfail 'action lock: recent dead-pid lock removed unexpectedly'
	# 2) 超时 + pid 不存在 → 可抢占（崩溃残留）
	printf '%s\n' "$((nt - 5))" >"$L/started"
	lock_acquire
	rc=$?
	tassert_rc 0 "$rc" 'action lock: stale dead-pid lock stolen'
	[ -f "$L/pid" ] || tfail 'action lock: stolen lock missing pid metadata'
	lock_release
	# 3) 超时 + pid 存活（长动作）→ 不抢，fail-closed busy，且锁保留
	#    用真实 sleep：测试 PATH 里的 mock sleep 会立即退出（pid 不存在）
	command -p sleep 30 &
	holder=$!
	mkdir -p "$L"
	printf '%s\n' "$((nt - 5))" >"$L/started"
	printf '%s\n' "$holder" >"$L/pid"
	lock_acquire
	rc=$?
	tassert_rc 1 "$rc" 'action lock: stale live-pid lock not stolen (long action)'
	[ -d "$L" ] || tfail 'action lock: live lock removed unexpectedly'
	kill "$holder" 2>/dev/null
	wait "$holder" 2>/dev/null
	rm -rf "$L"
	export KIDS_LOCK_STALE=$saved_stale
}

test_rate_lock_stale_pid_aware() {
	local saved_now=$KIDS_NOW_OVERRIDE rrun="$T/rate-lock-run" nt out rc holder
	_run_rate_lock() {
		env KIDS_LIB_DIR="$KIDS_LIB_DIR" KIDS_RUN_DIR="$rrun" KIDS_NOW_OVERRIDE="$KIDS_NOW_OVERRIDE" \
			MOCK_UCI_CONFIG="$MOCK_UCI_CONFIG" PATH="$PATH" \
			QUIZ_RATE_LOCK_STALE=2 QUIZ_RATE_LOCK_TRIES=2 \
			sh -c '. "$KIDS_LIB_DIR/quiz.sh"; quiz_lock_acquire; echo "rc=$?"'
	}
	mkdir -p "$rrun/locks"
	nt=$(now_epoch)
	# 1) 新锁 + pid 不存在 → 不抢（重试后 fail-closed）
	mkdir -p "$rrun/locks/rate.lock"
	printf '%s\n' "$nt" >"$rrun/locks/rate.lock/started"
	printf '999999\n' >"$rrun/locks/rate.lock/pid"
	out=$(_run_rate_lock)
	case "$out" in
		*'rc=1'*) : ;;
		*) tfail "rate lock: recent dead-pid lock must fail-closed, got [$out]" ;;
	esac
	[ -d "$rrun/locks/rate.lock" ] || tfail 'rate lock: recent dead-pid lock removed unexpectedly'
	# 2) 超时 + pid 不存在 → 可抢占
	printf '%s\n' "$((nt - 5))" >"$rrun/locks/rate.lock/started"
	out=$(_run_rate_lock)
	case "$out" in
		*'rc=0'*) : ;;
		*) tfail "rate lock: stale dead-pid lock should be stolen, got [$out]" ;;
	esac
	rm -rf "$rrun/locks/rate.lock"
	# 3) 超时 + pid 存活 → 不抢（长 POST），fail-closed
	command -p sleep 30 &
	holder=$!
	mkdir -p "$rrun/locks/rate.lock"
	printf '%s\n' "$((nt - 5))" >"$rrun/locks/rate.lock/started"
	printf '%s\n' "$holder" >"$rrun/locks/rate.lock/pid"
	out=$(_run_rate_lock)
	case "$out" in
		*'rc=1'*) : ;;
		*) tfail "rate lock: stale live-pid lock must not be stolen, got [$out]" ;;
	esac
	[ -d "$rrun/locks/rate.lock" ] || tfail 'rate lock: live lock removed unexpectedly'
	kill "$holder" 2>/dev/null
	wait "$holder" 2>/dev/null
	rm -rf "$rrun"
	export KIDS_NOW_OVERRIDE=$saved_now
}
