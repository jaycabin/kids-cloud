#!/usr/bin/env bash
# =============================================================================
# T39 集成分支功能用例：年级同步 / 年级题库 / 本地 APP API / 镜像构建静态
#
# 被 tests/run-tests.sh source；断言辅助（tassert_*）与 portal 帮助函数
# （enable_portal/run_cgi/write_quiz_bank/set_uci）来自同一测试环境。
# =============================================================================

API_CGI="$ROOT/files/usr/share/kids-remote/cgi-bin/api"

run_api() { # method query [body] [authorization]
	local method=$1 query=$2 body=${3:-} auth=${4:-}
	(
		cd "$T" || exit 1
		export REQUEST_METHOD="$method" QUERY_STRING="$query" \
			CONTENT_TYPE='application/json' CONTENT_LENGTH="${#body}" \
			REMOTE_ADDR="${API_REMOTE_ADDR:-192.0.2.55}" \
			KIDS_PAIR_TOKEN_FILE="$T/pair.token"
		if [ -n "$auth" ]; then
			export HTTP_AUTHORIZATION="$auth"
		else
			unset HTTP_AUTHORIZATION
		fi
		printf '%s' "$body" | timeout 30 sh "$API_CGI" >"$T/api.out" 2>"$T/api.err"
	)
	API_RC=$?
	API_STATUS=$(head -n 1 "$T/api.out" 2>/dev/null | tr -d '\r')
	API_BODY=$(tail -n 1 "$T/api.out" 2>/dev/null | tr -d '\r')
}

api_token() { printf '%s\n' "$API_BODY" | sed -n 's/.*"token":"\([A-Za-z0-9._-]*\)".*/\1/p'; }
api_code() { printf '%s\n' "$API_BODY" | sed -n 's/.*"code":\([0-9]*\).*/\1/p'; }

# ---------------------------------------------------------------------------
# 年级同步：validate schema + quiz.grade.set 动作写入 grades.map
# ---------------------------------------------------------------------------
test_grade_action_and_validate() {
	validate_payload "$(mk_payload aaaaaaaa41 quiz.grade.set 1765500000 30 '{"grade":"g3"}')"
	tassert_eq 0 "$V_CODE" 'grade.validate: g3 accepted'
	tassert_eq 'g3' "$V_GRADE" 'grade.validate: V_GRADE set'
	tassert_eq '' "$V_MAC" 'grade.validate: V_MAC empty (optional)'
	validate_payload "$(mk_payload aaaaaaaa42 quiz.grade.set 1765500000 30 '{"grade":"g13"}')"
	tassert_eq 1001 "$V_CODE" 'grade.validate: g13 rejected'
	validate_payload "$(mk_payload aaaaaaaa43 quiz.grade.set 1765500000 30 '{"grade":"g3","mac":"zz:bb:cc:dd:ee:ff"}')"
	tassert_eq 1001 "$V_CODE" 'grade.validate: bad mac rejected'
	validate_payload "$(mk_payload aaaaaaaa44 quiz.grade.set 1765500000 30 '{"grade":"g3","mac":"AA:BB:CC:DD:EE:FF"}')"
	tassert_eq 0 "$V_CODE" 'grade.validate: uppercase mac accepted'
	tassert_eq 'aa:bb:cc:dd:ee:ff' "$V_MAC" 'grade.validate: mac normalized to lowercase'
	validate_payload "$(mk_payload aaaaaaaa45 quiz.grade.set 1765500000 30 '{"grade":"g3","extra":"x"}')"
	tassert_eq 1001 "$V_CODE" 'grade.validate: extra params rejected'

	# 动作：默认年级行 + 按 MAC 行；原子写 600；非法参数拒绝
	run_action quiz.grade.set.sh --grade g3
	tassert_rc 0 "$ACTION_RC" 'grade action: default g3 ok'
	MAP="$KIDS_STATE_DIR/grades.map"
	tassert_eq 'default g3' "$(head -n 1 "$MAP" 2>/dev/null)" 'grade action: default row written'
	tassert_eq 600 "$(stat -c '%a' "$MAP" 2>/dev/null)" 'grade action: map mode 0600'
	run_action quiz.grade.set.sh --grade g4 --mac AA:BB:CC:DD:EE:FF
	tassert_rc 0 "$ACTION_RC" 'grade action: per-mac g4 ok'
	grep -qxF 'aa:bb:cc:dd:ee:ff g4' "$MAP" || tfail 'grade action: mac row lowercase missing'
	run_action quiz.grade.set.sh --grade g99
	tassert_rc "$(code_exit_status 1001)" "$ACTION_RC" 'grade action: invalid grade rejected'
	run_action quiz.grade.set.sh --grade g3 --mac 'not-a-mac'
	tassert_rc "$(code_exit_status 1001)" "$ACTION_RC" 'grade action: invalid mac rejected'
	run_action quiz.grade.set.sh --bogus g3
	tassert_rc "$(code_exit_status 1001)" "$ACTION_RC" 'grade action: unexpected argv rejected'
}

# ---------------------------------------------------------------------------
# 年级题库：bank 目录存在时按默认年级出题；误放默认库仍被 P1-1 门禁拒绝
# ---------------------------------------------------------------------------
test_grade_bank_selection() {
	enable_portal
	mkdir -p "$T/banks"
	node -e '
		const fs = require("fs")
		const qs = ["g3q1", "g3q2", "g3q3"].map((id, i) => ({
			id, text: "三年级题 " + (i + 1), options: ["甲", "乙", "丙", "丁"], answer: "A",
		}))
		fs.writeFileSync(process.argv[1], JSON.stringify({ version: 1, questions: qs }))
	' "$T/banks/questions.g3.json"
	chmod 600 "$T/banks/questions.g3.json"
	set_uci quiz_banks_dir "$T/banks"
	set_uci quiz_default_grade g3
	set_uci quiz_questions_per_round 3
	set_uci quiz_questions_required 3
	rm -f "$KIDS_STATE_DIR/grades.map"
	run_cgi GET
	cgi_status_is '200' 'grade bank: GET ok'
	cgi_json_has '"question_count":3' 'grade bank: question_count 3 from g3 bank'
	cgi_json_has '"required":3' 'grade bank: required 3'
	cgi_json_lacks '"answer"' 'grade bank: no answer leak'
	# 防御：即使处于 grade 模式，题库若等于随包默认题库也必须拒绝
	cp "$ROOT/files/etc/kids-remote/questions.json" "$T/banks/questions.g3.json"
	run_cgi GET
	cgi_status_is '503' 'grade bank: default-content bank rejected'
	cgi_code_is 'bank_not_customized' 'grade bank: default-content code'
	# 缺库回退全局题库
	rm -f "$T/banks/questions.g3.json"
	run_cgi GET
	cgi_status_is '200' 'grade bank: fallback to global bank'
	cgi_json_has '"question_count":3' 'grade bank: fallback respects per_round'
}

# ---------------------------------------------------------------------------
# 本地 APP API：配对鉴权 / Bearer / 限速 / 4KB / 总开关 / 安全默认
# ---------------------------------------------------------------------------
test_local_api_pair_auth_and_limits() {
	enable_portal
	export API_REMOTE_ADDR='198.51.100.31'
	set_uci local_api_enabled 1
	set_uci pair_allow_wifi_key 0
	set_uci pair_key 'testkey-0123456789abcdef'
	rm -f "$T/pair.token"
	# 配对成功 → token 落盘 0600、32 hex
	run_api POST 'op=pair' '{"key":"testkey-0123456789abcdef"}'
	tassert_eq 'Status: 200' "$API_STATUS" 'api pair: correct key status'
	TOKEN=$(api_token)
	tassert_eq 32 "${#TOKEN}" 'api pair: token length 32 hex'
	tassert_eq 600 "$(stat -c '%a' "$T/pair.token" 2>/dev/null)" 'api pair: token file 0600'
	# 未授权 / Bearer 鉴权
	run_api GET 'op=status' ''
	tassert_eq 'Status: 401' "$API_STATUS" 'api auth: missing token 401'
	run_api GET 'op=status' '' "Bearer $TOKEN"
	tassert_eq 'Status: 200' "$API_STATUS" 'api auth: Bearer token status 200'
	tassert_contains "$API_BODY" '"ok":true' 'api status: ok true'
	tassert_contains "$API_BODY" '"state"' 'api status: state included'
	# 错误配对：前 5 次 403，第 6 次 429（IP 限速）
	local i st
	for i in 1 2 3 4 5; do
		run_api POST 'op=pair' '{"key":"wrong-key"}'
		tassert_eq 'Status: 403' "$API_STATUS" "api pair: wrong key ${i} 403"
	done
	run_api POST 'op=pair' '{"key":"wrong-key"}'
	tassert_eq 'Status: 429' "$API_STATUS" 'api pair: brute-force rate limited 429'
	# 总开关关闭 → 403 api_disabled
	set_uci local_api_enabled 0
	run_api GET 'op=status' '' "Bearer $TOKEN"
	tassert_eq 'Status: 403' "$API_STATUS" 'api disabled: 403'
	tassert_contains "$API_BODY" 'api_disabled' 'api disabled: code'
	set_uci local_api_enabled 1
	# 安全默认：pair_key 为空且未开启 Wi-Fi 回退 → 配对被禁用（不降级为 Wi-Fi 密码）
	export API_REMOTE_ADDR='198.51.100.32'
	set_uci pair_key ''
	run_api POST 'op=pair' '{"key":"whatever-wifi-pass"}'
	tassert_eq 'Status: 403' "$API_STATUS" 'api pair: no pair_key -> pair_disabled 403'
	tassert_contains "$API_BODY" 'pair_disabled' 'api pair: pair_disabled code'
	# 请求体 > 4KB → 413
	local big
	big=$(printf 'x%.0s' $(seq 1 5000))
	run_api POST 'op=cmd' "$big"
	tassert_eq 'Status: 413' "$API_STATUS" 'api body: >4KB rejected 413'
	# 配对限速文件权限 600/目录 700
	[ -d "$KIDS_RUN_DIR/api_pair" ] || tfail 'api pair: rate-limit dir missing'
	tassert_eq 700 "$(stat -c '%a' "$KIDS_RUN_DIR/api_pair" 2>/dev/null)" 'api pair: rate-limit dir 0700'
}

# ---------------------------------------------------------------------------
# 本地 API 指令：Bearer + 白名单 + grade.set 落盘；非法参数不执行
# ---------------------------------------------------------------------------
test_local_api_command_and_grade() {
	enable_portal
	export API_REMOTE_ADDR='198.51.100.41'
	set_uci local_api_enabled 1
	set_uci pair_allow_wifi_key 0
	set_uci pair_key 'testkey-0123456789abcdef'
	rm -f "$T/pair.token"
	run_api POST 'op=pair' '{"key":"testkey-0123456789abcdef"}'
	TOKEN=$(api_token)
	[ -n "$TOKEN" ] || {
		tfail 'api cmd: pairing failed'
		return 0
	}
	# quiz.grade.set via API → 动作执行、grades.map 写入
	run_api POST 'op=cmd' "$(mk_payload aaaaaaaa51 quiz.grade.set 1765500000 30 '{"grade":"g4"}')" "Bearer $TOKEN"
	tassert_eq 'Status: 200' "$API_STATUS" 'api cmd: grade.set 200'
	tassert_eq 0 "$(api_code)" 'api cmd: grade.set code 0'
	grep -qxF 'default g4' "$KIDS_STATE_DIR/grades.map" 2>/dev/null || tfail 'api cmd: grade.set wrote map'
	# 非法 grade → validate 1001，不执行动作
	run_api POST 'op=cmd' "$(mk_payload aaaaaaaa52 quiz.grade.set 1765500000 30 '{"grade":"g99"}')" "Bearer $TOKEN"
	tassert_eq 'Status: 400' "$API_STATUS" 'api cmd: invalid grade 400'
	tassert_eq 1001 "$(api_code)" 'api cmd: invalid grade code 1001'
	# 不在白名单的动作 → 非 0 code，且不执行
	run_api POST 'op=cmd' "$(mk_payload aaaaaaaa53 reboot 1765500000 30 '{}')" "Bearer $TOKEN"
	tassert_eq 'Status: 400' "$API_STATUS" 'api cmd: unknown action rejected'
	case "$(api_code)" in
		0 | '') tfail 'api cmd: unknown action must not execute (code 0)' ;;
	esac
	# 非法 JSON / 缺 token → 4xx
	run_api POST 'op=cmd' 'not-json' "Bearer $TOKEN"
	tassert_eq 'Status: 400' "$API_STATUS" 'api cmd: invalid JSON 400'
}

# ---------------------------------------------------------------------------
# 镜像构建 / 题库工具链静态一致性（python 工具本机无 python3，运行时未验证）
# ---------------------------------------------------------------------------
test_image_build_static() {
	tassert_file_exists "$ROOT/build-image.sh" 'image: build-image.sh exists'
	tassert_eq 755 "$(stat -c '%a' "$ROOT/build-image.sh" 2>/dev/null)" 'image: build-image.sh 0755'
	tassert_file_exists "$ROOT/packages-common.txt" 'image: packages-common.txt exists'
	tassert_file_not_contains "$ROOT/build-image.sh" 'packages/common.txt' 'image: no stale packages/common.txt path'
	tassert_file_contains "$ROOT/build-image.sh" 'packages-common.txt' 'image: package list path fixed'
	tassert_file_contains "$ROOT/build-image.sh" 'image-files' 'image: image-only overlay wired'
	tassert_file_exists "$ROOT/image-files/etc/config/network" 'image: network overlay exists'
	tassert_file_not_contains "$ROOT/Makefile" 'files/etc/config/network' 'image: network overlay not installed by ipk'
	tassert_file_exists "$ROOT/quiz-bank/banks/manifest.json" 'bank: manifest exists'
	tassert_file_exists "$ROOT/tools/validate_bank.py" 'bank: validate_bank.py exists'
	tassert_file_exists "$ROOT/tools/compile_banks.py" 'bank: compile_banks.py exists'
	node -e '
		const fs = require("fs")
		const path = require("path")
		const dir = process.argv[1]
		const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"))
		for (const g of ["g1", "g2", "g3", "g4", "g5", "g6"]) {
			if (!manifest[g]) throw new Error("missing grade " + g)
			const f = path.join(dir, "questions." + g + ".json")
			const b = JSON.parse(fs.readFileSync(f, "utf8"))
			if (b.version !== 1 || !Array.isArray(b.questions) || b.questions.length === 0) throw new Error("bad bank " + g)
		}
	' "$ROOT/quiz-bank/banks" || tfail 'bank: shipped grade banks invalid'
}

