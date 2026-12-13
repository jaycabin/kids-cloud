#!/usr/bin/env bash
# =============================================================================
# kids-cloud · PostgreSQL 恢复（pg_restore）——危险操作，二次确认
#
# 契约依据：§7 数据保留 / A17「备份恢复后数据一致、服务可用」。
#
# 安全设计：
#   1) 必须显式传第二个位置参数 RESTORE，且交互终端下还要再输入一次 RESTORE
#   2) 恢复前自动做一次"恢复前快照"（pre-restore-*.dump），用于回滚演练
#   3) 校验 .sha256（若存在）与 pg_restore --list，损坏归档直接拒绝
#   4) 停止 bind-api 写入 → 终止残留连接 → 单事务 pg_restore（失败整体回滚）
#   5) 无论成功失败都尝试重新拉起 bind-api；失败时打印回滚命令
#
# 回滚演练（务必先在生产演练一次；建议在 staging 先跑）：
#   ./scripts/restore-postgres.sh backups/pre-restore-<ts>.dump RESTORE
# 即"用恢复前快照再恢复一次"，验证备份链路可用。
#
# 用法（显式意图 + 交互二次确认，防手滑）：
#   ./scripts/restore-postgres.sh backups/kids-<ts>.dump RESTORE
#   ./scripts/restore-postgres.sh backups/kids-<ts>.dump RESTORE --yes   # 非交互（受控自动化）
#   ./scripts/restore-postgres.sh backups/kids-<ts>.dump --yes           # 同上（兼容 docs/08 写法）
# 注意：本脚本只恢复当前 compose 栈；docs/08 的 --target-port 演练参数未实现，见 §11。
# =============================================================================
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-${PROJECT_DIR}/backups}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
APP_SERVICE="${APP_SERVICE:-bind-api}"
PSQL_USER="${PG_DUMP_USER:-}"
PSQL_DB="${PG_DB_NAME:-}"
ASSUME_YES=0

log() { printf '[%s] [restore] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { printf '[%s] [restore][ERROR] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法: restore-postgres.sh <dump 文件> RESTORE [--yes]
      restore-postgres.sh <dump 文件> --yes           # 受控自动化（等价于显式确认）

  <dump 文件>   backup-postgres.sh 生成的 kids-*.dump（或 pre-restore-*.dump / postgres-*.dump）
  RESTORE       字面量，二次确认参数（防手滑；也可只用 --yes 表达确认意图）
  --yes         跳过交互式二次确认（仅用于受控自动化）

注意：
  - 本脚本只恢复"当前 compose 栈"的库；docs/08 里的 --target-port 演练参数未实现，
    恢复演练/回滚请用本脚本自动生成的 pre-restore-*.dump（见 docs/03 §11）。
  - 环境变量覆盖：BACKUP_DIR / POSTGRES_SERVICE / APP_SERVICE / PG_DUMP_USER / PG_DB_NAME
EOF
}

