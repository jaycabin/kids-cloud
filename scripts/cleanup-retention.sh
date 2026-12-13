#!/usr/bin/env bash
# =============================================================================
# kids-cloud · 数据保留清理（audit_log 90 天 / auth_failures 7 天）
#
# 契约 §7：audit_log 保留 90 天；auth_failures 为短期风控数据。
# 建议 cron（每日 03:30，排在 03:15 备份之后）：
#   30 3 * * * cd /opt/kids-cloud && ./scripts/cleanup-retention.sh >> backups/retention.log 2>&1
#
# 用法：
#   ./scripts/cleanup-retention.sh                 # 执行删除（默认 audit 90 天、failures 7 天）
#   ./scripts/cleanup-retention.sh --dry-run       # 只统计将删除的行数，不删除
#   ./scripts/cleanup-retention.sh --audit-days 180 --failures-days 7
#   ./scripts/cleanup-retention.sh --help
#
# 依赖：docker compose 项目目录、postgres 服务名（默认 postgres，可用 PG_SERVICE 覆盖）
# 安全：只 DELETE 旧行，不 DROP/TRUNCATE；删除前打印各表将影响行数；错误非零退出。
# =============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

# 读取 .env（compose 变量；缺失时用默认值）。仅提取需要的变量，不 source 外部不受控文件。
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

AUDIT_DAYS=90
FAILURES_DAYS=7
DRY_RUN=0
PG_SERVICE="${PG_SERVICE:-postgres}"

usage() {
  cat <<'EOF'
用法: cleanup-retention.sh [--dry-run] [--audit-days N] [--failures-days N] [--help]
  --dry-run          只统计，不删除
  --audit-days N     audit_log 保留天数（默认 90；也支持 --audit-days=N）
  --failures-days N  auth_failures 保留天数（默认 7；也支持 --failures-days=N）
EOF
}

log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --help|-h) usage; exit 0 ;;
    --audit-days) [ $# -ge 2 ] || die "--audit-days 需要值"; AUDIT_DAYS="$2"; shift 2 ;;
    --audit-days=*) AUDIT_DAYS="${1#*=}"; shift ;;
    --failures-days) [ $# -ge 2 ] || die "--failures-days 需要值"; FAILURES_DAYS="$2"; shift 2 ;;
    --failures-days=*) FAILURES_DAYS="${1#*=}"; shift ;;
    *) usage; die "未知参数: $1" ;;
  esac
done
[[ "$AUDIT_DAYS" =~ ^[0-9]+$ ]] || die "--audit-days 必须是整数"
[[ "$FAILURES_DAYS" =~ ^[0-9]+$ ]] || die "--failures-days 必须是整数"

command -v docker >/dev/null 2>&1 || die "未找到 docker"
docker compose version >/dev/null 2>&1 || die "docker compose v2 不可用"
docker compose ps --status running --services 2>/dev/null | grep -qx "$PG_SERVICE" \
  || die "postgres 服务未运行（docker compose ps --status running --services）"

# 以数据库超级用户执行（清理是运维动作，不走 kids_app 最小权限角色）
SQL=$(cat <<'EOSQL'
\pset pager off
\pset tuples_only on
\pset format unaligned
EOSQL
)

count_sql() {
  local table="$1" col="$2" days="$3"
  printf "SELECT count(*) FROM %s WHERE %s < now() - make_interval(days => :days);" "$table" "$col"
}

log "数据保留清理开始（audit_log ${AUDIT_DAYS} 天 / auth_failures ${FAILURES_DAYS} 天，dry-run=${DRY_RUN}）"

for spec in "audit_log ts $AUDIT_DAYS" "auth_failures updated_at $FAILURES_DAYS"; do
  set -- $spec
  table="$1"; col="$2"; days="$3"
  q="$(count_sql "$table" "$col" "$days")"
  n=$(docker compose exec -T "$PG_SERVICE" \
        psql -U "${POSTGRES_USER:-kids}" -d "${POSTGRES_DB:-kids}" \
             -v days="$days" -t -A -c "$q")
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] ${table}: 将删除 ${n} 行（> ${days} 天）"
  else
    d="WITH d AS (DELETE FROM ${table} WHERE ${col} < now() - make_interval(days => :days) RETURNING 1) SELECT count(*) FROM d;"
    n=$(docker compose exec -T "$PG_SERVICE" \
          psql -U "${POSTGRES_USER:-kids}" -d "${POSTGRES_DB:-kids}" \
               -v days="$days" -t -A -c "$d")
    log "${table}: 已删除 ${n} 行（> ${days} 天）"
  fi
done

log "完成。可用表大小：docker compose exec postgres psql -U kids -d kids -c \"select relname, pg_size_pretty(pg_total_relation_size(oid)) from pg_class where relname in ('audit_log','auth_failures');\""