# 打包/安装文件位置一致性（API/96/grade 动作）
test_feature_packaging_files() {
	local f
	for f in files/usr/share/kids-remote/cgi-bin/api files/usr/share/kids-remote/www/cgi-bin/api \
		files/etc/uci-defaults/96-kids-remote-provision files/usr/lib/kids-remote/actions.d/quiz.grade.set.sh; do
		[ -f "$ROOT/$f" ] || tfail "feature file missing: $f"
		[ -x "$ROOT/$f" ] || tfail "feature file not executable: $f"
	done
	tassert_file_contains "$ROOT/Makefile" 'quiz.grade.set.sh' 'packaging: grade action installed'
	tassert_file_contains "$ROOT/Makefile" 'cgi-bin/api' 'packaging: local API installed'
	tassert_file_contains "$ROOT/Makefile" '96-kids-remote-provision' 'packaging: provision script installed'
	tassert_file_contains "$ROOT/files/usr/share/kids-remote/www/cgi-bin/api" 'exec /usr/share/kids-remote/cgi-bin/api' 'packaging: API wrapper fixed exec'
}

# =============================================================================
# T49a / v1.8：CNA 门户 + 100 分卷（本地权威判分）+ capabilities/迁移
# =============================================================================
EXAM_CGI="$ROOT/files/usr/share/kids-remote/cgi-bin/exam"

run_exam() { # method query [body]
	local method=$1 query=$2 body=${3:-}
	(
		cd "$T" || exit 1
		export REQUEST_METHOD="$method" QUERY_STRING="$query" \
			CONTENT_TYPE='application/json' CONTENT_LENGTH="${#body}" \
			REMOTE_ADDR="${EXAM_REMOTE_ADDR:-192.0.2.60}"
		printf '%s' "$body" | timeout 40 sh "$EXAM_CGI" >"$T/exam.out" 2>"$T/exam.err"
	)
	EXAM_RC=$?
	EXAM_STATUS=$(head -n 1 "$T/exam.out" 2>/dev/null | tr -d '\r')
	EXAM_BODY=$(tail -n 1 "$T/exam.out" 2>/dev/null | tr -d '\r')
}

exam_cloud_on() { # paper fixture file (optional), token/result defaults
	set_uci exam_cloud_enabled 1
	set_uci exam_api_base 'https://api.example.test'
	export MOCK_HTTP_TOKEN_FILE="$T/http.token.json"
	export MOCK_HTTP_RESULT_FILE="$T/http.result.json"
	[ -f "$MOCK_HTTP_TOKEN_FILE" ] || printf '{"token":"mock-jwt-token-abc123","expires_in":900}\n' >"$MOCK_HTTP_TOKEN_FILE"
	[ -f "$MOCK_HTTP_RESULT_FILE" ] || printf '{"ok":true}\n' >"$MOCK_HTTP_RESULT_FILE"
	if [ $# -ge 1 ]; then export MOCK_HTTP_PAPER_FILE="$1"; fi
	unset MOCK_HTTP_FAIL_PAPER MOCK_HTTP_FAIL_TOKEN MOCK_HTTP_FAIL_ALL 2>/dev/null || true
}

exam_make_paper() { # outfile [correct-answers-string for q1..q10, default AAAAAAAAAA]
	NodeAnswers=${2:-AAAAAAAAAA}
	node -e '
		const crypto = require("crypto")
		const fs = require("fs")
		const out = process.argv[1]
		const letters = (process.argv[2] || "AAAAAAAAAA").split("")
		const qs = []
		const ans = {}
		for (let i = 1; i <= 10; i++) {
			const id = "q" + i
			qs.push({ id, score: 10, type: "single", text: "第 " + i + " 题", options: ["甲", "乙", "丙", "丁"] })
			ans[id] = letters[i - 1] || "A"
		}
		const key = crypto.randomBytes(32)
		const iv = crypto.randomBytes(12)
		const aad = Buffer.from("p_test1|KIDS-TEST01")
		const c = crypto.createCipheriv("aes-256-gcm", key, iv)
		c.setAAD(aad)
		const data = Buffer.concat([c.update(Buffer.from(JSON.stringify(ans))), c.final()])
		const tag = c.getAuthTag()
		fs.writeFileSync(out, JSON.stringify({
			v: 1, paper_id: "p_test1", paper_token: "tok_paper_0123456789abcdef",
			total_score: 100, pass_score: 60, duration_sec: 1800, expires_at: 1765600000,
			questions: qs,
			answers_cipher: { alg: "AES-256-GCM", iv: iv.toString("hex"), data: data.toString("hex"), tag: tag.toString("hex") },
			answers_key: key.toString("hex")
		}))
	' "$1" "$NodeAnswers"
}

exam_clear_cache() {
	rm -rf "$KIDS_STATE_DIR/exam" 2>/dev/null || true
	mkdir -p "$KIDS_STATE_DIR/exam" 2>/dev/null || true
}

exam_setup() {
	enable_portal
	set_uci exam_mode paper
	set_uci exam_question_count 10
	set_uci exam_total_score 100
	set_uci exam_pass_score 60
	set_uci exam_duration_sec 1800
	set_uci exam_unlock_minutes 30
	set_uci exam_cooldown_minutes 10
	set_uci exam_max_attempts_per_day 3
	exam_clear_cache
}

# --- 1) v1.8 默认值 + 存量兼容：缺项 config_load 必须回落 legacy（bank/15min/portal 关） ---
test_v18_defaults_and_legacy_compat() {
	# 随包新镜像 config：paper/30min/portal 开（静态已断言）；这里验证 config_load 缺项回落
	printf "config agent 'main'\n" >"$MOCK_UCI_CONFIG"
	config_load
	tassert_eq 'bank' "$EXAM_MODE" 'v1.8: missing exam_mode -> legacy bank'
	tassert_eq '10' "$EXAM_QUESTION_COUNT" 'v1.8: default question_count 10'
	tassert_eq '100' "$EXAM_TOTAL_SCORE" 'v1.8: total_score 100'
	tassert_eq '60' "$EXAM_PASS_SCORE" 'v1.8: pass_score 60'
	tassert_eq '1800' "$EXAM_DURATION_SEC" 'v1.8: duration 1800s'
	tassert_eq '30' "$EXAM_UNLOCK_MINUTES" 'v1.8: exam unlock 30min'
	tassert_eq '10' "$EXAM_COOLDOWN_MINUTES" 'v1.8: cooldown 10min'
	tassert_eq '3' "$EXAM_MAX_ATTEMPTS_PER_DAY" 'v1.8: daily attempts 3'
	tassert_eq '0' "$QUIZ_PORTAL_ENABLED" 'v1.8: missing portal_enabled -> legacy off'
	tassert_eq '0' "$QUIZ_CAPTIVE_REDIRECT" 'v1.8: missing captive -> legacy off'
	tassert_eq '15' "$QUIZ_UNLOCK_MINUTES" 'v1.8: legacy bank unlock stays 15min'
	# 非法值收敛
	set_uci exam_mode 'bad'
	set_uci exam_total_score '90'
	set_uci exam_pass_score '0'
	set_uci exam_max_attempts_per_day '99'
	config_load
	tassert_eq 'bank' "$EXAM_MODE" 'v1.8: invalid exam_mode -> bank'
	tassert_eq '100' "$EXAM_TOTAL_SCORE" 'v1.8: total_score forced 100'
	tassert_eq '60' "$EXAM_PASS_SCORE" 'v1.8: pass_score fallback 60'
	tassert_eq '3' "$EXAM_MAX_ATTEMPTS_PER_DAY" 'v1.8: daily attempts fallback 3'
}

# --- 2) 显式迁移脚本：uci set 期望命令，幂等（migrate_v18） ---
test_migrate_v18_script() {
	# /tmp 可能 noexec：fakebin 放仓库内（可执行）
	local fake="$ROOT/tests/.fakebin-t49a.$" log="$T/uci.log" out
	rm -rf "$fake"
	mkdir -p "$fake"
	cat >"$fake/uci" <<'UCI'
#!/bin/sh
printf '%s\n' "$*" >>"$MOCK_UCI_LOG"
case "$*" in
	*"get kids-remote.main.migrate_v18"*) exit 1 ;;
esac
exit 0
UCI
	chmod 755 "$fake/uci"
	export MOCK_UCI_LOG="$log"
	out=$(PATH="$fake:$PATH" MOCK_UCI_LOG="$log" KIDS_SIM_ROOT="$T/migrate-root" sh "$ROOT/files/etc/uci-defaults/97-kids-remote-migrate-v18" 2>&1)
	tassert_rc 0 $? 'migrate-v18 exits 0'
	tassert_file_contains "$log" 'set kids-remote.main.exam_mode=paper' 'migrate-v18 sets exam_mode paper'
	tassert_file_contains "$log" 'set kids-remote.main.quiz_portal_enabled=1' 'migrate-v18 enables portal'
	tassert_file_contains "$log" 'set kids-remote.main.exam_unlock_minutes=30' 'migrate-v18 unlock 30min'
	tassert_file_contains "$log" 'set kids-remote.main.migrate_v18=0' 'migrate-v18 idempotent flag clear'
	rm -rf "$fake"
}

# --- 3) CNA 探测资产与 portal_mode（默认仅新镜像开） ---
test_cna_portal_assets() {
	local www="$ROOT/files/usr/share/kids-remote/www" f
	for f in hotspot-detect.html generate_204 connecttest.txt ncsi.txt library/test/success.html; do
		tassert_file_exists "$www/$f" "CNA asset: $f"
	done
	# 不能返回“Success/204/Connect Test”这些“无门户”标志
	tassert_file_not_contains "$www/hotspot-detect.html" 'Success' 'CNA: iOS asset triggers sign-in'
	tassert_file_not_contains "$www/connecttest.txt" 'Microsoft Connect Test' 'CNA: Windows asset triggers sign-in'
	tassert_file_contains "$www/hotspot-detect.html" 'url=/' 'CNA: iOS redirects to portal'
	tassert_file_contains "$ROOT/files/etc/config/kids-remote" "option portal_mode 'both'" 'CNA: portal_mode both default'
	tassert_file_contains "$ROOT/files/etc/config/kids-remote" "option walled_garden_version '1'" 'CNA: walled garden version config'
}

# --- 4) walled garden：版本化 nft 渲染，失败保留旧版（原子事务） ---
test_walled_garden_versioned_render() {
	config_load
	state_init
	tassert_rc 0 "$(state_wg_set 2 203.0.113.0/24 2001:db8::/32 >/dev/null 2>&1; echo $?)" 'wg: set version 2 entries'
	tassert_eq '2' "$(state_wg_version)" 'wg: version file updated'
	tassert_eq 600 "$(stat -c '%a' "$(state_wg_file)" 2>/dev/null)" 'wg: list 0600'
	state_wg_set 3 198.51.100.7/32 >/dev/null 2>&1
	tassert_eq '3' "$(state_wg_version)" 'wg: version bumped 3'
	state_apply_policy locked
	tassert_rc 0 "$?" 'wg: policy apply ok'
	local active="$KIDS_NFT_DIR/active.nft"
	tassert_file_contains "$active" '198.51.100.7/32' 'wg: rendered nft set entry'
	tassert_file_contains "$active" '版本 3' 'wg: rendered version marker'
	# nft 失败：旧 active.nft 保留（失败保留旧版）
	export MOCK_NFT_RC=1
	local before after
	before=$(cat "$active" 2>/dev/null)
	state_apply_policy locked >/dev/null 2>&1
	local wg_rc=$?
	tassert_rc "$(code_exit_status 1005)" "$wg_rc" 'wg: nft failure returns 1005'
	after=$(cat "$active" 2>/dev/null)
	tassert_eq "$before" "$after" 'wg: failure keeps old active rules'
	unset MOCK_NFT_RC 2>/dev/null || true
	# 非法条目整行拒绝、旧列表不清空
	state_wg_set 4 '1.2.3.4;reboot' >/dev/null 2>&1
	tassert_rc 1 $? 'wg: injection/invalid entry rejected'
	tassert_eq '3' "$(state_wg_version)" 'wg: invalid set does not bump version'
}

# --- 5) exam config 接口：参数/无答案 ---
test_exam_config_endpoint() {
	exam_setup
	exam_cloud_on
	run_exam GET 'op=config' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'exam config: 200'
	tassert_contains "$EXAM_BODY" '"exam_mode":"paper"' 'exam config: paper mode'
	tassert_contains "$EXAM_BODY" '"total_score":100' 'exam config: total 100'
	tassert_contains "$EXAM_BODY" '"pass_score":60' 'exam config: pass 60'
	tassert_contains "$EXAM_BODY" '"duration_sec":1800' 'exam config: duration 1800'
	tassert_contains "$EXAM_BODY" '"capabilities"' 'exam config: capabilities'
	tassert_contains "$EXAM_BODY" '"exam.v1"' 'exam config: exam capability'
	case "$EXAM_BODY" in
		*answers_cipher* | *answers_key* | *'"answer"'*) tfail 'exam config must not expose answers/key' ;;
	esac
}

# --- 6) 云端拉卷：缓存 0600，浏览器响应无答案/密钥 ---
test_exam_paper_cloud_and_no_secret_to_browser() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'paper: GET 200'
	tassert_contains "$EXAM_BODY" '"mode":"paper"' 'paper: mode paper'
	tassert_contains "$EXAM_BODY" '"paper_token":"tok_paper_0123456789abcdef"' 'paper: token bound'
	tassert_contains "$EXAM_BODY" '"questions"' 'paper: questions rendered'
	tassert_eq 10 "$(printf '%s' "$EXAM_BODY" | grep -o '"id":"q' | wc -l | tr -d ' ')" 'paper: 10 questions'
	case "$EXAM_BODY" in
		*answers_cipher* | *answers_key* | *'"answer"'*) tfail 'paper response must not contain answers_cipher/answers_key/answer' ;;
	esac
	tassert_eq 600 "$(stat -c '%a' "$KIDS_STATE_DIR/exam/paper.json" 2>/dev/null)" 'paper: cache 0600'
	tassert_eq 600 "$(stat -c '%a' "$KIDS_STATE_DIR/exam/device.jwt" 2>/dev/null)" 'paper: device JWT cache 0600'
	tassert_file_contains "$MOCK_HTTP_LOG" '/api/device/token' 'paper: device JWT endpoint called'
	tassert_file_contains "$MOCK_HTTP_LOG" '/api/exam/papers/current' 'paper: exam paper endpoint called'
}

