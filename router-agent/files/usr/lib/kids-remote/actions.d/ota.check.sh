#!/bin/sh
# action: ota.check.sh — 立即检查已签名 OTA manifest（固定 argv）
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/ota.sh"

[ $# -eq 0 ] || { log_err 'ota.check: unexpected argument rejected'; exit 1001; }
config_load
ota_check force
exit $?
