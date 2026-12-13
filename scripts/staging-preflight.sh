#!/usr/bin/env bash
# =============================================================================
# kids-cloud · staging / 真机上线预检（只读，不修改系统）
#
# 目的：在真机部署前一次性暴露"环境/配置/证书/网络/CF/端口/资源"问题，避免
#       docker compose up 之后才发现（staging 上线门禁）。本脚本**只读**：
#       仅执行读文件、读 /proc、只读命令与少量只读网络探测（DNS/HTTP HEAD/TLS 握手/
#       TCP connect），不写仓库、不改系统、不启停服务、不发送任何凭据；
#       也**不使用 /tmp 临时文件**（证书公钥比对改为内存字符串比较，全程零落盘）。
#
# 检查分组（共 ~35 项，见运行时编号）：
#   SYS-*      权限 / OS / 内核架构 / 时间同步 / 磁盘 / 内存与 swap
#   DOCKER-*    docker 与 compose v2 / daemon / compose 配置校验
#   COMPOSE-*   镜像 tag 与契约一致 / 发布端口与网络 / 加固项（静态读文件）
#   FILE-*      仓库关键文件齐全
#   ENV-*       .env 存在/权限/未入库/必填变量/密钥强度/域名拆分/EMQX REST 三件套/TZ/CIDR
#   NET-*       DNS 解析 / api 走 CF（cf-ray）/ mqtt 灰云直连 / 端口监听面 / 防火墙可见性
#   CERT-*      证书存在/有效期/SAN/私钥匹配/链与 uid1000 可读
#   OPS-*       运行态/数据卷/备份 cron/监控/合规提醒（不可自动检查的给出手工项）
#
# 用法：
#   scripts/staging-preflight.sh                       # 完整预检（人类可读）
#   scripts/staging-preflight.sh --env-file .env       # 指定变量文件（默认仓库根 .env）
#   scripts/staging-preflight.sh --check-only          # 跳过网络探测（CI/离线）
#   scripts/staging-preflight.sh --json                # 只输出 JSON（机读，供 deploy/CI）
#   scripts/staging-preflight.sh --api-host api.x.com --mqtt-host mqtt.x.com
#   scripts/staging-preflight.sh --origin-ip 1.2.3.4   # 源站公网 IP，用于校验 mqtt 灰云直连
#
# 退出码：0 = 无 FAIL（允许 WARN/SKIP）；1 = 存在 FAIL（阻断上线）；2 = 参数错误。
# 说明：本机（开发机）无 docker 时 DOCKER-* 会 FAIL 并给出安装依赖说明，属预期；
#       其余项会尽量降级为 SKIP 而不是崩溃。
#
# 可调阈值（环境变量）：DISK_WARN_GB=15 DISK_FAIL_GB=5
#                       MEM_WARN_MB=1900 MEM_FAIL_MB=1500
#                       CERT_WARN_DAYS=30 CERT_FAIL_DAYS=7
#                       NET_TIMEOUT=10 CURL_TIMEOUT=12
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${PROJECT_DIR}/.env"
JSON=0
CHECK_ONLY=0
API_HOST_OVERRIDE=""
MQTT_HOST_OVERRIDE=""
ORIGIN_IP="${ORIGIN_IP:-}"

DISK_WARN_GB="${DISK_WARN_GB:-15}"
DISK_FAIL_GB="${DISK_FAIL_GB:-5}"
MEM_WARN_MB="${MEM_WARN_MB:-1900}"
MEM_FAIL_MB="${MEM_FAIL_MB:-1500}"
CERT_WARN_DAYS="${CERT_WARN_DAYS:-30}"
CERT_FAIL_DAYS="${CERT_FAIL_DAYS:-7}"
NET_TIMEOUT="${NET_TIMEOUT:-10}"
CURL_TIMEOUT="${CURL_TIMEOUT:-12}"

TOTAL=0; N_PASS=0; N_WARN=0; N_FAIL=0; N_SKIP=0
RESULTS=()

# ------------------------------- 基础工具函数 --------------------------------
usage() {
  sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

log()  { [[ $JSON -eq 1 ]] || printf '%s\n' "$*"; }
human_header() { [[ $JSON -eq 1 ]] && return 0; printf '\n== %s ==\n' "$*"; }

have() { command -v "$1" >/dev/null 2>&1; }
now_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }
trim() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

add() { # status id detail [remedy]
  local st="$1" id="$2" det="$3" rem="${4:-}"
  TOTAL=$((TOTAL + 1))
  case "$st" in
    PASS) N_PASS=$((N_PASS + 1)) ;;
    WARN) N_WARN=$((N_WARN + 1)) ;;
    FAIL) N_FAIL=$((N_FAIL + 1)) ;;
    SKIP) N_SKIP=$((N_SKIP + 1)) ;;
  esac
  RESULTS+=("$st"$'\t'"$id"$'\t'"$det"$'\t'"$rem")
  if [[ $JSON -eq 0 ]]; then
    printf '[%-4s] %-9s %s\n' "$st" "$id" "$det"
    if [[ -n "$rem" && "$st" != "PASS" ]]; then
      printf '         ↳ %s\n' "$rem"
    fi
  fi
}
pass() { add PASS "$@"; }
warn() { add WARN "$@"; }
fail() { add FAIL "$@"; }
skip() { add SKIP "$@"; }