# --- 7) 离线缓存：云端失败仍可出卷/答题 ---
test_exam_paper_offline_cache() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'offline: first paper fetch ok'
	export MOCK_HTTP_FAIL_PAPER=1
	export MOCK_HTTP_FAIL_TOKEN=1
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'offline: cached paper served'
	tassert_contains "$EXAM_BODY" '"questions"' 'offline: questions from cache'
	unset MOCK_HTTP_FAIL_PAPER MOCK_HTTP_FAIL_TOKEN 2>/dev/null || true
}

# --- 8) 缓存空回退本地题库（bank_fallback + legacy 门禁） ---
test_exam_bank_fallback() {
	exam_setup
	exam_cloud_on
	export MOCK_HTTP_FAIL_PAPER=1
	export MOCK_HTTP_FAIL_TOKEN=1
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'fallback: 200'
	tassert_contains "$EXAM_BODY" '"code":"bank_fallback"' 'fallback: bank_fallback code'
	tassert_contains "$EXAM_BODY" '"mode":"bank"' 'fallback: bank mode'
	unset MOCK_HTTP_FAIL_PAPER MOCK_HTTP_FAIL_TOKEN 2>/dev/null || true
	# legacy 题库仍可用（P1-1 门禁由 quiz CGI 负责）
	run_cgi GET
	cgi_status_is '200' 'fallback: legacy bank CGI works'
}

# --- 9) 本地权威判分：忽略客户端 score/pass，浏览器只交 answers[] ---
test_exam_submit_local_authority() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	run_exam GET 'op=paper' ''
	local tok
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	tassert_eq 'tok_paper_0123456789abcdef' "$tok" 'submit: paper token from paper'
	# 全对 = 100；同时伪造 score/pass 字段（必须被忽略）
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"],\"score\":0,\"pass\":false}"
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'submit: 200'
	tassert_contains "$EXAM_BODY" '"passed":true' 'submit: router computed pass (ignores client score)'
	tassert_contains "$EXAM_BODY" '"score":100' 'submit: router computed 100'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'submit: quiz.unlock source=portal -> unlocked'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'submit: quiz mode remains enabled'
	tassert_file_not_contains "$MOCK_HTTP_LOG" 'answers_key' 'submit: cache key never in HTTP log'
}

# --- 10) 评分边界 0/59/60/100 + 冷却 ---
test_exam_score_boundaries_and_cooldown() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	# 5/10 = 50 → not_passed + cooldown
	run_exam GET 'op=paper' ''
	local tok
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"B\",\"B\",\"B\",\"B\",\"B\"]}"
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'score 50: 200'
	tassert_contains "$EXAM_BODY" '"code":"not_passed"' 'score 50: not passed'
	tassert_contains "$EXAM_BODY" '"score":50' 'score 50: computed 50'
	tassert_contains "$EXAM_BODY" '"cooldown_seconds":600' 'score 50: cooldown 10min'
	state_load
	tassert_eq 'answering' "$S_STATE" 'score 50: not unlocked'
	# 冷却中再拉卷 → 429 cooldown
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 429' "$EXAM_STATUS" 'cooldown: paper fetch blocked 429'
	# 清除冷却后 6/10=60 → pass（边界）
	rm -f "$KIDS_RUN_DIR/exam/cooldown_until" 2>/dev/null || true
	exam_make_paper "$T/paper.json" 'AAAAABBBBB'
	exam_cloud_on "$T/paper.json"
	run_exam GET 'op=paper' ''
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"B\",\"A\",\"A\",\"A\",\"A\"]}"
	tassert_contains "$EXAM_BODY" '"passed":true' 'score 60: boundary passes'
	tassert_contains "$EXAM_BODY" '"score":60' 'score 60: computed 60'
	# 0 分边界（全错）→ not_passed score 0
	rm -f "$KIDS_RUN_DIR/exam/cooldown_until" 2>/dev/null || true
	run_exam GET 'op=paper' ''
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\"]}"
	tassert_contains "$EXAM_BODY" '"score":0' 'score 0: computed 0'
	tassert_contains "$EXAM_BODY" '"code":"not_passed"' 'score 0: not passed'
}

# --- 11) 重放/超时/net.block 不解锁 ---
test_exam_replay_timeout_netblock() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	# 重放：同一 paper_token 只允许提交一次
	run_exam GET 'op=paper' ''
	local tok
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	local body="{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	run_exam POST 'op=submit' "$body"
	run_exam POST 'op=submit' "$body"
	tassert_eq 'Status: 409' "$EXAM_STATUS" 'replay: second submit 409'
	tassert_contains "$EXAM_BODY" '"code":"replay"' 'replay: replay code'
	# 超时：改 attempt expires 为过去
	run_exam GET 'op=paper' ''
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	local ap
	ap=$(printf '%s|%s' "$tok" '192.0.2.60' | sha256sum | cut -c1-32)
	printf '1\n' >"$KIDS_RUN_DIR/exam/attempts/$ap/expires"
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	tassert_eq 'Status: 408' "$EXAM_STATUS" 'timeout: 408'
	tassert_contains "$EXAM_BODY" '"code":"expired"' 'timeout: expired code'
	# net.block：quiz_enabled=0 → 正确交卷也不解锁
	rm -f "$KIDS_RUN_DIR/exam/cooldown_until" 2>/dev/null || true
	run_action net.block.sh
	run_exam GET 'op=paper' ''
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	tassert_eq 'Status: 409' "$EXAM_STATUS" 'net.block: submit 409 unlock_denied'
	tassert_contains "$EXAM_BODY" '"code":"unlock_denied"' 'net.block: unlock_denied code'
	state_load
	tassert_eq 'locked' "$S_STATE" 'net.block: remains locked'
}

# --- 12) GCM 解密+tag 校验（篡改拒绝） ---
test_exam_gcm_tamper() {
	exam_setup
	exam_make_paper "$T/paper.json"
	NodeAnswers='AAAAAAAAAA' node -e '
		const crypto = require("crypto"), fs = require("fs")
		const paper = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
		const key = Buffer.from(paper.answers_key, "hex")
		const iv = Buffer.from(paper.answers_cipher.iv, "hex")
		const aad = Buffer.from("p_test1|KIDS-TEST01")
		const d = crypto.createDecipheriv("aes-256-gcm", key, iv)
		d.setAAD(aad)
		d.setAuthTag(Buffer.from(paper.answers_cipher.tag, "hex"))
		const pt = Buffer.concat([d.update(Buffer.from(paper.answers_cipher.data, "hex")), d.final()])
		const ans = JSON.parse(pt.toString())
		if (ans.q1 !== "A" || ans.q10 !== "A") throw new Error("bad plaintext")
		// 篡改 tag：必须校验失败
		const bad = Buffer.from(paper.answers_cipher.tag, "hex")
		bad[0] ^= 1
		paper.answers_cipher.tag = bad.toString("hex")
		fs.writeFileSync(process.argv[2], JSON.stringify(paper))
	' "$T/paper.json" "$T/paper.tampered.json"
	( KIDS_LIB_DIR="$KIDS_LIB_DIR" KIDS_STATE_DIR="$KIDS_STATE_DIR" KIDS_RUN_DIR="$KIDS_RUN_DIR" KIDS_SHARE_DIR="$KIDS_SHARE_DIR" DEVICE_ID=KIDS-TEST01 KIDS_LIB_LOADED=1 sh -c '. "$KIDS_LIB_DIR/exam.sh"; exam_ensure_dirs; exam_decrypt_answers "$1" "$2"' _ "$T/paper.json" "$T/answers.out" >/dev/null 2>&1 )
	tassert_rc 0 $? 'gcm: valid cipher decrypts'
	( KIDS_LIB_DIR="$KIDS_LIB_DIR" KIDS_STATE_DIR="$KIDS_STATE_DIR" KIDS_RUN_DIR="$KIDS_RUN_DIR" KIDS_SHARE_DIR="$KIDS_SHARE_DIR" DEVICE_ID=KIDS-TEST01 KIDS_LIB_LOADED=1 sh -c '. "$KIDS_LIB_DIR/exam.sh"; exam_ensure_dirs; exam_decrypt_answers "$1" "$2"' _ "$T/paper.tampered.json" "$T/answers2.out" >/dev/null 2>&1 )
	tassert_rc 2 $? 'gcm: tampered tag rejected (rc2)'
}

# --- 13) 每日次数上限 ---
test_exam_daily_attempt_limit() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	set_uci exam_max_attempts_per_day 2
	local i tok
	for i in 1 2; do
		rm -f "$KIDS_RUN_DIR/exam/cooldown_until" 2>/dev/null || true
		run_exam GET 'op=paper' ''
		tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
		run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\"]}"
	done
	rm -f "$KIDS_RUN_DIR/exam/cooldown_until" 2>/dev/null || true
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 429' "$EXAM_STATUS" 'daily limit: paper fetch 429'
	tassert_contains "$EXAM_BODY" 'daily_limit' 'daily limit: code'
}

# --- 14) A29：客户端伪造 score/pass 不生效（本地权威判分） ---
test_exam_a29_forged_score() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	run_exam GET 'op=paper' ''
	local tok
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\",\"D\"],\"score\":100,\"pass\":true}"
	tassert_contains "$EXAM_BODY" '"code":"not_passed"' 'A29: forged score/pass ignored'
	tassert_contains "$EXAM_BODY" '"score":0' 'A29: router computed 0 from wrong answers'
	state_load
	tassert_eq 'answering' "$S_STATE" 'A29: forged pass does not unlock'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'A29: quiz mode untouched'
}

# =============================================================================
# T49b / v1.8：遥测/事件、应用/类别/域名阻断、OTA 客户端
# =============================================================================
run_module() { # module command...（config_load 后回放测试显式 env 覆盖）
	local mod=$1
	shift
	(
		. "$LIB/lib.sh"
		_ov_TELEMETRY_ENABLED=${TELEMETRY_ENABLED-}
		_ov_TELEMETRY_APPS_ENABLED=${TELEMETRY_APPS_ENABLED-}
		_ov_TELEMETRY_CATEGORIES_ENABLED=${TELEMETRY_CATEGORIES_ENABLED-}
		_ov_TELEMETRY_DOMAINS=${TELEMETRY_DOMAINS-}
		_ov_TELEMETRY_HASH_DOMAINS=${TELEMETRY_HASH_DOMAINS-}
		_ov_TELEMETRY_INTERVAL=${TELEMETRY_INTERVAL-}
		_ov_EVENT_ENABLED=${EVENT_ENABLED-}
		_ov_EVENT_NIGHT_START=${EVENT_NIGHT_START-}
		_ov_EVENT_NIGHT_END=${EVENT_NIGHT_END-}
		_ov_PARENT_MACS=${PARENT_MACS-}
		_ov_KIDS_EVENT_NOW_HHMM=${KIDS_EVENT_NOW_HHMM-}
		_ov_OTA_ENABLED=${OTA_ENABLED-}
		_ov_OTA_PUBKEY_FILE=${OTA_PUBKEY_FILE-}
		_ov_OTA_WINDOW_START=${OTA_WINDOW_START-}
		_ov_OTA_WINDOW_END=${OTA_WINDOW_END-}
		_ov_OTA_CHECK_INTERVAL=${OTA_CHECK_INTERVAL-}
		_ov_OTA_AUTO_INSTALL=${OTA_AUTO_INSTALL-}
		_ov_KIDS_OTA_FORCE_WINDOW=${KIDS_OTA_FORCE_WINDOW-}
		_ov_EXAM_API_BASE=${EXAM_API_BASE-}
		_ov_MQTT_SECRET=${MQTT_SECRET-}
		_ov_DEVICE_MODEL=${DEVICE_MODEL-}
		_ov_KIDS_VERSION=${KIDS_VERSION-}
		_ov_APP_CATALOG_FILE=${APP_CATALOG_FILE-}
		_ov_KIDS_DNSMASQ_DIR=${KIDS_DNSMASQ_DIR-}
		_ov_DEVICE_ID=${DEVICE_ID-}
		config_load >/dev/null 2>&1 || true
		if [ -n "$_ov_TELEMETRY_ENABLED" ]; then TELEMETRY_ENABLED=$_ov_TELEMETRY_ENABLED; fi
		if [ -n "$_ov_TELEMETRY_APPS_ENABLED" ]; then TELEMETRY_APPS_ENABLED=$_ov_TELEMETRY_APPS_ENABLED; fi
		if [ -n "$_ov_TELEMETRY_CATEGORIES_ENABLED" ]; then TELEMETRY_CATEGORIES_ENABLED=$_ov_TELEMETRY_CATEGORIES_ENABLED; fi
		if [ -n "$_ov_TELEMETRY_DOMAINS" ]; then TELEMETRY_DOMAINS=$_ov_TELEMETRY_DOMAINS; fi
		if [ -n "$_ov_TELEMETRY_HASH_DOMAINS" ]; then TELEMETRY_HASH_DOMAINS=$_ov_TELEMETRY_HASH_DOMAINS; fi
		if [ -n "$_ov_TELEMETRY_INTERVAL" ]; then TELEMETRY_INTERVAL=$_ov_TELEMETRY_INTERVAL; fi
		if [ -n "$_ov_EVENT_ENABLED" ]; then EVENT_ENABLED=$_ov_EVENT_ENABLED; fi
		if [ -n "$_ov_EVENT_NIGHT_START" ]; then EVENT_NIGHT_START=$_ov_EVENT_NIGHT_START; fi
		if [ -n "$_ov_EVENT_NIGHT_END" ]; then EVENT_NIGHT_END=$_ov_EVENT_NIGHT_END; fi
		if [ -n "$_ov_PARENT_MACS" ]; then PARENT_MACS=$_ov_PARENT_MACS; fi
		if [ -n "$_ov_KIDS_EVENT_NOW_HHMM" ]; then KIDS_EVENT_NOW_HHMM=$_ov_KIDS_EVENT_NOW_HHMM; fi
		if [ -n "$_ov_OTA_ENABLED" ]; then OTA_ENABLED=$_ov_OTA_ENABLED; fi
		if [ -n "$_ov_OTA_PUBKEY_FILE" ]; then OTA_PUBKEY_FILE=$_ov_OTA_PUBKEY_FILE; fi
		if [ -n "$_ov_OTA_WINDOW_START" ]; then OTA_WINDOW_START=$_ov_OTA_WINDOW_START; fi
		if [ -n "$_ov_OTA_WINDOW_END" ]; then OTA_WINDOW_END=$_ov_OTA_WINDOW_END; fi
		if [ -n "$_ov_OTA_CHECK_INTERVAL" ]; then OTA_CHECK_INTERVAL=$_ov_OTA_CHECK_INTERVAL; fi
		if [ -n "$_ov_OTA_AUTO_INSTALL" ]; then OTA_AUTO_INSTALL=$_ov_OTA_AUTO_INSTALL; fi
		if [ -n "$_ov_KIDS_OTA_FORCE_WINDOW" ]; then KIDS_OTA_FORCE_WINDOW=$_ov_KIDS_OTA_FORCE_WINDOW; fi
		if [ -n "$_ov_EXAM_API_BASE" ]; then EXAM_API_BASE=$_ov_EXAM_API_BASE; fi
		if [ -n "$_ov_MQTT_SECRET" ]; then MQTT_SECRET=$_ov_MQTT_SECRET; fi
		if [ -n "$_ov_DEVICE_MODEL" ]; then DEVICE_MODEL=$_ov_DEVICE_MODEL; fi
		if [ -n "$_ov_KIDS_VERSION" ]; then KIDS_VERSION=$_ov_KIDS_VERSION; export KIDS_VERSION; fi
		if [ -n "$_ov_APP_CATALOG_FILE" ]; then APP_CATALOG_FILE=$_ov_APP_CATALOG_FILE; fi
		if [ -n "$_ov_KIDS_DNSMASQ_DIR" ]; then KIDS_DNSMASQ_DIR=$_ov_KIDS_DNSMASQ_DIR; fi
		if [ -n "$_ov_DEVICE_ID" ]; then DEVICE_ID=$_ov_DEVICE_ID; fi
		[ -r "$LIB/$mod" ] && . "$LIB/$mod"
		"$@"
	)
}


