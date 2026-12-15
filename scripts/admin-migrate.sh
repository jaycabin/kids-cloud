#!/usr/bin/env bash
# =============================================================================
# kids-cloud · 商家后台数据库迁移（幂等，admin-api/admin-web 生产接入用）
#
# 背景：postgres 官方镜像只在**空数据卷首次启动**时执行 /docker-entrypoint-initdb.d
#       （本仓库为 001_roles.sh → 002_schema.sql）；已有数据卷不会自动重跑 init，
#       因此 admin-api 需要的 admin_* 表必须用本脚本显式迁移。
#
# 本脚本按顺序执行（可重复运行）：
#   1) postgres/init/002_schema.sql   —— 仅当核心表 parents/devices 缺失时执行
#                                       （002 与契约 DDL 逐字一致、本身**非幂等**，已存在则跳过）
#   2) admin-api/sql/001_admin.sql    —— 全部 CREATE TABLE/INDEX IF NOT EXISTS，永远执行
#   2b) admin-api/sql/002_v15.sql     —— V1.5 增量表/ALTER（幂等），永远执行
#   2c) admin-api/sql/003_exam.sql    —— V1.8 试卷/题库表（幂等），永远执行
#   2d) admin-api/sql/004_telemetry.sql —— V1.8 遥测/事件/规则（幂等），永远执行
#   2e) admin-api/sql/005_ota_appver.sql —— V1.8 命令/OTA/APP 版本/设备 secret_version（幂等），永远执行
#   2f) admin-api/sql/006_telemetry_categories.sql —— T58 分类聚合 + 家长事件已读（幂等），永远执行
#   2g) admin-api/sql/007_parents_nickname.sql —— 家长注册昵称（幂等），永远执行
#   2h) admin-api/sql/008_command_jobs_ota_job.sql —— command_jobs.ota_job_id（幂等），永远执行
#   2i) admin-api/sql/009_register_rate.sql —— 注册 IP 限流持久化（幂等），永远执行
#   2j) admin-api/sql/010_email_auth.sql —— 邮箱认证/验证码/系统设置（幂等），永远执行
#   2d) admin-api/sql/004_telemetry.sql  —— V1.8 遥测/事件表（存在则执行，幂等）
#   2e) admin-api/sql/005_ota_appver.sql  —— V1.8 OTA/APP 版本/命令表（存在则执行，幂等）
#   3) GRANT 兜底：给 DB_APP_USER 补齐 public schema 的 DML/sequence 权限 + 默认权限
#      （001_roles.sh 的 ALTER DEFAULT PRIVILEGES 已覆盖常规路径；这里兜底历史卷/手工场景）
#
# 用法：
#   scripts/admin-migrate.sh                      # compose 模式（默认）：docker compose exec postgres psql
#   scripts/admin-migrate.sh --check              # 只检查：完整 → 0；缺失 → 3；错误 → 1
#   scripts/admin-migrate.sh --dry-run            # 只读检测 + 打印将执行的步骤
#   scripts/admin-migrate.sh --dsn "$PG_DSN"      # 连接串模式（需本机 psql；建议用环境变量避免密码进 argv）
#   ADMIN_MIGRATE_DSN=postgres://... scripts/admin-migrate.sh --dsn-env
#   scripts/admin-migrate.sh --env-file /opt/kids-cloud/.env
#   scripts/admin-migrate.sh --skip-grants        # 不做第 3 步（排障用）
#   scripts/admin-migrate.sh --force-core         # 强制重跑 002（非幂等，除非确定核心表缺失）
#
# 安全：
#   - compose 模式走容器内本地 socket + POSTGRES_USER（超级用户），不需要在 argv/环境里放密码；
#   - dsn 模式优先从环境变量读取连接串，**不打印 DSN/密码**；任何模式都不 echo 凭据；
#   - 迁移只做加法/幂等 DDL，不删表；**执行前建议先 ./scripts/backup-postgres.sh**。
# 退出码：0 成功/已是最新；1 执行错误；2 参数或环境错误；3 --check 发现缺失。
# =============================================================================
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${PROJECT_DIR}/.env"
COMPOSE_FILE="${PROJECT_DIR}/docker-compose.yml"
CORE_SQL="${PROJECT_DIR}/postgres/init/002_schema.sql"
ADMIN_SQL="${PROJECT_DIR}/admin-api/sql/001_admin.sql"
V15_SQL="${PROJECT_DIR}/admin-api/sql/002_v15.sql"
EXAM_SQL="${PROJECT_DIR}/admin-api/sql/003_exam.sql"
TELEMETRY_SQL="${PROJECT_DIR}/admin-api/sql/004_telemetry.sql"
OTA_APPVER_SQL="${PROJECT_DIR}/admin-api/sql/005_ota_appver.sql"
TELEMETRY_CATEGORIES_SQL="${PROJECT_DIR}/admin-api/sql/006_telemetry_categories.sql"
PARENTS_NICKNAME_SQL="${PROJECT_DIR}/admin-api/sql/007_parents_nickname.sql"
COMMAND_JOBS_OTA_SQL="${PROJECT_DIR}/admin-api/sql/008_command_jobs_ota_job.sql"
REGISTER_RATE_SQL="${PROJECT_DIR}/admin-api/sql/009_register_rate.sql"
EMAIL_AUTH_SQL="${PROJECT_DIR}/admin-api/sql/010_email_auth.sql"

