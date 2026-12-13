#!/usr/bin/env bash
# =============================================================================
# kids-cloud · PostgreSQL 逻辑备份（pg_dump -Fc）
#
# 契约依据：§7「备份保留 14 天」/ A17。
# 设计要点：
#   - 在 postgres 容器内执行 pg_dump（容器内本地 socket 认证，无需密码），
#     宿主只落盘归档文件，不把 DB 密码写进任何文件/命令行
#   - 自定义格式 -Fc：支持并行/选择性恢复，pg_restore --list 可做完整性校验
#   - 先写 .tmp，校验通过后再 mv，避免半截文件被当成可用备份
#   - umask 077：备份含 argon2id 哈希与审计数据，权限必须收敛
#   - 失败立即非零退出（set -Eeuo pipefail），并清理本次临时文件
#   - 保留 14 天（BACKUP_RETENTION_DAYS 可覆盖），删除的是宿主 ./backups 下文件
#
# 用法：
#   ./scripts/backup-postgres.sh            # 正常备份（backups/kids-<UTC时间戳>.dump）
#   ./scripts/backup-postgres.sh --list     # 列出已有备份与大小（不执行备份）
#   BACKUP_DIR=/data/backups ./scripts/backup-postgres.sh
# 建议 crontab（每日 03:17）：
#   17 3 * * * cd /opt/kids-cloud && ./scripts/backup-postgres.sh >> backups/cron.log 2>&1
# =============================================================================
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-${PROJECT_DIR}/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
PSQL_USER="${PG_DUMP_USER:-}" # 空则从 .env 读取 POSTGRES_USER
PSQL_DB="${PG_DB_NAME:-}"     # 空则从 .env 读取 POSTGRES_DB

TS="$(date -u +%Y%m%dT%H%M%SZ)"
DUMP_BASE="kids-${TS}"
DUMP_FILE="${BACKUP_DIR}/${DUMP_BASE}.dump"
LOG_FILE="${BACKUP_DIR}/backup-${TS}.log"
TMP_FILE="${DUMP_FILE}.tmp"

log() { printf '[%s] [backup] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { printf '[%s] [backup][ERROR] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; exit 1; }
cleanup() {
  local rc=$?
  [[ -f "$TMP_FILE" ]] && rm -f -- "$TMP_FILE"
  if [[ $rc -ne 0 ]]; then
    printf '[%s] [backup][ERROR] 备份失败 (exit=%s)，已清理临时文件\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$rc" >&2
  fi
}
trap cleanup EXIT

