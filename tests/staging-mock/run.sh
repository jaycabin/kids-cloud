#!/usr/bin/env bash
# =============================================================================
# tests/staging-mock/run.sh · staging 预检/部署脚本的**仓库内可复现** mock 集成测试
#
# 用参数兼容 shim（bin/）替换 docker / curl / openssl / getent / timedatectl /
# crontab / ufw / iptables / nft，驱动真实脚本：
#   scripts/staging-preflight.sh（由 deploy 内部调用）
#   scripts/staging-deploy.sh --yes --skip-cert --no-build --seed --allow-preflight-fail \
#       --env-file <fixtures/mock.env 副本>
#
# 用例（5）：
#   1) positive          全链路成功：exit 0、种子文件 600、日志 600 且无 mock 凭据、无残留
#   2) check-only-gate   --check-only + --allow-preflight-fail + 预检 FAIL → 必须 exit 2 且只读
#   3) preflight-fail    预检 FAIL 且不带 allow → exit 2 且**未执行 compose up**
#   4) healthy-timeout   docker inspect 永远 starting → exit 3
#   5) smoke-fail        openssl s_client 证书校验失败 → exit 5
#
# 用法：
#   bash tests/staging-mock/run.sh                 # 跑全部 5 个用例
#   bash tests/staging-mock/run.sh --case positive # 只跑指定用例
#   bash tests/staging-mock/run.sh --list          # 列出用例
#   bash tests/staging-mock/run.sh --lint          # 仅做 bash -n 语法检查（CI 用）
#   bash tests/staging-mock/run.sh --quiet         # 只输出断言失败与汇总
#
# 前置（无需 docker/网络）：bash>=4、coreutils；真实 openssl 可选（仅预检证书检查用）。
# 测试会在仓库根临时创建 certs/{fullchain,privkey}.pem、backups/、tmp/ 并在结束时清理；
# 若这些路径已存在（可能是真实 staging 数据），脚本会拒绝运行，避免误删/覆盖。
# =============================================================================
set -uo pipefail

THIS_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "${THIS_DIR}/../.." && pwd)"
BIN="${THIS_DIR}/bin"
FIXTURES="${THIS_DIR}/fixtures"
DEPLOY="${ROOT}/scripts/staging-deploy.sh"
PREFLIGHT="${ROOT}/scripts/staging-preflight.sh"
ALL_CASES=(positive check-only-gate preflight-fail healthy-timeout smoke-fail)

SELECTED=()
QUIET=0
LINT=0
TMPROOT=""
CERT_COPIED=0
CERT_DIR_CREATED=0
CASE_PASSED=0
CASE_FAILED=0
PASS_N=0
FAIL_N=0
CASE_ASSERT=0
CASE_BAD=0
FAILED_ASSERTIONS=()
CURRENT_CASE=""

usage() { sed -n '2,/^set -/p' "${BASH_SOURCE[0]}" | grep -v '^set -' | sed 's/^# \{0,1\}//'; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --case)
      [[ $# -ge 2 ]] || { echo "--case 需要用例名" >&2; exit 2; }
      SELECTED+=("$2"); shift 2 ;;
    --case=*) SELECTED+=("${1#*=}"); shift ;;
    --quiet) QUIET=1; shift ;;
    --lint) LINT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --list) printf '%s\n' "${ALL_CASES[@]}"; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
