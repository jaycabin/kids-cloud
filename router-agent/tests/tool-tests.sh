#!/usr/bin/env bash
# =============================================================================
# kids-remote · 工具链测试（由 tests/run-tests.sh source）
#
# 覆盖：
#   1) tools/simulate-install.mjs：.ipk 安装/升级/卸载模拟（临时 rootfs：
#      文件树/权限/conffiles/postinst 幂等/quiz.key 不覆盖/升级保留 config+题库+
#      state+quiz.key/prerm stop+disable/postrm 清理 run/IPKG_INSTROOT 守卫）；
#   2) tools/quiz-bank-import.mjs：CSV→questions.json 合法导入（0600、可被
#      jsonfilter/quiz.sh 读取）、非法 fixture 全拒绝、日志不回显题目/答案。
# =============================================================================

QUIZ_FIXTURES="$ROOT/tests/fixtures/quiz-bank"

test_tools_simulate_install() {
	local out rc
	out=$(cd "$ROOT" && node tools/simulate-install.mjs 2>&1)
	rc=$?
	tassert_rc 0 "$rc" 'simulate-install exit 0'
	case "$out" in
		*'PASS='*'FAIL=0'*) : ;;
		*) tfail "simulate-install 未全绿: $(printf '%s\n' "$out" | grep -E 'FAIL|PASS=' | head -3)" ;;
	esac
	tassert_contains "$out" '模拟覆盖：安装/权限/conffiles' 'simulate-install 覆盖安装与权限'
	tassert_contains "$out" '升级保留' 'simulate-install 覆盖升级保留'
	tassert_contains "$out" 'prerm' 'simulate-install 覆盖 prerm'
	tassert_contains "$out" 'postrm' 'simulate-install 覆盖 postrm'
	# 无残留临时 rootfs（.sim-rootfs-* 在仓库内创建，失败时工具保留以便排障）
	local leftovers
	leftovers=$(find "$ROOT" -maxdepth 1 -name '.sim-rootfs-*' 2>/dev/null | head -n 1)
	case "$out" in
		*'FAIL='*) : ;;
	esac
	[ -z "$leftovers" ] || tfail "simulate-install 残留临时目录: ${leftovers#$ROOT/}"
}

test_quiz_bank_import_tool() {
	local tool="$ROOT/tools/quiz-bank-import.mjs" out rc f ids
	# 1) --check 合法 fixture
	out=$(node "$tool" --check "$QUIZ_FIXTURES/valid.csv" --min-questions 6 2>&1)
	rc=$?
	tassert_rc 0 "$rc" '题库导入: valid.csv --check rc'
	tassert_contains "$out" 'OK: 8 questions' '题库导入: valid.csv 题数'
	case "$out" in
		*'1 + 1 = ?'* | *'北京'*) tfail '题库导入日志不得回显题目/选项内容' ;;
	esac
	# 2) 导入 → JSON（0600），可被 jsonfilter / quiz.sh 读取
	enable_portal
	node "$tool" --out "$T/questions.json" --force "$QUIZ_FIXTURES/valid.csv" >"$T/import.log" 2>&1
	rc=$?
	tassert_rc 0 "$rc" '题库导入: --out 写入 rc'
	tassert_eq 600 "$(stat -c '%a' "$T/questions.json" 2>/dev/null)" '题库导入: 输出 0600'
	ids=$("$MOCKS/jsonfilter" -s "$(cat "$T/questions.json")" -e '@.questions[*].id' 2>/dev/null | wc -l | tr -d ' ')
	tassert_eq 8 "$ids" '题库导入: 输出可被 jsonfilter 读取（8 题）'
	case "$(cat "$T/import.log")" in
		*'北京'* | *'1 + 1 = ?'*) tfail '题库导入日志不得回显题目/选项内容' ;;
	esac
	# 3) 与 CGI 集成：UCI 默认指向 $T/questions.json，GET 正常出题且不含答案
	run_cgi GET
	cgi_status_is '200' '题库导入: CGI GET 200'
	cgi_json_has '"question_count":5' '题库导入: CGI 每轮 5 题'
	cgi_json_lacks '"answer"' '题库导入: CGI 响应不含答案'
	# 4) 非法 fixture：全部拒绝且不写输出
	for f in invalid-answer duplicate-id duplicate-question empty-option \
		control-char too-long too-few malformed invalid-utf8; do
		out=$(node "$tool" --check "$QUIZ_FIXTURES/$f.csv" 2>&1)
		rc=$?
		tassert_ne 0 "$rc" "题库导入: 非法 fixture 被拒绝 ($f)"
		case "$out" in
			*'answer: E'* | *'answer=E'*) tfail "题库导入: 日志回显答案取值 ($f)" ;;
		esac
	done
	# 5) --min-questions 可调：2 题的 fixture 在 min=2 时合法
	out=$(node "$tool" --check "$QUIZ_FIXTURES/too-few.csv" --min-questions 2 2>&1)
	rc=$?
	tassert_rc 0 "$rc" '题库导入: --min-questions 可下调'
	tassert_contains "$out" 'OK: 2 questions' '题库导入: --min-questions 生效'
	# 6) 覆盖保护：已存在输出且无 --force 必须失败
	out=$(node "$tool" --out "$T/questions.json" "$QUIZ_FIXTURES/valid.csv" 2>&1)
	rc=$?
	tassert_ne 0 "$rc" '题库导入: 已存在输出需 --force'
	# 7) no-header CSV 合法
	out=$(node "$tool" --check "$QUIZ_FIXTURES/valid-noheader.csv" --min-questions 6 2>&1)
	rc=$?
	tassert_rc 0 "$rc" '题库导入: 无表头 6 列合法'
}