# V1.8 增量迁移（004 telemetry / 005 ota_appver）：文件存在才执行/校验，
# 避免 cloud 任务尚未落地 SQL 时阻断既有环境；文件一旦加入即自动纳入 --check/apply。
V18_EXTRA_SQLS=()
V18_EXTRA_TABLES=()
for _f in "$PROJECT_DIR"/admin-api/sql/004_*.sql "$PROJECT_DIR"/admin-api/sql/005_*.sql; do
  [[ -r "$_f" ]] || continue
  V18_EXTRA_SQLS+=("$_f")
  case "$(basename "$_f")" in
    004_*) V18_EXTRA_TABLES+=(telemetry_raw telemetry_hourly telemetry_daily telemetry_dlq event_rules) ;;
    005_*) V18_EXTRA_TABLES+=(command_jobs ota_devices app_versions) ;;
  esac
done

MODE="compose"      # compose | dsn
DSN=""
CHECK_ONLY=0
DRY_RUN=0
SKIP_GRANTS=0
FORCE_CORE=0

ADMIN_TABLES=(admins orders activation_codes families_service renewals devices_admin_meta alerts admin_audit firmware ota_jobs content_banks tickets ticket_replies question_bank exam_templates exam_papers exam_attempts exam_events telemetry_raw telemetry_hourly telemetry_daily telemetry_dlq event_rules command_jobs ota_devices app_versions event_acks)
[[ ${#V18_EXTRA_TABLES[@]} -gt 0 ]] && ADMIN_TABLES+=("${V18_EXTRA_TABLES[@]}")

usage() { sed -n '2,34p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
log()  { printf '[%s] [admin-migrate] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
warn() { printf '[%s] [admin-migrate] WARN: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die()  { local code="${2:-1}"; printf '[%s] [admin-migrate][ERROR] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >&2; exit "$code"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) [[ $# -ge 2 ]] || die "--env-file 需要路径" 2; ENV_FILE="$2"; shift 2 ;;
    --env-file=*) ENV_FILE="${1#*=}"; shift ;;
    --compose) MODE="compose"; shift ;;
    --dsn) [[ $# -ge 2 ]] || die "--dsn 需要连接串" 2; MODE="dsn"; DSN="$2"; shift 2 ;;
    --dsn=*) MODE="dsn"; DSN="${1#*=}"; shift ;;
    --dsn-env) MODE="dsn"; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --skip-grants) SKIP_GRANTS=1; shift ;;
    --force-core) FORCE_CORE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" 2 ;;
  esac
done

[[ "$ENV_FILE" == /* ]] || ENV_FILE="${PROJECT_DIR}/${ENV_FILE}"

# 安全解析 .env（不做 shell 求值；只用于读角色/库名等非敏感项）
env_get() {
  local key="$1" def="${2:-}" line val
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

[[ -r "$CORE_SQL" ]] || die "缺少核心 schema：${CORE_SQL}" 2
[[ -r "$ADMIN_SQL" ]] || die "缺少 admin schema：${ADMIN_SQL}" 2
[[ -r "$V15_SQL" ]] || die "缺少 V1.5 schema：${V15_SQL}" 2
[[ -r "$EXAM_SQL" ]] || die "缺少 V1.8 exam schema：${EXAM_SQL}" 2
[[ -r "$TELEMETRY_SQL" ]] || die "缺少 V1.8 telemetry schema：${TELEMETRY_SQL}" 2
[[ -r "$OTA_APPVER_SQL" ]] || die "缺少 V1.8 OTA/APP schema：${OTA_APPVER_SQL}" 2
[[ -r "$TELEMETRY_CATEGORIES_SQL" ]] || die "缺少 T58 telemetry categories schema：${TELEMETRY_CATEGORIES_SQL}" 2
[[ -r "$PARENTS_NICKNAME_SQL" ]] || die "缺少 parents nickname schema：${PARENTS_NICKNAME_SQL}" 2
grep -q 'CREATE TABLE IF NOT EXISTS admins' "$ADMIN_SQL" \
  || die "admin-api/sql/001_admin.sql 未找到预期幂等 DDL（CREATE TABLE IF NOT EXISTS admins）" 2
grep -q 'CREATE TABLE IF NOT EXISTS firmware' "$V15_SQL" \
  || die "admin-api/sql/002_v15.sql 未找到预期幂等 DDL（CREATE TABLE IF NOT EXISTS firmware）" 2
grep -q 'CREATE TABLE IF NOT EXISTS question_bank' "$EXAM_SQL" \
  || die "admin-api/sql/003_exam.sql 未找到预期幂等 DDL（CREATE TABLE IF NOT EXISTS question_bank）" 2
grep -q 'CREATE TABLE IF NOT EXISTS telemetry_raw' "$TELEMETRY_SQL" \
  || die "admin-api/sql/004_telemetry.sql 未找到预期幂等 DDL（CREATE TABLE IF NOT EXISTS telemetry_raw）" 2
grep -q 'CREATE TABLE IF NOT EXISTS command_jobs' "$OTA_APPVER_SQL" \
  || die "admin-api/sql/005_ota_appver.sql 未找到预期幂等 DDL（CREATE TABLE IF NOT EXISTS command_jobs）" 2
grep -q 'ADD COLUMN IF NOT EXISTS top_categories' "$TELEMETRY_CATEGORIES_SQL" \
  || die "admin-api/sql/006_telemetry_categories.sql 未找到预期幂等 DDL（top_categories）" 2
grep -q 'ADD COLUMN IF NOT EXISTS nickname' "$PARENTS_NICKNAME_SQL" \
  || die "admin-api/sql/007_parents_nickname.sql 未找到预期幂等 DDL（nickname）" 2
[[ -r "$COMMAND_JOBS_OTA_SQL" ]] || die "缺少 command_jobs ota_job_id schema：${COMMAND_JOBS_OTA_SQL}" 2
grep -q 'ADD COLUMN IF NOT EXISTS ota_job_id' "$COMMAND_JOBS_OTA_SQL" \
  || die "admin-api/sql/008_command_jobs_ota_job.sql 未找到预期幂等 DDL（ota_job_id）" 2
[[ -r "$REGISTER_RATE_SQL" ]] || die "缺少 register rate schema：${REGISTER_RATE_SQL}" 2
grep -q 'CREATE TABLE IF NOT EXISTS register_rate_limits' "$REGISTER_RATE_SQL" \
  || die "admin-api/sql/009_register_rate.sql 未找到预期幂等 DDL（register_rate_limits）" 2
[[ -r "$EMAIL_AUTH_SQL" ]] || die "缺少 email auth schema：${EMAIL_AUTH_SQL}" 2
grep -q 'CREATE TABLE IF NOT EXISTS email_codes' "$EMAIL_AUTH_SQL" \
  || die "admin-api/sql/010_email_auth.sql 未找到预期幂等 DDL（email_codes）" 2
for _f in "${V18_EXTRA_SQLS[@]}"; do
  grep -qE 'CREATE TABLE IF NOT EXISTS|ALTER TABLE' "$_f" \
    || die "$(basename "$_f") 未找到预期幂等 DDL（CREATE TABLE IF NOT EXISTS / ALTER TABLE）" 2
done

# -----------------------------------------------------------------------------
# 连接方式：compose（默认）或 dsn
# -----------------------------------------------------------------------------
PG_SUPER_USER=""; PG_DB=""
PSQL_BASE=()

if [[ "$MODE" == "compose" ]]; then
  command -v docker >/dev/null 2>&1 || die "未找到 docker（compose 模式需要 docker compose exec）" 2
  ( cd "$PROJECT_DIR" && docker compose version >/dev/null 2>&1 ) \
    || die "docker compose v2 不可用" 2
  [[ -f "$COMPOSE_FILE" ]] || die "缺少 ${COMPOSE_FILE}" 2
  PG_SUPER_USER="$(env_get POSTGRES_USER kids)"
  PG_DB="$(env_get POSTGRES_DB kids)"
  [[ "$PG_SUPER_USER" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "POSTGRES_USER 非法：${PG_SUPER_USER}" 2
  [[ "$PG_DB" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "POSTGRES_DB 非法：${PG_DB}" 2
  if [[ -z "$( cd "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" ps -q postgres 2>/dev/null | head -n1 )" ]]; then
    die "postgres 容器未运行：先执行 docker compose --env-file ${ENV_FILE} up -d postgres" 2
  fi
  PSQL_BASE=(docker compose --env-file "$ENV_FILE" exec -T postgres psql -v ON_ERROR_STOP=1 -U "$PG_SUPER_USER" -d "$PG_DB")
else
  command -v psql >/dev/null 2>&1 || die "dsn 模式需要本机 psql（apt-get install -y postgresql-client）" 2
  if [[ -z "$DSN" ]]; then
    DSN="${ADMIN_MIGRATE_DSN:-${PG_MIGRATE_DSN:-}}"
  fi
  [[ -n "$DSN" ]] || die "dsn 模式需要连接串：--dsn、ADMIN_MIGRATE_DSN 或 PG_MIGRATE_DSN（建议用环境变量，避免密码进 argv）" 2
  PSQL_BASE=(psql "$DSN" -v ON_ERROR_STOP=1)
fi

run_psql() { "${PSQL_BASE[@]}" "$@"; }
sql_scalar() { run_psql -tAc "$1" | tr -d '[:space:]'; }
run_sql_file() { # file：用 stdin 喂给 psql，不要求容器内能看到仓库文件
  local file="$1"
  "${PSQL_BASE[@]}" -f - < "$file"
}

log "模式: ${MODE}  环境文件: ${ENV_FILE}  检查: ${CHECK_ONLY}  演练: ${DRY_RUN}"
log "连接自检 ..."
run_psql -c 'SELECT 1' >/dev/null 2>&1 || die "无法连接数据库（compose: 容器/角色；dsn: URL/网络/认证）" 1
log "连接正常"

# -----------------------------------------------------------------------------
# 只读检测：核心表 / admin 表
# -----------------------------------------------------------------------------
core_present="$(sql_scalar "SELECT (to_regclass('public.parents') IS NOT NULL AND to_regclass('public.devices') IS NOT NULL)")"
[[ "$core_present" == "t" ]] || core_present="f"

MISSING_TABLES=()
for t in "${ADMIN_TABLES[@]}"; do
  v="$(sql_scalar "SELECT (to_regclass('public.${t}') IS NOT NULL)")"
  [[ "$v" == "t" ]] || MISSING_TABLES+=("$t")
done

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  log "核心表（parents/devices）：$([[ "$core_present" == "t" ]] && echo 存在 || echo 缺失)"
  if [[ ${#MISSING_TABLES[@]} -eq 0 ]]; then
    log "admin 表：${#ADMIN_TABLES[@]}/${#ADMIN_TABLES[@]} 存在（${ADMIN_TABLES[*]}）"
    log "✅ schema 完整，无需迁移"
    exit 0
  fi
  log "admin 表缺失 ${#MISSING_TABLES[@]} 个：${MISSING_TABLES[*]}"
  [[ "$core_present" != "t" ]] && log "提示：核心表也缺失，需要先执行 002_schema.sql"
  log "需要执行迁移：scripts/admin-migrate.sh"
  exit 3
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  if [[ "$core_present" != "t" || "$FORCE_CORE" -eq 1 ]]; then
    if [[ "$FORCE_CORE" -eq 1 ]]; then
      log "[dry-run] 将执行 ${CORE_SQL}（--force-core）"
    else
      log "[dry-run] 将执行 ${CORE_SQL}（核心表缺失）"
    fi
  else
    log "[dry-run] 跳过 002_schema.sql（核心表已存在；002 非幂等）"
  fi
  log "[dry-run] 将执行 ${ADMIN_SQL}（幂等，${#MISSING_TABLES[@]} 张 admin 表缺失）"
  for _f in "${V18_EXTRA_SQLS[@]}"; do
    log "[dry-run] 将执行 $(basename "$_f")（存在即执行，幂等）"
  done
  if [[ "$SKIP_GRANTS" -eq 0 ]]; then
    log "[dry-run] 将给 $(env_get DB_APP_USER kids_app) 补齐 GRANT/默认权限"
  fi
  exit 0
fi

# -----------------------------------------------------------------------------
# 1) 核心 schema（仅缺失时；002 与契约 DDL 逐字一致且非幂等）
# -----------------------------------------------------------------------------
if [[ "$core_present" != "t" || "$FORCE_CORE" -eq 1 ]]; then
  log "执行核心 schema：${CORE_SQL} ..."
  run_sql_file "$CORE_SQL" || die "核心 schema 执行失败（002_schema.sql）" 1
  log "核心 schema 完成（parents/devices 等）"
  core_present=$(sql_scalar "SELECT (to_regclass('public.parents') IS NOT NULL AND to_regclass('public.devices') IS NOT NULL)")
  [[ "$core_present" == "t" ]] || die "002_schema.sql 执行后核心表仍缺失" 1
else
  log "跳过核心 schema（parents/devices 已存在；已有卷不重跑 002）"
fi

# -----------------------------------------------------------------------------
# 2) admin schema（幂等，永远执行以补齐新增表/索引）
# -----------------------------------------------------------------------------
log "执行 admin schema：${ADMIN_SQL} ..."
run_sql_file "$ADMIN_SQL" || die "admin schema 执行失败（admin-api/sql/001_admin.sql）" 1
log "admin schema 完成"
log "执行 V1.5 schema：${V15_SQL} ..."
run_sql_file "$V15_SQL" || die "V1.5 schema 执行失败（admin-api/sql/002_v15.sql）" 1
log "V1.5 schema 完成"
log "执行 V1.8 exam schema：${EXAM_SQL} ..."
run_sql_file "$EXAM_SQL" || die "V1.8 exam schema 执行失败（admin-api/sql/003_exam.sql）" 1
log "V1.8 exam schema 完成"
log "执行 V1.8 telemetry schema：${TELEMETRY_SQL} ..."
run_sql_file "$TELEMETRY_SQL" || die "V1.8 telemetry schema 执行失败（admin-api/sql/004_telemetry.sql）" 1
log "V1.8 telemetry schema 完成"
log "执行 V1.8 OTA/APP schema：${OTA_APPVER_SQL} ..."
run_sql_file "$OTA_APPVER_SQL" || die "V1.8 OTA/APP schema 执行失败（admin-api/sql/005_ota_appver.sql）" 1
log "V1.8 OTA/APP schema 完成"
log "执行 T58 telemetry categories schema：${TELEMETRY_CATEGORIES_SQL} ..."
run_sql_file "$TELEMETRY_CATEGORIES_SQL" || die "T58 telemetry categories schema 执行失败（admin-api/sql/006_telemetry_categories.sql）" 1
log "T58 telemetry categories schema 完成"
log "执行 parents nickname schema：${PARENTS_NICKNAME_SQL} ..."
run_sql_file "$PARENTS_NICKNAME_SQL" || die "parents nickname schema 执行失败（admin-api/sql/007_parents_nickname.sql）" 1
log "parents nickname schema 完成"
log "执行 command_jobs ota_job_id schema：${COMMAND_JOBS_OTA_SQL} ..."
run_sql_file "$COMMAND_JOBS_OTA_SQL" || die "command_jobs ota_job_id schema 执行失败（admin-api/sql/008_command_jobs_ota_job.sql）" 1
log "command_jobs ota_job_id schema 完成"
log "执行 register rate schema：${REGISTER_RATE_SQL} ..."
run_sql_file "$REGISTER_RATE_SQL" || die "register rate schema 执行失败（admin-api/sql/009_register_rate.sql）" 1
log "register rate schema 完成"
log "执行 email auth schema：${EMAIL_AUTH_SQL} ..."
run_sql_file "$EMAIL_AUTH_SQL" || die "email auth schema 执行失败（admin-api/sql/010_email_auth.sql）" 1
log "email auth schema 完成"
for _f in "${V18_EXTRA_SQLS[@]}"; do
  log "执行 V1.8 增量 schema：$(basename "$_f") ..."
  run_sql_file "$_f" || die "V1.8 增量 schema 执行失败（$(basename "$_f")）" 1
done

# -----------------------------------------------------------------------------
# 3) GRANT 兜底（给应用角色最小权限；失败即报错，避免"迁移成功但 API 无权限"）
# -----------------------------------------------------------------------------
if [[ "$SKIP_GRANTS" -eq 0 ]]; then
  APP_ROLE="$(env_get DB_APP_USER kids_app)"
  [[ "$APP_ROLE" =~ ^[A-Za-z_][A-Za-z0-9_]{0,62}$ ]] || die "DB_APP_USER 非法：${APP_ROLE}" 2
  role_exists="$(sql_scalar "SELECT (SELECT count(*) FROM pg_roles WHERE rolname = '${APP_ROLE}') > 0")"
  if [[ "$role_exists" == "t" ]]; then
    log "补齐 ${APP_ROLE} 的 GRANT/默认权限 ..."
    run_psql -v ON_ERROR_STOP=1 -v app_role="$APP_ROLE" -f - >/dev/null <<'EOSQL' || die "GRANT 失败（应用角色 ${APP_ROLE}）" 1
BEGIN;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"app_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"app_role";
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app_role";
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO :"app_role";
COMMIT;
EOSQL
    log "GRANT 完成"
  else
    warn "应用角色 ${APP_ROLE} 不存在（新装环境应先由 postgres/init/001_roles.sh 创建；跳过 GRANT）"
  fi
fi

# -----------------------------------------------------------------------------
# 4) 迁移后校验
# -----------------------------------------------------------------------------
FINAL_MISSING=()
for t in "${ADMIN_TABLES[@]}"; do
  v="$(sql_scalar "SELECT (to_regclass('public.${t}') IS NOT NULL)")"
  [[ "$v" == "t" ]] || FINAL_MISSING+=("$t")
done
if [[ ${#FINAL_MISSING[@]} -gt 0 ]]; then
  die "迁移后仍有表缺失：${FINAL_MISSING[*]}" 1
fi
TOTAL_TABLES="$(sql_scalar "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")"
log "✅ 迁移完成：核心表存在，admin/exam 表 ${#ADMIN_TABLES[@]}/${#ADMIN_TABLES[@]} 存在（public schema 共 ${TOTAL_TABLES} 张表）"
log "下一步：初始化超管账号 → scripts/admin-init.sh（或 staging 用 ADMIN_SEED 流程）；"
log "        健康检查 → curl -fsS https://\$ADMIN_HOST/api/admin/health；回滚/备份见 docs/09 §6/§3.5"
