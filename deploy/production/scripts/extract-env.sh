#!/usr/bin/env bash
# =============================================================================
# 从生产现网容器/现有 .env 安全提取 kids-edge 所需密钥（不打印任何值）。
# 只读容器 env + 现有 kids-admin/.env；写入 600 的新 .env；不修改现网文件/容器。
#
# 用法（生产服务器 root）：
#   scripts/extract-env.sh --out /opt/1panel/docker/compose/kids-cloud/.env
#   scripts/extract-env.sh --dry-run            # 只检查必需项是否可从现网取得
# 选项：--out <file>  --admin-env <file>  --force  --dry-run
# 退出码：0 成功；1 缺值/执行错误；2 用法错误。
# =============================================================================
set -Eeuo pipefail

OUT="${OUT:-/opt/1panel/docker/compose/kids-cloud/.env}"
ADMIN_ENV="${ADMIN_ENV:-/opt/1panel/docker/compose/kids-admin/.env}"
FORCE=0
DRY_RUN=0

usage() { sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { printf '[extract-env][ERROR] %s\n' "$*" >&2; exit "${2:-1}"; }
log() { printf '[extract-env] %s\n' "$*"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="${2:?}"; shift 2 ;;
    --out=*) OUT="${1#*=}"; shift ;;
    --admin-env) ADMIN_ENV="${2:?}"; shift 2 ;;
    --admin-env=*) ADMIN_ENV="${1#*=}"; shift ;;
    --force) FORCE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1" 2 ;;
  esac
done

[[ "$(id -u)" -eq 0 ]] || die "需要 root（读取 docker inspect 与 600 的 .env）"
command -v docker >/dev/null 2>&1 || die "未找到 docker"
docker inspect kids-bind-api >/dev/null 2>&1 || die "容器 kids-bind-api 不存在"
docker inspect kids-emqx >/dev/null 2>&1 || die "容器 kids-emqx 不存在"