env_get() { # 从 .env 只取单行 KEY=VALUE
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

APP_STOPPED=0
SNAPSHOT_DONE=0
on_exit() {
  local rc=$?
  if [[ "$APP_STOPPED" -eq 1 ]]; then
    log "重新拉起 ${APP_SERVICE} ..."
    run_compose start "${APP_SERVICE}" >/dev/null 2>&1 || log "警告：${APP_SERVICE} 启动失败，请手工 docker compose up -d ${APP_SERVICE}"
  fi
  if [[ $rc -ne 0 ]]; then
    printf '[%s] [restore][ERROR] 恢复失败 (exit=%s)\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$rc" >&2
    if [[ "$SNAPSHOT_DONE" -eq 1 ]]; then
      printf '  回滚：./scripts/restore-postgres.sh <本次生成的 pre-restore-*.dump> RESTORE --yes\n' >&2
    else
      printf '  未进入恢复阶段，当前库未被修改（无需回滚）。\n' >&2
    fi
  fi
}
trap on_exit EXIT

main() {
  # ---- 参数解析（顺序无关；显式意图 = RESTORE 位置参数 或 --yes）----
  DUMP_FILE=""
  CONFIRM_ARG=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --yes)   ASSUME_YES=1 ;;
      --target-port)
        usage
        die "暂不支持 --target-port（本脚本只恢复当前 compose 栈）；恢复演练做法见 docs/03 §11" 2 ;;
      -h|--help) usage; exit 0 ;;
      RESTORE) CONFIRM_ARG="RESTORE" ;;
      --*)     usage; die "未知参数: $1" 2 ;;
      *)
        if [[ -z "$DUMP_FILE" ]]; then
          DUMP_FILE="$1"
        elif [[ -z "$CONFIRM_ARG" ]]; then
          CONFIRM_ARG="$1"
        else
          usage; die "多余参数: $1" 2
        fi
        ;;
    esac
    shift
  done
  [[ -n "$DUMP_FILE" ]] || { usage; die "缺少 dump 文件参数" 2; }
  [[ -z "$CONFIRM_ARG" || "$CONFIRM_ARG" == "RESTORE" ]] \
    || { usage; die "第二个位置参数必须是 RESTORE（防止误操作）" 2; }
  [[ "$CONFIRM_ARG" == "RESTORE" || "$ASSUME_YES" -eq 1 ]] \
    || { usage; die "必须显式传 RESTORE 或 --yes（二次确认意图）" 2; }

  [[ -f "$DUMP_FILE" ]] || die "备份文件不存在: $DUMP_FILE"
  case "$(basename "$DUMP_FILE")" in
    kids-*.dump|postgres-*.dump|pre-restore-*.dump) ;;
    *) die "只接受 kids-*.dump / postgres-*.dump / pre-restore-*.dump 归档" ;;
  esac

  command -v docker >/dev/null 2>&1 || die "未找到 docker 命令"
  [[ -f "${PROJECT_DIR}/.env" ]] || die "未找到 .env"
  PSQL_USER="${PSQL_USER:-$(env_get POSTGRES_USER kids)}"
  PSQL_DB="${PSQL_DB:-$(env_get POSTGRES_DB kids)}"

  log "目标库: ${PSQL_DB}@postgres  归档: ${DUMP_FILE}"
  log "!!! 该操作会用归档覆盖当前数据库（--clean --if-exists）!!!"

  if [[ "$ASSUME_YES" -ne 1 ]]; then
    [[ -t 0 ]] || die "非交互环境必须显式加 --yes（或人工在终端执行）"
    printf '确认恢复？此操作会覆盖 %s 数据库。输入 RESTORE 继续: ' "$PSQL_DB"
    read -r answer
    [[ "$answer" == "RESTORE" ]] || die "已取消（输入不匹配）"
  fi

  # ---- 归档校验 ----
  if [[ -f "${DUMP_FILE}.sha256" ]]; then
    log "校验 sha256 ..."
    ( cd -- "$(dirname -- "$DUMP_FILE")" && sha256sum -c --status "$(basename "${DUMP_FILE}").sha256" ) \
      || die "sha256 校验失败，归档可能损坏（拒绝恢复）"
  else
    log "警告：未找到 ${DUMP_FILE}.sha256，跳过校验和（建议重新备份）"
  fi
  log "校验归档结构（pg_restore --list）..."
  run_compose exec -T "${POSTGRES_SERVICE}" pg_restore --list < "$DUMP_FILE" >/dev/null \
    || die "pg_restore --list 解析失败，归档不可用"

  # ---- 恢复前快照（回滚依据）----
  mkdir -p -- "${BACKUP_DIR}"
  local ts pre_dump
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  pre_dump="${BACKUP_DIR}/pre-restore-${ts}.dump"
  log "生成恢复前快照: ${pre_dump}"
  run_compose exec -T "${POSTGRES_SERVICE}" \
    pg_dump -Fc --no-owner --no-privileges -U "$PSQL_USER" -d "$PSQL_DB" > "$pre_dump" \
    || die "恢复前快照失败，已停止（当前库未被修改）"
  [[ -s "$pre_dump" ]] || die "恢复前快照为空，已停止"
  if command -v sha256sum >/dev/null 2>&1; then
    ( cd -- "$BACKUP_DIR" && sha256sum "$(basename "$pre_dump")" > "$(basename "$pre_dump").sha256" )
  fi
  SNAPSHOT_DONE=1
  log "快照完成：$(basename "$pre_dump")（回滚就用它）"

  # ---- 停应用，避免恢复期间写入/读半截数据 ----
  log "停止 ${APP_SERVICE}（恢复期间禁止业务写入）..."
  run_compose stop "${APP_SERVICE}" >/dev/null
  APP_STOPPED=1

  # ---- 终止残留连接 ----
  log "终止 ${PSQL_DB} 上其它连接 ..."
  run_compose exec -T "${POSTGRES_SERVICE}" \
    psql -v ON_ERROR_STOP=1 -U "$PSQL_USER" -d "$PSQL_DB" -tAc \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()" \
    >/dev/null

  # ---- 执行恢复（单事务：失败自动回滚到恢复前状态）----
  log "执行 pg_restore --clean --if-exists --single-transaction ..."
  run_compose exec -T "${POSTGRES_SERVICE}" \
    pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction \
    -U "$PSQL_USER" -d "$PSQL_DB" < "$DUMP_FILE" \
    || die "pg_restore 失败（单事务已回滚，库仍是恢复前状态）"

  # ---- 重建统计信息 ----
  log "ANALYZE ..."
  run_compose exec -T "${POSTGRES_SERVICE}" \
    psql -v ON_ERROR_STOP=1 -U "$PSQL_USER" -d "$PSQL_DB" -c "ANALYZE" >/dev/null

  # ---- 恢复应用并等待健康 ----
  log "启动 ${APP_SERVICE} 并等待 healthy ..."
  run_compose up -d "${APP_SERVICE}" >/dev/null
  APP_STOPPED=0
  local i cid status=""
  for i in $(seq 1 30); do
    cid="$(run_compose ps -q "${APP_SERVICE}" 2>/dev/null | head -n1 || true)"
    if [[ -n "$cid" ]]; then
      status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || true)"
    fi
    [[ "$status" == "healthy" ]] && break
    sleep 2
  done
  [[ "$status" == "healthy" ]] || die "${APP_SERVICE} 未在 60s 内 healthy，请查 docker compose logs ${APP_SERVICE}"

  # ---- 结果核对 ----
  local tables
  tables="$(run_compose exec -T "${POSTGRES_SERVICE}" \
    psql -v ON_ERROR_STOP=1 -U "$PSQL_USER" -d "$PSQL_DB" -tAc \
    "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")"
  log "恢复完成：public schema 表数=${tables}，${APP_SERVICE}=healthy"
  log "回滚命令（如需）：./scripts/restore-postgres.sh ${pre_dump} RESTORE --yes"
}

main "$@"