done
if [[ ${#SELECTED[@]} -eq 0 ]]; then SELECTED=("${ALL_CASES[@]}"); fi
if [[ $LINT -eq 1 ]]; then
  echo "== staging-mock 语法检查（bash -n）=="
  _lfail=0
  for _f in "$THIS_DIR/run.sh" "$BIN"/*; do
    [[ -f "$_f" ]] || continue
    if bash -n "$_f" 2>/dev/null; then echo "[PASS] bash -n $(basename "$_f")"; else echo "[FAIL] bash -n $_f"; _lfail=1; fi
  done
  [[ $_lfail -eq 0 ]] && echo "结果：PASS（bash -n 全部通过；本目录无 .mjs，无需 node --check）" && exit 0
  echo "结果：FAIL" && exit 1
fi
for c in "${SELECTED[@]}"; do
  case " ${ALL_CASES[*]} " in
    *" ${c} "*) : ;;
    *) echo "未知用例：${c}（可用：${ALL_CASES[*]}）" >&2; exit 2 ;;
  esac
done

# ------------------------------- 断言与输出 ---------------------------------
ok() { CASE_ASSERT=$((CASE_ASSERT + 1)); PASS_N=$((PASS_N + 1)); [[ $QUIET -eq 1 ]] || printf '    [PASS] %s\n' "$*"; }
no() {
  CASE_ASSERT=$((CASE_ASSERT + 1)); CASE_BAD=$((CASE_BAD + 1)); FAIL_N=$((FAIL_N + 1))
  FAILED_ASSERTIONS+=("${CURRENT_CASE}: $*")
  printf '    [FAIL] %s\n' "$*"
}
eq() { [[ "$1" == "$2" ]] && ok "$3（=$1）" || no "$3（期望=$2 实际=${1:-<空>}）"; }
file_exists() { [[ -f "$1" ]] && ok "$2" || no "$2：文件不存在（$1）"; }
mode_is() {
  local m; m="$(stat -c '%a' "$1" 2>/dev/null || true)"
  [[ "$m" == "$2" ]] && ok "$3（mode=$m）" || no "$3（期望 mode=$2 实际 ${m:-?}）"
}
contains() { grep -qF -- "$1" "$2" 2>/dev/null && ok "$3" || no "$3：输出未包含「$1」"; }
not_contains() { grep -qF -- "$1" "$2" 2>/dev/null && no "$3" || ok "$3"; }
not_in_file() { # value file label（label 不含明文值）
  if grep -qF -- "$1" "$2" 2>/dev/null; then no "$3（命中已知 mock 凭据/命令回显）"; else ok "$3"; fi
}

# ------------------------------- 运行环境准备 -------------------------------
die() { printf '\n[ABORT] %s\n' "$*" >&2; exit 2; }

[[ -f "$DEPLOY" ]] || die "找不到 ${DEPLOY}"
[[ -f "$PREFLIGHT" ]] || die "找不到 ${PREFLIGHT}"
[[ -x "$BIN/docker" ]] || die "shim 不可执行：${BIN}/docker"
# 在 PATH 被 shim 前置前，记录真实 openssl 路径（供 shim x509/pkey 委托）
REAL_OPENSSL="$(command -v openssl 2>/dev/null || true)"

# 拒绝覆盖真实 staging 数据：仓库根只允许干净状态（这些路径均已 gitignore）
for d in backups tmp; do
  [[ -e "$ROOT/$d" ]] && die "仓库根已存在 ${d}/；mock 测试会创建/删除该目录。请先清理或换用干净 checkout，避免误删真实数据。"
done
for f in certs/fullchain.pem certs/privkey.pem; do
  [[ -e "$ROOT/$f" ]] && die "仓库根已存在 ${f}；mock 测试会用它做 --skip-cert 预置并清理，拒绝覆盖真实证书。"
done

TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/staging-mock.XXXXXX")"
# 把 deploy 的 TMPDIR 隔离到本用例 state 内：`mktemp -d "$TMPDIR/kids-deploy.*"` 的
# 残留/并发进程都不影响断言（不再扫描全局 /tmp）。

cleanup_suite() {
  local rc=$?
  trap - EXIT INT TERM
  [[ "$CERT_COPIED" -eq 1 ]] && rm -f -- "${ROOT}/certs/fullchain.pem" "${ROOT}/certs/privkey.pem"
  [[ "$CERT_DIR_CREATED" -eq 1 ]] && rmdir -- "${ROOT}/certs" 2>/dev/null || true
  rm -rf -- "${ROOT}/backups" "${ROOT}/tmp"
  [[ -n "$TMPROOT" && -d "$TMPROOT" ]] && rm -rf -- "$TMPROOT"
  exit "$rc"
}
trap cleanup_suite EXIT INT TERM

# 预置 --skip-cert 所需的测试证书（运行时用 openssl 生成；仓库不保存任何私钥；结束后删除）
[[ -n "$REAL_OPENSSL" ]] || die "需要 openssl 生成测试证书（本机未找到 openssl）"
CERT_GEN="$TMPROOT/certs"
mkdir -p -- "$CERT_GEN"
"$REAL_OPENSSL" req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
  -keyout "$CERT_GEN/ca.key" -out "$CERT_GEN/ca.pem" -subj "/CN=kids-mock-ca" >/dev/null 2>&1 || die "生成测试 CA 失败"
"$REAL_OPENSSL" req -newkey rsa:2048 -nodes -sha256 \
  -keyout "$CERT_GEN/server.key" -out "$CERT_GEN/server.csr" -subj "/CN=api.kids-mock.test" >/dev/null 2>&1 || die "生成测试证书请求失败"
printf 'subjectAltName=DNS:api.kids-mock.test,DNS:mqtt.kids-mock.test\n' > "$CERT_GEN/san.cnf"
"$REAL_OPENSSL" x509 -req -in "$CERT_GEN/server.csr" -CA "$CERT_GEN/ca.pem" -CAkey "$CERT_GEN/ca.key" \
  -CAcreateserial -days 2 -sha256 -extfile "$CERT_GEN/san.cnf" -out "$CERT_GEN/server.pem" >/dev/null 2>&1 || die "签发测试证书失败"
cat -- "$CERT_GEN/server.pem" "$CERT_GEN/ca.pem" > "$CERT_GEN/fullchain.pem"
if [[ ! -d "${ROOT}/certs" ]]; then mkdir -p "${ROOT}/certs"; CERT_DIR_CREATED=1; fi
cp -- "$CERT_GEN/fullchain.pem" "${ROOT}/certs/fullchain.pem"
cp -- "$CERT_GEN/server.key" "${ROOT}/certs/privkey.pem"
chmod 644 -- "${ROOT}/certs/fullchain.pem"
chmod 600 -- "${ROOT}/certs/privkey.pem"
CERT_COPIED=1

# ------------------------------- 用例工具函数 -------------------------------
STATE=""
reset_scenario() {
  inspect_status=healthy; health_code=200; fail_tls=0; fail_compose_config=0; fail_docker_info=0
}
write_scenario() {
  cat > "$STATE/scenario.env" <<EOF
inspect_status=${inspect_status}
health_code=${health_code}
fail_tls=${fail_tls}
fail_compose_config=${fail_compose_config}
fail_docker_info=${fail_docker_info}
EOF
}
begin_case() {
  CURRENT_CASE="$1"
  CASE_ASSERT=0; CASE_BAD=0; STATE="${TMPROOT}/${CURRENT_CASE}"
  rm -rf -- "$STATE"; mkdir -p -- "$STATE" "${STATE}/tmpdir"
  : > "$STATE/calls.log"
  cp -- "$FIXTURES/mock.env" "$STATE/mock.env"
  chmod 600 -- "$STATE/mock.env"
  reset_scenario
  [[ $QUIET -eq 1 ]] || { printf '\n== 用例 %s ==\n' "$CURRENT_CASE"; }
}
end_case() {
  if [[ $CASE_BAD -eq 0 ]]; then
    CASE_PASSED=$((CASE_PASSED + 1))
    [[ $QUIET -eq 1 ]] || printf '  => PASS（断言 %d）\n' "$CASE_ASSERT"
  else
    CASE_FAILED=$((CASE_FAILED + 1))
    printf '  => FAIL（断言 %d PASS / %d FAIL）\n' "$((CASE_ASSERT - CASE_BAD))" "$CASE_BAD"
  fi
}
run_deploy() { # args... -> 设置 RC / OUT_FILE
  OUT_FILE="$STATE/output.txt"
  local -a _cmd=(bash "$DEPLOY" "$@")
  if command -v timeout >/dev/null 2>&1; then
    PATH="${BIN}:${PATH}" TMPDIR="$STATE/tmpdir" MOCK_STATE_DIR="$STATE" MOCK_REAL_OPENSSL="$REAL_OPENSSL" \
    CA_FILE="$CERT_GEN/ca.pem" WAIT_TIMEOUT="${CASE_WAIT_TIMEOUT:-300}" \
      timeout "${DEPLOY_TIMEOUT:-120}" "${_cmd[@]}" > "$OUT_FILE" 2>&1
  else
    PATH="${BIN}:${PATH}" TMPDIR="$STATE/tmpdir" MOCK_STATE_DIR="$STATE" MOCK_REAL_OPENSSL="$REAL_OPENSSL" \
    CA_FILE="$CERT_GEN/ca.pem" WAIT_TIMEOUT="${CASE_WAIT_TIMEOUT:-300}" \
      "${_cmd[@]}" > "$OUT_FILE" 2>&1
  fi
  RC=$?
  sleep 0.3   # 等待进程替换 scrub_stream|tee 刷完最后几行，避免断言读文件竞争
}

clean_repo_runtime() { rm -rf -- "${ROOT}/backups" "${ROOT}/tmp"; }
assert_no_repo_residue() {
  [[ ! -e "${ROOT}/backups" ]] && ok "无残留 backups/" || no "残留 backups/"
  [[ ! -e "${ROOT}/tmp" ]] && ok "无残留 tmp/" || no "残留 tmp/"
  local n; n="$(find "${STATE}/tmpdir" -maxdepth 1 -name 'kids-deploy.*' 2>/dev/null | wc -l)"
  [[ "$n" -eq 0 ]] && ok "无残留 deploy 临时目录（用例隔离 TMPDIR）" \
    || no "残留 deploy 临时目录（${n} 个，${STATE}/tmpdir）"
}

# 从 .env / 种子文件读取应确保不出现在日志里的凭据（输出 label|value 行）
collect_secrets() { # env_file [seed_file]
  local envf="$1" seedf="${2:-}" k v
  for k in INTERNAL_TOKEN API_TOKEN_SECRET PG_PASSWORD DB_APP_PASSWORD \
           EMQX_API_KEY EMQX_API_SECRET EMQX_NODE_COOKIE EMQX_DASHBOARD_PASSWORD CF_DNS_API_TOKEN; do
    v="$(grep -E "^${k}=" "$envf" 2>/dev/null | head -n1 | cut -d= -f2- || true)"
    [[ -n "$v" ]] && printf '%s|%s\n' "$k" "$v"
  done
  if [[ -n "$seedf" && -f "$seedf" ]]; then
    for k in DEVICE_SECRET DEVICE_SECRET_2 UNBOUND_DEVICE_SECRET PARENT_PASS; do
      v="$(grep -E "^${k}=" "$seedf" 2>/dev/null | head -n1 | cut -d= -f2- || true)"
      [[ -n "$v" ]] && printf '%s|%s\n' "$k" "$v"
    done
  fi
}

assert_log_no_leaks() { # log_file env_file [seed_file]
  local log="$1" envf="$2" seedf="${3:-}" line label val
  while IFS='|' read -r label val; do
    [[ -n "$label" && -n "$val" ]] || continue
    not_in_file "$val" "$log" "日志不含 ${label} 明文"
  done < <(collect_secrets "$envf" "$seedf")
  not_in_file "Authorization: Bearer" "$log" "日志无 Authorization argv 回显"
  not_in_file "x-internal-token:" "$log" "日志无 internal-token argv 回显"
  not_in_file "mock.jwt.token" "$log" "日志不含 mock JWT"
  if grep -qE '^\+{1,2} ' "$log" 2>/dev/null; then no "日志无 set -x 命令回显"; else ok "日志无 set -x 命令回显"; fi
}

# =============================================================================
# 用例 1：positive —— 全链路成功
# =============================================================================
case_positive() {
  begin_case positive
  write_scenario
  run_deploy --yes --skip-cert --no-build --seed --allow-preflight-fail --env-file "$STATE/mock.env"
  eq "$RC" 0 "deploy 退出码"
  contains "部署成功" "$OUT_FILE" "输出含「部署成功」"
  contains "冒烟: PASS=" "$OUT_FILE" "输出含冒烟 PASS 摘要"
  contains "种子数据完成" "$OUT_FILE" "输出含种子数据完成"
  contains "预检" "$OUT_FILE" "预检阶段已执行"
  contains "[PASS] 8883 已拒绝 TLS1.0/1.1" "$OUT_FILE" "A15 旧 TLS 拒绝冒烟 PASS"

  local seed="${ROOT}/tmp/staging-seed.env"
  file_exists "$seed" "种子文件已生成"
  mode_is "$seed" 600 "种子文件权限 600"
  local keys=(API_HOST MQTT_HOST API_BASE DEVICE_ID DEVICE_SECRET BIND_CODE
              DEVICE_ID_2 DEVICE_SECRET_2 DEVICE_2_BIND_CODE UNBOUND_DEVICE_ID
              UNBOUND_DEVICE_SECRET PARENT_USER PARENT_PASS)
  local k missing=()
  for k in "${keys[@]}"; do grep -qE "^${k}=.+" "$seed" 2>/dev/null || missing+=("$k"); done
  [[ ${#missing[@]} -eq 0 ]] && ok "种子文件含 e2e 全部 13 个变量" \
    || no "种子文件缺变量：${missing[*]}"

  local logs=("${ROOT}"/backups/staging-deploy-*.log)
  if [[ -f "${logs[0]}" ]]; then ok "生成 1 份部署日志"; else no "未生成部署日志"; fi
  mode_is "${logs[0]}" 600 "部署日志权限 600"
  assert_log_no_leaks "${logs[0]}" "$STATE/mock.env" "$seed"

  contains "docker compose up" "$STATE/calls.log" "确实执行了 docker compose up"
  grep -q "docker inspect" "$STATE/calls.log" 2>/dev/null && ok "healthy 检查调用了 docker inspect" || no "未调用 docker inspect"

  clean_repo_runtime
  assert_no_repo_residue
  end_case
}

# =============================================================================
# 用例 2：check-only-gate —— CI 门禁不可被 --allow-preflight-fail 绕过（且只读）
# =============================================================================
case_check_only_gate() {
  begin_case check-only-gate
  fail_compose_config=1; write_scenario
  run_deploy --check-only --allow-preflight-fail --env-file "$STATE/mock.env"
  eq "$RC" 2 "deploy --check-only 退出码（预检 FAIL 必须非零）"
  contains "忽略 --allow-preflight-fail" "$OUT_FILE" "组合参数时提示忽略 allow"
  contains "--check-only：预检 FAIL" "$OUT_FILE" "输出标明 check-only 预检 FAIL"
  not_contains "docker compose up" "$STATE/calls.log" "check-only 未执行 compose up"
  [[ ! -e "${ROOT}/backups" && ! -e "${ROOT}/tmp" ]] && ok "check-only 零落盘（无 backups/tmp）" \
    || no "check-only 产生了 backups/tmp"
  assert_no_repo_residue
  end_case
}

# =============================================================================
# 用例 3：preflight-fail —— 预检 FAIL 且未显式放行 → 非零且不启动 compose
# =============================================================================
case_preflight_fail() {
  begin_case preflight-fail
  fail_compose_config=1; write_scenario
  run_deploy --yes --skip-cert --no-build --seed --env-file "$STATE/mock.env"
  eq "$RC" 2 "deploy 退出码（预检 FAIL 阻断）"
  contains "预检 FAIL，禁止部署" "$OUT_FILE" "输出含预检阻断提示"
  contains "docker compose config" "$STATE/calls.log" "预检确实跑了（compose config 失败）"
  not_contains "docker compose up" "$STATE/calls.log" "未执行 compose up"
  [[ ! -e "${ROOT}/tmp/staging-seed.env" ]] && ok "未生成种子文件" || no "预检 FAIL 后仍生成了种子文件"
  clean_repo_runtime
  assert_no_repo_residue
  end_case
}

# =============================================================================
# 用例 4：healthy-timeout —— 服务始终不 healthy → exit 3
# =============================================================================
case_healthy_timeout() {
  begin_case healthy-timeout
  inspect_status=starting; write_scenario
  CASE_WAIT_TIMEOUT=2
  run_deploy --yes --skip-cert --no-build --allow-preflight-fail --env-file "$STATE/mock.env"
  unset CASE_WAIT_TIMEOUT
  eq "$RC" 3 "deploy 退出码（healthy 超时）"
  contains "服务未在" "$OUT_FILE" "输出含超时提示"
  contains "docker compose up" "$STATE/calls.log" "超时前已执行 compose up"
  clean_repo_runtime
  assert_no_repo_residue
  end_case
}

# =============================================================================
# 用例 5：smoke-fail —— 8883 证书校验失败 → exit 5
# =============================================================================
case_smoke_fail() {
  begin_case smoke-fail
  fail_tls=1; write_scenario
  run_deploy --yes --skip-cert --no-build --allow-preflight-fail --env-file "$STATE/mock.env"
  eq "$RC" 5 "deploy 退出码（冒烟失败）"
  contains "冒烟检查有" "$OUT_FILE" "输出含冒烟失败汇总"
  contains "8883 TLS" "$OUT_FILE" "冒烟失败点为 8883 TLS"
  contains "docker compose up" "$STATE/calls.log" "冒烟前已执行 compose up"
  clean_repo_runtime
  assert_no_repo_residue
  end_case
}

# =============================================================================
# 主流程
# =============================================================================
printf '== staging mock 集成测试（tests/staging-mock）==\n'
printf '仓库: %s\n' "$ROOT"
printf 'shim: %s\n' "$BIN"
printf '用例: %s\n' "${SELECTED[*]}"

for c in "${SELECTED[@]}"; do
  "case_${c//-/_}"
done

# 套件级残留（测试证书/临时根目录）
# 先移除 --skip-cert 预置的测试证书，再断言无残留（trap 只兜底异常路径）
rm -f -- "${ROOT}/certs/fullchain.pem" "${ROOT}/certs/privkey.pem"
CERT_COPIED=0
[[ ! -e "${ROOT}/certs/fullchain.pem" && ! -e "${ROOT}/certs/privkey.pem" ]] \
  && { [[ $QUIET -eq 1 ]] || printf '\n'; echo '[PASS] 套件无残留测试证书（certs/*.pem 已清理）'; PASS_N=$((PASS_N + 1)); } \
  || { echo '[FAIL] 套件残留测试证书'; FAIL_N=$((FAIL_N + 1)); FAILED_ASSERTIONS+=("suite: 残留测试证书"); }
[[ "$CERT_DIR_CREATED" -eq 1 && -d "${ROOT}/certs" ]] && rmdir -- "${ROOT}/certs" 2>/dev/null || true
[[ ! -e "${ROOT}/backups" && ! -e "${ROOT}/tmp" ]] \
  && { echo '[PASS] 套件无残留 backups/、tmp/'; PASS_N=$((PASS_N + 1)); } \
  || { echo '[FAIL] 套件残留 backups/ 或 tmp/'; FAIL_N=$((FAIL_N + 1)); FAILED_ASSERTIONS+=("suite: 残留 backups/tmp"); }
n="$(find "$TMPROOT" -maxdepth 3 -name 'kids-deploy.*' 2>/dev/null | wc -l)"
[[ "$n" -eq 0 ]] && { echo '[PASS] 套件无残留 deploy 临时目录（隔离 TMPDIR）'; PASS_N=$((PASS_N + 1)); } \
  || { echo "[FAIL] 残留 deploy 临时目录（${n}）"; FAIL_N=$((FAIL_N + 1)); FAILED_ASSERTIONS+=("suite: 残留 deploy 临时目录"); }


echo
echo '================ 汇总 ================'
printf '用例: PASS=%d FAIL=%d（共 %d）\n' "$CASE_PASSED" "$CASE_FAILED" "${#SELECTED[@]}"
printf '断言: PASS=%d FAIL=%d\n' "$PASS_N" "$FAIL_N"
if [[ $FAIL_N -gt 0 ]]; then
  echo '失败明细：'
  for line in "${FAILED_ASSERTIONS[@]}"; do printf '  - %s\n' "$line"; done
  echo '结果：FAIL'
  exit 1
fi
echo '结果：PASS（staging 预检/部署脚本 mock 全链路 + 4 个负向场景均符合预期）'
exit 0