# 读取容器 env 中单个 key（只输出值，不打印整体 env）
cenv() {
  docker inspect "$1" --format '{{range .Config.Env}}{{println .}}{{end}}' \
    | sed -n "s/^$2=//p" | head -n1
}
# 读取 KEY=VALUE 文件中的值（去引号/空白）
fenv() {
  local key="$1" line val
  [[ -r "$2" ]] || { printf ''; return 0; }
  line="$(grep -E "^[[:space:]]*${key}=" "$2" | tail -n1 || true)"
  val="${line#*=}"; val="${val%$'\r'}"
  val="${val#"${val%%[![:space:]]*}"}"; val="${val%"${val##*[![:space:]]}"}"
  if [[ ${#val} -ge 2 && ( "$val" == \"*\" || "$val" == \'*\' ) ]]; then val="${val:1:${#val}-2}"; fi
  printf '%s' "$val"
}

# 取值优先级：现网容器 env（事实源）→ 现有 admin .env（DB 共享项）
DB_APP_PASSWORD="$(cenv kids-bind-api DB_APP_PASSWORD || true)"
[[ -n "$DB_APP_PASSWORD" ]] || DB_APP_PASSWORD="$(fenv DB_APP_PASSWORD "$ADMIN_ENV")"
DB_APP_USER="$(fenv DB_APP_USER "$ADMIN_ENV")"; DB_APP_USER="${DB_APP_USER:-kids_app}"
POSTGRES_DB="$(fenv POSTGRES_DB "$ADMIN_ENV")"; POSTGRES_DB="${POSTGRES_DB:-kids}"
TZ_VALUE="$(fenv TZ "$ADMIN_ENV")"; TZ_VALUE="${TZ_VALUE:-Asia/Shanghai}"

API_TOKEN_SECRET="$(cenv kids-bind-api API_TOKEN_SECRET || true)"
INTERNAL_TOKEN="$(cenv kids-bind-api INTERNAL_TOKEN || true)"
INGEST_MQTT_PASSWORD="$(cenv kids-bind-api INGEST_MQTT_PASSWORD || true)"
EMQX_API_KEY="$(cenv kids-bind-api EMQX_API_KEY || true)"
EMQX_API_SECRET="$(cenv kids-bind-api EMQX_API_SECRET || true)"
MQTT_CALLBACK_ALLOW_CIDR="$(cenv kids-bind-api MQTT_CALLBACK_ALLOW_CIDR || true)"
TRUST_PROXY="$(cenv kids-bind-api TRUST_PROXY || true)"
EMQX_DASHBOARD__DEFAULT_PASSWORD="$(cenv kids-emqx EMQX_DASHBOARD__DEFAULT_PASSWORD || true)"
EMQX_NODE__COOKIE="$(cenv kids-emqx EMQX_NODE__COOKIE || true)"
MQTT_USERNAME="$(cenv kids-status-bridge MQTT_USERNAME || true)"; MQTT_USERNAME="${MQTT_USERNAME:-svc:ingest}"
BIND_API_IMAGE="$(docker inspect kids-bind-api --format '{{.Config.Image}}' 2>/dev/null || true)"
BIND_API_IMAGE="${BIND_API_IMAGE:-kids-cloud/bind-api:test}"

missing=()
[[ -n "$DB_APP_PASSWORD" ]] || missing+=(DB_APP_PASSWORD)
[[ -n "$API_TOKEN_SECRET" ]] || missing+=(API_TOKEN_SECRET)
[[ -n "$INTERNAL_TOKEN" ]] || missing+=(INTERNAL_TOKEN)
[[ -n "$INGEST_MQTT_PASSWORD" ]] || missing+=(INGEST_MQTT_PASSWORD)
[[ -n "$EMQX_API_KEY" ]] || missing+=(EMQX_API_KEY)
[[ -n "$EMQX_API_SECRET" ]] || missing+=(EMQX_API_SECRET)
[[ -n "$EMQX_DASHBOARD__DEFAULT_PASSWORD" ]] || missing+=(EMQX_DASHBOARD__DEFAULT_PASSWORD)
[[ -n "$EMQX_NODE__COOKIE" ]] || missing+=(EMQX_NODE__COOKIE)
if [[ ${#missing[@]} -gt 0 ]]; then
  die "以下必需项无法从现网容器取得：${missing[*]}（检查容器是否在运行/容器名）" 1
fi

if [[ "$DRY_RUN" = '1' ]]; then
  log "dry-run：所需 8 个密钥均可从现网容器取得（值不显示）；目标 ${OUT}"
  log "计划写入键：BIND_API_IMAGE TZ POSTGRES_DB DB_APP_USER DB_APP_PASSWORD API_TOKEN_SECRET INTERNAL_TOKEN INGEST_MQTT_PASSWORD EMQX_API_KEY EMQX_API_SECRET EMQX_DASHBOARD__DEFAULT_PASSWORD EMQX_NODE__COOKIE MQTT_CALLBACK_ALLOW_CIDR TRUST_PROXY INGEST_MQTT_USERNAME EMQX_IP BIND_IP BRIDGE_IP"
  exit 0
fi

if [[ -e "$OUT" && "$FORCE" != '1' ]]; then
  die "目标已存在：${OUT}（拒绝覆盖；确认后用 --force，或先备份）" 1
fi
mkdir -p "$(dirname "$OUT")"
umask 077
tmp="$(mktemp "${OUT}.tmp.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
{
  printf '# kids-edge 生产 env（由 deploy/production/scripts/extract-env.sh 生成 %s）\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '# 权限 600；禁止入库/打印/贴工单。DB_APP_PASSWORD 等与 kids-admin 项目共享。\n'
  printf 'BIND_API_IMAGE=%s\n' "$BIND_API_IMAGE"
  printf 'TZ=%s\n' "$TZ_VALUE"
  printf 'POSTGRES_DB=%s\n' "$POSTGRES_DB"
  printf 'DB_APP_USER=%s\n' "$DB_APP_USER"
  printf 'DB_APP_PASSWORD=%s\n' "$DB_APP_PASSWORD"
  printf 'API_TOKEN_SECRET=%s\n' "$API_TOKEN_SECRET"
  printf 'INTERNAL_TOKEN=%s\n' "$INTERNAL_TOKEN"
  printf 'INGEST_MQTT_PASSWORD=%s\n' "$INGEST_MQTT_PASSWORD"
  printf 'EMQX_API_KEY=%s\n' "$EMQX_API_KEY"
  printf 'EMQX_API_SECRET=%s\n' "$EMQX_API_SECRET"
  printf 'EMQX_DASHBOARD__DEFAULT_PASSWORD=%s\n' "$EMQX_DASHBOARD__DEFAULT_PASSWORD"
  printf 'EMQX_NODE__COOKIE=%s\n' "$EMQX_NODE__COOKIE"
  printf 'MQTT_CALLBACK_ALLOW_CIDR=%s\n' "${MQTT_CALLBACK_ALLOW_CIDR:-172.16.0.0/12}"
  printf 'TRUST_PROXY=%s\n' "${TRUST_PROXY:-127.0.0.1,172.16.0.0/12}"
  printf 'INGEST_MQTT_USERNAME=%s\n' "$MQTT_USERNAME"
  printf 'EMQX_IP=172.21.0.4\nBIND_IP=172.21.0.3\nBRIDGE_IP=172.21.0.5\n'
} >"$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$OUT"
trap - EXIT
log "已写入 ${OUT}（600；仅输出键名，值不回显）"
log "键：BIND_API_IMAGE TZ POSTGRES_DB DB_APP_USER DB_APP_PASSWORD API_TOKEN_SECRET INTERNAL_TOKEN INGEST_MQTT_PASSWORD EMQX_API_KEY EMQX_API_SECRET EMQX_DASHBOARD__DEFAULT_PASSWORD EMQX_NODE__COOKIE MQTT_CALLBACK_ALLOW_CIDR TRUST_PROXY INGEST_MQTT_USERNAME EMQX_IP BIND_IP BRIDGE_IP"
log "下一步（人工确认窗口后）：见 deploy/production/README.md「切换步骤」"
