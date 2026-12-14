#!/usr/bin/env bash
# =============================================================================
# kids-remote · 本地测试（纯 bash + mock 命令，不依赖 OpenWrt/真 MQTT/nft）
#
# 覆盖（对应 docs/06 §3.6、契约 §3.2/§3.4、task-9 验收）：
#   * validate.sh：合法指令、非法 JSON、v/id/action（未知/白名单关闭/注入语法）、
#     params schema 与越权参数、payload/params 上限、ts 偏差、ttl 过期、id 去重
#   * state.sh：locked→answering→unlocked→到期 locked、持久化/损坏恢复、
#     NTP 未同步时单调时间兜底、白名单读写与 nft 渲染
#   * actions.d/*：状态迁移、幂等、参数二次校验、状态冲突 1006、
#     nft 只以固定路径 -f 调用、参数绝不拼进 nft 表达式
#   * result.sh：0/1001–1006 映射、result JSON 字段
#   * agent.sh：正常指令闭环（online→订阅→执行→result）、非法指令回 1001/1002/
#     1003、注入被拒且不触发 nft、重复 id 不重放、忙 1004、认证/授权拒绝的
#     长退避、断线退避上限、精确主题 + will 参数、优雅退出 offline、secret 不落日志
#   * watchdog.sh：unlock 到期自动回 locked
#   * quiz portal（M4b/T23）：CGI GET 出题无答案、HMAC 会话、服务端判题、
#     IPv6 /64 聚合限速、全局失败桶、GET 软限速、连续失败锁定、captive 守卫、
#     nonce 原子 fail-closed、题数默认 5 等
#   * 语法/结构：所有 shell 脚本 bash -n、可执行位、动作脚本与白名单一致
#
# 用法：bash router-agent/tests/run-tests.sh [-v]
# 退出码：0 全绿；1 有失败
# =============================================================================
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
LIB="$ROOT/files/usr/lib/kids-remote"
ACTION_DIR="$LIB/actions.d"
SHARE_DIR="$ROOT/files/usr/share/kids-remote"
MOCKS="$ROOT/tests/mocks"
SECRET_PLACEHOLDER='placeholder-secret-for-tests-000000000000000000000000000000000000'
export PATH="$MOCKS:$PATH"

VERBOSE=0
[ "${1:-}" = "-v" ] && VERBOSE=1

TMPBASE=$(mktemp -d "${TMPDIR:-/tmp}/kids-remote-tests.XXXXXX") || {
	echo 'cannot create temp dir'
	exit 1
}
if [ "${KIDS_TESTS_KEEP:-0}" = 1 ]; then
	trap 'echo "kept: $TMPBASE"' EXIT
else
	trap 'rm -rf "$TMPBASE"' EXIT
fi

PASS=0
FAIL=0
TESTS_RUN=0
TEST_SEQ=0
TEST_NAME=''
TEST_FAILED=0
T=''
AGENT_RC=''
ACTION_RC=''
WD_RC=''
AGENT_STDIN_FILE='/dev/null'

# ---------------------------------------------------------------------------
# 断言
# ---------------------------------------------------------------------------
tfail() {
	TEST_FAILED=1
	printf '    FAIL: %s\n' "$*"
}

tassert_eq() { # expected actual label
	if [ "$1" = "$2" ]; then return 0; fi
	tfail "$3: expected [$1], actual [$2]"
}

tassert_ne() {
	if [ "$1" != "$2" ]; then return 0; fi
	tfail "$3: expected != [$1]"
}

tassert_contains() { # haystack needle label
	case "${1:-}" in
		*"${2:-}"*) return 0 ;;
	esac
	tfail "$3: [$1] does not contain [$2]"
}

tassert_not_contains() {
	case "${1:-}" in
		*"${2:-}"*)
			tfail "$3: [${1:-}] should not contain [$2]"
			return 0
			;;
	esac
	return 0
}

tassert_rc() { # expected actual label
	if [ "$1" = "$2" ]; then return 0; fi
	tfail "$3: expected rc [$1], actual rc [$2]"
}

tassert_file_exists() {
	[ -f "$1" ] && return 0
	tfail "$2: file not found: $1"
}

tassert_file_contains() { # file pattern label
	if [ -f "$1" ] && grep -qF -e "$2" "$1" 2>/dev/null; then return 0; fi
	tfail "$3: file $1 does not contain [$2]"
}

tassert_file_not_contains() { # file pattern label
	if [ -f "$1" ] && grep -qF -e "$2" "$1" 2>/dev/null; then
		tfail "$3: file $1 should not contain [$2]"
	fi
	return 0
}

# ---------------------------------------------------------------------------
# 环境搭建
# ---------------------------------------------------------------------------
write_uci_config() {
	cat >"$T/kids.config" <<EOF
config agent 'main'
	option enabled '1'
	option mqtt_host 'mqtt.example.test'
	option mqtt_port '8883'
	option tls_version 'tlsv1.2'
	option ca_file '$T/ca.crt'
	option device_id 'KIDS-TEST01'
	option clientid 'dev:KIDS-TEST01'
	option username 'dev:KIDS-TEST01'
	option secret '$SECRET_PLACEHOLDER'
	option keepalive '45'
	option backoff_min '1'
	option backoff_max '60'
	option auth_backoff_min '30'
	option auth_backoff_max '300'
	option quiz_enabled '0'
	option quiz_unlock_minutes '15'
	option max_unlock_minutes '240'
	option quiz_whitelist '203.0.113.0/24 2001:db8::/32'
	option cmd_whitelist 'quiz.enable quiz.disable quiz.unlock quiz.extend quiz.grade.set net.block net.allow net.whitelist.set app.block app.allow category.block category.allow net.domain.block net.domain.allow exam.begin ota.update device.reboot config.resend ota.check'
	option result_qos '1'
	# 本地答题页（M4b）：默认关闭；测试里按需 enable_portal 打开
	option quiz_portal_enabled '0'
	option quiz_portal_port '8080'
	option quiz_portal_bind '0.0.0.0'
	option quiz_portal_questions_file '$T/questions.json'
	option quiz_key_file '$T/quiz.key'
	option quiz_bank_customized '0'
	option quiz_allow_default_bank '0'
	option quiz_default_questions_file '$ROOT/files/usr/share/kids-remote/questions.default.json'
	option quiz_questions_per_round '5'
	option quiz_questions_required '5'
	option quiz_token_ttl '300'
	option quiz_rate_max_fails '10'
	option quiz_rate_window '300'
	option quiz_get_max_requests '60'
	option quiz_get_window '60'
	option quiz_global_max_fails '30'
	option quiz_global_window '600'
	option quiz_lock_fails '10'
	option quiz_lock_window '600'
	option quiz_lock_minutes '30'
	option quiz_captive_redirect '0'
	option quiz_captive_if 'br-lan'
	option exam_mode 'paper'
	option exam_question_count '10'
	option exam_total_score '100'
	option exam_pass_score '60'
	option exam_duration_sec '1800'
	option exam_unlock_minutes '30'
	option exam_cooldown_minutes '10'
	option exam_max_attempts_per_day '3'
	option portal_mode 'both'
	option walled_garden_version '1'
	option exam_cloud_enabled '0'
	option exam_api_base ''
	option device_model 'test-model'
	option telemetry_enabled '0'
	option telemetry_interval '300'
	option telemetry_domains '0'
	option event_enabled '1'
	option event_night_start '22:00'
	option event_night_end '06:00'
	option app_catalog_file '$T/app-catalog.json'
	option dnsmasq_dir '$T/dnsmasq.d'
	option ota_enabled '0'
	option ota_channel 'stable'
	option ota_check_interval '86400'
	option ota_window_start '03:00'
	option ota_window_end '05:00'
	option ota_pubkey_file '$T/ota.pub'
	option ota_auto_install '0'
EOF
	printf 'TEST PLACEHOLDER CA (not a real certificate)\n' >"$T/ca.crt"
}

