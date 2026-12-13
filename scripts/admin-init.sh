#!/usr/bin/env bash
# =============================================================================
# kids-cloud · 商家后台管理员初始化（只写 admins 表，**不写 demo 数据**）
#
# 与 admin-api 的 `npm run seed` 区别：
#   - seed：写超管 + 2 家庭/4 设备/订单/激活码等演示数据（仅本地/演示用）；
#   - 本脚本：生产/预发只创建（或重置）一个 superadmin 账号，不动业务表。
#
# 用法：
#   scripts/admin-init.sh                        # 创建超管 admin（已存在则退出 3）
#   scripts/admin-init.sh --force                # 重置密码（token_version+1，旧会话立即失效）
#   scripts/admin-init.sh --check                # 只检查 admins 表/账号是否存在（缺失→3）
#   scripts/admin-init.sh --username ops --display-name 运营超管
#   scripts/admin-init.sh --env-file /opt/kids-cloud/.env
#
# 密码来源（**不进 argv/日志**，优先环境变量）：
#   1) 环境变量 ADMIN_SEED_PASSWORD（推荐：`read -rs ADMIN_SEED_PASSWORD; export ...` 或 CI secret）
#   2) --env-file（默认 .env）中的 ADMIN_SEED_PASSWORD（.env 必须 600）
#   3) 交互终端下无密码时提示输入（不回显、二次确认）
#   非交互且无密码 → 退出 2（不会使用默认密码 123456）。
#
# 实现：密码经 stdin 交给**运行中的 admin 容器**用真实 @node-rs/argon2 生成 hash
#       （与登录校验同一实现），再经 psql stdin 写入；密码/hash 不打印、不进进程 argv。
#
# 退出码：0 成功；1 执行错误；2 参数/环境错误；3 账号已存在（未 --force）或 --check 缺失。
# =============================================================================
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${PROJECT_DIR}/.env"
COMPOSE_FILE="${PROJECT_DIR}/docker-compose.yml"

USERNAME="admin"
DISPLAY_NAME="超管"
FORCE=0
CHECK_ONLY=0
PASSWORD_FROM_STDIN=0