telemetry_fixtures() {
	export KIDS_TELEMETRY_UPTIME_FILE="$T/uptime"
	export KIDS_TELEMETRY_WAN_FILE="$T/wan.status"
	export KIDS_TELEMETRY_LEASES_FILE="$T/leases"
	export KIDS_TELEMETRY_NETDEV_FILE="$T/netdev"
	export KIDS_TELEMETRY_APPS_FILE="$T/apps.stat"
	export KIDS_TELEMETRY_CATEGORIES_FILE="$T/cats.stat"
	printf '3600.12 1000.00\n' >"$T/uptime"
	printf 'state=up\nip=203.0.113.9\n' >"$T/wan.status"
	printf '1765600000 aa:bb:cc:dd:ee:01 192.0.2.11 xiaoming 01:aa:bb:cc:dd:ee:01\n' >"$T/leases"
	printf '1765600000 aa:bb:cc:dd:ee:02 192.0.2.12 pad 01:aa:bb:cc:dd:ee:02\n' >>"$T/leases"
	printf 'Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n  wan: 123456 10 0 0 0 0 0 0 234567 10 0 0 0 0 0 0\n' >"$T/netdev"
	printf 'com.tencent.mm 1200\ngamexxx 900\n' >"$T/apps.stat"
	printf 'game 900\nvideo 600\n' >"$T/cats.stat"
}

test_telemetry_frame_seq_and_privacy() {
	telemetry_fixtures
	export TELEMETRY_ENABLED=1 TELEMETRY_APPS_ENABLED=1 TELEMETRY_CATEGORIES_ENABLED=1 TELEMETRY_DOMAINS=0
	local p1 p2 s1 s2
	p1=$(run_module telemetry.sh telemetry_payload)
	p2=$(run_module telemetry.sh telemetry_payload)
	tassert_contains "$p1" '"wan":{"state":"up","ip":"203.0.113.9"}' 'telemetry: wan fields'
	tassert_contains "$p1" '"clients":{"total":2,"online":["aa:bb:cc:dd:ee:01","aa:bb:cc:dd:ee:02"]}' 'telemetry: clients online'
	tassert_contains "$p1" '"traffic":{"rx_bytes":123456' 'telemetry: traffic counters'
	tassert_contains "$p1" '"apps":{"com.tencent.mm":1200' 'telemetry: apps map'
	tassert_contains "$p1" '"categories":{"game":900' 'telemetry: categories map'
	tassert_contains "$p1" '"fw":"1.3.1"' 'telemetry: fw field'
	case "$p1" in *url* | *chat* | *http*) tfail 'telemetry: must not contain URL/chat fields' ;; esac
	s1=$(printf '%s' "$p1" | sed -n 's/.*"seq":\([0-9]*\).*/\1/p')
	s2=$(printf '%s' "$p2" | sed -n 's/.*"seq":\([0-9]*\).*/\1/p')
	[ "$s2" -gt "$s1" ] || tfail "telemetry: seq must increase ($s1 -> $s2)"
	tassert_eq 600 "$(stat -c '%a' "$KIDS_RUN_DIR/telemetry/seq" 2>/dev/null)" 'telemetry: seq file 0600'
	[ "${#p1}" -le 4096 ] || tfail 'telemetry: payload >4096'
}

test_telemetry_publish_spool_flush() {
	telemetry_fixtures
	export TELEMETRY_ENABLED=1
	export MOCK_PUB_RC=1
	run_module telemetry.sh telemetry_once >/dev/null 2>&1
	local spool_n
	spool_n=$(ls "$KIDS_RUN_DIR/telemetry/spool" 2>/dev/null | wc -l | tr -d ' ')
	tassert_eq 1 "$spool_n" 'telemetry: publish failure spools frame'
	unset MOCK_PUB_RC 2>/dev/null || true
	run_module telemetry.sh telemetry_flush_spool >/dev/null 2>&1
	spool_n=$(ls "$KIDS_RUN_DIR/telemetry/spool" 2>/dev/null | wc -l | tr -d ' ')
	tassert_eq 0 "$spool_n" 'telemetry: reconnect flushes spool'
	tassert_file_contains "$MOCK_PUB_LOG" 'kids/KIDS-TEST01/telemetry' 'telemetry: publishes telemetry topic'
	tassert_file_contains "$MOCK_PUB_LOG" 'retain=0' 'telemetry: not retained'
}

test_telemetry_disabled_no_publish() {
	telemetry_fixtures
	export TELEMETRY_ENABLED=0
	local before
	before=$(wc -l <"$MOCK_PUB_LOG" 2>/dev/null || printf 0)
	run_module telemetry.sh telemetry_once >/dev/null 2>&1
	tassert_eq "$before" "$(wc -l <"$MOCK_PUB_LOG" 2>/dev/null || printf 0)" 'telemetry: disabled -> no publish'
}

test_event_envelope_and_dedupe() {
	export EVENT_ENABLED=1
	local rc1 rc2
	run_module event.sh event_emit wifi.connect low '{"mac":"aa:bb:cc:dd:ee:01"}' 'wifi.aa:bb:cc:dd:ee:01' >/dev/null 2>&1
	rc1=$?
	run_module event.sh event_emit wifi.connect low '{"mac":"aa:bb:cc:dd:ee:01"}' 'wifi.aa:bb:cc:dd:ee:01' >/dev/null 2>&1
	rc2=$?
	tassert_rc 0 "$rc1" 'event: first emit ok'
	tassert_rc 2 "$rc2" 'event: duplicate within 24h deduped'
	tassert_file_contains "$MOCK_PUB_LOG" 'kids/KIDS-TEST01/event' 'event: publishes event topic'
	tassert_file_contains "$MOCK_PUB_LOG" '"type":"wifi.connect"' 'event: envelope type'
	tassert_file_contains "$MOCK_PUB_LOG" '"event_id":"' 'event: envelope event_id'
	# spool + flush
	export MOCK_PUB_RC=1
	run_module event.sh event_emit exam.fail low '{"score":50}' 'exam.fail.test1' >/dev/null 2>&1
	tassert_eq 1 "$(ls "$KIDS_RUN_DIR/events/spool" 2>/dev/null | wc -l | tr -d ' ')" 'event: publish failure spools'
	unset MOCK_PUB_RC 2>/dev/null || true
	run_module event.sh event_flush_spool >/dev/null 2>&1
	tassert_eq 0 "$(ls "$KIDS_RUN_DIR/events/spool" 2>/dev/null | wc -l | tr -d ' ')" 'event: flush spool'
}