begin_test() {
	TEST_NAME=$1
	TEST_SEQ=$((TEST_SEQ + 1))
	TEST_FAILED=0
	T="$TMPBASE/$(printf '%02d' "$TEST_SEQ")-${TEST_NAME//[^A-Za-z0-9_.-]/_}"
	mkdir -p "$T/run" "$T/state" "$T/pub"

	# 被测脚本路径（actions/agent 子进程继承）
	export KIDS_LIB_DIR="$LIB"
	export KIDS_ACTION_DIR="$ACTION_DIR"
	export KIDS_SHARE_DIR="$SHARE_DIR"
	export KIDS_RUN_DIR="$T/run"
	export KIDS_STATE_DIR="$T/state"
	export KIDS_NFT_DIR="$T/run/nft"
	export KIDS_STATE_FILE="$T/state/state.json"
	export KIDS_WHITELIST_FILE="$T/state/whitelist.txt"
	export KIDS_CONFIG_FILE="$T/kids.config"
	export KIDS_DRY_RUN=0
	export KIDS_LOG_STDERR=0
	export KIDS_NOW_OVERRIDE=1765500000
	export KIDS_CLOCK_SYNCED=1
	export KIDS_JITTER_PCT=50
	export KIDS_LOCK_STALE=120

	# mock 命令的输入/记录
	export MOCK_UCI_CONFIG="$T/kids.config"
	export MOCK_ARGV_LOG="$T/sub.log"
	export MOCK_PUB_LOG="$T/pub.log"
	export MOCK_PUB_DIR="$T/pub.files"
	export MOCK_NFT_LOG="$T/nft.log"
	export MOCK_LOGGER_LOG="$T/logger.log"
	export MOCK_JSONFILTER_LOG="$T/jsonfilter.argv.log"
	export MOCK_HTTP_LOG="$T/http.log"
	export MOCK_SLEEP_LOG="$T/sleep.log"
	export MOCK_NTPD_LOG="$T/ntpd.log"
	export MOCK_SUB_WILL_SUPPORT=1
	mkdir -p "$MOCK_PUB_DIR"
	# 清掉可能从上一个用例遗留的注入变量
	unset MOCK_SUB_MESSAGES MOCK_SUB_RC MOCK_SUB_STDERR MOCK_SUB_HOLD \
		MOCK_PUB_RC MOCK_PUB_STDERR MOCK_EXPECT_SECRET MOCK_NFT_RC \
		MOCK_HTTP_TOKEN_FILE MOCK_HTTP_PAPER_FILE MOCK_HTTP_RESULT_FILE MOCK_HTTP_ANY_FILE \
		MOCK_HTTP_FAIL_TOKEN MOCK_HTTP_FAIL_PAPER MOCK_HTTP_FAIL_REPORT MOCK_HTTP_FAIL_ALL \
		MOCK_HTTP_REPORT_LOG \
		MOCK_NTPD_RC KIDS_MONO_OVERRIDE AGENT_STDIN_FILE MOCK_ORDER_LOG EXAM_REMOTE_ADDR \
		MOCK_DNSMASQ_LOG MOCK_DNSMASQ_RC KIDS_DNSMASQ_INIT BANK_FILE_A BANK_FILE_B ADMIN_REMOTE_ADDR \
		TELEMETRY_ENABLED TELEMETRY_APPS_ENABLED TELEMETRY_CATEGORIES_ENABLED TELEMETRY_DOMAINS TELEMETRY_HASH_DOMAINS TELEMETRY_INTERVAL \
		EVENT_ENABLED EVENT_NIGHT_START EVENT_NIGHT_END PARENT_MACS KIDS_EVENT_NOW_HHMM \
		OTA_ENABLED OTA_PUBKEY_FILE OTA_WINDOW_START OTA_WINDOW_END OTA_CHECK_INTERVAL OTA_AUTO_INSTALL KIDS_OTA_FORCE_WINDOW \
		EXAM_API_BASE MQTT_SECRET DEVICE_MODEL KIDS_VERSION APP_CATALOG_FILE KIDS_DNSMASQ_DIR KIDS_TELEMETRY_UPTIME_FILE \
		KIDS_TELEMETRY_WAN_FILE KIDS_TELEMETRY_LEASES_FILE KIDS_TELEMETRY_NETDEV_FILE KIDS_TELEMETRY_APPS_FILE KIDS_TELEMETRY_CATEGORIES_FILE \
		MOCK_NSLOOKUP_IP MOCK_NSLOOKUP_LOG MOCK_NSLOOKUP_FAIL MOCK_OTA_LOG MOCK_SYSUPGRADE_RC \
		MOCK_HTTP_OTA_MANIFEST_FILE MOCK_HTTP_OTA_IMAGE_FILE MOCK_HTTP_FAIL_OTA_MANIFEST MOCK_HTTP_FAIL_OTA_IMAGE 2>/dev/null || true
	AGENT_STDIN_FILE='/dev/null'

	write_uci_config

	# 重新加载被测库（每个用例独立路径/配置）
	KIDS_LIB_LOADED=0
	# shellcheck disable=SC1090
	. "$LIB/lib.sh"
	# shellcheck disable=SC1090
	. "$LIB/lwt.sh"
	# shellcheck disable=SC1090
	. "$LIB/mqtt.sh"
	# shellcheck disable=SC1090
	. "$LIB/validate.sh"
	# shellcheck disable=SC1090
	. "$LIB/state.sh"
	# shellcheck disable=SC1090
	. "$LIB/result.sh"
	# shellcheck disable=SC1090
	. "$LIB/pub_status.sh"
	V_CODE=0
	V_MSG=''
	V_DUP=0
	V_DUP_CODE=0
}

end_test() {
	TESTS_RUN=$((TESTS_RUN + 1))
	if [ "$TEST_FAILED" = 0 ]; then
		PASS=$((PASS + 1))
		printf '  ok   %s\n' "$TEST_NAME"
	else
		FAIL=$((FAIL + 1))
		printf '  FAIL %s\n' "$TEST_NAME"
		if [ "$VERBOSE" = 1 ]; then
			printf '       tmp=%s\n' "$T"
		fi
	fi
}

run_test() {
	# 排障用：KIDS_TEST_ONLY=<name> 只跑单个用例（默认不设置 → 全跑）
	if [ -n "${KIDS_TEST_ONLY:-}" ] && [ "$1" != "$KIDS_TEST_ONLY" ]; then
		return 0
	fi
	if [ -n "${KIDS_TEST_FILTER:-}" ]; then
		# 供 tests/tool-tests.sh 独立运行：委派统一入口并只跑工具链用例
		if [[ "$1" =~ $KIDS_TEST_FILTER ]]; then :; else return 0; fi
	fi
	begin_test "$1"
	"$1"
	end_test
}

# 改 UCI 选项（写测试配置），不自动 config_load
set_uci() { # option value
	if grep -q "^[[:space:]]*option $1 " "$T/kids.config"; then
		sed -i "s|^[[:space:]]*option $1 .*|	option $1 '$2'|" "$T/kids.config"
	else
		printf "\toption %s '%s'\n" "$1" "$2" >>"$T/kids.config"
	fi
}

# ---------------------------------------------------------------------------
# 命令执行辅助
# ---------------------------------------------------------------------------
run_agent() {
	(
		cd "$T" || exit 1
		timeout 30 sh "$LIB/agent.sh" "$@" <"$AGENT_STDIN_FILE" >"$T/agent.out" 2>"$T/agent.err"
	)
	AGENT_RC=$?
}

run_action() {
	_s=$1
	shift
	(
		cd "$T" || exit 1
		timeout 30 sh "$ACTION_DIR/$_s" "$@" >"$T/action.out" 2>"$T/action.err"
	)
	ACTION_RC=$?
}

run_watchdog() {
	(
		cd "$T" || exit 1
		timeout 20 sh "$LIB/watchdog.sh" "$@" >"$T/wd.out" 2>"$T/wd.err"
	)
	WD_RC=$?
}

# 从 mock 发布记录里取某 topic 的 payload（最后一次）
pub_payload() { # topic
	_f="$MOCK_PUB_DIR/${1//\//__}"
	[ -f "$_f" ] && cat "$_f"
}

pub_count() { # topic
	_c=$(grep -cF -e "topic=$1 " "$MOCK_PUB_LOG" 2>/dev/null || true)
	printf '%s' "${_c:-0}"
}

result_count() { pub_count "kids/KIDS-TEST01/cmd/result"; }
status_count() { pub_count "kids/KIDS-TEST01/status"; }

nft_f_count() {
	_c=$(grep -c '^nft-f ' "$MOCK_NFT_LOG" 2>/dev/null || true)
	printf '%s' "${_c:-0}"
}
nft_delete_count() {
	_c=$(grep -c '^nft-delete ' "$MOCK_NFT_LOG" 2>/dev/null || true)
	printf '%s' "${_c:-0}"
}
nft_unexpected_count() {
	_c=$(grep -c '^nft-unexpected' "$MOCK_NFT_LOG" 2>/dev/null || true)
	printf '%s' "${_c:-0}"
}
nft_f_paths() {
	grep '^nft-f ' "$MOCK_NFT_LOG" 2>/dev/null | sed 's/^nft-f //' || true
}
NFT_MARK=0
nft_mark() { NFT_MARK=$(nft_f_count); }
nft_delta() {
	local n
	n=$(nft_f_count)
	printf '%s' "$((n - NFT_MARK))"
}

logger_has() {
	grep -qF -e "$1" "$MOCK_LOGGER_LOG" 2>/dev/null
}

# 断言 logs 中没有任何 secret 泄漏
assert_no_secret_leak() { # label
	for _f in "$MOCK_LOGGER_LOG" "$T/agent.err" "$T/agent.out" "$MOCK_ARGV_LOG" "$MOCK_PUB_LOG"; do
		[ -f "$_f" ] || continue
		if grep -qF -e "$SECRET_PLACEHOLDER" "$_f" 2>/dev/null; then
			tfail "$1: secret leaked into $_f"
		fi
	done
}

# json 里字段（粗查，足够断言我们生成的固定格式）
json_has() { # payload pattern label
	case "${1:-}" in
		*"$2"*) return 0 ;;
	esac
	tfail "$3: json [$1] missing [$2]"
}

# 本地答题页测试（M4b）：共享本文件的断言/环境辅助；见 tests/portal-tests.sh
# shellcheck source=tests/portal-tests.sh
. "$ROOT/tests/portal-tests.sh"
# 工具链（.ipk 生命周期模拟 / 题库导入）
# shellcheck source=tests/feature-tests.sh
. "$ROOT/tests/feature-tests.sh"

# shellcheck source=tests/tool-tests.sh
. "$ROOT/tests/tool-tests.sh"