usage() {
  sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

list_backups() {
  local dir="${BACKUP_DIR%/}"
  if [[ ! -d "$dir" ]]; then
    printf '尚无备份目录: %s\n' "$dir"
    return 0
  fi
  printf '%-44s %9s  %s\n' 'FILE' 'SIZE' 'MTIME(UTC)'
  local f
  while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    printf '%-44s %9s  %s\n' "$(basename "$f")" "$(du -h "$f" | cut -f1)" \
      "$(date -u -r "$f" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)"
  done < <(find "$dir" -maxdepth 1 -type f -name '*.dump' | sort)
}

env_get() { # env_get <key> <default> —— 从 .env 只取单行 KEY=VALUE，不做 shell 求值
  local key="$1" def="${2:-}" line=""
  if [[ -f "${PROJECT_DIR}/.env" ]]; then
    line="$(grep -E "^[[:space:]]*${key}=" "${PROJECT_DIR}/.env" | tail -n1 || true)"
  fi
  if [[ -n "$line" ]]; then
    printf '%s' "${line#*=}" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//'
  else
    printf '%s' "$def"
  fi
}

run_compose() { ( cd -- "${PROJECT_DIR}" && docker compose "$@" ); }

main() {
  case "${1:-}" in
    --list|-l) list_backups; exit 0 ;;
    -h|--help) usage; exit 0 ;;
    "") ;;
    *) usage; die "未知参数: $1（仅支持 --list / --help）" ;;
  esac
  command -v docker >/dev/null 2>&1 || die "未找到 docker 命令"
  [[ -f "${PROJECT_DIR}/docker-compose.yml" ]] || die "未找到 ${PROJECT_DIR}/docker-compose.yml"
  [[ -f "${PROJECT_DIR}/.env" ]] || die "未找到 .env（先 cp .env.example .env 并填写）"

  PSQL_USER="${PSQL_USER:-$(env_get POSTGRES_USER kids)}"
  PSQL_DB="${PSQL_DB:-$(env_get POSTGRES_DB kids)}"
  [[ -n "$PSQL_USER" && -n "$PSQL_DB" ]] || die "无法确定 pg_dump 用户/库名"

  mkdir -p -- "${BACKUP_DIR}"
  # 之后所有输出同时写日志文件
  exec > >(tee -a "$LOG_FILE") 2>&1

  log "备份开始：db=${PSQL_DB} user=${PSQL_USER} → ${DUMP_FILE}"

  # 1) 服务必须在线
  local running
  running="$(run_compose ps --status running --services 2>/dev/null | grep -x "${POSTGRES_SERVICE}" || true)"
  [[ -n "$running" ]] || die "postgres 服务未运行（docker compose up -d 后重试）"

  # 2) 记录环境信息，便于恢复时核对版本
  log "postgres 版本：$(run_compose exec -T "${POSTGRES_SERVICE}" postgres --version 2>/dev/null || echo unknown)"
  local dbsize
  dbsize="$(run_compose exec -T "${POSTGRES_SERVICE}" \
    psql -v ON_ERROR_STOP=1 -U "$PSQL_USER" -d "$PSQL_DB" -tAc \
    "SELECT pg_size_pretty(pg_database_size(current_database()))" 2>/dev/null || echo unknown)"
  log "当前库大小：${dbsize}"

  # 3) pg_dump -Fc 到临时文件（-T 关闭 TTY；--no-owner/--no-privileges 便于跨环境恢复）
  local dump_start
  dump_start="$(date +%s)"
  run_compose exec -T "${POSTGRES_SERVICE}" \
    pg_dump -Fc --no-owner --no-privileges -U "$PSQL_USER" -d "$PSQL_DB" \
    > "$TMP_FILE" || die "pg_dump 执行失败"
  [[ -s "$TMP_FILE" ]] || die "pg_dump 输出为空（$TMP_FILE）"

  # 4) 校验归档：pg_restore --list 能解析即结构完整（失败必非零退出）
  local obj_count
  obj_count="$(run_compose exec -T "${POSTGRES_SERVICE}" pg_restore --list < "$TMP_FILE" 2>/dev/null | grep -cE '^[0-9]+;' || true)"
  [[ "$obj_count" =~ ^[0-9]+$ ]] || obj_count=0
  [[ "$obj_count" -gt 0 ]] || die "归档校验失败：pg_restore --list 未解析出任何对象"

  # 5) 原子落盘 + sha256（恢复脚本会复核）
  mv -- "$TMP_FILE" "$DUMP_FILE"
  local sha
  if command -v sha256sum >/dev/null 2>&1; then
    sha="$(sha256sum "$DUMP_FILE" | awk '{print $1}')"
  else
    sha="$(openssl dgst -sha256 -r "$DUMP_FILE" | awk '{print $1}')"
  fi
  printf '%s  %s\n' "$sha" "$(basename "$DUMP_FILE")" > "${DUMP_FILE}.sha256"

  local dump_secs=$(( $(date +%s) - dump_start ))
  log "备份完成：$(basename "$DUMP_FILE") size=$(du -h "$DUMP_FILE" | cut -f1) objects=${obj_count} sha256=${sha} 用时=${dump_secs}s"

  # 6) 保留 14 天（只清理本目录内符合命名规则的旧文件）
  local deleted=0
  while IFS= read -r -d '' f; do
    rm -f -- "$f"; deleted=$((deleted + 1))
  done < <(find "$BACKUP_DIR" -maxdepth 1 -type f \
             \( -name 'kids-*.dump' -o -name 'kids-*.dump.sha256' -o -name 'backup-*.log' -o -name 'postgres-*.dump' -o -name 'postgres-*.dump.sha256' \) \
             -mtime +"${RETENTION_DAYS}" -print0)
  log "保留策略：>${RETENTION_DAYS} 天已清理 ${deleted} 个文件；当前备份数 $(find "$BACKUP_DIR" -maxdepth 1 -name 'kids-*.dump' -type f | wc -l)"
  log "备份成功"
}

main "$@"
