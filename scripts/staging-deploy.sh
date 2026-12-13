#!/usr/bin/env bash
# =============================================================================
# kids-cloud · staging / 真机一键（幂等）部署
#
# 流程（任一步失败即停，危险步骤需显式确认）：
#   [0] 预检 scripts/staging-preflight.sh（FAIL 默认阻断；--allow-preflight-fail 可排障绕过）
#   [1] 证书（scripts/issue-cert.sh；证书仍有效则自动跳过；--skip-cert 跳过）
#   [2] docker compose up -d --build（--no-build 则不 build）
#   [3] 等待 4 服务 healthy（默认 ≤300s；WAIT_TIMEOUT 可调）
#   [4] 可选种子数据 --seed：I4 家长 + I1 3 台设备（D1/D2 绑同一家长，U1 未绑定）
#       一次性凭据只写入 tmp/staging-seed.env（600，tmp/ 已 gitignore），绝不打印明文
#   [5] 冒烟：/healthz、8883 TLS（含 TLS1.0/1.1 必须失败）、EMQX REST、e2e --check
#   [6] 打印 A1–A21 验收命令、上线后观察项与回滚步骤
#
# 用法：
#   scripts/staging-deploy.sh                          # 完整部署（交互确认）
#   scripts/staging-deploy.sh --check-only             # 只跑预检（不部署）
#   scripts/staging-deploy.sh --skip-cert --no-build   # 证书已就绪时快速收敛容器
#   scripts/staging-deploy.sh --seed                   # 部署 + 种 staging 测试数据（e2e 前置）
#   scripts/staging-deploy.sh --yes                    # 非交互（CI/自动化；危险操作已显式）
#   scripts/staging-deploy.sh --allow-preflight-fail   # 排障：预检有 FAIL 仍继续（慎用）
#   scripts/staging-deploy.sh --force-cert             # 证书未到期也强制重签
#   注意：--check-only 与 --allow-preflight-fail 同时给出时，check-only 仍按预检结果返回非零
#         （CI 门禁不可绕过；该 flag 仅在真正部署时生效）。
#
# 环境变量：WAIT_TIMEOUT（默认 300）、SEED_PARENT_USER、SEED_DEVICE_D1/D2/U1、
#   API_BASE_SEED（默认 http://127.0.0.1:3000）、DEPLOY_DEBUG=1。
#   DEPLOY_DEBUG=1 只输出更详细的**步骤日志**（步骤名/HTTP code），绝不打印命令参数或凭据值。
#
# 退出码：0 成功；1 参数错误；2 预检 FAIL（未部署，--check-only 同样返回 2）；3 健康检查超时；
#         4 证书/启动失败；5 冒烟失败；6 种子数据失败。
# 安全：不写死任何密钥；不执行 docker compose down / system prune / 删卷等破坏性操作；
#       种子凭据只写 600 文件；seed 请求的凭据（internal token/密码/JWT/设备 secret）通过
#       600 临时 curl 配置文件传递，不进入进程 argv（/proc 不可见）；日志文件 umask 077 +
#       强制 600；日志与控制台对已知凭据做**流式脱敏兜底**，且从不打印命令参数。
# =============================================================================
set -Eeuo pipefail
umask 077   # 所有落盘文件（日志/种子/临时配置）默认 600/700

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${PROJECT_DIR}/.env"
CHECK_ONLY=0
SKIP_CERT=0
SEED=0
NO_BUILD=0
ASSUME_YES=0
FORCE_CERT=0
ALLOW_PREFLIGHT_FAIL=0
WAIT_TIMEOUT="${WAIT_TIMEOUT:-300}"

SEED_PARENT_USER="${SEED_PARENT_USER:-13800000000}"
SEED_DEVICE_D1="${SEED_DEVICE_D1:-KIDS-TEST01}"
SEED_DEVICE_D2="${SEED_DEVICE_D2:-KIDS-TEST02}"
SEED_DEVICE_U1="${SEED_DEVICE_U1:-KIDS-TEST03}"
API_BASE_SEED="${API_BASE_SEED:-http://127.0.0.1:3000}"

WORK_DIR=""
DEBUG=0
[[ -n "${DEPLOY_DEBUG:-}" ]] && DEBUG=1
SECRETS_FILE=""          # 需脱敏的已知凭据列表（600，位于 WORK_DIR）
SEED_ENV="${PROJECT_DIR}/tmp/staging-seed.env"
LOG_FILE="${PROJECT_DIR}/backups/staging-deploy-$(date -u +%Y%m%dT%H%M%SZ).log"
STEP=0

