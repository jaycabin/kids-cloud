#!/bin/sh
# action: device.reboot.sh — 远程重启（固定 argv；只允许管理员/云端下发）
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"

[ $# -eq 0 ] || { log_err 'device.reboot: unexpected argument rejected'; exit 1001; }
log_info 'device.reboot: reboot requested by authenticated command'
( sleep 1; reboot ) >/dev/null 2>&1 &
exit 0