# ---------------------------------------------------------------------------
# 1. 语法与结构
# ---------------------------------------------------------------------------
test_shell_syntax() {
	local f
	# shell 脚本（含新增 CGI / uci-defaults）：bash -n + POSIX sh -n + shebang
	for f in "$LIB"/*.sh "$ACTION_DIR"/*.sh "$ROOT/files/etc/init.d/kids-remote" \
		"$ROOT"/files/etc/uci-defaults/* \
		"$ROOT"/files/usr/share/kids-remote/cgi-bin/* \
		"$ROOT"/files/usr/share/kids-remote/www/cgi-bin/*; do
		[ -f "$f" ] || continue
		if bash -n "$f" 2>"$T/syntax.err"; then :; else
			tfail "bash -n failed: ${f#$ROOT/} $(cat "$T/syntax.err")"
		fi
		sh -n "$f" 2>"$T/syntax.err" || tfail "sh -n failed: ${f#$ROOT/} $(cat "$T/syntax.err")"
		head -n 1 "$f" | grep -q '^#!' || tfail "missing shebang: ${f#$ROOT/}"
	done
	# bash mock（jsonfilter 已改为 Node 实现，见下）
	for f in "$ROOT/tests/mocks"/*; do
		[ -f "$f" ] || continue
		case "$f" in
			*/jsonfilter) continue ;;
		esac
		bash -n "$f" 2>"$T/syntax.err" || tfail "mock bash -n failed: ${f#$ROOT/} $(cat "$T/syntax.err")"
		head -n 1 "$f" | grep -q '^#!' || tfail "missing mock shebang: ${f#$ROOT/}"
	done
	# Node 脚本（mock jsonfilter / 打包工具）
	for f in "$ROOT/tests/mocks/jsonfilter" "$ROOT"/tools/*.mjs; do
		[ -f "$f" ] || continue
		node --check "$f" 2>"$T/syntax.err" || tfail "node --check failed: ${f#$ROOT/} $(cat "$T/syntax.err")"
	done
	# bash 测试库（portal-tests.sh 使用 bash 的 here-string，不做 POSIX 校验）
	bash -n "$ROOT/tests/portal-tests.sh" 2>"$T/syntax.err" ||
		tfail "bash -n failed: tests/portal-tests.sh $(cat "$T/syntax.err")"
	bash -n "$ROOT/tests/feature-tests.sh" 2>"$T/syntax.err" ||
		tfail "bash -n failed: tests/feature-tests.sh $(cat "$T/syntax.err")"
	bash -n "$ROOT/tests/tool-tests.sh" 2>"$T/syntax.err" ||
		tfail "bash -n failed: tests/tool-tests.sh $(cat "$T/syntax.err")"
	# 关键可执行位（OpenWrt 下 actions/agent/CGI/uci-defaults 直接执行）
	for f in "$LIB"/agent.sh "$LIB"/watchdog.sh "$LIB"/pub_status.sh "$ACTION_DIR"/*.sh \
		"$ROOT/files/usr/share/kids-remote/cgi-bin/quiz" \
		"$ROOT/files/usr/share/kids-remote/www/cgi-bin/quiz" \
		"$ROOT/files/etc/uci-defaults/95-kids-quiz-portal"; do
		[ -x "$f" ] || tfail "not executable: ${f#$ROOT/}"
	done
	# Makefile 基本结构 + 新依赖/安装项
	tassert_file_contains "$ROOT/Makefile" 'PKG_NAME:=kids-remote' 'Makefile PKG_NAME'
	tassert_file_contains "$ROOT/Makefile" '+mosquitto-client-ssl' 'Makefile dependency mosquitto-client-ssl'
	tassert_file_contains "$ROOT/Makefile" '+jsonfilter' 'Makefile dependency jsonfilter'
	tassert_file_contains "$ROOT/Makefile" '+nftables' 'Makefile dependency nftables'
	tassert_file_contains "$ROOT/Makefile" '+uhttpd' 'Makefile dependency uhttpd (quiz portal)'
	tassert_file_contains "$ROOT/Makefile" '+openssl-util' 'Makefile dependency openssl-util (HMAC)'
	tassert_file_contains "$ROOT/Makefile" '/etc/kids-remote/questions.json' 'Makefile conffiles questions.json'
	tassert_file_contains "$ROOT/Makefile" 'postinst' 'Makefile postinst (sysupgrade 保留)'
	tassert_file_contains "$ROOT/Makefile" '95-kids-quiz-portal' 'Makefile postinst calls quiz uci-defaults'
}

test_actions_consistency() {
	local a found
	for a in $KIDS_KNOWN_ACTIONS; do
		[ -x "$ACTION_DIR/$a.sh" ] || tfail "known action without executable script: $a"
		grep -qF -e "$a" "$LIB/agent.sh" || tfail "agent dispatcher missing action mapping: $a"
	done
	for f in "$ACTION_DIR"/*.sh; do
		[ -f "$f" ] || continue
		a=$(basename "$f" .sh)
		case " $KIDS_KNOWN_ACTIONS " in
			*" $a "*) : ;;
			*) tfail "actions.d script not in known action list: $a" ;;
		esac
	done
	# UCI 默认 cmd_whitelist 必须覆盖全部已知动作
	for a in $KIDS_KNOWN_ACTIONS; do
		grep -qF -e "$a" "$ROOT/files/etc/config/kids-remote" || tfail "default UCI missing action: $a"
	done
	# 契约主题常量只出现在 kids/{id}/... 字段（无通配符）
	if grep -qE 'kids/\+\|kids/#|kids/\\\$' "$LIB"/*.sh 2>/dev/null; then
		tfail 'wildcard topic literal found in library'
	fi
}

# ---------------------------------------------------------------------------
# 2. UCI 配置
# ---------------------------------------------------------------------------
test_config_defaults() {
	printf "config agent 'main'\n" >"$MOCK_UCI_CONFIG"
	config_load
	tassert_eq '8883' "$MQTT_PORT" 'default mqtt_port'
	tassert_eq 'tlsv1.2' "$TLS_VERSION" 'default tls_version'
	tassert_eq '45' "$KEEPALIVE" 'default keepalive'
	tassert_eq '1' "$BACKOFF_MIN" 'default backoff_min'
	tassert_eq '60' "$BACKOFF_MAX" 'default backoff_max'
	tassert_eq '0' "$QUIZ_ENABLED" 'default quiz_enabled'
	tassert_eq '15' "$QUIZ_UNLOCK_MINUTES" 'default quiz_unlock_minutes'
	tassert_eq '240' "$MAX_UNLOCK_MINUTES" 'default max_unlock_minutes'
	tassert_eq "$KIDS_KNOWN_ACTIONS" "$CMD_WHITELIST" 'default cmd_whitelist = all known actions'
	tassert_contains "$QUIZ_WHITELIST" '203.0.113.0/24' 'default quiz whitelist'
}

test_config_clamp() {
	set_uci keepalive '5'
	set_uci mqtt_port 'not-a-port'
	set_uci tls_version 'tlsv1.0'
	config_load
	tassert_eq '30' "$KEEPALIVE" 'keepalive clamp low 30'
	tassert_eq '8883' "$MQTT_PORT" 'invalid port fallback'
	tassert_eq 'tlsv1.2' "$TLS_VERSION" 'TLS1.0 rejected (A15)'
	set_uci keepalive '300'
	config_load
	tassert_eq '60' "$KEEPALIVE" 'keepalive clamp high 60'
}

# P0：一次性发布 clientid 必须与长连接 clientid 隔离（MQTT 3.1.1 §3.1.4 会话接管）
test_config_pub_clientid_isolated() {
	config_load
	tassert_eq 'KIDS-TEST01' "$MQTT_PUB_CLIENTID" 'default pub_clientid = bare device_id (contract §2.1 legacy)'
	tassert_eq 'dev:KIDS-TEST01' "$MQTT_CLIENTID" 'long-lived clientid = dev:{device_id}'
	tassert_ne "$MQTT_CLIENTID" "$MQTT_PUB_CLIENTID" 'pub/sub clientids differ by default'
	set_uci pub_clientid 'KIDS-TEST01-pub'
	config_load
	tassert_eq 'KIDS-TEST01-pub' "$MQTT_PUB_CLIENTID" 'pub_clientid UCI override honored'
	# 误配相同 clientid：自愈为不同值并告警（不能直接放行导致会话接管）
	set_uci pub_clientid 'dev:KIDS-TEST01'
	config_load
	tassert_ne "$MQTT_CLIENTID" "$MQTT_PUB_CLIENTID" 'conflicting pub_clientid self-heals to different value'
	logger_has 'pub_clientid must differ' || tfail 'clientid conflict warning not logged'
}

test_config_requires_secret_and_ca() {
	config_load
	tassert_rc 0 $? 'valid config check'
	set_uci secret ''
	config_load
	config_check
	tassert_rc 1 $? 'missing secret -> config_check fails (fail-closed)'
	logger_has 'secret not provisioned' || tfail 'missing secret warning not logged'
	set_uci secret "$SECRET_PLACEHOLDER"
	rm -f "$T/ca.crt"
	config_load
	config_check
	tassert_rc 1 $? 'missing CA -> config_check fails (fail-closed)'
	logger_has 'CA chain not found' || tfail 'missing CA warning not logged'
}

test_config_rejects_unsafe_device_id() {
	set_uci device_id 'KIDS/TEST+01'
	config_load
	config_check
	tassert_rc 1 $? 'wildcard/slash device_id rejected'
	logger_has 'device_id invalid' || tfail 'device_id error not logged'
}

# ---------------------------------------------------------------------------
# 3. validate.sh
# ---------------------------------------------------------------------------
mk_payload() { # id action ts ttl params
	printf '{"v":1,"id":"%s","ts":%s,"action":"%s","ttl":%s,"params":%s}' \
		"$1" "$3" "$2" "$4" "${5:-"{}"}"
}

test_validate_accepts_valid_cmd() {
	config_load
	validate_payload "$(mk_payload 8f3c2a1b9d4e4c0f quiz.unlock 1765500000 30 '{"minutes":5}')"
	tassert_rc 0 $? 'valid payload accepted'
	tassert_eq 0 "$V_CODE" 'valid code'
	tassert_eq '8f3c2a1b9d4e4c0f' "$V_ID" 'parsed id'
	tassert_eq 'quiz.unlock' "$V_ACTION" 'parsed action'
	tassert_eq '5' "$V_MINUTES" 'parsed minutes'
	tassert_eq '30' "$V_TTL" 'parsed ttl'
}

test_validate_rejects_bad_json() {
	config_load
	validate_payload '{"v":1,"id":"8f3c2a1b9d4e4c0f","action":'
	tassert_rc 1 $? 'truncated JSON rejected'
	tassert_eq 1001 "$V_CODE" 'truncated JSON -> 1001'
	validate_payload 'not json at all'
	tassert_eq 1001 "$V_CODE" 'non-JSON -> 1001'
	validate_payload ''
	tassert_eq 1001 "$V_CODE" 'empty payload -> 1001'
}

test_validate_rejects_version_and_id() {
	config_load
	validate_payload '{"v":2,"id":"8f3c2a1b9d4e4c0f","ts":1765500000,"action":"net.block"}'
	tassert_eq 1001 "$V_CODE" 'v=2 -> 1001'
	validate_payload '{"v":1,"id":"ABC","ts":1765500000,"action":"net.block"}'
	tassert_eq 1001 "$V_CODE" 'short/uppercase id -> 1001'
	validate_payload '{"v":1,"id":"8F3C2A1B9D4E4C0F","ts":1765500000,"action":"net.block"}'
	tassert_eq 1001 "$V_CODE" 'uppercase hex id -> 1001'
}

test_validate_rejects_action_injection_and_unknown() {
	config_load
	validate_payload '{"v":1,"id":"8f3c2a1b9d4e4c0f","ts":1765500000,"action":"net.block;reboot"}'
	tassert_eq 1001 "$V_CODE" 'action with shell metachar -> 1001 (syntax)'
	validate_payload '{"v":1,"id":"8f3c2a1b9d4e4c0f","ts":1765500000,"action":"$(reboot)"}'
	tassert_eq 1001 "$V_CODE" 'action with $() -> 1001'
	validate_payload '{"v":1,"id":"8f3c2a1b9d4e4c0f","ts":1765500000,"action":"system.reboot"}'
	tassert_eq 1002 "$V_CODE" 'syntactically valid unknown action -> 1002'
}

test_validate_action_disabled_by_local_policy() {
	set_uci cmd_whitelist 'quiz.enable quiz.disable'
	config_load
	validate_payload '{"v":1,"id":"8f3c2a1b9d4e4c0f","ts":1765500000,"action":"net.block"}'
	tassert_rc 1 $? 'disabled action rejected'
	tassert_eq 1006 "$V_CODE" 'locally disabled action -> 1006'
}

test_validate_ts_skew() {
	config_load
	validate_payload "$(mk_payload aaaaaaaa01 net.block $((1765500000 + 121)) 30)"
	tassert_eq 1003 "$V_CODE" 'ts +121s -> 1003'
	validate_payload "$(mk_payload aaaaaaaa02 net.block $((1765500000 - 121)) 30)"
	tassert_eq 1003 "$V_CODE" 'ts -121s -> 1003'
	validate_payload "$(mk_payload aaaaaaaa03 net.block $((1765500000 + 120)) 30)"
	tassert_rc 0 $? 'ts +120s accepted (boundary)'
	validate_payload "$(mk_payload aaaaaaaa04 net.block 'abc' 30)"
	tassert_eq 1001 "$V_CODE" 'non-numeric ts -> 1001'
}

test_validate_ttl() {
	config_load
	# ts 合法但 ttl 已过：now-10, ttl 5
	validate_payload "$(mk_payload aaaaaaaa11 net.block $((1765500000 - 10)) 5)"
	tassert_eq 1003 "$V_CODE" 'expired ttl -> 1003'
	validate_payload "$(mk_payload aaaaaaaa12 net.block $((1765500000 - 4)) 5)"
	tassert_rc 0 $? 'ttl not yet expired accepted'
	validate_payload "$(mk_payload aaaaaaaa13 net.block 1765500000 0)"
	tassert_eq 1001 "$V_CODE" 'ttl=0 -> 1001'
	validate_payload "$(mk_payload aaaaaaaa14 net.block 1765500000 9999)"
	tassert_eq 1001 "$V_CODE" 'ttl out of range -> 1001'
}

test_validate_size_limits() {
	config_load
	_big=$(printf '%*s' 4096 '' | tr ' ' 'a')
	validate_payload "$(mk_payload aaaaaaaa21 net.block 1765500000 30 "{\"x\":\"$_big\"}")"
	tassert_eq 1001 "$V_CODE" 'payload >4096 -> 1001'
	_pbig=$(printf '%*s' 2048 '' | tr ' ' 'a')
	validate_payload "$(mk_payload aaaaaaaa22 net.block 1765500000 30 "{\"x\":\"$_pbig\"}")"
	tassert_eq 1001 "$V_CODE" 'params >2048 -> 1001'
}

test_validate_param_injection() {
	config_load
	validate_payload "$(mk_payload aaaaaaaa31 net.whitelist.set 1765500000 30 '{"cidr":"1.2.3.4;reboot"}')"
	tassert_eq 1001 "$V_CODE" 'cidr with ; -> 1001'
	validate_payload "$(mk_payload aaaaaaaa32 net.whitelist.set 1765500000 30 '{"cidr":"1.2.3.4$(reboot)"}')"
	tassert_eq 1001 "$V_CODE" 'cidr with $() -> 1001'
	validate_payload "$(mk_payload aaaaaaaa33 net.whitelist.set 1765500000 30 '{"cidr":"1.2.3.4/33"}')"
	tassert_eq 1001 "$V_CODE" '1.2.3.4/33 invalid v4 prefix -> 1001'
	validate_payload "$(mk_payload aaaaaaaa34 net.whitelist.set 1765500000 30 '{"cidr":"198.51.100.0/24"}')"
	tassert_rc 0 $? 'valid IPv4 CIDR accepted'
	tassert_eq '198.51.100.0/24' "$V_CIDR" 'parsed cidr'
	validate_payload "$(mk_payload aaaaaaaa35 net.whitelist.set 1765500000 30 '{"cidr":"2001:db8::/32"}')"
	tassert_rc 0 $? 'valid IPv6 CIDR accepted'
}

test_validate_params_schema() {
	config_load
	validate_payload "$(mk_payload aaaaaaaa41 quiz.unlock 1765500000 30 '{"minutes":5,"evil":"x"}')"
	tassert_eq 1001 "$V_CODE" 'unknown params key -> 1001'
	validate_payload "$(mk_payload aaaaaaaa42 quiz.unlock 1765500000 30 '{"minutes":{"x":1}}')"
	tassert_eq 1001 "$V_CODE" 'nested params object -> 1001'
	validate_payload "$(mk_payload aaaaaaaa43 quiz.unlock 1765500000 30 '{"minutes":[5]}')"
	tassert_eq 1001 "$V_CODE" 'array param -> 1001'
	validate_payload "$(mk_payload aaaaaaaa44 net.block 1765500000 30 '{"anything":1}')"
	tassert_eq 1001 "$V_CODE" 'params not allowed for net.block -> 1001'
}

test_validate_minutes_bounds() {
	config_load
	validate_payload "$(mk_payload aaaaaaaa51 quiz.unlock 1765500000 30 '{"minutes":0}')"
	tassert_eq 1001 "$V_CODE" 'minutes=0 -> 1001'
	validate_payload "$(mk_payload aaaaaaaa52 quiz.unlock 1765500000 30 '{"minutes":241}')"
	tassert_eq 1001 "$V_CODE" 'minutes>max -> 1001'
	validate_payload "$(mk_payload aaaaaaaa53 quiz.unlock 1765500000 30 '{"minutes":240}')"
	tassert_rc 0 $? 'minutes=max accepted'
	validate_payload "$(mk_payload aaaaaaaa54 quiz.unlock 1765500000 30 '{}')"
	tassert_rc 0 $? 'missing minutes -> default'
	tassert_eq '15' "$V_MINUTES" 'default minutes from UCI'
}

test_validate_net_allow_default_indefinite() {
	config_load
	validate_payload "$(mk_payload aaaaaaaa61 net.allow 1765500000 30 '{}')"
	tassert_rc 0 $? 'net.allow without minutes accepted'
	tassert_eq '0' "$V_MINUTES" 'net.allow default 0 (unlimited)'
}

test_dedupe_cache() {
	config_load
	_p=$(mk_payload aaaaaaaa71 quiz.unlock 1765500000 30 '{"minutes":5}')
	validate_payload "$_p"
	tassert_eq 0 "$V_DUP" 'first message not duplicate'
	dedupe_store "$V_ID" 0
	tassert_eq '1' "$(dedupe_count)" 'dedupe entry stored'
	validate_payload "$_p"
	tassert_rc 0 $? 'duplicate with cached result accepted (replay)'
	tassert_eq 1 "$V_DUP" 'duplicate flagged'
	tassert_eq 0 "$V_DUP_CODE" 'cached code replayed'
	# 缓存过期（>300s）后不再命中
	export KIDS_NOW_OVERRIDE=$((1765500000 + 400))
	validate_payload "$_p"
	tassert_rc 1 $? 'stale dedupe entry rejected (ttl/skew)'
}

# ---------------------------------------------------------------------------
# 4. result.sh
# ---------------------------------------------------------------------------
test_result_code_mapping() {
	local expect
	for spec in '0:ok' '1001:invalid_payload' '1002:unsupported_action' '1003:expired' \
		'1004:busy' '1005:internal_error' '1006:permission_denied'; do
		_code=${spec%%:*}
		expect=${spec#*:}
		tassert_eq "$expect" "$(result_code_msg "$_code")" "code_msg $_code"
	done
	tassert_eq 'internal_error' "$(result_code_msg 9999)" 'unknown code maps to internal_error'
}

test_result_json() {
	config_load
	_j=$(result_json 8f3c2a1b9d4e4c0f 1002)
	json_has "$_j" '"v":1' 'result v'
	json_has "$_j" '"id":"8f3c2a1b9d4e4c0f"' 'result id'
	json_has "$_j" '"device_id":"KIDS-TEST01"' 'result device_id'
	json_has "$_j" '"code":1002' 'result code'
	json_has "$_j" '"msg":"unsupported_action"' 'result msg'
	json_has "$_j" '"ts":1765500000' 'result ts'
	json_has "$_j" '"data":{}' 'result default data'
	_j2=$(result_json aaaaaaaa81 0 '{"state":"unlocked"}')
	json_has "$_j2" '"data":{"state":"unlocked"}' 'result data passthrough'
	# 非法 code 降级为 1005
	_j3=$(result_json aaaaaaaa82 12345)
	json_has "$_j3" '"code":1005' 'invalid code normalized'
}

# ---------------------------------------------------------------------------
# 5. 退避
# ---------------------------------------------------------------------------
test_backoff_bounds_and_cap() {
	config_load
	export KIDS_JITTER_PCT=99
	_d0=$(backoff_delay 0)
	tassert_eq 1 "$_d0" 'attempt0 base=1 jitter -> 1'
	_d6=$(backoff_delay 6)
	if [ "$_d6" -lt 30 ] || [ "$_d6" -gt 90 ]; then
		tfail "attempt6 jittered delay out of bounds: $_d6"
	fi
	_d20=$(backoff_delay 20)
	if [ "$_d20" -gt 90 ]; then
		tfail "backoff cap violated: $_d20 > 1.5*backoff_max(90)"
	fi
	export KIDS_JITTER_PCT=0
	_dmin=$(backoff_delay 10)
	if [ "$_dmin" -lt 30 ] || [ "$_dmin" -gt 90 ]; then
		tfail "backoff min-jitter out of bounds: $_dmin"
	fi
	# 指数增长：attempt 0 < attempt 4（同 jitter）
	export KIDS_JITTER_PCT=50
	if [ "$(backoff_delay 0)" -ge "$(backoff_delay 4)" ]; then
		tfail 'backoff not growing exponentially'
	fi
}

test_auth_backoff_bounds() {
	config_load
	export KIDS_JITTER_PCT=0
	tassert_eq 30 "$(auth_backoff_delay 0)" 'auth delay >= auth_backoff_min'
	export KIDS_JITTER_PCT=99
	_d=$(auth_backoff_delay 1)
	if [ "$_d" -lt 60 ] || [ "$_d" -gt 120 ]; then
		tfail "auth backoff attempt1 out of bounds: $_d"
	fi
	_d20=$(auth_backoff_delay 20)
	if [ "$_d20" -lt 300 ] || [ "$_d20" -gt 600 ]; then
		tfail "auth backoff cap out of bounds: $_d20"
	fi
}

# ---------------------------------------------------------------------------
# 6. state.sh
# ---------------------------------------------------------------------------
test_state_machine() {
	config_load
	state_init
	tassert_eq 'locked' "$S_STATE" 'initial state locked'
	state_set_answering
	tassert_rc 0 $? 'locked -> answering'
	tassert_file_contains "$KIDS_STATE_FILE" '"state":"answering"' 'answering persisted'
	tassert_file_contains "$KIDS_STATE_FILE" '"quiz_enabled":1' 'quiz_enabled persisted'
	state_set_unlocked 300
	tassert_rc 0 $? 'answering -> unlocked'
	tassert_eq $((1765500000 + 300)) "$S_EXPIRES_AT" 'expires_at = now+300'
	tassert_file_contains "$KIDS_STATE_FILE" '"expires_at":1765500300' 'expiry persisted'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'reload unlocked'
	state_is_expired
	tassert_rc 1 $? 'not expired before deadline'
	export KIDS_NOW_OVERRIDE=$((1765500000 + 301))
	state_load
	state_reconcile
	tassert_rc 0 $? 'expiry transition detected'
	state_load
	tassert_eq 'locked' "$S_STATE" 'unlocked -> locked on expiry'
	if [ "$(nft_f_count)" -lt 1 ]; then
		tfail 'expiry did not apply blocked nft policy'
	fi
	tassert_file_contains "$MOCK_NFT_LOG" 'drop' 'blocked rules contain drop'
	# 原子写：没有残留 tmp 文件
	if ls "$KIDS_STATE_DIR" | grep -q 'state.json.tmp'; then
		tfail 'state tmp file leaked (atomic write failed)'
	fi
}

test_state_corrupt_recovery() {
	config_load
	state_init
	printf 'garbage {{{\n' >"$KIDS_STATE_FILE"
	state_init
	state_load
	tassert_eq 'locked' "$S_STATE" 'corrupt state.json recovered to locked'
	config_load
	state_apply_current_policy
	tassert_file_contains "$MOCK_NFT_LOG" 'kids_remote' 'policy applied after corrupt state'
}

test_state_unsynced_clock_uses_monotonic() {
	config_load
	export KIDS_CLOCK_SYNCED=0
	export KIDS_MONO_OVERRIDE=1000
	state_init
	state_set_unlocked 60
	tassert_rc 0 $? 'unlock with unsynced clock accepted'
	tassert_eq 1060 "$S_EXPIRES_MONO" 'monotonic expiry recorded'
	logger_has 'monotonic clock' || tfail 'monotonic fallback warning not logged'
	export KIDS_MONO_OVERRIDE=1059
	state_load
	state_is_expired
	tassert_rc 1 $? 'not expired before monotonic deadline'
	export KIDS_MONO_OVERRIDE=1061
	state_load
	state_reconcile
	tassert_rc 0 $? 'monotonic deadline triggers relock'
	state_load
	tassert_eq 'locked' "$S_STATE" 'state locked after monotonic expiry'
}

test_state_whitelist_io() {
	config_load
	state_whitelist_set '198.51.100.0/24' '2001:db8::/48'
	tassert_rc 0 $? 'valid whitelist set'
	tassert_eq '198.51.100.0/24' "$(state_whitelist_get4 | tr -d '\n')" 'ipv4 whitelist read'
	tassert_eq '2001:db8::/48' "$(state_whitelist_get6 | tr -d '\n')" 'ipv6 whitelist read'
	state_whitelist_set '1.2.3.4;reboot'
	tassert_rc 1 $? 'invalid whitelist entry rejected'
	tassert_file_contains "$KIDS_WHITELIST_FILE" '198.51.100.0/24' 'whitelist file unchanged after rejection'
}

# ---------------------------------------------------------------------------
# 7. actions.d
# ---------------------------------------------------------------------------
test_actions_quiz_state_flow() {
	config_load
	run_action quiz.enable.sh
	tassert_rc 0 "$ACTION_RC" 'quiz.enable exits 0'
	state_load
	tassert_eq 'answering' "$S_STATE" 'quiz.enable -> answering'
	tassert_file_contains "$MOCK_NFT_LOG" '203.0.113.0/24' 'whitelist rendered into blocked ruleset'
	tassert_file_contains "$MOCK_NFT_LOG" 'drop' 'blocked ruleset drops non-whitelisted'

	run_action quiz.unlock.sh --minutes 5
	tassert_rc 0 "$ACTION_RC" 'quiz.unlock exits 0'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'quiz.unlock -> unlocked'
	tassert_eq $((1765500000 + 300)) "$S_EXPIRES_AT" 'quiz.unlock sets expiry'

	run_action quiz.extend.sh --minutes 10
	tassert_rc 0 "$ACTION_RC" 'quiz.extend exits 0'
	state_load
	tassert_eq $((1765500000 + 300 + 600)) "$S_EXPIRES_AT" 'quiz.extend adds minutes'

	run_action net.block.sh
	tassert_rc 0 "$ACTION_RC" 'net.block exits 0'
	state_load
	tassert_eq 'locked' "$S_STATE" 'net.block -> locked'
}

# P1-2 / Lead 裁决：quiz.disable = 关闭答题模式并直接放行（docs/06 §2.1 冻结语义）
test_actions_quiz_disable_allows() {
	config_load
	run_action quiz.enable.sh
	tassert_rc 0 "$ACTION_RC" 'quiz.enable for disable test'
	state_load
	tassert_eq 'answering' "$S_STATE" 'precondition: answering'
	run_action quiz.disable.sh
	tassert_rc 0 "$ACTION_RC" 'quiz.disable exits 0'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'quiz.disable -> unlocked (internet allowed, docs/06 §2.1)'
	tassert_eq '0' "$S_QUIZ_ENABLED" 'quiz.disable sets quiz_enabled=0'
	tassert_eq '0' "$S_EXPIRES_AT" 'quiz.disable is unlimited (no expiry)'
	# 放行规则：allowed 模板（forward 链无 drop）
	local active
	active=$(cat "$KIDS_NFT_DIR/active.nft" 2>/dev/null || true)
	tassert_not_contains "$active" 'drop' 'quiz.disable applies allow policy (no drop rules)'
	# 幂等
	run_action quiz.disable.sh
	tassert_rc 0 "$ACTION_RC" 'quiz.disable idempotent'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'quiz.disable stays unlocked'
}

test_actions_idempotent() {
	config_load
	run_action quiz.enable.sh
	run_action quiz.enable.sh
	tassert_rc 0 "$ACTION_RC" 'quiz.enable idempotent'
	state_load
	tassert_eq 'answering' "$S_STATE" 'still answering after second enable'
	run_action net.block.sh
	run_action net.block.sh
	state_load
	tassert_eq 'locked' "$S_STATE" 'net.block idempotent'
	run_action quiz.unlock.sh --minutes 5
	run_action quiz.unlock.sh --minutes 5
	state_load
	tassert_eq $((1765500000 + 300)) "$S_EXPIRES_AT" 'same minutes/now -> same expiry (idempotent)'
}

test_actions_validate_params() {
	config_load
	state_init
	run_action quiz.unlock.sh --minutes 0
	tassert_rc "$(code_exit_status 1001)" "$ACTION_RC" 'minutes=0 -> exit 1001 (8-bit shell status)'
	run_action quiz.unlock.sh --minutes abc
	tassert_rc "$(code_exit_status 1001)" "$ACTION_RC" 'non-numeric minutes -> 1001'
	run_action quiz.unlock.sh --minutes 9999
	tassert_rc "$(code_exit_status 1001)" "$ACTION_RC" 'minutes too large -> 1001'
	run_action quiz.unlock.sh --bogus x
	tassert_rc "$(code_exit_status 1001)" "$ACTION_RC" 'unknown argument -> 1001'
	run_action net.whitelist.set.sh --cidr '1.2.3.4;reboot'
	tassert_rc "$(code_exit_status 1001)" "$ACTION_RC" 'cidr injection -> 1001'
	tassert_eq 0 "$(nft_f_count)" 'no nft call for rejected params'
	run_action quiz.extend.sh --minutes 5
	tassert_rc "$(code_exit_status 1006)" "$ACTION_RC" 'quiz.extend while locked -> 1006'
}

test_nft_call_boundary() {
	config_load
	run_action quiz.enable.sh
	run_action net.whitelist.set.sh --cidr '198.51.100.7/32'
	tassert_rc 0 "$ACTION_RC" 'whitelist.set exits 0'
	tassert_eq 0 "$(nft_unexpected_count)" 'nft only called as `nft -f <file>`'
	tassert_eq 0 "$(nft_delete_count)" 'no separate `nft delete table` step (single atomic transaction)'
	tassert_file_contains "$MOCK_NFT_LOG" 'add table inet kids_remote' 'ruleset batch creates table in-file'
	tassert_file_contains "$MOCK_NFT_LOG" 'flush table inet kids_remote' 'ruleset batch flushes table in-file'
	local path bad=0
	for path in $(nft_f_paths); do
		[ "$path" = "$KIDS_NFT_DIR/active.nft.new" ] || {
			tfail "nft loaded unexpected ruleset path: $path"
			bad=1
		}
	done
	tassert_eq 0 "$bad" 'all nft -f paths are the fixed candidate file'
	tassert_file_exists "$KIDS_NFT_DIR/active.nft" 'successful apply publishes fixed active.nft'
	tassert_file_contains "$MOCK_NFT_LOG" '198.51.100.7/32' 'validated cidr rendered'
	tassert_file_contains "$MOCK_NFT_LOG" 'drop' 'blocked ruleset keeps drop rule'
	tassert_file_not_contains "$MOCK_NFT_LOG" 'reboot' 'no injected text reached nft'
	tassert_file_not_contains "$MOCK_NFT_LOG" '$( ' 'no command substitution reached nft'
}

# P1-1：nft -f 失败必须 fail-closed（旧规则/旧 active.nft 保留、无 delete、状态回滚、待重试标记）
test_nft_atomic_failure_keeps_old_rules() {
	config_load
	run_action quiz.enable.sh
	tassert_rc 0 "$ACTION_RC" 'precondition: enable applies blocked rules'
	tassert_file_exists "$KIDS_NFT_DIR/active.nft" 'precondition: active.nft exists'
	local before after
	before=$(cat "$KIDS_NFT_DIR/active.nft")
	export MOCK_NFT_RC=1
	run_action quiz.unlock.sh --minutes 5
	tassert_rc "$(code_exit_status 1005)" "$ACTION_RC" 'nft -f failure -> action exit 1005'
	after=$(cat "$KIDS_NFT_DIR/active.nft" 2>/dev/null || true)
	tassert_eq "$before" "$after" 'old active.nft kept on nft failure (no fail-open swap)'
	if [ -f "$KIDS_NFT_DIR/active.nft.new" ]; then
		tfail 'candidate ruleset file leaked after failed apply'
	fi
	tassert_eq 0 "$(nft_delete_count)" 'no separate delete call before -f'
	tassert_eq 0 "$(nft_unexpected_count)" 'only nft -f used in failure path'
	state_load
	tassert_eq 'answering' "$S_STATE" 'state rolled back to pre-command state (answering) after nft failure'
	[ -f "$KIDS_RUN_DIR/apply_failed" ] || tfail 'pending-apply marker not set for watchdog retry'
	# watchdog 周期性补偿：nft 恢复后重试成功并清除标记
	export MOCK_NFT_RC=0
	run_watchdog --once
	tassert_rc 0 "$WD_RC" 'watchdog tick after nft recovery'
	if [ -f "$KIDS_RUN_DIR/apply_failed" ]; then
		tfail 'pending-apply marker not cleared after successful retry'
	fi
	logger_has 'nft policy applied (atomic)' || tfail 'retry not applied atomically'
}

# ---------------------------------------------------------------------------
# 8. agent.sh（mock mosquitto_sub/pub）
# ---------------------------------------------------------------------------
write_msg_file() { # content...
	: >"$T/msgs"
	for line in "$@"; do printf '%s\n' "$line" >>"$T/msgs"; done
	export MOCK_SUB_MESSAGES="$T/msgs"
}

agent_cmd_msg() { # id action ts ttl params
	printf 'kids/KIDS-TEST01/cmd %s' "$(mk_payload "$@")"
}

test_agent_normal_result_flow() {
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c0f quiz.unlock 1765500000 30 '{"minutes":5}')"
	nft_mark
	run_agent --once
	tassert_rc 0 "$AGENT_RC" 'agent --once exits 0'
	tassert_eq 1 "$(result_count)" 'exactly one result published'
	local payload
	payload=$(pub_payload "kids/KIDS-TEST01/cmd/result")
	json_has "$payload" '"id":"8f3c2a1b9d4e4c0f"' 'result id matches cmd'
	json_has "$payload" '"code":0' 'result code 0'
	json_has "$payload" '"device_id":"KIDS-TEST01"' 'result device_id'
	tassert_file_contains "$MOCK_PUB_LOG" 'topic=kids/KIDS-TEST01/cmd/result qos=1 retain=0' 'result QoS1 no-retain'
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'action executed: state unlocked'
	tassert_eq 0 "$(nft_unexpected_count)" 'nft calls all safe'
	assert_no_secret_leak 'normal flow'
}

test_agent_subscription_args() {
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c0f net.block 1765500000 30 '{}')"
	run_agent --once
	local argv
	argv=$(cat "$MOCK_ARGV_LOG" 2>/dev/null)
	tassert_contains "$argv" '-t kids/KIDS-TEST01/cmd' 'exact cmd topic subscribed'
	tassert_contains "$argv" '--will-topic kids/KIDS-TEST01/status' 'LWT topic'
	tassert_contains "$argv" '--will-qos 1' 'LWT QoS1'
	tassert_contains "$argv" '--will-retain' 'LWT retained'
	tassert_contains "$argv" '--will-payload {"v":1,"device_id":"KIDS-TEST01","online":false' 'LWT offline payload'
	tassert_contains "$argv" '--cafile' 'CA chain used'
	tassert_contains "$argv" '--tls-version tlsv1.2' 'TLS version pinned'
	tassert_contains "$argv" '-V mqttv311' 'MQTT 3.1.1'
	tassert_contains "$argv" '-q 1' 'subscription QoS1'
	tassert_contains "$argv" '-k 45' 'keepalive 45'
	tassert_not_contains "$argv" '--insecure' 'hostname verification kept'
	tassert_not_contains "$argv" 'kids/+' 'no wildcard subscription'
	tassert_not_contains "$argv" 'kids/#' 'no wildcard subscription'
	tassert_not_contains "$argv" 'insecure' 'no --insecure'
	assert_no_secret_leak 'subscription args'
}

# P0：真实运行路径中，一次性 mosquitto_pub 的 -i 与长连接 mosquitto_sub 的 -i 必须不同
test_agent_pub_sub_clientid_isolated() {
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c10 net.block 1765500000 30 '{}')"
	run_agent --once
	tassert_rc 0 "$AGENT_RC" 'agent --once exits 0'
	local sub_i pub_i
	sub_i=$(grep -o -- '-i [^ ]*' "$MOCK_ARGV_LOG" 2>/dev/null | head -n 1 | cut -d' ' -f2)
	pub_i=$(grep '^argv: mosquitto_pub' "$MOCK_PUB_LOG" 2>/dev/null | grep -o -- '-i [^ ]*' | head -n 1 | cut -d' ' -f2)
	tassert_eq 'dev:KIDS-TEST01' "$sub_i" 'long-lived subscription clientid = dev:{device_id}'
	tassert_eq 'KIDS-TEST01' "$pub_i" 'one-shot publish clientid = bare device_id (contract §2.1 legacy)'
	tassert_ne "$sub_i" "$pub_i" 'pub clientid differs from sub clientid (no MQTT session takeover)'
	# 自定义 pub_clientid 也必须生效
	set_uci pub_clientid 'KIDS-TEST01-pub'
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c11 net.block 1765500000 30 '{}')"
	run_agent --once
	pub_i=$(grep '^argv: mosquitto_pub' "$MOCK_PUB_LOG" 2>/dev/null | grep -o -- '-i [^ ]*' | tail -n 1 | cut -d' ' -f2)
	tassert_eq 'KIDS-TEST01-pub' "$pub_i" 'configured pub_clientid used for one-shot publishes'
	sub_i=$(grep -o -- '-i [^ ]*' "$MOCK_ARGV_LOG" 2>/dev/null | tail -n 1 | cut -d' ' -f2)
	tassert_eq 'dev:KIDS-TEST01' "$sub_i" 'subscription clientid unchanged by pub_clientid'
}

# P2：mosquitto_sub 不支持 --will-* 时 agent 启动告警但继续运行
test_agent_lwt_unsupported_warns_continues() {
	config_load
	export MOCK_SUB_WILL_SUPPORT=0
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c12 net.block 1765500000 30 '{}')"
	run_agent --once
	tassert_rc 0 "$AGENT_RC" 'agent keeps running without LWT support'
	logger_has 'does not support --will-topic' || tfail 'LWT unsupported error not logged'
	logger_has 'continuing without LWT' || tfail 'continue-without-LWT warning not logged'
	tassert_eq 1 "$(result_count)" 'commands still processed without LWT'
}

test_agent_invalid_json_acks_1001() {
	config_load
	write_msg_file 'kids/KIDS-TEST01/cmd {"v":1,"id":"8f3c2a1b9d4e4c0f","action":'
	nft_mark
	run_agent --once
	tassert_eq 1 "$(result_count)" 'invalid JSON with parseable id gets result'
	json_has "$(pub_payload 'kids/KIDS-TEST01/cmd/result')" '"code":1001' 'invalid JSON -> 1001'
	tassert_eq 1 "$(nft_delta)" 'rejected JSON: only startup policy applied (no action nft)'
}

test_agent_unparseable_payload_no_ack() {
	config_load
	write_msg_file 'kids/KIDS-TEST01/cmd not-json-without-id'
	run_agent --once
	tassert_rc 0 "$AGENT_RC" 'agent survives unparseable payload'
	tassert_eq 0 "$(result_count)" 'no ack possible without id'
	logger_has 'cannot ack' || tfail 'unparseable payload warning not logged'
}

test_agent_unknown_action_1002() {
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c0e system.reboot 1765500000 30 '{}')"
	nft_mark
	run_agent --once
	json_has "$(pub_payload 'kids/KIDS-TEST01/cmd/result')" '"code":1002' 'unknown action -> 1002'
	tassert_eq 1 "$(nft_delta)" 'unknown action: only startup policy applied'
}

test_agent_injection_rejected() {
	config_load
	write_msg_file \
		'kids/KIDS-TEST01/cmd {"v":1,"id":"8f3c2a1b9d4e4c01","ts":1765500000,"action":"net.block;reboot","ttl":30}' \
		"$(agent_cmd_msg 8f3c2a1b9d4e4c02 net.whitelist.set 1765500000 30 '{"cidr":"1.2.3.4;reboot"}')"
	nft_mark
	run_agent --max-messages 2
	tassert_rc 0 "$AGENT_RC" 'agent processes both rejected messages'
	tassert_eq 2 "$(result_count)" 'both rejected messages acked'
	local log
	log=$(cat "$MOCK_PUB_LOG" 2>/dev/null)
	tassert_contains "$log" '"code":1001' 'injection -> 1001'
	tassert_eq 1 "$(nft_delta)" 'injection never reaches nft (only startup policy)'
	tassert_not_contains "$(cat "$MOCK_LOGGER_LOG" 2>/dev/null)" 'reboot' 'injection not echoed into logs'
	tassert_file_not_contains "$MOCK_NFT_LOG" 'reboot' 'injection not in nft log'
}

test_agent_expired_1003() {
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c03 net.block $((1765500000 - 500)) 30 '{}')"
	nft_mark
	run_agent --once
	json_has "$(pub_payload 'kids/KIDS-TEST01/cmd/result')" '"code":1003' 'ts skew -> 1003'
	tassert_eq 1 "$(nft_delta)" 'expired cmd: only startup policy applied'
}

test_agent_duplicate_id_not_replayed() {
	config_load
	local msg
	msg=$(agent_cmd_msg 8f3c2a1b9d4e4c0f quiz.unlock 1765500000 30 '{"minutes":5}')
	write_msg_file "$msg" "$msg"
	run_agent --max-messages 2
	tassert_rc 0 "$AGENT_RC" 'agent exits 0 after two messages'
	tassert_eq 2 "$(result_count)" 'duplicate id gets replayed result'
	tassert_eq 2 "$(nft_delta)" 'action executed only once for duplicate id (startup + 1 action)'
	logger_has 'duplicate' || tfail 'duplicate handling not logged'
}

test_agent_busy_1004() {
	config_load
	mkdir -p "$KIDS_RUN_DIR/action.lock"
	printf '%s\n' 1765500000 >"$KIDS_RUN_DIR/action.lock/started"
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c0f quiz.unlock 1765500000 30 '{"minutes":5}')"
	nft_mark
	run_agent --once
	json_has "$(pub_payload 'kids/KIDS-TEST01/cmd/result')" '"code":1004' 'busy -> 1004'
	state_load
	tassert_eq 'locked' "$S_STATE" 'action skipped while busy'
}

test_agent_auth_failure_long_backoff() {
	config_load
	export MOCK_SUB_RC=5
	export MOCK_SUB_STDERR='Connection Refused: not authorised.'
	write_msg_file
	# --max-attempts 2：第一次认证失败后必须进入长退避（>= auth_backoff_min）再重试
	run_agent --max-attempts 2
	tassert_ne 0 "$AGENT_RC" 'auth failure -> nonzero exit after bounded retries'
	logger_has 'authentication/authorisation rejected' || tfail 'auth failure not logged'
	# 等待 SUBACK 的就绪轮询也会 sleep 1（正常）；这里只断言认证退避 >= auth_backoff_min
	local delay
	delay=$(awk '$1+0 >= 30' "$MOCK_SLEEP_LOG" 2>/dev/null | tail -n 1 || printf '0')
	if [ "${delay:-0}" -lt 30 ]; then
		tfail "auth failure backoff too short (EMQX lockout risk): $delay"
	fi
	assert_no_secret_leak 'auth failure'
	tassert_not_contains "$(cat "$MOCK_LOGGER_LOG" 2>/dev/null)" "$SECRET_PLACEHOLDER" 'secret not logged'
}

test_agent_backoff_loop_bounded() {
	config_load
	export MOCK_SUB_RC=5
	export MOCK_SUB_STDERR='not authorised'
	write_msg_file
	run_agent --max-attempts 3
	tassert_rc 3 "$AGENT_RC" 'max attempts reached -> exit 3'
	# 过滤 SUBACK 就绪轮询的 sleep 1，只检查认证退避序列（>=30s 且非递减）
	local n
	n=$(awk '$1+0 >= 30' "$MOCK_SLEEP_LOG" 2>/dev/null | wc -l | tr -d ' ')
	if [ "${n:-0}" -lt 2 ]; then
		tfail "expected >=2 auth backoff sleeps, got ${n:-0}"
	fi
	local v prev=0
	while IFS= read -r v; do
		if [ "$v" -lt "$prev" ]; then
			tfail "auth backoff decreased: $prev -> $v"
		fi
		prev=$v
	done < <(awk '$1+0 >= 30' "$MOCK_SLEEP_LOG" 2>/dev/null)
	tassert_eq 0 "$(nft_unexpected_count)" 'no unsafe nft calls during reconnect loop'
}

test_agent_config_not_ready() {
	config_load
	set_uci secret ''
	run_agent --max-attempts 1
	tassert_rc 3 "$AGENT_RC" 'not-ready config -> nonzero exit'
	logger_has 'secret not provisioned' || tfail 'config failure reason not logged'
	[ -s "$MOCK_ARGV_LOG" ] && tfail 'must not connect MQTT without secret'
	[ -s "$MOCK_PUB_LOG" ] && tfail 'must not publish without secret'
}

test_agent_dry_run_stdin() {
	config_load
	printf '%s\n' "$(agent_cmd_msg 8f3c2a1b9d4e4c0f quiz.unlock 1765500000 30 '{"minutes":5}')" >"$T/stdin"
	AGENT_STDIN_FILE="$T/stdin"
	export AGENT_STDIN_FILE
	run_agent --dry-run --once
	tassert_rc 0 "$AGENT_RC" 'dry-run exits 0'
	tassert_file_contains "$T/agent.out" '"code":0' 'dry-run prints result JSON'
	tassert_eq 0 "$(result_count)" 'dry-run publishes nothing'
	if [ -s "$MOCK_NFT_LOG" ]; then
		tfail 'dry-run must not execute nft'
	fi
	state_load
	tassert_eq 'locked' "$S_STATE" 'dry-run must not change state'
	assert_no_secret_leak 'dry-run'
}

test_agent_graceful_shutdown_offline() {
	config_load
	write_msg_file "$(agent_cmd_msg 8f3c2a1b9d4e4c0f net.block 1765500000 30 '{}')"
	run_agent --once
	tassert_eq 2 "$(status_count)" 'online + offline status published'
	json_has "$(pub_payload 'kids/KIDS-TEST01/status')" '"online":false' 'graceful exit marks offline'
	# online 在连接阶段发布过（retain=true）
	tassert_file_contains "$MOCK_PUB_LOG" 'topic=kids/KIDS-TEST01/status qos=1 retain=1' 'status retained QoS1'
}

# ---------------------------------------------------------------------------
# 9. pub_status / lwt / watchdog
# ---------------------------------------------------------------------------
test_status_publish() {
	config_load
	(
		cd "$T" || exit 1
		timeout 20 sh "$LIB/pub_status.sh" online >/dev/null 2>&1
	)
	tassert_rc 0 $? 'pub_status online exits 0'
	json_has "$(pub_payload 'kids/KIDS-TEST01/status')" '"online":true' 'online payload'
	json_has "$(pub_payload 'kids/KIDS-TEST01/status')" '"fw":"1.3.1"' 'status fw field'
	json_has "$(pub_payload 'kids/KIDS-TEST01/status')" '"model":"test-model"' 'status model field'
	json_has "$(pub_payload 'kids/KIDS-TEST01/status')" '"capabilities":["exam.v1"' 'status capabilities field'
	json_has "$(pub_payload 'kids/KIDS-TEST01/status')" '"telemetry.v1"' 'status telemetry capability'
	tassert_file_contains "$MOCK_PUB_LOG" 'topic=kids/KIDS-TEST01/status qos=1 retain=1' 'status retained'
	(
		cd "$T" || exit 1
		timeout 20 sh "$LIB/pub_status.sh" offline >/dev/null 2>&1
	)
	tassert_rc 0 $? 'pub_status offline exits 0'
	json_has "$(pub_payload 'kids/KIDS-TEST01/status')" '"online":false' 'offline payload'
}

test_lwt_payload_and_support_check() {
	config_load
	_p=$(lwt_payload)
	json_has "$_p" '"online":false' 'LWT offline payload'
	json_has "$_p" '"device_id":"KIDS-TEST01"' 'LWT device_id'
	lwt_check_support
	tassert_rc 0 $? 'mosquitto_sub with --will-topic detected as supported'
	export MOCK_SUB_WILL_SUPPORT=0
	lwt_check_support
	tassert_rc 1 $? 'old mosquitto_sub without will support detected'
	logger_has 'mosquitto_sub does not support --will-topic' || tfail 'LWT unsupported warning not logged'
}

test_watchdog_expiry_relock() {
	config_load
	run_action quiz.unlock.sh --minutes 15
	tassert_rc 0 "$ACTION_RC" 'unlock for watchdog test'
	export KIDS_NOW_OVERRIDE=$((1765500000 + 15 * 60 + 1))
	run_watchdog --once
	tassert_rc 0 "$WD_RC" 'watchdog --once exits 0'
	state_load
	tassert_eq 'locked' "$S_STATE" 'watchdog relocks expired unlock'
	tassert_file_contains "$MOCK_NFT_LOG" 'drop' 'watchdog applies blocked rules'
	logger_has 'expired' || tfail 'watchdog relock not logged'
}

# ---------------------------------------------------------------------------
# 10. 全链路：答题闭环（模拟家长指令序列）
# ---------------------------------------------------------------------------
test_e2e_quiz_cycle() {
	config_load
	# 1) 开启答题模式（锁定，仅白名单）
	write_msg_file "$(agent_cmd_msg 1111111111111111 quiz.enable 1765500000 30 '{}')"
	run_agent --once
	state_load
	tassert_eq 'answering' "$S_STATE" 'cycle: answering'
	# 2) 答题通过，放行 5 分钟
	write_msg_file "$(agent_cmd_msg 2222222222222222 quiz.unlock 1765500000 30 '{"minutes":5}')"
	run_agent --once
	state_load
	tassert_eq 'unlocked' "$S_STATE" 'cycle: unlocked'
	tassert_eq $((1765500000 + 300)) "$S_EXPIRES_AT" 'cycle: expiry set'
	# 3) 家长延长 10 分钟
	write_msg_file "$(agent_cmd_msg 3333333333333333 quiz.extend 1765500000 30 '{"minutes":10}')"
	run_agent --once
	state_load
	tassert_eq $((1765500000 + 900)) "$S_EXPIRES_AT" 'cycle: extended'
	# 4) 到期后 agent 处理下一条指令前先回 locked
	export KIDS_NOW_OVERRIDE=$((1765500000 + 901))
	write_msg_file "$(agent_cmd_msg 4444444444444444 net.block 1765500901 30 '{}')"
	run_agent --once
	state_load
	tassert_eq 'locked' "$S_STATE" 'cycle: relocked after expiry'
	# 4 条指令 => 4 个 result，全部 code 0
	tassert_eq 4 "$(result_count)" 'cycle: four results published'
	tassert_eq 0 "$(nft_unexpected_count)" 'cycle: nft calls safe'
	assert_no_secret_leak 'e2e cycle'
}

# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------
echo 'kids-remote tests (bash mocks: mosquitto/uci/jsonfilter/nft/logger/ntpd/sleep)'
echo "root: $ROOT"
echo

run_test test_shell_syntax
run_test test_actions_consistency
run_test test_config_defaults
run_test test_config_clamp
run_test test_config_pub_clientid_isolated
run_test test_config_requires_secret_and_ca
run_test test_config_rejects_unsafe_device_id
run_test test_validate_accepts_valid_cmd
run_test test_validate_rejects_bad_json
run_test test_validate_rejects_version_and_id
run_test test_validate_rejects_action_injection_and_unknown
run_test test_validate_action_disabled_by_local_policy
run_test test_validate_ts_skew
run_test test_validate_ttl
run_test test_validate_size_limits
run_test test_validate_param_injection
run_test test_validate_params_schema
run_test test_validate_minutes_bounds
run_test test_validate_net_allow_default_indefinite
run_test test_dedupe_cache
run_test test_result_code_mapping
run_test test_result_json
run_test test_backoff_bounds_and_cap
run_test test_auth_backoff_bounds
run_test test_state_machine
run_test test_state_corrupt_recovery
run_test test_state_unsynced_clock_uses_monotonic
run_test test_state_whitelist_io
run_test test_actions_quiz_state_flow
run_test test_actions_quiz_disable_allows
run_test test_actions_idempotent
run_test test_actions_validate_params
run_test test_nft_call_boundary
run_test test_nft_atomic_failure_keeps_old_rules
run_test test_agent_normal_result_flow
run_test test_agent_subscription_args
run_test test_agent_pub_sub_clientid_isolated
run_test test_agent_lwt_unsupported_warns_continues
run_test test_agent_invalid_json_acks_1001
run_test test_agent_unparseable_payload_no_ack
run_test test_agent_unknown_action_1002
run_test test_agent_injection_rejected
run_test test_agent_expired_1003
run_test test_agent_duplicate_id_not_replayed
run_test test_agent_busy_1004
run_test test_agent_auth_failure_long_backoff
run_test test_agent_backoff_loop_bounded
run_test test_agent_config_not_ready
run_test test_agent_dry_run_stdin
run_test test_agent_graceful_shutdown_offline
run_test test_status_publish
run_test test_lwt_payload_and_support_check
run_test test_watchdog_expiry_relock
run_test test_e2e_quiz_cycle

# 本地答题页 / 题库（M4b，task-19）：默认关闭、HMAC 令牌、判题、限速、
# 题库错误可读、captive redirect 开关、打包接线
run_test test_quiz_portal_disabled_by_default
run_test test_quiz_get_no_answers_and_token_bound
run_test test_quiz_post_correct_unlocks
run_test test_quiz_post_wrong_does_not_unlock
run_test test_quiz_token_tamper_rejected
run_test test_quiz_token_expired_and_reused
run_test test_quiz_body_limits_and_methods
run_test test_quiz_post_invalid_params_rejected
run_test test_quiz_rate_limit_429_and_prune
run_test test_quiz_bank_missing_or_corrupt
run_test test_quiz_key_missing_fails_closed
run_test test_captive_redirect_default_off
run_test test_captive_redirect_enabled_controlled
run_test test_quiz_portal_assets_and_wiring
run_test test_quiz_default_bank_valid
# T23 答题页加固
run_test test_quiz_default_required_five
run_test test_quiz_ipv6_slash64_shared_bucket
run_test test_quiz_global_failure_bucket
run_test test_quiz_get_soft_rate_limit
run_test test_quiz_failure_lock_30min
run_test test_captive_redirect_requires_portal
run_test test_quiz_nonce_atomic_fail_closed
run_test test_quiz_random_source_failure
run_test test_quiz_portal_bind_config

# 工具链：.ipk 生命周期模拟 + 题库导入
# T39 集成分支功能：年级同步 / 本地 API / 题库 / 镜像构建
run_test test_grade_action_and_validate
run_test test_grade_bank_selection
run_test test_local_api_pair_auth_and_limits
run_test test_local_api_command_and_grade
run_test test_image_build_static
run_test test_feature_packaging_files

# T49a / v1.8：CNA 门户 + 100 分卷本地权威判分 + capabilities/迁移
run_test test_v18_defaults_and_legacy_compat
run_test test_migrate_v18_script
run_test test_cna_portal_assets
run_test test_walled_garden_versioned_render
run_test test_exam_config_endpoint
run_test test_exam_paper_cloud_and_no_secret_to_browser
run_test test_exam_paper_offline_cache
run_test test_exam_bank_fallback
run_test test_exam_submit_local_authority
run_test test_exam_score_boundaries_and_cooldown
run_test test_exam_replay_timeout_netblock
run_test test_exam_gcm_tamper
run_test test_exam_daily_attempt_limit
run_test test_exam_a29_forged_score

# T49b / v1.8：遥测/事件 + 应用/类别/域名阻断 + OTA 客户端
run_test test_telemetry_frame_seq_and_privacy
run_test test_telemetry_publish_spool_flush
run_test test_telemetry_disabled_no_publish
run_test test_telemetry_payload_trim_over_4096
run_test test_event_envelope_and_dedupe
run_test test_event_night_window_and_wifi_detect
run_test test_block_validation_schema
run_test test_block_app_render_nft_dnsmasq
run_test test_block_category_domain_expiry
run_test test_block_nft_failure_rolls_back
run_test test_ota_manifest_verify_and_install
run_test test_ota_reject_cases
run_test test_ota_validate_and_action_params
run_test test_ota_window_reject
run_test test_ota_daemon_independent_of_telemetry
run_test test_ota_last_check_only_after_verify
run_test test_ota_check_disabled_fails
run_test test_exam_portal_events

# 2026-12 固件审计 P0：F04/F05/F11/F14/F19/F20
run_test test_unlock_expiry_preserves_quiz_enabled
run_test test_watchdog_block_expiry_unconditional
run_test test_exam_attempt_client_isolation
run_test test_exam_unlock_failure_retryable
run_test test_local_api_cmd_lock_dedupe_reconcile
run_test test_admin_cmd_lock_dedupe_reconcile

# 2026-12 固件审计批次3：F03/F06/F07/F08/F09/F10/F12/F13/F18/F21/F22/F23/F24
run_test test_unlock_reclock_after_clock_sync
run_test test_block_failure_restores_ips_and_dnsmasq
run_test test_block_resolver_ignores_dns_server
run_test test_block_dnsmasq_reload
run_test test_quiz_unlock_minutes_clamped_to_max
run_test test_bank_gate_comparison_failure_fails_closed
run_test test_exam_snapshot_rotation
run_test test_exam_variable_question_count
run_test test_quiz_extend_requires_minutes
run_test test_admin_quiz_set_syncs_runtime_state
run_test test_temp_files_use_pid_suffix
run_test test_block_mono_expiry_unsynced
run_test test_agent_busy_1004_deduped
run_test test_tools_simulate_install
run_test test_quiz_bank_import_tool
run_test test_quiz_bank_import_atomic_write
run_test test_tool_tests_standalone_entry

# T29 安全加固（docs/104）
run_test test_quiz_default_bank_rejected
run_test test_quiz_allow_default_bank_demo
run_test test_net_block_disables_quiz_mode_and_portal_cannot_unlock
run_test test_quiz_rate_concurrency_serialized
run_test test_quiz_jsonfilter_argv_has_no_answers
run_test test_quiz_required_missing_defaults_five

# T33 锁陈旧判定（pid 存活不抢 / pid 不存在且 mtime 超时才抢）
run_test test_action_lock_stale_pid_aware
run_test test_rate_lock_stale_pid_aware
run_test test_agent_online_publish_failure_not_swallowed
run_test test_agent_suback_then_retained_online


echo
echo "============================================================"
echo "PASS=$PASS FAIL=$FAIL TOTAL=$TESTS_RUN"
echo "============================================================"
[ "$FAIL" -eq 0 ]
