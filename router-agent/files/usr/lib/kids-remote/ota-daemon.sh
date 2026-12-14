#!/bin/sh
# OTA 检查/健康检查守护（独立于遥测：F15 修复）。
# 只要 ota_enabled=1 就运行：启动后立即 ota_tick（处理 pending/健康检查/检查更新），之后每 60s。
KIDS_LIB_DIR=${KIDS_LIB_DIR:-/usr/lib/kids-remote}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
config_load
[ "${OTA_ENABLED:-0}" = 1 ] || exit 0
. "$KIDS_LIB_DIR/ota.sh"
trap 'exit 0' TERM INT
while :; do
	ota_tick >/dev/null 2>&1 || true
	sleep 60 2>/dev/null || sleep 60
done