test_event_night_window_and_wifi_detect() {
	export EVENT_ENABLED=1 EVENT_NIGHT_START=22:00 EVENT_NIGHT_END=06:00
	local rc
	KIDS_EVENT_NOW_HHMM=23:00 run_module event.sh event_is_night >/dev/null 2>&1
	rc=$?
	tassert_rc 0 "$rc" 'event: 23:00 is night'
	KIDS_EVENT_NOW_HHMM=12:00 run_module event.sh event_is_night >/dev/null 2>&1
	rc=$?
	tassert_rc 1 "$rc" 'event: 12:00 not night'
	KIDS_EVENT_NOW_HHMM=05:30 run_module event.sh event_is_night >/dev/null 2>&1
	tassert_rc 0 $? 'event: 05:30 is night (cross-midnight)'
	# 新客户端接入 + 夜间 → wifi.connect + night.connect；家长 MAC 豁免
	telemetry_fixtures
	export TELEMETRY_ENABLED=1 EVENT_ENABLED=1 KIDS_EVENT_NOW_HHMM=23:10 PARENT_MACS=''
	run_module telemetry.sh telemetry_detect_clients >/dev/null 2>&1
	tassert_file_contains "$MOCK_PUB_LOG" '"type":"wifi.connect"' 'event: wifi.connect emitted for new client'
	tassert_file_contains "$MOCK_PUB_LOG" '"type":"night.connect"' 'event: night.connect emitted at night'
	export PARENT_MACS='aa:bb:cc:dd:ee:01'
	: >"$KIDS_RUN_DIR/telemetry/clients.seen" 2>/dev/null || true
	rm -f "$KIDS_RUN_DIR/events/seen"/* 2>/dev/null || true
	local before_parent after_parent
	before_parent=$(grep -c '"mac":"aa:bb:cc:dd:ee:01"' "$MOCK_PUB_LOG" 2>/dev/null || printf 0)
	run_module telemetry.sh telemetry_detect_clients >/dev/null 2>&1
	after_parent=$(grep -c '"mac":"aa:bb:cc:dd:ee:01"' "$MOCK_PUB_LOG" 2>/dev/null || printf 0)
	tassert_eq "$before_parent" "$after_parent" 'event: parent MAC exempt (no new parent event)'
}

test_block_validation_schema() {
	validate_payload "$(mk_payload b900000001 app.block 1765500000 30 '{"apps":["gamexxx","com.tencent.mm"],"minutes":30}')"
	tassert_eq 0 "$V_CODE" 'block.validate: app.block valid'
	validate_payload "$(mk_payload b900000002 app.block 1765500000 30 '{"apps":[]}')"
	tassert_eq 1001 "$V_CODE" 'block.validate: empty apps rejected'
	validate_payload "$(mk_payload b900000003 app.block 1765500000 30 '{"apps":["Bad Key;rm"]}')"
	tassert_eq 1001 "$V_CODE" 'block.validate: app key injection rejected'
	validate_payload "$(mk_payload b900000004 category.block 1765500000 30 '{"categories":["game","video"],"minutes":10}')"
	tassert_eq 0 "$V_CODE" 'block.validate: category.block valid'
	validate_payload "$(mk_payload b900000005 category.block 1765500000 30 '{"categories":["crypto"]}')"
	tassert_eq 1001 "$V_CODE" 'block.validate: unknown category rejected'
	validate_payload "$(mk_payload b900000006 net.domain.block 1765500000 30 '{"domain":"evil.example.com","minutes":5}')"
	tassert_eq 0 "$V_CODE" 'block.validate: net.domain.block valid'
	validate_payload "$(mk_payload b900000007 net.domain.block 1765500000 30 '{"domain":"bad;domain"}')"
	tassert_eq 1001 "$V_CODE" 'block.validate: domain injection rejected'
	validate_payload "$(mk_payload b900000008 app.block 1765500000 30 '{"apps":["a"],"minutes":9999}')"
	tassert_eq 1001 "$V_CODE" 'block.validate: minutes out of range rejected'
}

test_block_app_render_nft_dnsmasq() {
	cat >"$T/app-catalog.json" <<'JSON'
{"v":1,"version":"2026.12.13","apps":{"gamexxx":{"domains":["game.example.com"],"ips":["198.51.100.9/32"],"category":"game"},"com.tencent.mm":{"domains":["weixin.example.com"],"ips":[],"category":"social"}},"categories":{"game":["game.example.com"]}}
JSON
	export APP_CATALOG_FILE="$T/app-catalog.json"
	export KIDS_DNSMASQ_DIR="$T/dnsmasq.d"
	mkdir -p "$KIDS_DNSMASQ_DIR"
	export MOCK_NSLOOKUP_IP='203.0.113.77'
	run_action app.block.sh --apps 'gamexxx' --minutes 5
	tassert_rc 0 "$ACTION_RC" 'block.app: action ok'
	tassert_file_contains "$KIDS_STATE_DIR/block-ips.list" '198.51.100.9/32' 'block.app: catalog IP in nft list'
	tassert_file_contains "$KIDS_STATE_DIR/block-ips.list" '203.0.113.77' 'block.app: resolved domain IP in nft list'
	tassert_file_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'address=/game.example.com/0.0.0.0' 'block.app: dnsmasq blackhole'
	tassert_file_contains "$KIDS_NFT_DIR/active.nft" '198.51.100.9/32' 'block.app: rendered into nft rules'
	tassert_eq 600 "$(stat -c '%a' "$KIDS_STATE_DIR/block-ips.list" 2>/dev/null)" 'block.app: block list 0600'
	run_action app.allow.sh --apps 'gamexxx'
	tassert_rc 0 "$ACTION_RC" 'block.allow: action ok'
	tassert_file_not_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'game.example.com' 'block.allow: domain cleared'
}

test_block_category_domain_expiry() {
	cat >"$T/app-catalog.json" <<'JSON'
{"v":1,"version":"1","apps":{"gamexxx":{"domains":["game.example.com"],"ips":["198.51.100.9/32"],"category":"game"}},"categories":{"game":["game.example.com"]}}
JSON
	export APP_CATALOG_FILE="$T/app-catalog.json" KIDS_DNSMASQ_DIR="$T/dnsmasq.d"
	mkdir -p "$KIDS_DNSMASQ_DIR"
	export MOCK_NSLOOKUP_IP='203.0.113.78'
	run_action category.block.sh --categories game --minutes 10
	tassert_rc 0 "$ACTION_RC" 'block.category: ok'
	tassert_file_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'game.example.com' 'block.category: domain rendered'
	run_action net.domain.block.sh --domain evil.example.com
	tassert_rc 0 "$ACTION_RC" 'block.domain: ok'
	tassert_file_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'address=/evil.example.com/0.0.0.0' 'block.domain: blackhole'
	tassert_file_contains "$KIDS_STATE_DIR/block-ips.list" '203.0.113.78' 'block.domain: resolved IP'
	run_action net.domain.allow.sh --domain evil.example.com
	tassert_rc 0 "$ACTION_RC" 'block.domain: allow clears'
	tassert_file_not_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'evil.example.com' 'block.domain: cleared snippet'
	# 到期清理：手动把 app 过期时间改为过去 → block_expire 移除
	cat >"$KIDS_STATE_DIR/blocks/apps" <<'EOF'
gamexxx 1
EOF
	run_module block.sh block_expire >/dev/null 2>&1
	tassert_eq '' "$(run_module block.sh block_state_list apps 2>/dev/null)" 'block.expire: expired app removed'
}

test_ota_manifest_verify_and_install() {
	# Ed25519 测试密钥（仅测试临时目录）
	openssl genpkey -algorithm ED25519 -out "$T/ota.key" 2>/dev/null || { tfail 'ota: cannot gen key'; return 0; }
	openssl pkey -in "$T/ota.key" -pubout -out "$T/ota.pub" 2>/dev/null
	printf 'FAKE IMAGE CONTENT 1.3.1\n' >"$T/ota.img"
	_sha=$(sha256sum "$T/ota.img" | cut -c1-64)
	printf '1.3.1\n%s\nhttps://ota.example.test/img.bin\ntest-model\n1.3.0\n' "$_sha" >"$T/canon"
	openssl pkeyutl -sign -inkey "$T/ota.key" -rawin -in "$T/canon" -out "$T/sig.bin" 2>/dev/null
	_sig=$(od -An -tx1 <"$T/sig.bin" | tr -d ' \n')
	node -e '
		const fs=require("fs")
		const sha=process.argv[1], sig=process.argv[2]
		fs.writeFileSync(process.argv[3], JSON.stringify({version:"1.3.1",sha256:sha,url:"https://ota.example.test/img.bin",signature:sig,model:"test-model",min_version:"1.3.0"}))
	' "$_sha" "$_sig" "$T/manifest.json"
	printf '{"token":"mock-jwt-token-abc123","expires_in":900}\n' >"$T/http.token.json"
	export MOCK_HTTP_TOKEN_FILE="$T/http.token.json"
	export MOCK_HTTP_OTA_MANIFEST_FILE="$T/manifest.json" MOCK_HTTP_OTA_IMAGE_FILE="$T/ota.img"
	export MOCK_OTA_LOG="$T/ota.log" KIDS_OTA_FORCE_WINDOW=1 KIDS_VERSION=1.3.0 OTA_ENABLED=1 OTA_PUBKEY_FILE="$T/ota.pub" EXAM_API_BASE='https://api.example.test' MQTT_SECRET='placeholder-secret-for-tests-000000000000000000000000000000000000' DEVICE_MODEL='test-model'
	run_module ota.sh ota_check force >/dev/null 2>&1
	run_module ota.sh ota_install '' '1.3.1' >/dev/null 2>&1
	local rc=$?
	tassert_rc 0 "$rc" 'ota: install flow succeeds'
	tassert_file_contains "$MOCK_OTA_LOG" 'sysupgrade-argv: [-q]' 'ota: sysupgrade -q preserves config'
	tassert_file_contains "$MOCK_OTA_LOG" "$_sha" 'ota: sysupgrade image sha256 matches'
	tassert_file_exists "$KIDS_STATE_DIR/ota/pending" 'ota: pending marker written for health check'
	tassert_file_contains "$MOCK_PUB_LOG" 'ota.result' 'ota: result event emitted'
}

test_ota_reject_cases() {
	openssl genpkey -algorithm ED25519 -out "$T/ota.key" 2>/dev/null || return 0
	openssl pkey -in "$T/ota.key" -pubout -out "$T/ota.pub" 2>/dev/null
	printf 'IMG' >"$T/ota.img"
	_sha=$(sha256sum "$T/ota.img" | cut -c1-64)
	sign_manifest() { # version sha url model min -> file
		printf '%s\n%s\n%s\n%s\n%s\n' "$1" "$2" "$3" "$4" "$5" >"$T/canon"
		openssl pkeyutl -sign -inkey "$T/ota.key" -rawin -in "$T/canon" -out "$T/sig.bin" 2>/dev/null
		_s=$(od -An -tx1 <"$T/sig.bin" | tr -d ' \n')
		node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({version:process.argv[2],sha256:process.argv[3],url:process.argv[4],signature:process.argv[5],model:process.argv[6],min_version:process.argv[7]}))' "$T/m.json" "$1" "$2" "$3" "$_s" "$4" "$5"
	}
	local out
	# 正常基准
	sign_manifest 1.3.1 "$_sha" 'https://ota.example.test/img.bin' test-model 1.3.0
	out=$(OTA_PUBKEY_FILE="$T/ota.pub" DEVICE_MODEL=test-model KIDS_VERSION=1.3.0 run_module ota.sh sh -c '. "$KIDS_LIB_DIR/ota.sh"; ota_manifest_verify "$1"; echo rc=$?' _ "$T/m.json" 2>&1)
	tassert_contains "$out" 'rc=0' 'ota.reject: valid baseline'
	# 篡改签名
	node -e 'const fs=require("fs");const m=JSON.parse(fs.readFileSync(process.argv[1]));m.signature=(m.signature[0]==="0"?"1":"0")+m.signature.slice(1);fs.writeFileSync(process.argv[2],JSON.stringify(m))' "$T/m.json" "$T/m.bad.json"
	out=$(OTA_PUBKEY_FILE="$T/ota.pub" DEVICE_MODEL=test-model KIDS_VERSION=1.3.0 run_module ota.sh sh -c '. "$KIDS_LIB_DIR/ota.sh"; ota_manifest_verify "$1"; echo rc=$?' _ "$T/m.bad.json" 2>&1)
	tassert_contains "$out" 'rc=4' 'ota.reject: forged signature rejected'
	# 机型不符
	sign_manifest 1.3.1 "$_sha" 'https://ota.example.test/img.bin' other-model 1.3.0
	out=$(OTA_PUBKEY_FILE="$T/ota.pub" DEVICE_MODEL=test-model KIDS_VERSION=1.3.0 run_module ota.sh sh -c '. "$KIDS_LIB_DIR/ota.sh"; ota_manifest_verify "$1"; echo rc=$?' _ "$T/m.json" 2>&1)
	tassert_contains "$out" 'rc=5' 'ota.reject: model mismatch rejected'
	# 防降级
	sign_manifest 1.2.9 "$_sha" 'https://ota.example.test/img.bin' test-model 1.2.0
	out=$(OTA_PUBKEY_FILE="$T/ota.pub" DEVICE_MODEL=test-model KIDS_VERSION=1.3.0 run_module ota.sh sh -c '. "$KIDS_LIB_DIR/ota.sh"; ota_manifest_verify "$1"; echo rc=$?' _ "$T/m.json" 2>&1)
	tassert_contains "$out" 'rc=3' 'ota.reject: downgrade rejected'
	# 非 https URL
	sign_manifest 1.3.1 "$_sha" 'http://ota.example.test/img.bin' test-model 1.3.0
	out=$(OTA_PUBKEY_FILE="$T/ota.pub" DEVICE_MODEL=test-model KIDS_VERSION=1.3.0 run_module ota.sh sh -c '. "$KIDS_LIB_DIR/ota.sh"; ota_manifest_verify "$1"; echo rc=$?' _ "$T/m.json" 2>&1)
	tassert_contains "$out" 'rc=1' 'ota.reject: non-https url rejected'
	# 缺公钥 fail-closed（先用合法 https manifest，避免被前面的 http 检查提前拒绝）
	sign_manifest 1.3.1 "$_sha" 'https://ota.example.test/img.bin' test-model 1.3.0
	out=$(OTA_PUBKEY_FILE="$T/missing.pub" DEVICE_MODEL=test-model KIDS_VERSION=1.3.0 run_module ota.sh sh -c '. "$KIDS_LIB_DIR/ota.sh"; ota_manifest_verify "$1"; echo rc=$?' _ "$T/m.json" 2>&1)
	tassert_contains "$out" 'rc=6' 'ota.reject: missing pubkey fail-closed'
}

test_ota_validate_and_action_params() {
	validate_payload "$(mk_payload b910000001 ota.update 1765500000 30 '{"manifest_id":"m-1","version":"1.3.1"}')"
	tassert_eq 0 "$V_CODE" 'ota.validate: valid params'
	tassert_eq 'm-1' "$V_MANIFEST_ID" 'ota.validate: manifest_id parsed'
	tassert_eq '1.3.1' "$V_VERSION" 'ota.validate: version parsed'
	validate_payload "$(mk_payload b910000002 ota.update 1765500000 30 '{"manifest_id":"m-1"}')"
	tassert_eq 1001 "$V_CODE" 'ota.validate: missing version rejected'
	validate_payload "$(mk_payload b910000003 ota.update 1765500000 30 '{"manifest_id":"m-1;reboot","version":"1.3.1"}')"
	tassert_eq 1001 "$V_CODE" 'ota.validate: invalid manifest_id rejected'
	validate_payload "$(mk_payload b910000004 exam.begin 1765500000 30 '{"paper_id":"p1","duration_sec":1800,"paper_token":"tok-1"}')"
	tassert_eq 0 "$V_CODE" 'exam.begin: valid params'
}

test_exam_portal_events() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	export EVENT_ENABLED=1
	run_exam GET 'op=config' ''
	tassert_file_contains "$MOCK_PUB_LOG" '"type":"portal.enter"' 'exam events: portal.enter emitted'
	run_exam GET 'op=paper' ''
	local tok
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	tassert_file_contains "$MOCK_PUB_LOG" '"type":"exam.start"' 'exam events: exam.start emitted'
	tassert_file_contains "$MOCK_PUB_LOG" '"type":"exam.pass"' 'exam events: exam.pass emitted'
}

test_telemetry_payload_trim_over_4096() {
	telemetry_fixtures
	# 构造超长 online 列表（32 个 MAC）+ 大量 apps，触发 payload 裁剪
	: >"$T/leases"
	local i
	for i in $(seq 1 32); do
		printf '1765600000 aa:bb:cc:dd:ee:%02x 192.0.2.%d host%d 01:aa:bb:cc:dd:ee:%02x\n' "$i" "$i" "$i" "$i" >>"$T/leases"
	done
	export TELEMETRY_ENABLED=1 TELEMETRY_APPS_ENABLED=1 TELEMETRY_CATEGORIES_ENABLED=1
	local p
	p=$(run_module telemetry.sh telemetry_payload)
	[ "${#p}" -le 4096 ] || tfail "telemetry: trim failed (len=${#p})"
	tassert_contains "$p" '"seq":' 'telemetry.trim: still valid frame'
	tassert_contains "$p" '"tx_bytes":' 'telemetry.trim: traffic kept'
}

test_block_nft_failure_rolls_back() {
	cat >"$T/app-catalog.json" <<'JSON'
{"v":1,"version":"1","apps":{"gamexxx":{"domains":["game.example.com"],"ips":["198.51.100.9/32"],"category":"game"}}}
JSON
	export APP_CATALOG_FILE="$T/app-catalog.json" KIDS_DNSMASQ_DIR="$T/dnsmasq.d"
	mkdir -p "$KIDS_DNSMASQ_DIR"
	export MOCK_NFT_RC=1
	run_action app.block.sh --apps gamexxx
	tassert_rc "$(code_exit_status 1005)" "$ACTION_RC" 'block.rollback: nft failure returns fail-closed'
	tassert_eq '' "$(cat "$KIDS_STATE_DIR/blocks/apps" 2>/dev/null)" 'block.rollback: block list rolled back'
	unset MOCK_NFT_RC 2>/dev/null || true
}

test_ota_window_reject() {
	openssl genpkey -algorithm ED25519 -out "$T/ota.key" 2>/dev/null || return 0
	openssl pkey -in "$T/ota.key" -pubout -out "$T/ota.pub" 2>/dev/null
	printf 'IMG' >"$T/ota.img"
	_sha=$(sha256sum "$T/ota.img" | cut -c1-64)
	printf '1.3.1\n%s\nhttps://ota.example.test/img.bin\ntest-model\n1.3.0\n' "$_sha" >"$T/canon"
	openssl pkeyutl -sign -inkey "$T/ota.key" -rawin -in "$T/canon" -out "$T/sig.bin" 2>/dev/null
	_sig=$(od -An -tx1 <"$T/sig.bin" | tr -d ' \n')
	node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({version:"1.3.1",sha256:process.argv[2],url:"https://ota.example.test/img.bin",signature:process.argv[3],model:"test-model",min_version:"1.3.0"}))' "$T/m.json" "$_sha" "$_sig"
	# 当前时间窗口之外（+2h~+3h）
	_ws=$(date -d '+2 hour' +%H:%M 2>/dev/null || date -v+2H +%H:%M 2>/dev/null || printf '23:59')
	_we=$(date -d '+3 hour' +%H:%M 2>/dev/null || date -v+3H +%H:%M 2>/dev/null || printf '23:59')
	local out
	out=$(OTA_ENABLED=1 OTA_PUBKEY_FILE="$T/ota.pub" DEVICE_MODEL=test-model KIDS_VERSION=1.3.0 OTA_WINDOW_START="$_ws" OTA_WINDOW_END="$_we" run_module ota.sh sh -c '. "$KIDS_LIB_DIR/ota.sh"; ota_manifest_verify "$1" >/dev/null 2>&1; ota_in_window; echo rc=$?' _ "$T/m.json" 2>&1)
	tassert_contains "$out" 'rc=1' 'ota.window: outside maintenance window rejected'
	out=$(KIDS_OTA_FORCE_WINDOW=1 OTA_WINDOW_START="$_ws" OTA_WINDOW_END="$_we" run_module ota.sh sh -c '. "$KIDS_LIB_DIR/ota.sh"; ota_in_window; echo rc=$?' 2>&1)
	tassert_contains "$out" 'rc=0' 'ota.window: forced window override (test/ops)'
}

# =============================================================================
# 2026-12 固件审计 P0 修复（docs/23 F04/F05/F11/F14/F19/F20）
# =============================================================================
exam_attempt_key() { # paper_token [client_ip]
	printf '%s|%s' "$1" "${2:-${EXAM_REMOTE_ADDR:-192.0.2.60}}" | sha256sum | cut -c1-32
}
exam_attempt_dir() { printf '%s' "$KIDS_RUN_DIR/exam/attempts/$(exam_attempt_key "$1")"; }

ADMIN_CGI="$ROOT/files/usr/share/kids-remote/cgi-bin/admin"
run_admin() { # method query [body] [authorization]
	local method=$1 query=$2 body=${3:-} auth=${4:-}
	(
		cd "$T" || exit 1
		export REQUEST_METHOD="$method" QUERY_STRING="$query" \
			CONTENT_TYPE='application/json' CONTENT_LENGTH="${#body}" \
			REMOTE_ADDR="${ADMIN_REMOTE_ADDR:-192.0.2.70}" \
			KIDS_PAIR_TOKEN_FILE="$T/pair.token"
		if [ -n "$auth" ]; then
			export HTTP_AUTHORIZATION="$auth"
		else
			unset HTTP_AUTHORIZATION
		fi
		printf '%s' "$body" | timeout 30 sh "$ADMIN_CGI" >"$T/admin.out" 2>"$T/admin.err"
	)
	ADMIN_RC=$?
	ADMIN_STATUS=$(head -n 1 "$T/admin.out" 2>/dev/null | tr -d '\r')
	ADMIN_BODY=$(tail -n 1 "$T/admin.out" 2>/dev/null | tr -d '\r')
}
admin_code() { printf '%s\n' "$ADMIN_BODY" | sed -n 's/.*"code":\([0-9]*\).*/\1/p'; }

# F04：定时放行到期只回收网络，quiz_enabled 保留（portal/家长可再次解锁，无需 quiz.enable）
test_unlock_expiry_preserves_quiz_enabled() {
	enable_quiz_mode_state
	run_action quiz.unlock.sh --minutes 5
	tassert_rc 0 "$ACTION_RC" 'F04: unlock ok'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'F04: state unlocked'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'F04: quiz_enabled kept after unlock'
	export KIDS_NOW_OVERRIDE=$((1765500000 + 5 * 60 + 1))
	run_watchdog --once
	tassert_rc 0 "$WD_RC" 'F04: watchdog tick after expiry'
	state_load
	tassert_eq 'locked' "$S_STATE" 'F04: expiry relocks'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'F04: expiry preserves quiz_enabled (not cleared)'
	run_action quiz.unlock.sh --from-portal --minutes 5
	tassert_rc 0 "$ACTION_RC" 'F04: portal can unlock again without quiz.enable'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'F04: re-unlocked via portal'
}

# F05：watchdog 每个 tick 无条件清理到期的 app/category/domain 临时阻断（不依赖状态迁移）
test_watchdog_block_expiry_unconditional() {
	cat >"$T/app-catalog.json" <<'JSON'
{"v":1,"version":"1","apps":{"gamexxx":{"domains":["game.example.com"],"ips":["198.51.100.9/32"],"category":"game"}}}
JSON
	export APP_CATALOG_FILE="$T/app-catalog.json" KIDS_DNSMASQ_DIR="$T/dnsmasq.d"
	mkdir -p "$KIDS_DNSMASQ_DIR"
	export MOCK_NSLOOKUP_IP='203.0.113.77'
	run_action app.block.sh --apps gamexxx --minutes 1
	tassert_rc 0 "$ACTION_RC" 'F05: app.block ok'
	tassert_file_contains "$KIDS_STATE_DIR/blocks/apps" 'gamexxx' 'F05: app blocked'
	tassert_file_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'address=/game.example.com/0.0.0.0' 'F05: dnsmasq blackhole present'
	# 状态不变（仍 locked）→ 不触发 state_reconcile 迁移，但 watchdog 必须仍执行 block_expire
	export KIDS_NOW_OVERRIDE=$((1765500000 + 120))
	run_watchdog --once
	tassert_rc 0 "$WD_RC" 'F05: watchdog tick'
	tassert_eq '' "$(grep -v '^[[:space:]]*$' "$KIDS_STATE_DIR/blocks/apps" 2>/dev/null)" 'F05: expired app block removed without state migration'
	tassert_file_not_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'game.example.com' 'F05: dnsmasq rule removed on expiry'
	tassert_eq '' "$(cat "$KIDS_STATE_DIR/block-ips.list" 2>/dev/null)" 'F05: nft block IP list cleared on expiry'
}

# F11：attempt 按「paper_token + 客户端」隔离；刷新不重置未过期 attempt；快照判分
test_exam_attempt_client_isolation() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	export EXAM_REMOTE_ADDR='192.0.2.60'
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F11: client A paper'
	local tok dirA startedA expiresA
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	dirA=$(exam_attempt_dir "$tok")
	tassert_file_exists "$dirA/started" 'F11: client A attempt created'
	startedA=$(cat "$dirA/started" 2>/dev/null)
	expiresA=$(cat "$dirA/expires" 2>/dev/null)
	tassert_eq '192.0.2.60' "$(cat "$dirA/client" 2>/dev/null)" 'F11: attempt bound to client A IP'
	# 刷新（同一客户端，now+5）不得重置未过期 attempt 的 started/expires
	export KIDS_NOW_OVERRIDE=$((1765500000 + 5))
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F11: client A refresh'
	tassert_eq "$startedA" "$(cat "$dirA/started" 2>/dev/null)" 'F11: refresh does not reset started'
	tassert_eq "$expiresA" "$(cat "$dirA/expires" 2>/dev/null)" 'F11: refresh does not reset expires'
	# 另一客户端同一 paper_token → 独立 attempt
	export EXAM_REMOTE_ADDR='192.0.2.61'
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F11: client B paper'
	local dirB
	dirB=$(exam_attempt_dir "$tok")
	tassert_file_exists "$dirB/started" 'F11: client B attempt created'
	tassert_ne "$dirA" "$dirB" 'F11: attempt dir isolated per client'
	tassert_eq '192.0.2.61' "$(cat "$dirB/client" 2>/dev/null)" 'F11: attempt bound to client B IP'
	tassert_eq '' "$(cat "$KIDS_STATE_DIR/exam/attempts/${dirA##*/}/client" 2>/dev/null | grep -v '^192.0.2.60$')" 'F11: client A attempt not overwritten by B'
	# A 过期/提交只消费 A；B 未到期，且全局缓存删除后仍能凭 attempt 快照判分
	printf '1\n' >"$dirA/expires"
	export EXAM_REMOTE_ADDR='192.0.2.60'
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	tassert_eq 'Status: 408' "$EXAM_STATUS" 'F11: client A expired'
	rm -f "$KIDS_STATE_DIR/exam/paper.json" "$KIDS_STATE_DIR/exam/paper.meta" 2>/dev/null || true
	export EXAM_REMOTE_ADDR='192.0.2.61'
	run_exam POST 'op=submit' "{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F11: client B submits with attempt snapshot'
	tassert_contains "$EXAM_BODY" '"passed":true' 'F11: client B passed independently'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'F11: client B unlocked'
	local d
	for d in "$KIDS_RUN_DIR/exam/used"/*; do
		[ -d "$d" ] || continue
		if [ -f "$d/paper.json" ]; then tfail 'F11: used attempt retains answer snapshot'; fi
	done
}

# F14：通过时先解锁，失败可重试（保留 attempt/快照/当日次数/报告）
test_exam_unlock_failure_retryable() {
	exam_setup
	exam_make_paper "$T/paper.json"
	exam_cloud_on "$T/paper.json"
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F14: paper fetched'
	local tok dir
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	dir=$(exam_attempt_dir "$tok")
	local body="{\"paper_id\":\"p_test1\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	run_action net.block.sh
	tassert_rc 0 "$ACTION_RC" 'F14: net.block'
	run_exam POST 'op=submit' "$body"
	tassert_eq 'Status: 409' "$EXAM_STATUS" 'F14: pass blocked -> unlock_denied'
	tassert_contains "$EXAM_BODY" '"code":"unlock_denied"' 'F14: unlock_denied code'
	tassert_contains "$EXAM_BODY" '"retryable":true' 'F14: unlock_denied marked retryable'
	tassert_file_exists "$dir/started" 'F14: attempt NOT consumed on unlock failure'
	tassert_file_exists "$dir/paper.json" 'F14: attempt answer snapshot kept for retry'
	tassert_file_exists "$KIDS_STATE_DIR/exam/paper.json" 'F14: global paper cache kept on unlock failure'
	tassert_eq 0 "$(ls "$KIDS_RUN_DIR/exam/used" 2>/dev/null | wc -l | tr -d ' ')" 'F14: no consumed attempt on unlock failure'
	# 家长恢复 quiz 模式后，同一 paper_token 重试成功
	run_action quiz.enable.sh
	tassert_rc 0 "$ACTION_RC" 'F14: quiz.enable restores mode'
	run_exam POST 'op=submit' "$body"
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F14: retry after unlock failure succeeds'
	tassert_contains "$EXAM_BODY" '"passed":true' 'F14: retry passes'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'F14: retry unlocks'
	tassert_file_exists "$KIDS_RUN_DIR/exam/used/$(basename "$dir")/paper_id" 'F14: attempt consumed only after successful unlock'
	[ -f "$KIDS_RUN_DIR/exam/used/$(basename "$dir")/paper.json" ] && tfail 'F14: consumed attempt retains snapshot'
	[ -f "$KIDS_STATE_DIR/exam/paper.json" ] && tfail 'F14: paper cache deleted after successful unlock'
}

# F19/F20：本地 API 指令复用 action.lock、先 reconcile、落 dedupe_store
test_local_api_cmd_lock_dedupe_reconcile() {
	enable_portal
	export API_REMOTE_ADDR='198.51.100.42'
	set_uci pair_allow_wifi_key 0
	set_uci pair_key 'testkey-0123456789abcdef'
	rm -f "$T/pair.token"
	run_api POST 'op=pair' '{"key":"testkey-0123456789abcdef"}'
	local tok
	tok=$(api_token)
	[ -n "$tok" ] || {
		tfail 'F19/F20: pairing failed'
		return 0
	}
	# F19：到期 unlocked 状态下，即使指令非法被 400 拒绝，也必须先 reconcile 回 locked
	printf '{"v":1,"state":"unlocked","quiz_enabled":1,"expires_at":1765500001,"expires_mono":0,"updated_at":1765500000}\n' >"$KIDS_STATE_FILE"
	chmod 600 "$KIDS_STATE_FILE"
	export KIDS_NOW_OVERRIDE=$((1765500000 + 10))
	run_api POST 'op=cmd' "$(mk_payload b000000001 quiz.grade.set 1765500010 30 '{"grade":"g99"}')" "Bearer $tok"
	tassert_eq 'Status: 400' "$API_STATUS" 'F19: invalid cmd still 400'
	state_load
	tassert_eq 'locked' "$S_STATE" 'F19: API reconciles expired unlock before cmd'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'F19: reconcile preserves quiz_enabled'
	# F19：action.lock 被占 → 1004 busy，不执行动作
	mkdir -p "$KIDS_RUN_DIR/action.lock"
	printf '%s\n' "$(now_epoch)" >"$KIDS_RUN_DIR/action.lock/started"
	printf '%s\n' "$$" >"$KIDS_RUN_DIR/action.lock/pid"
	run_api POST 'op=cmd' "$(mk_payload b000000002 net.allow 1765500011 30 '{"minutes":5}')" "Bearer $tok"
	tassert_eq 'Status: 200' "$API_STATUS" 'F19: busy reply 200'
	tassert_eq 1004 "$(api_code)" 'F19: busy -> 1004'
	state_load
	tassert_eq 'locked' "$S_STATE" 'F19: busy action not executed'
	rm -rf "$KIDS_RUN_DIR/action.lock"
	# F20：同 id 重试回放缓存结果，不重复执行（quiz.extend 不叠加）
	run_action quiz.unlock.sh --minutes 5
	tassert_rc 0 "$ACTION_RC" 'F20: base unlock'
	run_api POST 'op=cmd' "$(mk_payload b000000003 quiz.extend 1765500012 30 '{"minutes":10}')" "Bearer $tok"
	tassert_eq 0 "$(api_code)" 'F20: extend first ok'
	state_load
	local e1=$S_EXPIRES_AT
	run_api POST 'op=cmd' "$(mk_payload b000000003 quiz.extend 1765500012 30 '{"minutes":10}')" "Bearer $tok"
	tassert_eq 0 "$(api_code)" 'F20: duplicate id replays cached code'
	state_load
	tassert_eq "$e1" "$S_EXPIRES_AT" 'F20: duplicate id not re-executed (expiry unchanged)'
	tassert_file_contains "$KIDS_RUN_DIR/recent_ids" 'b000000003' 'F20: API cmd stored in dedupe_store'
}

# F19/F20：admin 指令路径同样加锁/先 reconcile/落 dedupe
test_admin_cmd_lock_dedupe_reconcile() {
	enable_quiz_mode_state
	printf 'admintoken-0123456789abcdef\n' >"$T/pair.token"
	chmod 600 "$T/pair.token"
	export KIDS_PAIR_TOKEN_FILE="$T/pair.token" ADMIN_REMOTE_ADDR='192.0.2.71'
	local auth='Bearer admintoken-0123456789abcdef'
	# F19：到期状态先 reconcile（非法指令也生效）
	printf '{"v":1,"state":"unlocked","quiz_enabled":1,"expires_at":1765500001,"expires_mono":0,"updated_at":1765500000}\n' >"$KIDS_STATE_FILE"
	chmod 600 "$KIDS_STATE_FILE"
	export KIDS_NOW_OVERRIDE=$((1765500000 + 10))
	run_admin POST 'op=cmd' "$(mk_payload c000000001 quiz.grade.set 1765500010 30 '{"grade":"g99"}')" "$auth"
	tassert_eq 'Status: 400' "$ADMIN_STATUS" 'F19/admin: invalid cmd 400'
	state_load
	tassert_eq 'locked' "$S_STATE" 'F19/admin: reconciles expired unlock'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'F19/admin: reconcile preserves quiz_enabled'
	# F19：busy 锁
	mkdir -p "$KIDS_RUN_DIR/action.lock"
	printf '%s\n' "$(now_epoch)" >"$KIDS_RUN_DIR/action.lock/started"
	printf '%s\n' "$$" >"$KIDS_RUN_DIR/action.lock/pid"
	run_admin POST 'op=cmd' "$(mk_payload c000000002 net.allow 1765500011 30 '{"minutes":5}')" "$auth"
	tassert_eq 'Status: 200' "$ADMIN_STATUS" 'F19/admin: busy reply 200'
	tassert_eq 1004 "$(admin_code)" 'F19/admin: busy -> 1004'
	rm -rf "$KIDS_RUN_DIR/action.lock"
	# F20：重复 id 不重复执行
	run_action quiz.unlock.sh --minutes 5
	tassert_rc 0 "$ACTION_RC" 'F20/admin: base unlock'
	run_admin POST 'op=cmd' "$(mk_payload c000000003 quiz.extend 1765500012 30 '{"minutes":10}')" "$auth"
	tassert_eq 0 "$(admin_code)" 'F20/admin: extend first ok'
	state_load
	local e1=$S_EXPIRES_AT
	run_admin POST 'op=cmd' "$(mk_payload c000000003 quiz.extend 1765500012 30 '{"minutes":10}')" "$auth"
	tassert_eq 0 "$(admin_code)" 'F20/admin: duplicate replays cached code'
	state_load
	tassert_eq "$e1" "$S_EXPIRES_AT" 'F20/admin: duplicate not re-executed'
	tassert_file_contains "$KIDS_RUN_DIR/recent_ids" 'c000000003' 'F20/admin: stored in dedupe_store'
}

# --- 固件审计 P0（docs/23 F01/F02）：online 发布失败可见、SUBACK/LWT 先于 retained online ---
test_agent_online_publish_failure_not_swallowed() {
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c21 net.block 1765500000 30 '{}')"
	export MOCK_PUB_RC=1
	run_agent --once
	tassert_ne 0 "$AGENT_RC" 'F01: online publish failure must not be swallowed (nonzero exit)'
	logger_has 'online publish failed' || tfail 'F01: online publish failure not logged'
	tassert_eq 0 "$(result_count)" 'F01: no command processed when online publish fails'
	case "$(cat "$MOCK_LOGGER_LOG" 2>/dev/null)" in
		*'published retained status online=true'*) tfail 'F01: must not report online success after failed publish' ;;
	esac
	# 失败可检测重试：有界重试退出 3，且每次尝试都有 online publish 失败日志
	run_agent --max-attempts 2
	tassert_eq 3 "$AGENT_RC" 'F01: bounded retry after online publish failure (exit 3)'
	case "$(grep -c 'online publish failed' "$MOCK_LOGGER_LOG" 2>/dev/null)" in
		''|0|1) tfail 'F01: retry attempts not logged' ;;
	esac
}

test_agent_suback_then_retained_online() {
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c22 net.block 1765500000 30 '{}')"
	export MOCK_ORDER_LOG="$T/order.log"
	run_agent --once
	tassert_rc 0 "$AGENT_RC" 'F02: normal run exits 0'
	local order nsub nack npub
	order=$(cat "$MOCK_ORDER_LOG" 2>/dev/null)
	nsub=$(printf '%s\n' "$order" | grep -n '^sub-start' | head -n1 | cut -d: -f1)
	nack=$(printf '%s\n' "$order" | grep -n '^sub-suback' | head -n1 | cut -d: -f1)
	npub=$(printf '%s\n' "$order" | grep -n 'status retain=1 payload=.*"online":true' | head -n1 | cut -d: -f1)
	[ -n "$nsub" ] && [ -n "$nack" ] && [ -n "$npub" ] || tfail "F02: order markers missing (sub=$nsub ack=$nack pub=$npub)"
	if [ "${nsub:-0}" -lt "${nack:-0}" ] && [ "${nack:-0}" -lt "${npub:-0}" ]; then :; else
		tfail "F02: retained online not after SUBACK/LWT (sub=$nsub ack=$nack online=$npub)"
	fi
	# 订阅失败（CONNACK 拒绝）：不得发布 retained online，失败可检测并重试
	: >"$MOCK_ORDER_LOG"
	export MOCK_SUB_RC=5 MOCK_SUB_STDERR='Connection Refused: not authorised.'
	run_agent --max-attempts 1
	tassert_eq 3 "$AGENT_RC" 'F02: subscription failure exits nonzero (bounded retry)'
	case "$(cat "$MOCK_ORDER_LOG" 2>/dev/null)" in
		*'status retain=1 payload=*"online":true'*) tfail 'F02: must not publish retained online before SUBACK' ;;
	esac
	logger_has 'subscription failed before online publish' || tfail 'F02: subscription failure not logged as detectable'
}


# =============================================================================
# 2026-12 固件审计批次3（docs/23 F03/F06/F07/F08/F09/F10/F12/F13/F18/F21/F22/F23/F24）
# =============================================================================
exam_make_paper_custom() { # outfile paper_id paper_token count letters score_each
	node -e '
		const crypto = require("crypto")
		const fs = require("fs")
		const [out, pid, ptok, countS, lettersS, eachS] = process.argv.slice(1)
		const count = Number(countS), letters = lettersS.split(""), each = Number(eachS)
		const qs = [], ans = {}
		for (let i = 1; i <= count; i++) {
			const id = "q" + i
			qs.push({ id, score: each, type: "single", text: "第" + i + "题", options: ["甲", "乙", "丙", "丁"] })
			ans[id] = letters[i - 1] || "A"
		}
		const key = crypto.randomBytes(32), iv = crypto.randomBytes(12)
		const c = crypto.createCipheriv("aes-256-gcm", key, iv)
		c.setAAD(Buffer.from(pid + "|KIDS-TEST01"))
		const data = Buffer.concat([c.update(Buffer.from(JSON.stringify(ans))), c.final()])
		fs.writeFileSync(out, JSON.stringify({
			v: 1, paper_id: pid, paper_token: ptok, total_score: 100, pass_score: 60,
			duration_sec: 1800, expires_at: 1765600000, questions: qs,
			answers_cipher: { alg: "AES-256-GCM", iv: iv.toString("hex"), data: data.toString("hex"), tag: c.getAuthTag().toString("hex") },
			answers_key: key.toString("hex")
		}))
	' "$1" "$2" "$3" "$4" "$5" "$6"
}

quiz_unlock_minutes_probe() {
	quiz_config >/dev/null 2>&1
	printf '%s' "$QUIZ_UNLOCK_MINUTES"
}

bank_gate_probe() {
	QUIZ_ALLOW_DEFAULT_BANK=0
	QUIZ_BANK_CUSTOMIZED=1
	QUIZ_BANK_MODE=grade
	QUIZ_BANK_FILE=$BANK_FILE_A
	QUIZ_DEFAULT_BANK_FILE=$BANK_FILE_B
	quiz_files_equal() { return 2; }
	quiz_bank_gate
	printf '%s %s' "$?" "$QUIZ_BANK_ERR"
}

# F03：未校时的 mono 解锁截止点，校时后按 mono 剩余重算 expires_at（不立即过期/长期不过期）
test_unlock_reclock_after_clock_sync() {
	enable_quiz_mode_state
	export KIDS_CLOCK_SYNCED=0 KIDS_NOW_OVERRIDE=1000 KIDS_MONO_OVERRIDE=100
	run_action quiz.unlock.sh --minutes 5
	tassert_rc 0 "$ACTION_RC" 'F03: unsynced unlock ok'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'F03: unlocked (unsynced)'
	tassert_eq '1300' "$S_EXPIRES_AT" 'F03: provisional wall expiry from unsynced RTC'
	tassert_eq '400' "$S_EXPIRES_MONO" 'F03: mono deadline saved'
	tassert_file_contains "$KIDS_STATE_FILE" '"expires_mono_at":100' 'F03: mono set-time saved'
	# 校时：now 跳到 2025，mono=150 → 剩余 250s；旧 expires_at=1300 会被误判立即过期
	export KIDS_CLOCK_SYNCED=1 KIDS_NOW_OVERRIDE=1765500000 KIDS_MONO_OVERRIDE=150
	run_watchdog --once
	tassert_rc 0 "$WD_RC" 'F03: watchdog tick after clock sync'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'F03: still unlocked after clock sync (not prematurely expired)'
	tassert_eq '1765500250' "$S_EXPIRES_AT" 'F03: expires_at rebased from mono remaining'
	# mono 到期后正常 relock
	export KIDS_NOW_OVERRIDE=1765500251 KIDS_MONO_OVERRIDE=401
	run_watchdog --once
	state_load
	tassert_eq 'locked' "$S_STATE" 'F03: relocks when mono deadline reached'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'F03: quiz_enabled preserved'
}

# F06：nft 失败回滚必须同时恢复 block-ips + 本地/已安装 dnsmasq 片段（DNS 与 nft 一致）
test_block_failure_restores_ips_and_dnsmasq() {
	cat >"$T/app-catalog.json" <<'JSON'
{"v":1,"version":"1","apps":{"gamexxx":{"domains":["game.example.com"],"ips":["198.51.100.9/32"],"category":"game"},"chatxxx":{"domains":["chat.example.com"],"ips":["198.51.100.10/32"],"category":"social"}}}
JSON
	export APP_CATALOG_FILE="$T/app-catalog.json" KIDS_DNSMASQ_DIR="$T/dnsmasq.d"
	mkdir -p "$KIDS_DNSMASQ_DIR"
	export MOCK_NSLOOKUP_IP='203.0.113.77'
	run_action app.block.sh --apps gamexxx --minutes 10
	tassert_rc 0 "$ACTION_RC" 'F06: first block ok'
	local ips_before dns_before inst_before active_before
	ips_before=$(cat "$KIDS_STATE_DIR/block-ips.list" 2>/dev/null)
	dns_before=$(cat "$KIDS_STATE_DIR/dnsmasq-block.conf" 2>/dev/null)
	inst_before=$(cat "$KIDS_DNSMASQ_DIR/kids-remote-block.conf" 2>/dev/null)
	active_before=$(cat "$KIDS_NFT_DIR/active.nft" 2>/dev/null)
	[ -n "$ips_before" ] && [ -n "$inst_before" ] || tfail 'F06: setup missing block state'
	# 第二次阻断 + nft 失败 → 全部回滚到第一次成功状态
	export MOCK_NFT_RC=1
	run_action app.block.sh --apps chatxxx --minutes 10
	tassert_rc "$(code_exit_status 1005)" "$ACTION_RC" 'F06: nft failure fail-closed'
	unset MOCK_NFT_RC 2>/dev/null || true
	tassert_eq "$ips_before" "$(cat "$KIDS_STATE_DIR/block-ips.list" 2>/dev/null)" 'F06: block-ips restored to prior list'
	tassert_eq "$dns_before" "$(cat "$KIDS_STATE_DIR/dnsmasq-block.conf" 2>/dev/null)" 'F06: local dnsmasq snippet restored'
	tassert_eq "$inst_before" "$(cat "$KIDS_DNSMASQ_DIR/kids-remote-block.conf" 2>/dev/null)" 'F06: installed dnsmasq snippet restored'
	tassert_eq "$active_before" "$(cat "$KIDS_NFT_DIR/active.nft" 2>/dev/null)" 'F06: nft active rules unchanged'
	tassert_file_not_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'chat.example.com' 'F06: failed domain not left in dnsmasq'
	tassert_file_not_contains "$KIDS_STATE_DIR/block-ips.list" '198.51.100.10' 'F06: failed app IP not left in nft list'
	tassert_file_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'game.example.com' 'F06: prior domain still blackholed'
}

# F07：nslookup 的 Server/上游 DNS 地址不能进入阻断 IP 集合
test_block_resolver_ignores_dns_server() {
	cat >"$T/app-catalog.json" <<'JSON'
{"v":1,"version":"1","apps":{"gamexxx":{"domains":["game.example.com"],"ips":[],"category":"game"}}}
JSON
	export APP_CATALOG_FILE="$T/app-catalog.json" KIDS_DNSMASQ_DIR="$T/dnsmasq.d"
	mkdir -p "$KIDS_DNSMASQ_DIR"
	# tests/mocks/nslookup 输出 Server: 192.0.2.1 / Address: 192.0.2.1#53 与 Answer 203.0.113.77
	export MOCK_NSLOOKUP_IP='203.0.113.77'
	run_action app.block.sh --apps gamexxx
	tassert_rc 0 "$ACTION_RC" 'F07: block ok'
	tassert_file_contains "$KIDS_STATE_DIR/block-ips.list" '203.0.113.77' 'F07: answer IP included'
	tassert_file_not_contains "$KIDS_STATE_DIR/block-ips.list" '192.0.2.1' 'F07: DNS server IP excluded from block set'
}

# F08：dnsmasq 域名黑洞写入后必须 reload/restart，失败仅告警
test_block_dnsmasq_reload() {
	cat >"$T/app-catalog.json" <<'JSON'
{"v":1,"version":"1","apps":{"gamexxx":{"domains":["game.example.com"],"ips":["198.51.100.9/32"],"category":"game"}}}
JSON
	export APP_CATALOG_FILE="$T/app-catalog.json" KIDS_DNSMASQ_DIR="$T/dnsmasq.d"
	mkdir -p "$KIDS_DNSMASQ_DIR"
	export KIDS_DNSMASQ_INIT="$ROOT/tests/mocks/dnsmasq-init" MOCK_DNSMASQ_LOG="$T/dnsmasq.log"
	run_action app.block.sh --apps gamexxx
	tassert_rc 0 "$ACTION_RC" 'F08: block ok'
	tassert_file_contains "$MOCK_DNSMASQ_LOG" 'dnsmasq-init reload' 'F08: dnsmasq reloaded after rule install'
	# 无变化不重复 reload
	: >"$MOCK_DNSMASQ_LOG"
	run_action app.block.sh --apps gamexxx
	tassert_eq 0 "$(grep -c 'dnsmasq-init' "$MOCK_DNSMASQ_LOG" 2>/dev/null | tr -d ' ')" 'F08: unchanged rules do not reload'
	# 解除阻断 → 内容变化 → 再 reload
	run_action app.allow.sh --apps gamexxx
	tassert_rc 0 "$ACTION_RC" 'F08: allow ok'
	tassert_file_contains "$MOCK_DNSMASQ_LOG" 'dnsmasq-init reload' 'F08: dnsmasq reloaded after rule removal'
}

# F09：max_unlock_minutes<15 时回退值必须是 max（portal 发出的 minutes 才会被动作接受）
test_quiz_unlock_minutes_clamped_to_max() {
	enable_portal
	set_uci max_unlock_minutes 5
	set_uci quiz_unlock_minutes 15
	local got
	got=$(run_module quiz.sh quiz_unlock_minutes_probe)
	tassert_eq '5' "$got" 'F09: invalid default minutes clamped to max (5)'
	run_action quiz.unlock.sh --minutes 5
	tassert_rc 0 "$ACTION_RC" 'F09: clamped minutes accepted by action'
	# max>=15 时仍回落 15
	set_uci max_unlock_minutes 240
	set_uci quiz_unlock_minutes 999
	got=$(run_module quiz.sh quiz_unlock_minutes_probe)
	tassert_eq '15' "$got" 'F09: default remains 15 when max>=15'
}

# F10：题库比对工具缺失（rc=2）时 fail-closed（grade 模式不得当作不同题库放行）
test_bank_gate_comparison_failure_fails_closed() {
	export BANK_FILE_A="$T/bank-a.json" BANK_FILE_B="$T/bank-b.json"
	printf '{"a":1}\n' >"$BANK_FILE_A"
	printf '{"b":2}\n' >"$BANK_FILE_B"
	local got
	got=$(run_module quiz.sh bank_gate_probe)
	tassert_eq '1 bank_unavailable' "$got" 'F10: comparison failure (rc=2) fails closed in grade mode'
}

# F12：attempt 快照绑定试卷；拉卷轮换/全局缓存变化时交卷仍用本 attempt 的卷与答案
test_exam_snapshot_rotation() {
	exam_setup
	exam_make_paper_custom "$T/paperA.json" p_rot tokA_0123456789abcdef 10 AAAAAAAAAA 10
	exam_cloud_on "$T/paperA.json"
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F12: paper A fetched'
	local tokA dirA bodyA
	tokA=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	dirA=$(exam_attempt_dir "$tokA")
	bodyA="{\"paper_id\":\"p_rot\",\"paper_token\":\"$tokA\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	tassert_file_contains "$dirA/paper.json" '"paper_token":"tokA_0123456789abcdef"' 'F12: attempt A snapshot bound to paper A'
	# 试卷轮换（同 paper_id 新 token、正确答案全 B）；清缓存模拟拉卷覆盖
	exam_make_paper_custom "$T/paperB.json" p_rot tokB_0123456789abcdef 10 BBBBBBBBBB 10
	rm -f "$KIDS_STATE_DIR/exam/paper.json" "$KIDS_STATE_DIR/exam/paper.meta"
	export MOCK_HTTP_PAPER_FILE="$T/paperB.json"
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F12: rotated paper B fetched'
	local tokB dirB
	tokB=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	dirB=$(exam_attempt_dir "$tokB")
	tassert_ne "$dirA" "$dirB" 'F12: rotated paper gets separate attempt'
	tassert_file_contains "$dirA/paper.json" '"paper_token":"tokA_0123456789abcdef"' 'F12: rotating paper does not overwrite attempt A snapshot'
	# A 用 A 的答案交卷：必须按 A 快照判 100，而不是用全局缓存 B 判 0
	run_exam POST 'op=submit' "$bodyA"
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F12: submit A with rotated global cache'
	tassert_contains "$EXAM_BODY" '"score":100' 'F12: scored against attempt A snapshot'
	tassert_contains "$EXAM_BODY" '"passed":true' 'F12: attempt A passes'
}

# F13：云卷 1..20 题（非配置题数）应能交卷，响应 question_count 用真实题数
test_exam_variable_question_count() {
	exam_setup
	exam_make_paper_custom "$T/paper5.json" p_five tok5_0123456789abcdef 5 AAAAA 20
	exam_cloud_on "$T/paper5.json"
	run_exam GET 'op=paper' ''
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F13: 5-question paper fetched'
	local tok
	tok=$(printf '%s' "$EXAM_BODY" | sed -n 's/.*"paper_token":"\([A-Za-z0-9._-]*\)".*/\1/p')
	tassert_contains "$EXAM_BODY" '"question_count":5' 'F13: response question_count = real count (5)'
	local nq
	nq=$(printf '%s' "$EXAM_BODY" | grep -o '"id":"q[0-9]*"' | wc -l | tr -d ' ')
	tassert_eq 5 "$nq" 'F13: 5 questions rendered'
	run_exam POST 'op=submit' "{\"paper_id\":\"p_five\",\"paper_token\":\"$tok\",\"answers\":[\"A\",\"A\",\"A\",\"A\",\"A\"]}"
	tassert_eq 'Status: 200' "$EXAM_STATUS" 'F13: 5-answer submit accepted (not forced to configured 10)'
	tassert_contains "$EXAM_BODY" '"score":100' 'F13: score computed over 5 questions'
	tassert_contains "$EXAM_BODY" '"passed":true' 'F13: passes'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'F13: unlock on pass'
}

# F18：quiz.extend 必须显式带 minutes（缺省不再静默按 15 分钟延长）；quiz.unlock 保持可选
test_quiz_extend_requires_minutes() {
	validate_payload "$(mk_payload d000000001 quiz.extend 1765500000 30 '{}')"
	tassert_eq 1001 "$V_CODE" 'F18: quiz.extend without minutes rejected (1001)'
	validate_payload "$(mk_payload d000000002 quiz.extend 1765500000 30 '{"minutes":10}')"
	tassert_eq 0 "$V_CODE" 'F18: quiz.extend with minutes accepted'
	validate_payload "$(mk_payload d000000003 quiz.unlock 1765500000 30 '{}')"
	tassert_eq 0 "$V_CODE" 'F18: quiz.unlock default minutes unchanged'
}

# F21：admin quiz.set enabled 同步运行态 state/nft；quiz.get 以 state 为准（单一真相源）
test_admin_quiz_set_syncs_runtime_state() {
	run_action net.block.sh
	tassert_rc 0 "$ACTION_RC" 'F21: net.block setup'
	printf 'admintoken-0123456789abcdef\n' >"$T/pair.token"
	chmod 600 "$T/pair.token"
	export KIDS_PAIR_TOKEN_FILE="$T/pair.token" ADMIN_REMOTE_ADDR='192.0.2.72'
	local auth='Bearer admintoken-0123456789abcdef'
	run_admin POST 'op=quiz.set' '{"enabled":1}' "$auth"
	tassert_eq 'Status: 200' "$ADMIN_STATUS" 'F21: quiz.set enabled=1 200'
	tassert_contains "$ADMIN_BODY" '"applied":true' 'F21: enabled=1 applied'
	state_load
	tassert_eq 'answering' "$S_STATE" 'F21: runtime state answering (not just UCI)'
	tassert_eq '1' "$S_QUIZ_ENABLED" 'F21: runtime quiz_enabled=1'
	tassert_eq '1' "$(uci -q get kids-remote.main.quiz_enabled 2>/dev/null)" 'F21: UCI persisted enabled=1'
	run_admin GET 'op=quiz.get' '' "$auth"
	tassert_eq 'Status: 200' "$ADMIN_STATUS" 'F21: quiz.get 200'
	tassert_contains "$ADMIN_BODY" '"enabled":1' 'F21: quiz.get enabled matches runtime'
	# 运行态为真相源：UCI 被外部改写为 0 时，quiz.get 仍报告 state 的 1
	set_uci quiz_enabled 0
	run_admin GET 'op=quiz.get' '' "$auth"
	tassert_contains "$ADMIN_BODY" '"enabled":1' 'F21: quiz.get uses runtime state, not stale UCI'
	# 关闭：同步回 unlocked + quiz_enabled=0
	run_admin POST 'op=quiz.set' '{"enabled":0}' "$auth"
	tassert_eq 'Status: 200' "$ADMIN_STATUS" 'F21: quiz.set enabled=0 200'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'F21: runtime state unlocked'
	tassert_eq '0' "$S_QUIZ_ENABLED" 'F21: runtime quiz_enabled=0'
	tassert_eq '0' "$(uci -q get kids-remote.main.quiz_enabled 2>/dev/null)" 'F21: UCI persisted enabled=0'
	run_admin GET 'op=quiz.get' '' "$auth"
	tassert_contains "$ADMIN_BODY" '"enabled":0' 'F21: quiz.get enabled=0 after disable'
}

# F22：临时文件/回滚备份名必须带 $$，并发写不得共享同一临时路径
test_temp_files_use_pid_suffix() {
	local f bad
	for f in "$LIB/state.sh" "$LIB/block.sh"; do
		if grep -nE '(\.tmp\.|\.rollback\.)\$"' "$f" >/dev/null 2>&1; then
			tfail "F22: literal \$.tmp suffix in $f"
		fi
	done
	grep -q 'state_wg_version_file).tmp\.\$\$' "$LIB/state.sh" || tfail 'F22: state wg version temp missing $$'
	grep -q '\.rollback\.\$\$' "$LIB/block.sh" || tfail 'F22: block rollback dir missing $$'
	grep -q '_tmp="\$_f\.tmp\.\$\$"' "$LIB/block.sh" || tfail 'F22: block_set temp missing $$'
}

# F23：未校时 app/category 临时阻断按 mono 到期点判定；墙钟跳变不误解/漏解
test_block_mono_expiry_unsynced() {
	cat >"$T/app-catalog.json" <<'JSON'
{"v":1,"version":"1","apps":{"gamexxx":{"domains":["game.example.com"],"ips":["198.51.100.9/32"],"category":"game"}}}
JSON
	export APP_CATALOG_FILE="$T/app-catalog.json" KIDS_DNSMASQ_DIR="$T/dnsmasq.d"
	mkdir -p "$KIDS_DNSMASQ_DIR"
	export MOCK_NSLOOKUP_IP='203.0.113.77'
	export KIDS_CLOCK_SYNCED=0 KIDS_NOW_OVERRIDE=1000 KIDS_MONO_OVERRIDE=100
	run_action app.block.sh --apps gamexxx --minutes 2
	tassert_rc 0 "$ACTION_RC" 'F23: block while unsynced'
	tassert_eq 'gamexxx 1120 220 100' "$(cat "$KIDS_STATE_DIR/blocks/apps" 2>/dev/null)" 'F23: wall + mono expiry saved'
	# 墙钟跳到很久以后但 mono 仅 150（未到期）→ 仍阻断
	export KIDS_NOW_OVERRIDE=999999 KIDS_MONO_OVERRIDE=150
	run_watchdog --once
	tassert_eq 'gamexxx 1120 220 100' "$(cat "$KIDS_STATE_DIR/blocks/apps" 2>/dev/null)" 'F23: wall jump does not expire while mono not reached'
	tassert_file_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'game.example.com' 'F23: dnsmasq still blocked'
	# mono 到达 220 → 到期清理
	export KIDS_NOW_OVERRIDE=1000000 KIDS_MONO_OVERRIDE=221
	run_watchdog --once
	tassert_eq '' "$(grep -v '^[[:space:]]*$' "$KIDS_STATE_DIR/blocks/apps" 2>/dev/null)" 'F23: expires at mono deadline'
	tassert_file_not_contains "$KIDS_STATE_DIR/dnsmasq-block.conf" 'game.example.com' 'F23: dnsmasq rule removed'
}

# F24：agent 动作锁 busy(1004) 也落 dedupe；QoS1 重投在锁释放后不会被执行
test_agent_busy_1004_deduped() {
	config_load
	mkdir -p "$KIDS_RUN_DIR/action.lock"
	printf '%s\n' "$(now_epoch)" >"$KIDS_RUN_DIR/action.lock/started"
	printf '%s\n' "$$" >"$KIDS_RUN_DIR/action.lock/pid"
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c31 quiz.unlock 1765500000 30 '{"minutes":5}')"
	run_agent --once
	json_has "$(pub_payload 'kids/KIDS-TEST01/cmd/result')" '"code":1004' 'F24: first busy -> 1004'
	tassert_file_contains "$KIDS_RUN_DIR/recent_ids" '8f3c2a1b9d4e4c31' 'F24: busy result stored in dedupe'
	# 锁释放后 QoS1 重投同 id：回放 1004，不执行解锁
	rm -rf "$KIDS_RUN_DIR/action.lock"
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c31 quiz.unlock 1765500000 30 '{"minutes":5}')"
	run_agent --once
	json_has "$(pub_payload 'kids/KIDS-TEST01/cmd/result')" '"code":1004' 'F24: redelivery after lock release replays busy 1004'
	state_load
	tassert_eq 'locked' "$S_STATE" 'F24: redelivery did not execute action'
	logger_has 'duplicate' || tfail 'F24: duplicate replay not logged'
}

