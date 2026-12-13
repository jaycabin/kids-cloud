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