test_quiz_bank_import_atomic_write() {
	# T33：原子写（临时文件 0600 → fsync → rename），失败不破坏原文件
	local tool="$ROOT/tools/quiz-bank-import.mjs" out rc ids
	printf 'ORIGINAL\n' >"$T/out.json"
	chmod 644 "$T/out.json"
	out=$(node "$tool" --out "$T/out.json" --force "$QUIZ_FIXTURES/valid.csv" 2>&1)
	rc=$?
	tassert_rc 0 "$rc" 'atomic: --force 覆盖写成功'
	tassert_eq 600 "$(stat -c '%a' "$T/out.json" 2>/dev/null)" 'atomic: 覆盖后权限 0600'
	ids=$("$MOCKS/jsonfilter" -s "$(cat "$T/out.json")" -e '@.questions[*].id' 2>/dev/null | wc -l | tr -d ' ')
	tassert_eq 8 "$ids" 'atomic: 覆盖后 JSON 合法（8 题）'
	tassert_eq '' "$(find "$T" -maxdepth 1 -name '.out.json.tmp.*' -print)" 'atomic: 成功路径无临时文件残留'
	# 失败场景：父目录不可写（临时文件创建失败）→ 非零且原文件保留
	mkdir -p "$T/ro"
	printf 'ORIGINAL\n' >"$T/ro/out.json"
	chmod 500 "$T/ro"
	out=$(node "$tool" --out "$T/ro/out.json" --force "$QUIZ_FIXTURES/valid.csv" 2>&1)
	rc=$?
	chmod 700 "$T/ro"
	tassert_ne 0 "$rc" 'atomic: 写失败返回非零'
	tassert_eq 'ORIGINAL' "$(head -n 1 "$T/ro/out.json" 2>/dev/null)" 'atomic: 失败不破坏原文件'
	tassert_eq '' "$(find "$T/ro" -maxdepth 1 -name '.*.tmp.*' -print)" 'atomic: 失败路径清理临时文件'
	case "$out" in
		*'北京'* | *'1 + 1 = ?'*) tfail 'atomic: 错误日志不得回显题库内容' ;;
	esac
}

test_tool_tests_standalone_entry() {
	# T33：tool-tests.sh 独立运行必须委派统一入口（run-tests.sh）并输出 PASS/FAIL 汇总
	local out rc
	out=$(bash "$ROOT/tests/tool-tests.sh" 2>&1)
	rc=$?
	tassert_rc 0 "$rc" 'tool-tests standalone exit 0'
	tassert_contains "$out" 'PASS=' 'tool-tests standalone 有 PASS 汇总输出'
	tassert_contains "$out" 'FAIL=0' 'tool-tests standalone 全绿'
	tassert_contains "$out" 'delegate to tests/run-tests.sh' 'tool-tests standalone 委派统一入口'
}

# ---------------------------------------------------------------------------
# 独立运行入口（T33）：被 tests/run-tests.sh source 时只定义函数、不重复执行；
# 直接执行 `bash tests/tool-tests.sh` 时委派唯一权威入口 tests/run-tests.sh 并只过滤
# 工具链用例（输出 PASS/FAIL 汇总；任一失败 → 非零退出）。
# ---------------------------------------------------------------------------
if [ "${BASH_SOURCE[0]:-}" = "$0" ]; then
	_tool_tests_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
	echo '[tool-tests] standalone entry: delegate to tests/run-tests.sh (single authoritative entry)'
	KIDS_TEST_FILTER='^(test_tools_simulate_install|test_quiz_bank_import_tool|test_quiz_bank_import_atomic_write)$' \
		exec bash "$_tool_tests_root/tests/run-tests.sh"
fi