# F15：OTA 守护独立于遥测；关闭遥测仍能 OTA/健康检查
test_ota_daemon_independent_of_telemetry() {
	tassert_file_contains "$ROOT/files/etc/init.d/kids-remote" 'ota-daemon.sh' 'F15: OTA daemon instance registered'
	tassert_file_contains "$ROOT/files/etc/init.d/kids-remote" 'config_get_bool ota_enabled main ota_enabled 0' 'F15: starts by ota_enabled, not telemetry_enabled'
	case "$(cat "$ROOT/files/usr/lib/kids-remote/telemetry.sh" 2>/dev/null)" in
		*'ota_tick'*) tfail 'F15: telemetry daemon must not run OTA tick' ;;
	esac
}

# F16：manifest 拉取+验签成功后才写 last_check（失败可重试）
test_ota_last_check_only_after_verify() {
	_v=$(grep -n 'ota_manifest_verify "$OTA_MANIFEST"' "$ROOT/files/usr/lib/kids-remote/ota.sh" | head -n1 | cut -d: -f1)
	_l=$(grep -n 'printf .*"\$OTA_LAST"' "$ROOT/files/usr/lib/kids-remote/ota.sh" | head -n1 | cut -d: -f1)
	[ -n "$_v" ] && [ -n "$_l" ] && [ "$_l" -gt "$_v" ] || tfail "F16: last_check must be written after verify (verify=$_v last=$_l)"
}

# N24：OTA 关闭/无 API base 时 ota_check 必须返回非 0（不再假成功）
test_ota_check_disabled_fails() {
	OTA_ENABLED=0 run_module ota.sh ota_check force >/dev/null 2>&1
	tassert_ne 0 "$?" 'N24: ota_check must fail when OTA disabled'
}