# env_get KEY [default] —— 优先进程环境变量，其次 .env（安全解析：不做 shell 求值）
env_get() {
  local key="$1" def="${2:-}" inline="" line="" val=""
  inline="${!key:-}"
  if [[ -n "$inline" ]]; then
    printf '%s' "$inline"
    return 0
  fi
  if [[ -r "$ENV_FILE" ]]; then
    line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" 2>/dev/null | tail -n1 || true)"
    if [[ -n "$line" ]]; then
      val="${line#*=}"
      val="${val%$'\r'}"
      val="$(trim "$val")"
      if [[ ${#val} -ge 2 && ( "$val" == \"*\" || "$val" == \'*\' ) ]]; then
        val="${val:1:${#val}-2}"
      fi
      printf '%s' "$val"
      return 0
    fi
  fi
  printf '%s' "$def"
}

# 占位符/示例值检测
is_placeholder() {
  local v="$1"
  [[ -z "$v" ]] && return 0
  case "$v" in
    *example.com*|*changeme*|*CHANGEME*|*TODO*|*todo*|*your-*|*YOUR_*|*openssl*|*\<*|*xxx*|*XXXX*) return 0 ;;
    .env|dotenv) return 0 ;;
  esac
  return 1
}

# ------------------------------- 参数解析 ------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      [[ $# -ge 2 ]] || { echo "参数错误：--env-file 需要文件路径" >&2; exit 2; }
      ENV_FILE="$2"; shift 2 ;;
    --env-file=*)
      ENV_FILE="${1#*=}"; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --json) JSON=1; shift ;;
    --api-host)
      [[ $# -ge 2 ]] || { echo "参数错误：--api-host 需要域名" >&2; exit 2; }
      API_HOST_OVERRIDE="$2"; shift 2 ;;
    --mqtt-host)
      [[ $# -ge 2 ]] || { echo "参数错误：--mqtt-host 需要域名" >&2; exit 2; }
      MQTT_HOST_OVERRIDE="$2"; shift 2 ;;
    --origin-ip)
      [[ $# -ge 2 ]] || { echo "参数错误：--origin-ip 需要 IP" >&2; exit 2; }
      ORIGIN_IP="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
  esac
done

[[ "$ENV_FILE" == /* ]] || ENV_FILE="${PROJECT_DIR}/${ENV_FILE}"

API_HOST="${API_HOST_OVERRIDE:-$(env_get API_HOST)}"
MQTT_HOST="${MQTT_HOST_OVERRIDE:-$(env_get MQTT_HOST)}"

log "== kids-cloud staging 预检 ==" 
log "主机: $(hostname 2>/dev/null || echo unknown)  用户: $(id -un 2>/dev/null || echo unknown)  时间: $(now_utc)"
log "仓库: ${PROJECT_DIR}"
log "变量文件: ${ENV_FILE}$([[ $CHECK_ONLY -eq 1 ]] && echo '（--check-only：跳过网络探测）')"

# =============================================================================
# 1) SYS：权限 / OS / 时间 / 磁盘 / 内存与 swap
# =============================================================================
human_header "1. 系统与权限"
if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  pass "SYS-01" "以 root 运行（证书/防火墙/Docker 管理均可用）"
elif have sudo && sudo -n true >/dev/null 2>&1; then
  warn "SYS-01" "非 root，但免密 sudo 可用（证书签发/防火墙检查需要 sudo）" \
    "部署前确认 sudo 可执行 scripts/issue-cert.sh；或直接以 root 运行 staging-deploy.sh"
elif id -nG 2>/dev/null | grep -qw docker; then
  warn "SYS-01" "非 root + docker 组（compose 可用），但证书签发需要 root/sudo" \
    "证书步骤用 sudo 单独执行，或以 root 运行 staging-deploy.sh"
else
  fail "SYS-01" "非 root 且无 sudo/docker 组，无法执行部署与证书步骤" \
    "以 root（或 sudo -i）运行；或把运维用户加入 docker 组并确保 sudo 可用"
fi

os_id=""; os_ver=""
if [[ -r /etc/os-release ]]; then
  os_id="$(grep -E '^ID=' /etc/os-release | head -n1 | cut -d= -f2- | tr -d '"')"
  os_ver="$(grep -E '^VERSION_ID=' /etc/os-release | head -n1 | cut -d= -f2- | tr -d '"')"
fi
arch="$(uname -m 2>/dev/null || echo unknown)"
kernel="$(uname -r 2>/dev/null || echo unknown)"
case "$arch" in
  x86_64|aarch64|armv7l) arch_ok=1 ;;
  *) arch_ok=0 ;;
esac
case "$os_id" in
  ubuntu|debian|centos|rhel|rocky|almalinux|fedora|alpine|opensuse*|sles) os_ok=1 ;;
  *) os_ok=0 ;;
esac
if [[ -n "$os_id" && $os_ok -eq 1 && $arch_ok -eq 1 ]]; then
  pass "SYS-02" "OS=${os_id}${os_ver:+ $os_ver}  内核=${kernel}  架构=${arch}"
else
  warn "SYS-02" "OS/架构未在已验证列表（OS=${os_id:-unknown} 内核=${kernel} 架构=${arch}）" \
    "推荐 Ubuntu 22.04/24.04 或 Debian 12（x86_64/aarch64）；其余发行版需自行验证 Docker 兼容性"
fi

# 时间同步：优先 HTTP Date 漂移（最能反映真实偏差），其次 timedatectl/chrony
ntp_state=""
if have timedatectl; then
  ntp_state="$(timedatectl show -p NTPSynchronized --value 2>/dev/null || true)"
fi
drift=""
if [[ $CHECK_ONLY -eq 0 ]] && [[ -n "$API_HOST" ]] && have curl; then
  http_date="$(curl -sS -I --max-time "$CURL_TIMEOUT" "https://${API_HOST}/healthz" 2>/dev/null \
    | tr -d '\r' | grep -i '^date:' | head -n1 | cut -d' ' -f2- || true)"
  if [[ -n "$http_date" ]]; then
    remote_epoch="$(date -u -d "$http_date" +%s 2>/dev/null || true)"
    local_epoch="$(date -u +%s)"
    if [[ -n "$remote_epoch" ]]; then
      drift=$((local_epoch - remote_epoch))
      [[ $drift -lt 0 ]] && drift=$((-drift))
    fi
  fi
fi
if [[ -n "$drift" ]]; then
  if [[ $drift -le 30 ]]; then
    pass "SYS-03" "系统时钟与 HTTP Date 偏差 ${drift}s（≤30s，TLS/JWT/指令 ts 安全）"
  elif [[ $drift -le 120 ]]; then
    warn "SYS-03" "系统时钟偏差 ${drift}s（30–120s，接近契约 §3.2 的 120s 上限）" \
      "启用 chrony/ntpd 校时：sudo apt-get install -y chrony && systemctl enable --now chrony"
  else
    fail "SYS-03" "系统时钟偏差 ${drift}s（>120s，会导致 TLS/JWT/指令 ts 失败）" \
      "立即校时：sudo chronyc makestep 或 systemctl restart chrony 后重新预检"
  fi
elif [[ "$ntp_state" == "yes" ]]; then
  pass "SYS-03" "NTP 已同步（timedatectl NTPSynchronized=yes）"
elif [[ "$ntp_state" == "no" ]]; then
  warn "SYS-03" "NTP 未同步且无法用 HTTP Date 校验（--check-only 或无网络）" \
    "安装并启用 chrony：sudo apt-get install -y chrony && systemctl enable --now chrony"
else
  skip "SYS-03" "无法判断时间同步（timedatectl 不可用）" \
    "确保宿主机启用 chrony/ntpd；服务器时间偏差 >120s 会破坏 TLS/JWT/指令时序"
fi

# 磁盘
disk_ok=0
for target in / /var/lib/docker; do
  [[ -e "$target" ]] || continue
  avail_kb="$(df -Pk "$target" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
  [[ -n "$avail_kb" ]] || continue
  avail_gb=$((avail_kb / 1024 / 1024))
  if [[ $avail_gb -lt $DISK_FAIL_GB ]]; then
    fail "SYS-04" "${target} 可用空间 ${avail_gb}GB < ${DISK_FAIL_GB}GB" \
      "清理容器/镜像/日志/备份后重试：docker system df；日志轮转见 docs/08 §6"
    disk_ok=1
  elif [[ $avail_gb -lt $DISK_WARN_GB ]]; then
    warn "SYS-04" "${target} 可用空间 ${avail_gb}GB（< ${DISK_WARN_GB}GB 警戒线）" \
      "2C2G 小盘：确认日志轮转（json-file 10m×5）、备份保留 14 天、镜像定期清理"
    disk_ok=1
  fi
done
[[ $disk_ok -eq 0 ]] && pass "SYS-04" "磁盘可用空间充足（≥${DISK_WARN_GB}GB）"

# 内存与 swap
mem_total_kb=0
[[ -r /proc/meminfo ]] && mem_total_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
mem_total_mb=$((mem_total_kb / 1024))
swap_kb=0
[[ -r /proc/meminfo ]] && swap_kb="$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
swap_mb=$((swap_kb / 1024))
if [[ $mem_total_mb -lt $MEM_FAIL_MB ]]; then
  fail "SYS-05" "内存 ${mem_total_mb}MB < ${MEM_FAIL_MB}MB（契约 D7 要求 2C2G 档）" \
    "升级到 2C2G 或按 docs/03 §10 重新评估资源档位"
elif [[ $mem_total_mb -lt $MEM_WARN_MB ]]; then
  warn "SYS-05" "内存 ${mem_total_mb}MB（低于推荐 2C2G=2048MB）" \
    "按实际内存下调 compose mem_limit 或升配；务必配置 swap 防 OOM"
else
  pass "SYS-05a" "内存 ${mem_total_mb}MB（2C2G 档）"
fi
if [[ $swap_mb -eq 0 ]]; then
  fail "SYS-05b" "未配置 swap（契约 D7 要求 2G swap 防 OOM）" \
    "sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile && echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab"
elif [[ $swap_mb -lt 1024 ]]; then
  warn "SYS-05b" "swap 仅 ${swap_mb}MB（建议 2G）" "见 docs/03 §10 或扩容 swapfile"
else
  pass "SYS-05b" "swap ${swap_mb}MB（≥1G，满足防 OOM 需要）"
fi

# =============================================================================
# 2) DOCKER：引擎 / compose v2 / daemon / compose 配置校验
# =============================================================================
human_header "2. Docker 与 Compose"
have docker || true
if have docker; then
  docker_ver="$(docker --version 2>/dev/null | head -n1 || true)"
  pass "DOCKER-01" "docker 已安装：${docker_ver:-unknown}"
else
  fail "DOCKER-01" "未找到 docker 命令（本机无 docker 属预期，服务器必须安装）" \
    "安装 Docker Engine ≥ 24：https://docs.docker.com/engine/install/（Ubuntu/Debian 用官方 apt 源）后重跑预检"
fi
compose_ver=""
if have docker && docker compose version >/dev/null 2>&1; then
  compose_ver="$(docker compose version --short 2>/dev/null | head -n1 || true)"
  case "$compose_ver" in
    2.*) pass "DOCKER-02" "docker compose v2：${compose_ver}" ;;
    1.*) fail "DOCKER-02" "docker-compose 为 v1（${compose_ver}），本编排要求 v2" \
           "安装 Docker Compose v2 插件（随 Docker Desktop/官方 Engine 包提供）" ;;
    *)   warn "DOCKER-02" "无法识别 compose 版本：${compose_ver:-unknown}" "确认 docker compose version 可用" ;;
  esac
else
  fail "DOCKER-02" "docker compose v2 不可用（需要 docker compose 子命令）" \
    "安装 Docker Compose v2 插件；旧版 docker-compose v1 不支持 mem_limit/cpus 语义（docs/03）"
fi
if have docker && docker compose version >/dev/null 2>&1; then
  if docker info >/dev/null 2>&1; then
    pass "DOCKER-03" "docker daemon 可访问"
  else
    fail "DOCKER-03" "docker daemon 不可访问（权限或服务未启动）" \
      "systemctl enable --now docker；确认当前用户在 docker 组或有 sudo"
  fi
  if [[ -f "${PROJECT_DIR}/docker-compose.yml" ]]; then
    if ( cd "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" config -q ) >/dev/null 2>&1; then
      pass "DOCKER-04" "docker compose config 校验通过（变量/语法）"
    else
      fail "DOCKER-04" "docker compose config 校验失败（变量缺失或语法错误）" \
        "先修 .env（cp .env.example .env 并填全）与 docker-compose.yml；错误详情：docker compose --env-file $ENV_FILE config"
    fi
  else
    skip "DOCKER-04" "缺少 docker-compose.yml，跳过 config 校验"
  fi
else
  skip "DOCKER-03" "docker/compose 不可用，跳过 daemon 检查"
  skip "DOCKER-04" "docker/compose 不可用，跳过 compose config 校验"
fi

# =============================================================================
# 3) COMPOSE 静态契约（不需要 docker）
# =============================================================================
human_header "3. 编排静态契约（镜像 tag / 端口 / 网络 / 加固）"
COMPOSE_FILE="${PROJECT_DIR}/docker-compose.yml"
if [[ -r "$COMPOSE_FILE" ]]; then
  img_bad=0; img_summary=""
  for pair in "nginx:nginx:1.30.9-alpine" "emqx:emqx/emqx:5.8.9" "postgres:postgres:16.16-alpine" "admin:kids-cloud/admin-api:0.1.0"; do
    svc="${pair%%:*}"; rest="${pair#*:}"; want_after="${rest#*:}"
    got="$(grep -E "^[[:space:]]*image: ${rest%%:*}" "$COMPOSE_FILE" | head -n1 | awk '{print $2}' | tr -d '"' || true)"
    if [[ "$got" != "$rest" ]]; then
      img_bad=1; img_summary+="${svc} 期望 ${rest} 实际 ${got:-未找到}; "
    fi
  done
  if grep -qE '^[[:space:]]*image:.*:latest' "$COMPOSE_FILE"; then
    img_bad=1; img_summary+="存在 :latest 镜像; "
  fi
  bind_img="$(grep -E '^[[:space:]]*image: kids-cloud/bind-api:' "$COMPOSE_FILE" | head -n1 | awk '{print $2}' | tr -d '"' || true)"
  [[ -n "$bind_img" ]] || { img_bad=1; img_summary+="bind-api 镜像 tag 缺失; "; }
  if [[ $img_bad -eq 0 ]]; then
    pass "COMPOSE-01" "镜像 tag 与契约 §1 一致且无 latest（含 ${bind_img}）"
  else
    fail "COMPOSE-01" "镜像 tag 不符：${img_summary}" \
      "按契约 §1 v1.5 固定 nginx:1.30.9-alpine / emqx/emqx:5.8.9 / postgres:16.16-alpine / kids-cloud/bind-api:<tag>"
  fi

  ports="$(awk '/^[[:space:]]*ports:[[:space:]]*$/ {inp=1; next} inp && /^[[:space:]]*#/ {next} inp && /^[[:space:]]*-[[:space:]]*"/ {s=$0; sub(/^[^"]*"/,"",s); sub(/".*$/,"",s); print s; next} inp && /^[[:space:]]*[a-zA-Z_][a-zA-Z0-9_]*:/ {inp=0}' "$COMPOSE_FILE" | sort -u || true)"
  want_ports=$'127.0.0.1:18083:18083\n127.0.0.1:3000:3000\n443:443\n80:80\n8883:8883'
  if [[ "$(printf '%s\n' $ports | sort)" == "$(printf '%s\n' $want_ports | sort)" ]]; then
    pass "COMPOSE-02a" "宿主发布端口严格为 5 个（80/443/8883/127.0.0.1:18083/127.0.0.1:3000）"
  else
    fail "COMPOSE-02a" "发布端口不符合契约 §1：$(printf '%s ' $ports)" \
      "只允许 80:80、443:443、8883:8883、127.0.0.1:18083:18083、127.0.0.1:3000:3000"
  fi
  subnets_ok=1
  for s in "172.28.0.0/24" "172.29.0.0/24" "172.30.0.0/24"; do
    grep -q "subnet: ${s}" "$COMPOSE_FILE" || subnets_ok=0
  done
  if [[ $subnets_ok -eq 1 ]]; then
    pass "COMPOSE-02b" "三条 bridge 固定子网齐全（172.28/29/30.0.0/24）"
  else
    fail "COMPOSE-02b" "缺少固定子网（edge/mqtt_cb/data 必须固定 CIDR）" \
      "按契约 §1 恢复 networks.ipam 三段子网，回调白名单依赖 172.29.0.0/24"
  fi

  hc_count="$(grep -cE '^[[:space:]]*healthcheck:' "$COMPOSE_FILE" || true)"
  init_count="$(grep -cE '^[[:space:]]*init: true' "$COMPOSE_FILE" || true)"
  sec_count="$(grep -cE '^[[:space:]]*- no-new-privileges:true' "$COMPOSE_FILE" || true)"
  ro_count="$(grep -cE '^[[:space:]]*read_only: true' "$COMPOSE_FILE" || true)"
  mem_ok=1
  for m in "64m" "192m" "384m" "512m"; do grep -q "mem_limit: ${m}" "$COMPOSE_FILE" || mem_ok=0; done
  if [[ $hc_count -eq 5 && $init_count -eq 5 && $sec_count -eq 5 && $ro_count -ge 2 && $mem_ok -eq 1 ]]; then
    pass "COMPOSE-03" "加固项齐全（5×healthcheck/init/no-new-privileges，bind-api+admin read_only，mem_limit 小规格档）"
  else
    warn "COMPOSE-03" "加固项不完整（healthcheck=${hc_count} init=${init_count} no-new-privileges=${sec_count} read_only=${ro_count} mem_limit_ok=${mem_ok}）" \
      "对照 docker-compose.yml 恢复：每服务 healthcheck+init+no-new-privileges、bind-api/admin read_only+tmpfs、2C2G 内存档"
  fi

else
  fail "COMPOSE-01" "缺少 docker-compose.yml" "从仓库根运行本脚本；或确认部署目录完整"
fi

# 关键文件齐全
human_header "4. 仓库文件完整性"
missing_files=()
for f in docker-compose.yml .env.example emqx/emqx.conf nginx/conf.d/kids.conf \
         postgres/init/001_roles.sh postgres/init/002_schema.sql \
         scripts/issue-cert.sh scripts/backup-postgres.sh scripts/restore-postgres.sh; do
  [[ -e "${PROJECT_DIR}/${f}" ]] || missing_files+=("$f")
done
if [[ ${#missing_files[@]} -eq 0 ]]; then
  pass "FILE-01" "部署所需关键文件齐全（10 个）"
else
  fail "FILE-01" "缺少关键文件：${missing_files[*]}" \
    "确认部署包完整（git clone/pull）后再执行；勿在残缺目录 docker compose up"
fi

# =============================================================================
# 4) ENV：.env 存在/权限/入库/变量/密钥/域名
# =============================================================================
human_header "5. .env 与密钥"
env_ready=0
if [[ -r "$ENV_FILE" ]]; then
  env_ready=1
  pass "ENV-01" ".env 存在且可读：${ENV_FILE}"
else
  fail "ENV-01" "缺少可读的 .env（${ENV_FILE}）" \
    "cp .env.example .env && chmod 600 .env 并填全密钥/域名（docs/03 §2）"
  for _id in ENV-02 ENV-03 ENV-04 ENV-05 ENV-06 ENV-07 ENV-08 ENV-09; do
    skip "$_id" "缺少 .env，跳过该变量检查"
  done
fi

if [[ $env_ready -eq 1 ]]; then
  if have stat; then
    env_mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE" 2>/dev/null || true)"
    case "$env_mode" in
      600|400) pass "ENV-02" ".env 权限 ${env_mode}（符合 600）" ;;
      *)
        if [[ -n "$env_mode" ]] && (( (8#${env_mode} & 8#007) != 0 )); then
          fail "ENV-02" ".env 权限 ${env_mode}，其他用户可访问（密钥泄露风险）" "chmod 600 .env"
        elif [[ -n "$env_mode" ]] && (( (8#${env_mode} & 8#070) != 0 )); then
          warn "ENV-02" ".env 权限 ${env_mode}，同组可读（建议 600）" "chmod 600 .env"
        else
          warn "ENV-02" ".env 权限异常：${env_mode:-unknown}" "chmod 600 .env"
        fi ;;
    esac
  else
    skip "ENV-02" "无 stat 命令，跳过 .env 权限检查"
  fi

  if have git && git -C "$PROJECT_DIR" rev-parse --git-dir >/dev/null 2>&1; then
    if git -C "$PROJECT_DIR" ls-files --error-unmatch "$ENV_FILE" >/dev/null 2>&1; then
      fail "ENV-03" ".env 已被 git 跟踪（密钥入库）" \
        "git rm --cached 并轮换所有密钥；确认 .gitignore 含 .env（契约 §8/A18）"
    else
      pass "ENV-03" ".env 未被 git 跟踪（A18 基线）"
    fi
    if git -C "$PROJECT_DIR" ls-files certs 2>/dev/null | grep -q .; then
      fail "ENV-03b" "certs/ 下有文件被 git 跟踪（私钥/证书入库）" "git rm -r --cached certs；.gitignore 应忽略 certs/"
    fi
  else
    skip "ENV-03" "无 git 或非 git 仓库，跳过入库检查" "人工确认 .env/certs/backups 不在版本库/备份包中"
  fi

  # 必填变量
  required_vars="API_HOST MQTT_HOST ACME_EMAIL CF_DNS_API_TOKEN PG_PASSWORD DB_APP_PASSWORD API_TOKEN_SECRET INTERNAL_TOKEN EMQX_DASHBOARD_PASSWORD EMQX_NODE_COOKIE"
  missing_vars=(); placeholder_vars=()
  for v in $required_vars; do
    val="$(env_get "$v")"
    if [[ -z "$val" ]]; then
      missing_vars+=("$v")
    elif is_placeholder "$val"; then
      placeholder_vars+=("$v")
    fi
  done
  if [[ ${#missing_vars[@]} -eq 0 && ${#placeholder_vars[@]} -eq 0 ]]; then
    pass "ENV-04" "契约 §8 必填变量全部非空且非占位符（10 个）"
  else
    fail "ENV-04" "变量缺失/占位符：缺失=[${missing_vars[*]:-无}] 占位=[${placeholder_vars[*]:-无}]" \
      "按 .env.example 填真实值（域名/邮箱/CF token/密钥），禁止 example.com 或 <openssl…> 占位"
  fi

  # 密钥强度/一致性
  secret_probs=()
  tok="$(env_get API_TOKEN_SECRET)"; itok="$(env_get INTERNAL_TOKEN)"
  pgp="$(env_get PG_PASSWORD)"; dbp="$(env_get DB_APP_PASSWORD)"
  dash="$(env_get EMQX_DASHBOARD_PASSWORD)"
  [[ ${#tok} -ge 32 ]] || secret_probs+=("API_TOKEN_SECRET 长度<32")
  [[ ${#itok} -ge 32 ]] || secret_probs+=("INTERNAL_TOKEN 长度<32")
  [[ ${#pgp} -ge 16 ]] || secret_probs+=("PG_PASSWORD 长度<16")
  [[ ${#dbp} -ge 16 ]] || secret_probs+=("DB_APP_PASSWORD 长度<16")
  [[ "$tok" != "$itok" ]] || secret_probs+=("API_TOKEN_SECRET 与 INTERNAL_TOKEN 相同")
  [[ "$pgp" != "$dbp" ]] || secret_probs+=("PG_PASSWORD 与 DB_APP_PASSWORD 相同")
  [[ ${#dash} -ge 12 ]] || secret_probs+=("EMQX_DASHBOARD_PASSWORD 长度<12")
  if [[ ${#secret_probs[@]} -eq 0 ]]; then
    pass "ENV-05" "密钥强度/互异检查通过（JWT/op token ≥32，DB 密码 ≥16，dashboard ≥12）"
  else
    fail "ENV-05" "密钥强度/一致性不满足：${secret_probs[*]}" \
      "按 .env.example 顶部命令重新生成（openssl rand -hex 24/32）；JWT 与 op token 必须不同"
  fi

  # 域名拆分（api 橙云 / mqtt 灰云）
  if [[ "$API_HOST" =~ ^api\.[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ && \
        "$MQTT_HOST" =~ ^mqtt\.[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ && \
        "$API_HOST" != "$MQTT_HOST" && \
        "${API_HOST#api.}" == "${MQTT_HOST#mqtt.}" ]]; then
    pass "ENV-06" "域名拆分正确：api=${API_HOST}（橙云）/ mqtt=${MQTT_HOST}（灰云），同根域"
  else
    fail "ENV-06" "API_HOST/MQTT_HOST 不符合 api.域名 / mqtt.域名 且同根域（当前 api=${API_HOST:-空} mqtt=${MQTT_HOST:-空}）" \
      "契约 D8：HTTP 走 api.{DOMAIN} 橙云，MQTT 必须独立 mqtt.{DOMAIN} DNS-only；证书 SAN 需同时覆盖两者"
  fi

  # EMQX REST 三件套（A14 必要条件）
  emqx_url="$(env_get EMQX_API_URL)"; emqx_key="$(env_get EMQX_API_KEY)"; emqx_sec="$(env_get EMQX_API_SECRET)"
  n_nonempty=0
  [[ -n "$emqx_url" ]] && n_nonempty=$((n_nonempty + 1))
  [[ -n "$emqx_key" ]] && n_nonempty=$((n_nonempty + 1))
  [[ -n "$emqx_sec" ]] && n_nonempty=$((n_nonempty + 1))
  if [[ $n_nonempty -eq 3 ]]; then
    if [[ "$emqx_url" == http://emqx:18083 ]]; then
      pass "ENV-07" "EMQX REST 三件套已配置（踢会话/清缓存可用，A14 前提满足）"
    else
      warn "ENV-07" "EMQX REST 已配置但 URL 非 http://emqx:18083（实际 ${emqx_url}）" \
        "容器内应使用 http://emqx:18083（bind-api 与 EMQX 同在 mqtt_cb 网络）"
    fi
  elif [[ $n_nonempty -eq 0 ]]; then
    warn "ENV-07" "EMQX REST 三件套未配置（bind-api 可启动但踢会话降级为告警，A14 会 FAIL）" \
      "按 docs/03 §6 创建 API Key 后把 EMQX_API_URL/KEY/SECRET 三者同时写入 .env 并重启 bind-api（生产强制）"
  else
    fail "ENV-07" "EMQX REST 配置不完整（URL/KEY/SECRET 必须同时配置，否则 bind-api 启动失败）" \
      "三件套同时填写或同时留空；部分配置会被 bind-api 启动期强校验拒绝"
  fi

  # TZ / CIDR
  tz_val="$(env_get TZ Asia/Shanghai)"
  if [[ -n "$tz_val" ]]; then
    if [[ -e "/usr/share/zoneinfo/${tz_val}" ]]; then
      pass "ENV-08" "TZ=${tz_val}（zoneinfo 存在）"
    else
      warn "ENV-08" "TZ=${tz_val} 在宿主机 zoneinfo 中不存在（容器内可能回退 UTC）" \
        "使用标准 IANA 时区（如 Asia/Shanghai）；TZ 只影响显示，协议安全依赖 NTP"
    fi
  else
    warn "ENV-08" "TZ 为空（容器默认 UTC）" "建议 TZ=Asia/Shanghai（与 docs/03 一致）"
  fi
  cidr_val="$(env_get MQTT_CALLBACK_ALLOW_CIDR)"
  if [[ "$cidr_val" == "172.29.0.0/24" ]]; then
    pass "ENV-09" "MQTT_CALLBACK_ALLOW_CIDR=172.29.0.0/24（契约固定值）"
  else
    warn "ENV-09" "MQTT_CALLBACK_ALLOW_CIDR=${cidr_val:-空}（契约固定 172.29.0.0/24）" \
      "改动需同步 docs/02 §1 网络规划；否则 /mqtt/* 回调会被 bind-api 拒绝（403/deny）"
  fi
fi

# =============================================================================
# 5) NET：DNS / Cloudflare 拆分 / 端口监听面 / 防火墙可见性
# =============================================================================
human_header "6. 网络、Cloudflare 与端口（--check-only 时跳过外网探测）"

# 从 nginx 配置提取 Cloudflare 官方网段（避免硬编码漂移）
CF_RANGES=()
if [[ -r "${PROJECT_DIR}/nginx/conf.d/kids.conf" ]]; then
  while IFS= read -r r; do
    [[ -n "$r" ]] && CF_RANGES+=("$r")
  done < <(grep -oE 'set_real_ip_from[[:space:]]+[0-9a-fA-F:./]+' "${PROJECT_DIR}/nginx/conf.d/kids.conf" 2>/dev/null | awk '{print $2}' || true)
fi

ip_to_int() {
  local IFS=. a b c d
  read -r a b c d <<<"$1"
  [[ -n "$a" && -n "$b" && -n "$c" && -n "$d" ]] || { echo 0; return; }
  echo $(( (a << 24) | (b << 16) | (c << 8) | d ))
}
cidr_match_ipv4() { # ip cidr
  local ip="$1" cidr="$2" base bits ipn basen
  [[ "$cidr" == *:* ]] && return 1
  base="${cidr%/*}"; bits="${cidr#*/}"
  [[ "$base" == "$cidr" ]] && bits=32
  ipn="$(ip_to_int "$ip")"; basen="$(ip_to_int "$base")"
  (( bits == 32 )) && { [[ $ipn -eq $basen ]]; return; }
  (( (ipn >> (32 - bits)) == (basen >> (32 - bits)) ))
}
ip_in_cf() {
  local ip="$1" r
  for r in ${CF_RANGES[@]+"${CF_RANGES[@]}"}; do
    cidr_match_ipv4 "$ip" "$r" && return 0
  done
  return 1
}
resolve_ipv4() {
  local h="$1"
  if have getent; then
    getent ahostsv4 "$h" 2>/dev/null | awk '{print $1}' | sort -u
  elif have dig; then
    dig +short A "$h" 2>/dev/null | grep -E '^[0-9.]+$' | sort -u
  else
    return 1
  fi
}

if [[ $CHECK_ONLY -eq 1 ]]; then
  skip "NET-01" "--check-only：跳过 API_HOST DNS 解析"
  skip "NET-02" "--check-only：跳过 MQTT_HOST DNS 解析"
  skip "NET-03" "--check-only：跳过 api Cloudflare 命中检查"
  skip "NET-04" "--check-only：跳过 mqtt 灰云/CF 代理检查"
else
  if [[ -z "$API_HOST" ]]; then
    skip "NET-01" "API_HOST 未配置，跳过 DNS 解析"
  else
    api_ips="$(resolve_ipv4 "$API_HOST" 2>/dev/null || true)"
    if [[ -n "$api_ips" ]]; then
      pass "NET-01" "API_HOST=${API_HOST} 解析到：$(printf '%s ' $api_ips)"
    else
      fail "NET-01" "API_HOST=${API_HOST} 无法解析（DNS 未生效/拼写错误）" \
        "Cloudflare DNS 添加 A 记录（橙云）；用 getent ahostsv4 ${API_HOST} / dig +short ${API_HOST} 复核"
    fi
  fi
  if [[ -z "$MQTT_HOST" ]]; then
    skip "NET-02" "MQTT_HOST 未配置，跳过 DNS 解析"
  else
    mqtt_ips="$(resolve_ipv4 "$MQTT_HOST" 2>/dev/null || true)"
    if [[ -n "$mqtt_ips" ]]; then
      pass "NET-02" "MQTT_HOST=${MQTT_HOST} 解析到：$(printf '%s ' $mqtt_ips)"
    else
      fail "NET-02" "MQTT_HOST=${MQTT_HOST} 无法解析（DNS 未生效/拼写错误）" \
        "Cloudflare DNS 添加 A 记录并关闭代理（灰云 DNS-only）；dig +short ${MQTT_HOST}"
    fi
  fi

  # api 是否命中 Cloudflare（cf-ray / server: cloudflare）
  if [[ -n "$API_HOST" ]] && have curl; then
    http_code=""; headers=""
    headers="$(curl -sS -D - -o /dev/null --max-time "$CURL_TIMEOUT" "https://${API_HOST}/healthz" 2>/dev/null | tr -d '\r' || true)"
    http_code="$(printf '%s\n' "$headers" | grep -E '^HTTP/' | tail -n1 | awk '{print $2}' || true)"
    if printf '%s\n' "$headers" | grep -qi '^cf-ray:'; then
      if [[ "$http_code" == "200" ]]; then
        pass "NET-03" "api 命中 Cloudflare（cf-ray 存在，/healthz HTTP 200）"
      elif [[ "$http_code" =~ ^52[0-9]$ ]]; then
        warn "NET-03" "api 命中 Cloudflare（cf-ray 存在）但回源失败 HTTP ${http_code}" \
          "首次部署前源站未起属预期；部署完成后再跑一次预检确认 /healthz 200"
      else
        warn "NET-03" "api 命中 Cloudflare（cf-ray 存在），HTTP ${http_code}" \
          "检查 Cloudflare SSL 模式应为 Full (strict)；源站 nginx/证书是否就绪"
      fi
    elif [[ -n "$http_code" ]]; then
      fail "NET-03" "api 未命中 Cloudflare（无 cf-ray，HTTP ${http_code}；server=$(printf '%s\n' "$headers" | grep -i '^server:' | head -n1 | cut -d' ' -f2- || echo unknown)）" \
        "Cloudflare DNS 把 api 记录切到橙云（Proxied）；并确认 nginx set_real_ip_from + CF-Connecting-IP 生效（A21）"
    else
      fail "NET-03" "无法访问 https://${API_HOST}/healthz（连接失败/超时）" \
        "确认安全组放行 443 与 Cloudflare 回源；网络连通性用 curl -v 排查"
    fi

    # mqtt 是否被 CF 代理（必须灰云直连源站）
    if [[ -n "$MQTT_HOST" ]]; then
      cf_hit=0; mqtt_ip_list=""
      for ip in $(resolve_ipv4 "$MQTT_HOST" 2>/dev/null || true); do
        mqtt_ip_list+="$ip "
        ip_in_cf "$ip" && cf_hit=1
      done
      if [[ $cf_hit -eq 1 ]]; then
        fail "NET-04" "MQTT_HOST=${MQTT_HOST} 解析到 Cloudflare 网段（被橙云代理，8883 必失败）" \
          "Cloudflare DNS 把 mqtt 记录设为 DNS only（灰云），并确认无其他代理；dig ${MQTT_HOST} 应返回源站 IP（A21）"
      elif [[ -n "$mqtt_ip_list" ]]; then
        if [[ -n "$ORIGIN_IP" ]]; then
          if printf '%s\n' $mqtt_ip_list | grep -qx "$ORIGIN_IP"; then
            pass "NET-04" "mqtt 灰云直连源站（解析=${mqtt_ip_list% }，匹配 --origin-ip ${ORIGIN_IP}）"
          else
            warn "NET-04" "mqtt 未解析到 --origin-ip ${ORIGIN_IP}（实际 ${mqtt_ip_list% }）" \
              "若使用 CDN/多 IP，请确认该记录确为源站直连；否则 MQTT 会被代理导致 8883 不可用"
          fi
        else
          pass "NET-04" "mqtt 未被 Cloudflare 代理（解析=${mqtt_ip_list% }；建议加 --origin-ip 校验直连）"
        fi
        # 8883 连通性（部署前失败属预期）
        if have timeout && timeout 5 bash -c "</dev/tcp/${MQTT_HOST}/8883" >/dev/null 2>&1; then
          pass "NET-04b" "MQTT ${MQTT_HOST}:8883 TCP 可达"
        else
          warn "NET-04b" "MQTT ${MQTT_HOST}:8883 暂不可连（首次部署前/或安全组未放行属预期）" \
            "部署后复检：openssl s_client -connect ${MQTT_HOST}:8883 -servername ${MQTT_HOST}；安全组需放行 8883"
        fi
      fi
    fi
  else
    skip "NET-03" "缺少 curl 或 API_HOST，跳过 Cloudflare 命中检查"
    skip "NET-04" "缺少 curl 或 MQTT_HOST，跳过 mqtt 灰云检查"
  fi
fi

# 端口监听面（/proc/net/tcp 与 tcp6，无需 ss/netstat）
listen_snapshot() { # 输出: port|iface
  local f sl local rem st ip_hex port_hex port v iface
  for f in /proc/net/tcp /proc/net/tcp6; do
    [[ -r "$f" ]] || continue
    while read -r sl local rem st _; do
      [[ "$st" == "0A" ]] || continue
      [[ "$local" == *:* ]] || continue
      ip_hex="${local%:*}"; port_hex="${local##*:}"
      port=$((16#$port_hex))
      if [[ "$f" == */tcp6 ]]; then
        if [[ "$ip_hex" =~ ^0+$ ]]; then iface="wildcard6"
        elif [[ "$ip_hex" == "00000000000000000000000001000000" ]]; then iface="loopback6"
        else iface="other6"; fi
      else
        v=$((16#$ip_hex))
        if [[ $v -eq 0 ]]; then iface="wildcard"
        elif [[ $(( (v >> 24) & 255 )) -eq 127 ]]; then iface="loopback"
        else iface="other"; fi
      fi
      printf '%s|%s\n' "$port" "$iface"
    done < "$f"
  done | sort -u
}
LISTEN="$(listen_snapshot 2>/dev/null || true)"

check_public_port() { # port name
  local port="$1" name="$2" rows
  rows="$(printf '%s\n' "$LISTEN" | awk -F'|' -v p="$port" '$1==p {print $2}' || true)"
  if [[ -z "$rows" ]]; then
    warn "NET-05-${port}" "${name} 端口 ${port} 未监听（首次部署前属预期）" \
      "部署后复检监听；公网入口应为 0.0.0.0:${port}"
  elif printf '%s\n' "$rows" | grep -qE '^(wildcard|wildcard6|other|other6)$'; then
    pass "NET-05-${port}" "${name} 端口 ${port} 已公网监听（$(printf '%s ' $rows)）"
  else
    fail "NET-05-${port}" "${name} 端口 ${port} 仅 loopback 监听（公网不可达）" \
      "检查 docker 发布端口与 nginx/EMQX 监听地址；契约要求 ${port} 对公网开放"
  fi
}
check_loopback_port() { # port name
  local port="$1" name="$2" rows
  rows="$(printf '%s\n' "$LISTEN" | awk -F'|' -v p="$port" '$1==p {print $2}' || true)"
  if [[ -z "$rows" ]]; then
    warn "NET-06-${port}" "${name} 端口 ${port} 未监听（未部署属预期）" \
      "部署后复检：只应绑定 127.0.0.1（禁止公网暴露）"
  elif printf '%s\n' "$rows" | grep -qE '^(wildcard|wildcard6|other|other6)$'; then
    fail "NET-06-${port}" "${name} 端口 ${port} 对非 loopback 监听（公网暴露风险）" \
      "contract：${name} 只能 127.0.0.1 发布；检查 docker-compose ports 的 127.0.0.1: 前缀"
  else
    pass "NET-06-${port}" "${name} 端口 ${port} 仅 loopback 监听"
  fi
}
check_public_port "80" "nginx HTTP"
check_public_port "443" "nginx HTTPS"
check_public_port "8883" "EMQX MQTT TLS"
check_loopback_port "18083" "EMQX Dashboard"
check_loopback_port "3000" "bind-api"

# 防火墙可见性（安全组在云控制台，主机侧仅能提示）
human_header "7. 防火墙/安全组（主机侧可见性）"
fw_seen=0
if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  if have ufw; then
    ufw_out="$(ufw status 2>/dev/null | head -n 8 || true)"
    [[ -n "$ufw_out" ]] && fw_seen=1
    pass "NET-07a" "ufw 状态可读：$(printf '%s' "$ufw_out" | tr '\n' ' ' | cut -c1-160)"
  fi
  if have iptables; then
    du_out="$(iptables -S DOCKER-USER 2>/dev/null || true)"
    [[ -n "$du_out" ]] && fw_seen=1
    if [[ -n "$du_out" ]]; then
      pass "NET-07b" "DOCKER-USER 链存在：$(printf '%s' "$du_out" | tr '\n' ' ' | cut -c1-160)"
    else
      warn "NET-07b" "未读到 DOCKER-USER 链（docker 未装或 iptables 不可用）" \
        "docker 端口发布绕过 ufw，必须用云安全组或 DOCKER-USER 兜底（docs/03 §9）"
    fi
  fi
  if have nft; then
    nft_out="$(nft list ruleset 2>/dev/null | grep -E '8883|dport (80|443)' | head -n 5 || true)"
    [[ -n "$nft_out" ]] && fw_seen=1
    [[ -n "$nft_out" ]] && pass "NET-07c" "nftables 中可见端口规则：$(printf '%s' "$nft_out" | tr '\n' ' ' | cut -c1-160)"
  fi
  [[ $fw_seen -eq 0 ]] && skip "NET-07" "主机侧未见 ufw/iptables/nft 规则（云安全组可能在外部）" \
    "人工确认云安全组：放行 80/443/8883（建议 80/443 仅 Cloudflare 网段），22 限制源 IP，18083/3000 不放行"
else
  skip "NET-07" "非 root，跳过主机防火墙可见性检查" \
    "人工确认云安全组：放行 80/443/8883、22 限源 IP、18083/3000 不对外；注意 docker -p 绕过 ufw"
fi

# =============================================================================
# 6) CERT：证书存在/有效期/SAN/私钥/链/权限
# =============================================================================
human_header "8. 证书（./certs）"
CERTS_DIR="${PROJECT_DIR}/certs"
FULLCHAIN="${CERTS_DIR}/fullchain.pem"
PRIVKEY="${CERTS_DIR}/privkey.pem"
if [[ -r "$FULLCHAIN" && -r "$PRIVKEY" ]]; then
  pass "CERT-01" "证书文件存在：certs/fullchain.pem + certs/privkey.pem"
  if have openssl; then
    end_raw="$(openssl x509 -in "$FULLCHAIN" -noout -enddate 2>/dev/null | cut -d= -f2 || true)"
    end_epoch="$(date -u -d "$end_raw" +%s 2>/dev/null || true)"
    now_epoch="$(date -u +%s)"
    if [[ -n "$end_epoch" ]]; then
      days_left=$(( (end_epoch - now_epoch) / 86400 ))
      if [[ $days_left -lt $CERT_FAIL_DAYS ]]; then
        fail "CERT-02" "证书将在 ${days_left} 天内过期（<${CERT_FAIL_DAYS} 天）" \
          "立即续期：sudo scripts/issue-cert.sh；然后 nginx -s reload（EMQX 120s 内自动重载）"
      elif [[ $days_left -lt $CERT_WARN_DAYS ]]; then
        warn "CERT-02" "证书剩余 ${days_left} 天（<${CERT_WARN_DAYS} 天警戒线）" \
          "确认 certbot timer 正常：systemctl list-timers | grep certbot；sudo certbot renew --dry-run"
      else
        pass "CERT-02" "证书剩余 ${days_left} 天（notAfter=${end_raw}）"
      fi
    else
      warn "CERT-02" "无法解析证书有效期（notAfter=${end_raw:-空}）" "openssl x509 -in certs/fullchain.pem -noout -dates 手工检查"
    fi
    san="$(openssl x509 -in "$FULLCHAIN" -noout -text 2>/dev/null | grep -A1 'Subject Alternative Name' | tail -n1 | sed 's/^ *//' || true)"
    san_match=0; san_missing=""
    for host in "$API_HOST" "$MQTT_HOST"; do
      [[ -z "$host" ]] && continue
      if [[ "$san" == *"DNS:${host}"* ]]; then
        san_match=1
      else
        root="${host#*.}"
        if [[ "$san" == *"DNS:*.${root}"* ]]; then san_match=1; else san_missing+="$host "; fi
      fi
    done
    if [[ $san_match -eq 1 && -z "$san_missing" ]]; then
      pass "CERT-03" "SAN 覆盖 api/mqtt：$(printf '%s' "$san" | cut -c1-160)"
    else
      fail "CERT-03" "SAN 未覆盖：${san_missing:-未知}（当前 ${san:-空}）" \
        "重签含 api/mqtt 的通配符证书：sudo scripts/issue-cert.sh（*.DOMAIN 覆盖一级子域）"
    fi
    cert_pub="$(openssl x509 -in "$FULLCHAIN" -noout -pubkey 2>/dev/null || true)"
    key_pub="$(openssl pkey -in "$PRIVKEY" -pubout 2>/dev/null || true)"
    if [[ -n "$cert_pub" && -n "$key_pub" ]]; then
      if [[ "$cert_pub" == "$key_pub" ]]; then
        pass "CERT-04" "私钥与证书公钥匹配"
      else
        fail "CERT-04" "privkey.pem 与 fullchain.pem 不匹配" "重新部署同一 lineage 的 fullchain+privkey，或用 scripts/issue-cert.sh 重签"
      fi
    else
      warn "CERT-04" "无法比对私钥/证书公钥" "确认 privkey.pem 未损坏：openssl pkey -in certs/privkey.pem -noout -check"
    fi

    chain_count="$(grep -c 'BEGIN CERTIFICATE' "$FULLCHAIN" 2>/dev/null || echo 0)"
    if [[ "$chain_count" -ge 2 ]]; then
      pass "CERT-05a" "fullchain 含 ${chain_count} 张证书（叶子+中间）"
    else
      warn "CERT-05a" "fullchain 只有 ${chain_count} 张证书（缺中间证书，端侧校验可能失败）" \
        "使用 certbot 的 fullchain.pem（不是 cert.pem）；export-ca-chain.sh 可验证链"
    fi
    if have stat; then
      read -r pk_mode pk_uid pk_gid <<<"$(stat -c '%a %u %g' "$PRIVKEY" 2>/dev/null || echo '')"
      if [[ -n "${pk_mode:-}" ]]; then
        pk_mode_dec=$((8#${pk_mode}))
        if [[ "${pk_uid:-}" == "1000" ]] || { [[ "${pk_gid:-}" == "1000" ]] && (( (pk_mode_dec & 8#040) != 0 )); } || (( (pk_mode_dec & 8#004) != 0 )); then
          pass "CERT-05b" "privkey 可被 EMQX 容器用户（uid 1000）读取（mode=${pk_mode} uid=${pk_uid} gid=${pk_gid}）"
        else
          fail "CERT-05b" "privkey 对 uid 1000 不可读（mode=${pk_mode} uid=${pk_uid} gid=${pk_gid}）" \
            "sudo chown 1000:1000 certs/privkey.pem certs/fullchain.pem && sudo chmod 640 certs/privkey.pem"
        fi
      fi
    fi
  else
    skip "CERT-02" "无 openssl，跳过证书有效期/SAN/私钥检查" "安装 openssl 后重跑预检"
  fi
elif [[ -e "$FULLCHAIN" || -e "$PRIVKEY" ]]; then
  fail "CERT-01" "证书文件不完整（fullchain/privkey 只存在其一）" \
    "重新签发/复制同一套 fullchain.pem + privkey.pem 到 certs/（docs/03 §4）"
else
  warn "CERT-01" "未找到证书（首次部署预期；deploy 会调用 scripts/issue-cert.sh 签发）" \
    "若使用 --skip-cert 部署，必须先把 fullchain.pem + privkey.pem 放入 certs/（属主 uid 1000）"
fi

# =============================================================================
# 7) OPS：运行态/数据卷/备份 cron/监控与合规提示
# =============================================================================
human_header "9. 运行态与运维基线"
if have docker && docker compose version >/dev/null 2>&1 && docker info >/dev/null 2>&1 && [[ -f "$COMPOSE_FILE" ]]; then
  ps_out="$( cd "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" ps --format '{{.Service}}|{{.State}}' 2>/dev/null || true )"
  if [[ -n "$ps_out" ]]; then
    running="$(printf '%s\n' "$ps_out" | grep -c '|running' || true)"
    pass "OPS-01" "已有编排运行态：${running}/4 服务 running（deploy 幂等，会执行 up -d 收敛）"
  else
    warn "OPS-01" "本项目容器尚未运行（首次部署预期）" "执行 scripts/staging-deploy.sh 完成部署"
  fi
  if docker volume ls -q 2>/dev/null | grep -qx 'kids_pg_data'; then
    warn "OPS-02" "已存在 kids_pg_data 数据卷（postgres init 脚本不会重跑，符合契约 §7）" \
      "如需改 schema 请走 postgres/migrations 手工迁移；禁止删卷重建（会丢数据）"
  else
    pass "OPS-02" "首次部署：数据卷未创建（initdb + 001/002 将执行）"
  fi
else
  skip "OPS-01" "docker 不可用，跳过运行态检查"
  skip "OPS-02" "docker 不可用，跳过数据卷检查"
fi

# 备份/清理 cron
cron_hits=0
if have crontab; then
  cron_all="$({ crontab -l 2>/dev/null || true; } | grep -E 'backup-postgres\.sh' || true)"
  [[ -n "$cron_all" ]] && cron_hits=$((cron_hits + 1))
fi
for f in /etc/cron.d/*; do
  [[ -r "$f" ]] || continue
  grep -qE 'backup-postgres\.sh' "$f" 2>/dev/null && cron_hits=$((cron_hits + 1))
done 2>/dev/null || true
if [[ $cron_hits -gt 0 ]]; then
  pass "OPS-03" "已发现备份 cron（backup-postgres.sh）"
else
  warn "OPS-03" "未发现 backup-postgres.sh 的 cron（契约 §7 要求每日备份+保留 14 天）" \
    "crontab -e 添加：15 3 * * * cd ${PROJECT_DIR} && ./scripts/backup-postgres.sh >> backups/cron.log 2>&1（另有 cleanup-retention.sh 03:30，见 docs/08 §2.1）"
fi

skip "OPS-04" "监控/告警探针需在云监控或外部探针配置（无法从主机内验证）" \
  "按 docs/08 §5 配置：HTTPS /healthz、8883 TLS、内存>85%、磁盘>80%、证书 30/7/1 天、备份>36h 未更新"
skip "OPS-05" "合规项（ICP 备案/儿童个人信息/家长授权/删除通道）需人工确认" \
  "按 docs/05 §7 逐项确认后再面向真实家长开放；staging 使用虚构测试数据，上线前按需清理测试数据"

# =============================================================================
# 汇总输出
# =============================================================================
if [[ $JSON -eq 1 ]]; then
  json_escape() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\t'/ }"
    s="${s//$'\r'/ }"
    s="${s//$'\n'/ }"
    printf '%s' "$s"
  }
  printf '{\n'
  printf '  "tool": "staging-preflight",\n'
  printf '  "generated_at": "%s",\n' "$(now_utc)"
  printf '  "host": "%s",\n' "$(json_escape "$(hostname 2>/dev/null || echo unknown)")"
  printf '  "project_dir": "%s",\n' "$(json_escape "$PROJECT_DIR")"
  printf '  "env_file": "%s",\n' "$(json_escape "$ENV_FILE")"
  printf '  "check_only": %s,\n' "$([[ $CHECK_ONLY -eq 1 ]] && echo true || echo false)"
  printf '  "summary": {"total": %d, "pass": %d, "warn": %d, "fail": %d, "skip": %d, "verdict": "%s"},\n' \
    "$TOTAL" "$N_PASS" "$N_WARN" "$N_FAIL" "$N_SKIP" "$([[ $N_FAIL -gt 0 ]] && echo FAIL || echo PASS)"
  printf '  "checks": [\n'
  first=1
  for row in ${RESULTS[@]+"${RESULTS[@]}"}; do
    IFS=$'\t' read -r st id det rem <<<"$row"
    [[ $first -eq 1 ]] && first=0 || printf ',\n'
    printf '    {"id": "%s", "status": "%s", "detail": "%s", "remedy": "%s"}' \
      "$(json_escape "$id")" "$(json_escape "$st")" "$(json_escape "$det")" "$(json_escape "$rem")"
  done
  printf '\n  ]\n}\n'
else
  printf '\n---------------- 预检汇总 ----------------\n'
  printf 'PASS=%d  WARN=%d  FAIL=%d  SKIP=%d  总计=%d\n' "$N_PASS" "$N_WARN" "$N_FAIL" "$N_SKIP" "$TOTAL"
  if [[ $N_FAIL -gt 0 ]]; then
    printf '结论: FAIL —— 存在 %d 个阻断项，禁止上线/部署（修完重跑本脚本）\n' "$N_FAIL"
    printf '阻断项：\n'
    for row in ${RESULTS[@]+"${RESULTS[@]}"}; do
      IFS=$'\t' read -r st id det rem <<<"$row"
      [[ "$st" == "FAIL" ]] && printf '  - %s: %s\n' "$id" "$det"
    done
  elif [[ $N_WARN -gt 0 ]]; then
    printf '结论: PASS（有 %d 个 WARN，需人工确认或修复后放量）\n' "$N_WARN"
  else
    printf '结论: PASS（全部检查通过）\n'
  fi
fi

[[ $N_FAIL -gt 0 ]] && exit 1
exit 0