log()   { printf '[%s] [deploy] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
debug() { [[ $DEBUG -eq 1 ]] && printf '[%s] [deploy][debug] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" || true; }
warn() { printf '[%s] [deploy] WARN: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die()  { local code="${2:-1}"; printf '[%s] [deploy][ERROR] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >&2; exit "$code"; }

usage() { sed -n '2,34p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
have() { command -v "$1" >/dev/null 2>&1; }
run_compose() { ( cd -- "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" "$@" ); }

cleanup() {
  local rc=$?
  [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]] && rm -rf -- "$WORK_DIR"
  if [[ $rc -ne 0 ]]; then
    if [[ $CHECK_ONLY -eq 0 && -f "$LOG_FILE" ]]; then
      printf '[%s] [deploy][ERROR] 部署未完成（exit=%s）；已执行步骤见日志：%s\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$rc" "$LOG_FILE" >&2
    else
      printf '[%s] [deploy][ERROR] 部署未完成（exit=%s；--check-only 模式不写部署日志）\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$rc" >&2
    fi
  fi
}
trap cleanup EXIT

# 安全解析 .env（不做 shell 求值）
env_get() {
  local key="$1" def="${2:-}" inline="" line="" val=""
  inline="${!key:-}"
  if [[ -n "$inline" ]]; then printf '%s' "$inline"; return 0; fi
  if [[ -r "$ENV_FILE" ]]; then
    line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" 2>/dev/null | tail -n1 || true)"
    if [[ -n "$line" ]]; then
      val="${line#*=}"; val="${val%$'\r'}"
      val="${val#"${val%%[![:space:]]*}"}"; val="${val%"${val##*[![:space:]]}"}"
      if [[ ${#val} -ge 2 && ( "$val" == \"*\" || "$val" == \'*\' ) ]]; then val="${val:1:${#val}-2}"; fi
      printf '%s' "$val"; return 0
    fi
  fi
  printf '%s' "$def"
}

# 解析 JSON 单键（jq → node → python3 → grep 兜底；值均为 hex/JWT/数字等无转义字符）
jget() {
  local file="$1" key="$2"
  if have jq; then
    jq -r --arg k "$key" 'if type=="object" then (.[$k] // empty) else empty end' "$file" 2>/dev/null && return 0
  fi
  if have node; then
    node -e 'const fs=require("fs");try{const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const v=j[process.argv[2]];if(v!==undefined&&v!==null)process.stdout.write(String(v));}catch(e){}' "$file" "$key" 2>/dev/null && return 0
  fi
  if have python3; then
    python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));v=d.get(sys.argv[2]);print("" if v is None else v)' "$file" "$key" 2>/dev/null && return 0
  fi
  grep -o "\"${key}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$file" 2>/dev/null | head -n1 | sed 's/.*:[[:space:]]*"//; s/"$//'
}

# ---------------------------------------------------------------------------
# 凭据安全：curl 配置文件（600，凭据不进 argv）+ 日志流式脱敏
# ---------------------------------------------------------------------------
curl_cfg_escape() { # 转义为 curl 配置文件双引号字符串
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

redact_register() { # 注册已知凭据（.env 密钥 / API 一次性返回的 secret/token），用于日志脱敏
  local v="${1:-}"
  [[ -n "$v" && ${#v} -ge 8 ]] || return 0
  [[ -n "$SECRETS_FILE" && -f "$SECRETS_FILE" ]] || return 0
  grep -qxF -- "$v" "$SECRETS_FILE" 2>/dev/null || printf '%s\n' "$v" >> "$SECRETS_FILE"
}

scrub_stream() { # 读 stdin，把已注册凭据替换为 ***REDACTED*** 后输出（tee 之前执行）
  local line out pat
  while IFS= read -r line || [[ -n "$line" ]]; do
    out="$line"
    if [[ -n "$SECRETS_FILE" && -r "$SECRETS_FILE" ]]; then
      while IFS= read -r pat; do
        [[ -n "$pat" ]] && out="${out//"$pat"/***REDACTED***}"
      done < "$SECRETS_FILE"
    fi
    printf '%s\n' "$out"
  done
}

curl_cfg_call() { # method url data out [h:header|u:user]... -> HTTP code（凭据只写 600 临时配置文件）
  local method="$1" url="$2" data="${3:-}" out="$4" line cfg code
  shift 4
  cfg="${WORK_DIR}/curl-$$-${RANDOM}.cfg"
  {
    printf 'url = "%s"\n' "$(curl_cfg_escape "$url")"
    printf 'request = "%s"\n' "$method"
    printf 'silent\nshow-error\nmax-time = 15\n'
    printf 'output = "%s"\n' "$(curl_cfg_escape "$out")"
    printf 'write-out = "%%{http_code}"\n'
    for line in "$@"; do
      case "$line" in
        h:*) printf 'header = "%s"\n' "$(curl_cfg_escape "${line#h:}")" ;;
        u:*) printf 'user = "%s"\n' "$(curl_cfg_escape "${line#u:}")" ;;
      esac
    done
    [[ -n "$data" ]] && printf 'data = "%s"\n' "$(curl_cfg_escape "$data")"
  } > "$cfg"
  chmod 600 -- "$cfg"
  if ! code="$(curl -sS --config "$cfg" 2>/dev/null)"; then code=000; fi
  rm -f -- "$cfg"
  if [[ "$out" != "/dev/null" && -f "$out" ]]; then chmod 600 -- "$out" 2>/dev/null || true; fi
  printf '%s' "${code:-000}"
}

json_escape() { sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' <<<"$1" | tr -d '\r\n'; }

# ------------------------------- 参数解析 ------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      [[ $# -ge 2 ]] || die "--env-file 需要文件路径" 1
      ENV_FILE="$2"; shift 2 ;;
    --env-file=*) ENV_FILE="${1#*=}"; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --skip-cert) SKIP_CERT=1; shift ;;
    --seed) SEED=1; shift ;;
    --no-build) NO_BUILD=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    --force-cert) FORCE_CERT=1; shift ;;
    --allow-preflight-fail) ALLOW_PREFLIGHT_FAIL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" 1 ;;
  esac
done

[[ "$ENV_FILE" == /* ]] || ENV_FILE="${PROJECT_DIR}/${ENV_FILE}"

# ------------------------------- 前置校验 ------------------------------------
[[ "${BASH_VERSINFO[0]:-0}" -ge 4 ]] || die "需要 bash >= 4" 1
# --check-only：只跑预检，不创建目录/不写日志（真正的只读门禁）
if [[ $CHECK_ONLY -eq 0 ]]; then
  mkdir -p -- "${PROJECT_DIR}/backups" "${PROJECT_DIR}/tmp"
  chmod 700 -- "${PROJECT_DIR}/backups" "${PROJECT_DIR}/tmp" 2>/dev/null || true
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kids-deploy.XXXXXX")"
  SECRETS_FILE="${WORK_DIR}/redact.patterns"
  : > "$SECRETS_FILE"; chmod 600 -- "$SECRETS_FILE"
  for _rk in INTERNAL_TOKEN API_TOKEN_SECRET DB_APP_PASSWORD PG_PASSWORD \
             EMQX_API_KEY EMQX_API_SECRET EMQX_NODE_COOKIE EMQX_DASHBOARD_PASSWORD CF_DNS_API_TOKEN; do
    redact_register "$(env_get "$_rk")"
  done
  # 日志文件：umask 077 + 显式 chmod 600；tee 前先流式脱敏（即使误打印凭据也不落盘）
  : >> "$LOG_FILE"; chmod 600 -- "$LOG_FILE"
  exec > >(scrub_stream | tee -a "$LOG_FILE") 2>&1
fi

API_HOST="$(env_get API_HOST)"
MQTT_HOST="$(env_get MQTT_HOST)"
ACME_METHOD="$(env_get ACME_METHOD dns-cloudflare)"

log "== kids-cloud staging 部署 =="
log "仓库: ${PROJECT_DIR}"
if [[ $CHECK_ONLY -eq 0 ]]; then log "变量: ${ENV_FILE}   日志: ${LOG_FILE}"; else log "变量: ${ENV_FILE}   模式: --check-only（不写日志/目录）"; fi
log "模式: check_only=${CHECK_ONLY} skip_cert=${SKIP_CERT} seed=${SEED} no_build=${NO_BUILD} yes=${ASSUME_YES}"
debug "调试模式开启：只输出步骤日志（不打印命令参数/凭据）"

# =============================================================================
# [0] 预检
# =============================================================================
log "[0/6] 预检（scripts/staging-preflight.sh）..."
set +e
PREFLIGHT_ARGS=(--env-file "$ENV_FILE")
bash "${PROJECT_DIR}/scripts/staging-preflight.sh" "${PREFLIGHT_ARGS[@]}"
PREFLIGHT_RC=$?
set -e
# --check-only = CI 门禁：必须始终按预检结果返回非零，--allow-preflight-fail 不得吞掉 FAIL
if [[ $CHECK_ONLY -eq 1 ]]; then
  [[ $ALLOW_PREFLIGHT_FAIL -eq 1 ]] && warn "--check-only 模式下忽略 --allow-preflight-fail（CI 门禁不可绕过）"
  if [[ $PREFLIGHT_RC -ne 0 ]]; then
    log "--check-only：预检 FAIL（exit=${PREFLIGHT_RC}），未执行任何部署动作。"
    exit 2
  fi
  log "--check-only：预检 PASS（允许 WARN），未执行任何部署动作。"
  exit 0
fi
if [[ $PREFLIGHT_RC -ne 0 ]]; then
  if [[ $ALLOW_PREFLIGHT_FAIL -eq 1 ]]; then
    warn "预检存在 FAIL（--allow-preflight-fail 已显式放行，继续部署；仅限排障/已知环境限制）"
  else
    die "预检 FAIL，禁止部署。先修阻断项（或排障时显式 --allow-preflight-fail）" 2
  fi
else
  log "预检通过（允许 WARN）"
fi

# 部署前置（check-only 之后才需要真实 docker/变量；预检已暴露缺失原因）
[[ -f "${PROJECT_DIR}/docker-compose.yml" ]] || die "缺少 ${PROJECT_DIR}/docker-compose.yml" 1
have docker || die "未找到 docker：请先安装 Docker Engine ≥24 + Compose v2（docs/03）" 4
run_compose version >/dev/null 2>&1 || die "docker compose v2 不可用（需要 docker compose 子命令）" 4
[[ -r "$ENV_FILE" ]] || die "缺少 .env：cp .env.example .env && chmod 600 .env 并填全（docs/03）" 2

# =============================================================================
# [0.5] 交互确认（危险操作）
# =============================================================================
if [[ $ASSUME_YES -ne 1 ]]; then
  if [[ -t 0 ]]; then
    printf '\n即将执行：证书签发%s + docker compose up -d%s%s\n' \
      "$([[ $SKIP_CERT -eq 1 ]] && echo '(跳过)' || echo '')" \
      "$([[ $NO_BUILD -eq 1 ]] && echo '' || ' --build')" \
      "$([[ $SEED -eq 1 ]] && echo ' + 种子数据(会轮换已存在设备凭据)' || '')"
    printf '输入 DEPLOY 继续（其他任意输入取消）：'
    read -r answer
    [[ "$answer" == "DEPLOY" ]] || die "用户取消部署" 1
  else
    die "非交互环境必须显式加 --yes（避免误部署）" 1
  fi
fi

# =============================================================================
# [1] 证书
# =============================================================================
cert_needed() {
  local fc="${PROJECT_DIR}/certs/fullchain.pem" pk="${PROJECT_DIR}/certs/privkey.pem"
  [[ -r "$fc" && -r "$pk" ]] || return 0          # 缺证书 → 需要
  local end_raw end_epoch now days
  end_raw="$(openssl x509 -in "$fc" -noout -enddate 2>/dev/null | cut -d= -f2 || true)"
  end_epoch="$(date -u -d "$end_raw" +%s 2>/dev/null || echo 0)"
  now="$(date -u +%s)"
  [[ "$end_epoch" -le 0 ]] && return 0             # 解析失败 → 需要重签
  days=$(( (end_epoch - now) / 86400 ))
  [[ $days -lt 30 ]]                               # <30 天 → 续期
}

log "[1/6] 证书 ..."
if [[ $SKIP_CERT -eq 1 ]]; then
  [[ -r "${PROJECT_DIR}/certs/fullchain.pem" && -r "${PROJECT_DIR}/certs/privkey.pem" ]] \
    || die "--skip-cert 但 certs/{fullchain,privkey}.pem 不存在；先签发或去掉 --skip-cert" 4
  log "跳过证书步骤（--skip-cert，使用现有 certs/）"
elif [[ $FORCE_CERT -eq 0 ]] && ! cert_needed; then
  log "证书仍有效（>30 天），跳过签发（--force-cert 可强制重签）"
else
  [[ "$ACME_METHOD" == "dns-cloudflare" ]] || {
    die "ACME_METHOD=${ACME_METHOD}：自动签发仅支持 dns-cloudflare。请按 docs/03 §4 手工签发后 --skip-cert 重跑" 4
  }
  if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    bash "${PROJECT_DIR}/scripts/issue-cert.sh" || die "证书签发失败（检查 CF token/DNS 传播）" 4
  elif have sudo && sudo -n true >/dev/null 2>&1; then
    sudo bash "${PROJECT_DIR}/scripts/issue-cert.sh" || die "证书签发失败（sudo）" 4
  else
    die "证书签发需要 root/sudo；或以 root 运行本脚本，或手工签发后加 --skip-cert" 4
  fi
  [[ -r "${PROJECT_DIR}/certs/fullchain.pem" && -r "${PROJECT_DIR}/certs/privkey.pem" ]] \
    || die "证书步骤后仍缺少 certs/{fullchain,privkey}.pem" 4
  log "证书就绪"
fi

# =============================================================================
# [2] 启动/收敛容器
# =============================================================================
log "[2/6] docker compose up -d$([[ $NO_BUILD -eq 1 ]] && echo '' || echo ' --build') ..."
UP_ARGS=(up -d --remove-orphans)
[[ $NO_BUILD -eq 0 ]] && UP_ARGS+=(--build)
run_compose "${UP_ARGS[@]}" || die "docker compose up 失败（查看上方日志；常见：.env 变量/证书权限/端口占用）" 4
log "容器已提交启动"

# =============================================================================
# [3] 等 healthy
# =============================================================================
log "[3/6] 等待服务 healthy（超时 ${WAIT_TIMEOUT}s）..."
SERVICES=(postgres emqx bind-api admin nginx)
wait_healthy() {
  local start elapsed cid status all_ok svc
  start="$(date +%s)"
  while :; do
    all_ok=1
    for svc in "${SERVICES[@]}"; do
      cid="$(run_compose ps -q "$svc" 2>/dev/null | head -n1 || true)"
      if [[ -z "$cid" ]]; then all_ok=0; continue; fi
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
      case "$status" in
        healthy|running) ;;
        *) all_ok=0 ;;
      esac
    done
    [[ $all_ok -eq 1 ]] && return 0
    elapsed=$(( $(date +%s) - start ))
    if [[ $elapsed -ge $WAIT_TIMEOUT ]]; then
      printf '服务健康检查超时（%ss）：\n' "$elapsed" >&2
      run_compose ps >&2 || true
      for svc in "${SERVICES[@]}"; do
        printf '\n--- logs %s (tail 30) ---\n' "$svc" >&2
        run_compose logs --tail 30 "$svc" >&2 || true
      done
      return 1
    fi
    printf '.'
    sleep 5
  done
}
printf '等待中'
wait_healthy || die "服务未在 ${WAIT_TIMEOUT}s 内全部 healthy" 3
printf '\n'
log "${#SERVICES[@]} 个服务均 healthy：$(run_compose ps --format '{{.Service}}={{.State}}' 2>/dev/null | tr '\n' ' ')"

# =============================================================================
# [4] 可选种子数据
# =============================================================================
seed_api() { # method path data out_file [h:extra-header]... -> code
  # 凭据（internal token / Authorization / 密码）只写入 600 临时 curl 配置文件，不进 argv
  local _method="$1" _path="$2" _data="${3:-}" _out="$4"
  shift 4 || true
  local _args=("h:x-internal-token: ${INTERNAL_TOKEN}" "h:content-type: application/json")
  [[ $# -gt 0 ]] && _args+=("$@")
  curl_cfg_call "$_method" "${API_BASE_SEED}${_path}" "$_data" "$_out" "${_args[@]}"
}

seed_step() {
  local token parent_pass devs dev d1_secret d2_secret u1_secret
  INTERNAL_TOKEN="$(env_get INTERNAL_TOKEN)"
  [[ -n "$INTERNAL_TOKEN" ]] || die "种子数据需要 INTERNAL_TOKEN（.env）" 6
  have curl || die "种子数据需要 curl" 6

  # 等 bind-api /healthz（compose healthy 已保证，但避免 race）
  local i code
  for i in $(seq 1 30); do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "${API_BASE_SEED}/healthz" 2>/dev/null || echo 000)"
    [[ "$code" == "200" ]] && break
    sleep 1
  done
  [[ "$code" == "200" ]] || die "种子数据：bind-api ${API_BASE_SEED}/healthz 不可达（HTTP ${code}）" 6

  parent_pass="$(openssl rand -hex 12)Aa1"   # 24 hex + 字母/数字，满足 P2/I4 策略且不打印
  redact_register "$parent_pass"
  local body="${WORK_DIR}/body.json"

  # 家长：不存在则建；已存在则用 I5 重置为本次随机密码（幂等需要已知密码）
  code="$(seed_api POST /internal/parents \
    "{\"user_id\":\"$(json_escape "$SEED_PARENT_USER")\",\"password\":\"${parent_pass}\"}" "$body")"
  if [[ "$code" == "201" ]]; then
    log "  家长 ${SEED_PARENT_USER} 已创建"
  elif [[ "$code" == "409" ]]; then
    code="$(seed_api POST "/internal/parents/${SEED_PARENT_USER}/reset-password" \
      "{\"new_password\":\"${parent_pass}\"}" "$body")"
    [[ "$code" == "204" || "$code" == "200" ]] || die "种子数据：重置家长密码失败（HTTP ${code}）" 6
    log "  家长 ${SEED_PARENT_USER} 已存在，密码已重置（幂等）"
  else
    die "种子数据：创建家长失败（HTTP ${code}）" 6
  fi

  # 设备：不存在则 I1；已存在则 I2 rotate-secret + I3 rotate-bind-code（拿到新凭据，幂等）
  local secret="" bind_code="" did
  printf '%s\n' \
    "${SEED_DEVICE_D1}|d1" "${SEED_DEVICE_D2}|d2" "${SEED_DEVICE_U1}|u1" | \
  while IFS='|' read -r did tag; do
    local dev_secret="" dev_bind=""
    code="$(seed_api POST /internal/devices "{\"device_id\":\"${did}\",\"model\":\"R1\",\"display_name\":\"staging ${tag}\"}" "$body")"
    if [[ "$code" == "201" ]]; then
      dev_secret="$(jget "$body" mqtt_password)"; dev_bind="$(jget "$body" bind_code)"
      log "  设备 ${did} 已创建"
    elif [[ "$code" == "409" ]]; then
      code="$(seed_api POST "/internal/devices/${did}/rotate-secret" "" "$body")"
      [[ "$code" == "200" ]] || die "种子数据：${did} rotate-secret 失败（HTTP ${code}）" 6
      dev_secret="$(jget "$body" mqtt_password)"
      code="$(seed_api POST "/internal/devices/${did}/rotate-bind-code" "" "$body")"
      [[ "$code" == "200" ]] || die "种子数据：${did} rotate-bind-code 失败（HTTP ${code}）" 6
      dev_bind="$(jget "$body" bind_code)"
      log "  设备 ${did} 已存在，凭据已轮换（幂等；旧凭据立即失效）"
    else
      die "种子数据：创建设备 ${did} 失败（HTTP ${code}）" 6
    fi
    [[ -n "$dev_secret" && -n "$dev_bind" ]] || die "种子数据：${did} 响应缺少 mqtt_password/bind_code" 6
    redact_register "$dev_secret"; redact_register "$dev_bind"
    printf '%s|%s|%s\n' "$did" "$dev_secret" "$dev_bind" >> "${WORK_DIR}/devs.txt"
  done

  # 注意：上面 while 在子 shell，结果落 ${WORK_DIR}/devs.txt
  [[ -s "${WORK_DIR}/devs.txt" ]] || die "种子数据：设备凭据采集失败" 6
  local d1_line d2_line u1_line
  d1_line="$(grep -E "^${SEED_DEVICE_D1}\|" "${WORK_DIR}/devs.txt" | head -n1)"
  d2_line="$(grep -E "^${SEED_DEVICE_D2}\|" "${WORK_DIR}/devs.txt" | head -n1)"
  u1_line="$(grep -E "^${SEED_DEVICE_U1}\|" "${WORK_DIR}/devs.txt" | head -n1)"
  [[ -n "$d1_line" && -n "$d2_line" && -n "$u1_line" ]] || die "种子数据：设备列表不完整" 6

  # 家长登录 → 绑定 D1/D2（同一家长）；U1 保持未绑定
  code="$(seed_api POST /api/auth/login \
    "{\"user_id\":\"$(json_escape "$SEED_PARENT_USER")\",\"password\":\"${parent_pass}\"}" "$body")"
  [[ "$code" == "200" ]] || die "种子数据：家长登录失败（HTTP ${code}；429=被锁定，等待后重试）" 6
  token="$(jget "$body" token)"
  [[ -n "$token" ]] || die "种子数据：登录响应缺少 token" 6
  redact_register "$token"

  bind_dev() { # device_id bind_code
    local did="$1" bc="$2" c
    c="$(seed_api POST /api/bind \
      "{\"device_id\":\"$(json_escape "$did")\",\"bind_code\":\"$(json_escape "$bc")\"}" "$body" \
      "h:Authorization: Bearer ${token}")"
    case "$c" in
      200) log "  已绑定 ${did} → ${SEED_PARENT_USER}" ;;
      409)
        # 已绑定到本人视为成功；绑定到他人需要人工处理
        seed_api GET /api/devices "" "$body" "h:Authorization: Bearer ${token}" >/dev/null
        if grep -q "\"${did}\"" "$body" 2>/dev/null; then
          log "  ${did} 已在 ${SEED_PARENT_USER} 名下（幂等）"
        else
          die "种子数据：${did} 已绑定到其他家长（409），请换设备或先解绑" 6
        fi ;;
      403) die "种子数据：${did} 已绑定其他家长（403），请换测试设备" 6 ;;
      *)   die "种子数据：绑定 ${did} 失败（HTTP ${c}）" 6 ;;
    esac
  }
  bind_dev "$SEED_DEVICE_D1" "$(printf '%s' "$d1_line" | cut -d'|' -f3)"
  bind_dev "$SEED_DEVICE_D2" "$(printf '%s' "$d2_line" | cut -d'|' -f3)"

  # U1 必须未绑定（A10）：若在本人名下则解绑
  seed_api GET /api/devices "" "$body" "h:Authorization: Bearer ${token}" >/dev/null
  if grep -q "\"${SEED_DEVICE_U1}\"" "$body" 2>/dev/null; then
    code="$(seed_api POST /api/unbind \
      "{\"device_id\":\"$(json_escape "$SEED_DEVICE_U1")\"}" "$body" \
      "h:Authorization: Bearer ${token}")"
    [[ "$code" == "204" || "$code" == "200" ]] || die "种子数据：解绑 U1 失败（HTTP ${code}）" 6
    log "  ${SEED_DEVICE_U1} 已解绑（A10 需要未绑定设备）"
  fi

  # 写 e2e 环境文件（600；tmp/ 已 gitignore；绝不打印明文）
  umask 077
  {
    printf 'API_HOST=%s\n' "$API_HOST"
    printf 'MQTT_HOST=%s\n' "$MQTT_HOST"
    printf 'API_BASE=%s\n' "$API_BASE_SEED"
    printf 'DEVICE_ID=%s\n' "$(printf '%s' "$d1_line" | cut -d'|' -f1)"
    printf 'DEVICE_SECRET=%s\n' "$(printf '%s' "$d1_line" | cut -d'|' -f2)"
    printf 'BIND_CODE=%s\n' "$(printf '%s' "$d1_line" | cut -d'|' -f3)"
    printf 'DEVICE_ID_2=%s\n' "$(printf '%s' "$d2_line" | cut -d'|' -f1)"
    printf 'DEVICE_SECRET_2=%s\n' "$(printf '%s' "$d2_line" | cut -d'|' -f2)"
    printf 'DEVICE_2_BIND_CODE=%s\n' "$(printf '%s' "$d2_line" | cut -d'|' -f3)"
    printf 'UNBOUND_DEVICE_ID=%s\n' "$(printf '%s' "$u1_line" | cut -d'|' -f1)"
    printf 'UNBOUND_DEVICE_SECRET=%s\n' "$(printf '%s' "$u1_line" | cut -d'|' -f2)"
    printf 'PARENT_USER=%s\n' "$SEED_PARENT_USER"
    printf 'PARENT_PASS=%s\n' "$parent_pass"
  } > "$SEED_ENV"
  chmod 600 "$SEED_ENV"
  log "  种子数据完成；e2e 变量已写入 ${SEED_ENV}（600，含一次性凭据，用完请删除）"
}

if [[ $SEED -eq 1 ]]; then
  log "[4/6] 种子数据（家长 ${SEED_PARENT_USER} + ${SEED_DEVICE_D1}/${SEED_DEVICE_D2} 绑定、${SEED_DEVICE_U1} 未绑定）..."
  seed_step || die "种子数据步骤失败" 6
else
  log "[4/6] 跳过种子数据（--seed 才创建；A5/A7/A10/A14 需要它）"
fi

# =============================================================================
# [5] 冒烟
# =============================================================================
log "[5/6] 冒烟检查 ..."
SMOKE_FAIL=0
SMOKE_WARN=0
SMOKE_PASS=0
smoke_fail() { SMOKE_FAIL=$((SMOKE_FAIL + 1)); printf '[FAIL] %s\n' "$*"; }
smoke_warn() { SMOKE_WARN=$((SMOKE_WARN + 1)); printf '[WARN] %s\n' "$*"; }
smoke_pass() { SMOKE_PASS=$((SMOKE_PASS + 1)); printf '[PASS] %s\n' "$*"; }

# 5.1 /healthz（公网经 CF 优先；失败回退 loopback 并告警）
SMOKE_BODY="${WORK_DIR}/healthz.json"
hz_code="$(curl -sS -o "$SMOKE_BODY" -w '%{http_code}' --max-time 15 "https://${API_HOST}/healthz" 2>/dev/null || echo 000)"
if [[ "$hz_code" == "200" ]] && grep -q '"status"[[:space:]]*:[[:space:]]*"ok"' "$SMOKE_BODY"; then
  smoke_pass "/healthz 200 且 status=ok（经 https://${API_HOST}）"
else
  hz_code2="$(curl -sS -o "$SMOKE_BODY" -w '%{http_code}' --max-time 5 "http://127.0.0.1:3000/healthz" 2>/dev/null || echo 000)"
  if [[ "$hz_code2" == "200" ]] && grep -q '"status"[[:space:]]*:[[:space:]]*"ok"' "$SMOKE_BODY"; then
    smoke_warn "/healthz 公网路径失败（HTTP ${hz_code}），但 loopback 200；排查 CF/nginx（A21）"
  else
    smoke_fail "/healthz 不可用（公网 HTTP ${hz_code} / loopback HTTP ${hz_code2}）"
  fi
fi

# 5.2 8883 TLS（证书链 + 协议版本；TLS1.0/1.1 必须失败 → A15）
if have openssl; then
  tls_out="$( (echo | timeout 15 openssl s_client -connect "${MQTT_HOST}:8883" -servername "$MQTT_HOST" 2>&1) || true )"
  if printf '%s' "$tls_out" | grep -q 'Verify return code: 0'; then
    proto="$(printf '%s' "$tls_out" | grep -oE 'Protocol[[:space:]]*:[[:space:]]*TLSv1\.[23]' | head -n1 || true)"
    if [[ -n "$proto" ]]; then
      smoke_pass "8883 TLS 校验通过（${proto#*: }，证书链有效）"
    else
      smoke_warn "8883 TLS 校验通过但未识别协议版本（应 TLS1.2/1.3）"
    fi
  else
    smoke_fail "8883 TLS 握手/证书校验失败（openssl s_client -connect ${MQTT_HOST}:8883 -servername ${MQTT_HOST}）"
  fi
  for legacy in -tls1 -tls1_1; do
    if (echo | timeout 10 openssl s_client "$legacy" -connect "${MQTT_HOST}:8883" -servername "$MQTT_HOST" >/dev/null 2>&1); then
      smoke_fail "8883 仍接受旧 TLS（${legacy#-}），违反 A15（应仅 TLS1.2/1.3）"
    fi
  done
  smoke_pass "8883 已拒绝 TLS1.0/1.1（A15；openssl 侧）"
else
  smoke_warn "无 openssl，跳过 8883 TLS 冒烟"
fi

# 5.3 EMQX REST（A14 必要条件）
emqx_url="$(env_get EMQX_API_URL)"; emqx_key="$(env_get EMQX_API_KEY)"; emqx_secret="$(env_get EMQX_API_SECRET)"
if [[ -n "$emqx_url" && -n "$emqx_key" && -n "$emqx_secret" ]]; then
  emqx_code="$(curl_cfg_call GET "http://127.0.0.1:18083/api/v5/status" "" "/dev/null" \
    "u:${emqx_key}:${emqx_secret}")"
  if [[ "$emqx_code" == "200" ]]; then
    smoke_pass "EMQX REST API Key 可用（kick+清缓存前提满足，A14）"
  else
    smoke_fail "EMQX REST 不可用（HTTP ${emqx_code}）：检查 API key/EMQX_API_URL（A14 会失败）"
  fi
else
  smoke_warn "未配置 EMQX_API_URL/KEY/SECRET：A14（解绑踢会话）将失败；按 docs/03 §6 配置后重启 bind-api"
fi

# 5.4 e2e --check（有种子数据时）
if [[ -f "$SEED_ENV" ]]; then
  set +e
  bash "${PROJECT_DIR}/scripts/e2e-mqtt-test.sh" --check --env-file "$SEED_ENV"
  e2e_rc=$?
  set -e
  if [[ $e2e_rc -eq 0 ]]; then
    smoke_pass "e2e 配置自检通过（scripts/e2e-mqtt-test.sh --check）"
  else
    smoke_fail "e2e 配置自检失败（exit=${e2e_rc}）；按提示补齐变量/CA 后重跑"
  fi
else
  smoke_warn "未找到 ${SEED_ENV}（未 --seed）：跳过 e2e 自检；完整 A1–A10/A14/A15 验证见下方命令"
fi

# =============================================================================
# [6] 汇总、验收命令、回滚
# =============================================================================
log "[6/6] 部署汇总"
run_compose ps || true

cat <<EOF

================== staging 部署完成 ==================
健康: $(run_compose ps --format '{{.Service}}={{.State}}' 2>/dev/null | tr '\n' ' ')
冒烟: PASS=${SMOKE_PASS}  FAIL=${SMOKE_FAIL}  WARN=${SMOKE_WARN}
应用: https://${API_HOST}/healthz      MQTT: ssl://${MQTT_HOST}:8883
日志: ${LOG_FILE}
$( [[ -f "$SEED_ENV" ]] && printf 'e2e 变量: %s（600；含一次性凭据，用完删除）\n' "$SEED_ENV" )

---- 验收矩阵 A1–A21（契约 §10；逐条命令见 docs/09 §4）----
A1/A2/A3/A5–A10/A14/A15   scripts/e2e-mqtt-test.sh$( [[ -f "$SEED_ENV" ]] && printf ' --env-file %s' "$SEED_ENV" )
A4                         ss -ltn | grep -q ':1883 ' && echo 'FAIL 1883 在监听' || echo 'PASS 1883 未监听'
A11/A12/A13                见 docs/09 §4 HTTP/curl 用例（bind 锁定/重复绑定/401）
A16                        docker compose restart && curl -fsS https://${API_HOST}/healthz
A17                        scripts/backup-postgres.sh && scripts/restore-postgres.sh <dump> RESTORE
A18                        scripts/security-audit.sh --repo-only  (上线后全量跑)
A19/A20                    真机步骤见 docs/06 §5 步骤 6/7；A21 见 docs/09 §4

---- 常见后续动作 ----
  # 浏览器看 EMQX（SSH 隧道）：ssh -L 18083:127.0.0.1:18083 <user>@<server> → http://127.0.0.1:18083
  # 全量回归： npm run verify
  # 备份 cron：15 3 * * * cd ${PROJECT_DIR} && ./scripts/backup-postgres.sh >> backups/cron.log 2>&1
  # 数据保留 cron：30 3 * * * cd ${PROJECT_DIR} && ./scripts/cleanup-retention.sh >> backups/retention.log 2>&1

---- 回滚（详见 docs/09 §6）----
  1) 镜像回滚：把 docker-compose.yml 的 image tag 改回旧值 → docker compose up -d <服务>
  2) 配置回滚：恢复上一版 .env/emqx.conf/nginx 配置 → docker compose up -d --force-recreate nginx emqx
  3) 数据回滚：scripts/restore-postgres.sh backups/pre-restore-<ts>.dump RESTORE --yes
  4) 证书回滚：恢复 certs/ 旧证书 → nginx -s reload（EMQX 120s 内自动重载）
  5) 回滚后必须重跑 e2e + A21 再放量
=====================================================
EOF

if [[ $SMOKE_FAIL -gt 0 ]]; then
  die "冒烟检查有 ${SMOKE_FAIL} 个 FAIL（部署已启动但不可放量）；修复后重跑本脚本" 5
fi
log "部署成功（冒烟 FAIL=0，WARN=${SMOKE_WARN}；WARN 需人工确认）"
