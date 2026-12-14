#!/usr/bin/env bash
# =============================================================================
# 生产 postgres 备份（pg_dump -Fc + sha256 + pg_restore --list 校验 + 保留期）
# 只读数据库；备份写本地目录（600）；不打印密码（容器内用 POSTGRES_USER 本地 socket）。
#
# 用法：scripts/backup-postgres.sh [--list]
#   BACKUP_DIR=/var/backups/kids-cloud  RETENTION_DAYS=14  CONTAINER=kids-admin-postgres
# 建议 cron（root）：15 3 * * * /opt/1panel/docker/compose/kids-cloud/scripts/backup-postgres.sh >> /var/backups/kids-cloud/cron.log 2>&1
# 注意：备份目录与数据库同盘；重要节点请再异地/对象存储加密拷贝一份。
# =============================================================================
set -Eeuo pipefail

CONTAINER="${CONTAINER:-kids-admin-postgres}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/kids-cloud}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="${BACKUP_DIR}/kids-${STAMP}.dump"

log() { printf '[backup][%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { printf '[backup][ERROR] %s\n' "$*" >&2; exit 1; }

if [[ "${1:-}" == "--list" ]]; then
  ls -lh "$BACKUP_DIR"/kids-*.dump 2>/dev/null || { echo "（无备份）"; exit 0; }
  exit 0
fi

[[ "$(id -u)" -eq 0 ]] || die "需要 root（docker exec 与 600 备份目录）"
command -v docker >/dev/null 2>&1 || die "未找到 docker"
docker inspect "$CONTAINER" >/dev/null 2>&1 || die "容器不存在：${CONTAINER}"
[[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" == 'true' ]] || die "容器未运行：${CONTAINER}"
mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"

# 磁盘余量保护（生产盘 96% 时先清盘，避免写满导致 pg_dump 失败）
avail_kb="$(df -Pk "$BACKUP_DIR" | awk 'NR==2{print $4}')"
[[ "$avail_kb" -ge 512000 ]] || die "备份盘剩余空间 <500MB（${avail_kb}KB）；先清理磁盘（本机盘曾 96%）"

umask 077
tmp="${FILE}.tmp"
log "pg_dump ${CONTAINER}（-Fc；容器内本地 socket，无密码入 argv）..."
if ! docker exec "$CONTAINER" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' >"$tmp"; then
  rm -f "$tmp"; die "pg_dump 失败"
fi
mv -f "$tmp" "$FILE"
chmod 600 "$FILE"
sha256sum "$FILE" >"${FILE}.sha256"
chmod 600 "${FILE}.sha256"

# 校验：能读出对象目录（不真正恢复）
if ! docker exec -i "$CONTAINER" pg_restore --list <"$FILE" >/dev/null 2>&1; then
  rm -f "$FILE" "${FILE}.sha256"; die "备份校验失败（pg_restore --list 不可读）"
fi
entries="$(docker exec -i "$CONTAINER" pg_restore --list <"$FILE" 2>/dev/null | grep -cE 'TABLE DATA' || true)"
log "✅ ${FILE}（$(du -h "$FILE" | cut -f1)，sha256=$(cut -d' ' -f1 "${FILE}.sha256" | cut -c1-12)…，TABLE DATA=${entries}）"

# 保留期清理
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'kids-*.dump' -o -name 'kids-*.dump.sha256' \) -mtime +"$RETENTION_DAYS" -delete 2>/dev/null || true
log "保留期 ${RETENTION_DAYS} 天；当前备份数：$(ls -1 "$BACKUP_DIR"/kids-*.dump 2>/dev/null | wc -l)"
log "恢复（危险，需维护窗口）：见 deploy/production/README.md「备份与恢复」"
