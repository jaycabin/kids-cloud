#!/bin/sh
# action: config.resend.sh — 重发当前配置/在线状态（固定 argv）
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/pub_status.sh"

[ $# -eq 0 ] || { log_err 'config.resend: unexpected argument rejected'; exit 1001; }
config_load
status_publish 1
_rc=$?
log_info "config.resend: status republished rc=$_rc"
exit "$_rc"