usage() { sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
log()  { printf '[%s] [admin-init] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
warn() { printf '[%s] [admin-init] WARN: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die()  { local code="${2:-1}"; printf '[%s] [admin-init][ERROR] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >&2; exit "$code"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file) [[ $# -ge 2 ]] || die "--env-file 需要路径" 2; ENV_FILE="$2"; shift 2 ;;
    --env-file=*) ENV_FILE="${1#*=}"; shift ;;
    --username) [[ $# -ge 2 ]] || die "--username 需要值" 2; USERNAME="$2"; shift 2 ;;
    --username=*) USERNAME="${1#*=}"; shift ;;
    --display-name) [[ $# -ge 2 ]] || die "--display-name 需要值" 2; DISPLAY_NAME="$2"; shift 2 ;;
    --display-name=*) DISPLAY_NAME="${1#*=}"; shift ;;
    --force) FORCE=1; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" 2 ;;
  esac
done

[[ "$ENV_FILE" == /* ]] || ENV_FILE="${PROJECT_DIR}/${ENV_FILE}"
[[ "$USERNAME" =~ ^[A-Za-z0-9_.-]{3,32}$ ]] || die "username 非法（3-32 位 [A-Za-z0-9_.-]）：${USERNAME}" 2
[[ ${#DISPLAY_NAME} -le 64 ]] || die "display-name 过长（≤64）" 2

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

# -----------------------------------------------------------------------------
# 1) 连接与 schema 前置检查（compose 模式）
# -----------------------------------------------------------------------------
command -v docker >/dev/null 2>&1 || die "未找到 docker（需要 docker compose 执行 psql/argon2）" 2
( cd "$PROJECT_DIR" && docker compose version >/dev/null 2>&1 ) || die "docker compose v2 不可用" 2
[[ -f "$COMPOSE_FILE" ]] || die "缺少 ${COMPOSE_FILE}" 2
PG_SUPER_USER="$(env_get POSTGRES_USER kids)"
PG_DB="$(env_get POSTGRES_DB kids)"
[[ "$PG_SUPER_USER" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "POSTGRES_USER 非法：${PG_SUPER_USER}" 2
[[ "$PG_DB" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "POSTGRES_DB 非法：${PG_DB}" 2

psql_run() { ( cd "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" exec -T postgres psql -v ON_ERROR_STOP=1 -U "$PG_SUPER_USER" -d "$PG_DB" "$@" ); }
sql_scalar() { psql_run -tAc "$1" | tr -d '[:space:]'; }

if [[ -z "$( cd "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" ps -q postgres 2>/dev/null | head -n1 )" ]]; then
  die "postgres 容器未运行：先执行 docker compose --env-file ${ENV_FILE} up -d postgres" 2
fi
psql_run -c 'SELECT 1' >/dev/null 2>&1 || die "无法连接 postgres（容器/角色/库名）" 1

admins_exists="$(sql_scalar "SELECT (to_regclass('public.admins') IS NOT NULL)")"
if [[ "$admins_exists" != "t" ]]; then
  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    log "admins 表不存在（需要先执行 scripts/admin-migrate.sh）"
    exit 3
  fi
  die "admins 表不存在：先执行 scripts/admin-migrate.sh 完成迁移" 3
fi

existing="$(sql_scalar "SELECT coalesce(id::text || '|' || role || '|' || status, '') FROM admins WHERE username = '${USERNAME}'")"
if [[ "$CHECK_ONLY" -eq 1 ]]; then
  if [[ -n "$existing" ]]; then
    log "账号 ${USERNAME} 已存在（${existing}）"
    exit 0
  fi
  log "账号 ${USERNAME} 不存在（可运行 scripts/admin-init.sh 创建）"
  exit 3
fi
if [[ -n "$existing" && "$FORCE" -eq 0 ]]; then
  log "账号 ${USERNAME} 已存在（${existing}）；如需重置密码请加 --force（会使该账号旧会话立即失效）"
  exit 3
fi

# -----------------------------------------------------------------------------
# 2) 读取密码（不进 argv；任何路径都不回显）
# -----------------------------------------------------------------------------
PASSWORD="${ADMIN_SEED_PASSWORD:-}"
if [[ -z "$PASSWORD" ]]; then
  PASSWORD="$(env_get ADMIN_SEED_PASSWORD '')"
fi
if [[ -z "$PASSWORD" ]]; then
  if [[ -t 0 ]]; then
    printf '设置 %s 的密码（≥12 位，输入不回显）：' "$USERNAME" >&2
    IFS= read -r -s PASSWORD; printf '\n' >&2
    printf '再次输入确认：' >&2
    IFS= read -r -s _confirm; printf '\n' >&2
    [[ "$PASSWORD" == "$_confirm" ]] || die "两次输入不一致" 2
    unset _confirm
  else
    die "未提供密码：设置环境变量 ADMIN_SEED_PASSWORD 或 --env-file 中配置（非交互模式不允许默认密码）" 2
  fi
fi
[[ ${#PASSWORD} -ge 12 ]] || die "密码长度不足：至少 12 位（建议 openssl rand -hex 16 生成）" 2
case "$PASSWORD" in
  123456|password|Password123|admin123456|changeme|change-me) die "密码过弱（禁止默认/常见密码）" 2 ;;
esac
git_placeholder="$(printf '%s' "$PASSWORD" | sed -e 's/[[:space:]]//g')"
[[ ${#git_placeholder} -eq ${#PASSWORD} ]] || die "密码不能包含空白字符" 2
unset git_placeholder

# -----------------------------------------------------------------------------
# 3) 在 admin 容器内用真实 @node-rs/argon2 生成 hash（密码经 stdin，不进 argv）
# -----------------------------------------------------------------------------
HASH_JS='const chunks=[];for await (const c of process.stdin)chunks.push(c);const pw=Buffer.concat(chunks).toString("utf8");if(!pw)process.exit(2);const url=new URL("src/security/hash.js","file://"+process.cwd()+"/").href;const {hashPassword}=await import(url);process.stdout.write(await hashPassword(pw));'

admin_cid="$( cd "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" ps -q admin 2>/dev/null | head -n1 || true )"
log "生成密码哈希（容器内 argon2id；密码不落盘）..."
if [[ -n "$admin_cid" ]]; then
  raw_hash="$(printf '%s' "$PASSWORD" | ( cd "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" exec -T admin node --input-type=module -e "$HASH_JS" ) 2>/dev/null || true)"
else
  log "admin 容器未运行：用一次性容器生成哈希（docker compose run --rm --no-deps）..."
  raw_hash="$(printf '%s' "$PASSWORD" | ( cd "$PROJECT_DIR" && docker compose --env-file "$ENV_FILE" run --rm --no-deps --entrypoint node admin --input-type=module -e "$HASH_JS" ) 2>/dev/null || true)"
fi
unset PASSWORD
HASH="$(printf '%s\n' "$raw_hash" | grep -oE '\$argon2id\$[^[:space:]]+' | tail -n1 || true)"
unset raw_hash
[[ -n "$HASH" && ${#HASH} -ge 50 ]] || die "argon2id hash 生成失败（检查 admin 镜像/容器；不要重试泄漏密码）" 1

# -----------------------------------------------------------------------------
# 4) 写入 admins 表（SQL 经 psql stdin；不打印 hash/密码）
# -----------------------------------------------------------------------------
sql_quote() { printf '%s' "$1" | sed "s/'/''/g"; }
USER_SQL="$(sql_quote "$USERNAME")"
DISPLAY_SQL="$(sql_quote "$DISPLAY_NAME")"
if [[ "$FORCE" -eq 1 ]]; then
  SQL="INSERT INTO admins (username, password_hash, display_name, role, status)
       VALUES ('${USER_SQL}', '${HASH}', '${DISPLAY_SQL}', 'superadmin', 'active')
       ON CONFLICT (username) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             display_name  = EXCLUDED.display_name,
             role          = 'superadmin',
             status        = 'active',
             token_version = admins.token_version + 1
       RETURNING id, username, role, status, token_version;"
else
  SQL="INSERT INTO admins (username, password_hash, display_name, role, status)
       VALUES ('${USER_SQL}', '${HASH}', '${DISPLAY_SQL}', 'superadmin', 'active')
       ON CONFLICT (username) DO NOTHING
       RETURNING id, username, role, status;"
fi
RESULT="$(printf '%s\n' "$SQL" | psql_run -tA -f - 2>/dev/null | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
unset SQL HASH
[[ -n "$RESULT" ]] || die "写入 admins 失败（可能账号已存在并发冲突；可用 --force 重置）" 1

log "✅ 管理员账号就绪：${RESULT}"
log "登录：https://\$ADMIN_HOST/ （用户名 ${USERNAME}；密码不显示）"
log "建议：立即用后台「操作员管理」/API 创建具名账号并分配最小角色；共享超管账号仅作应急。"
log "如密码曾出现在终端历史/聊天等，请用 scripts/admin-init.sh --force 重置。"
