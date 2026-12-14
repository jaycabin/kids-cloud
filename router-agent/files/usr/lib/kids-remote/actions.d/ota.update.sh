#!/bin/sh
# action: ota.update.sh — v1.8/T49b 受控动作（固定 argv；参数由 validate.sh 先行校验）
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
config_load
. "$KIDS_LIB_DIR/block.sh"

MID=""; VER=""
while [ $# -gt 0 ]; do
	case "$1" in
		--manifest-id) shift; MID=${1:-} ;;
		--version) shift; VER=${1:-} ;;
		*) log_err "ota.update: unexpected argument rejected"; exit 1001 ;;
	esac
	shift
done
case "$MID" in ""|*[!A-Za-z0-9._-]*) log_err "ota.update: invalid manifest_id"; exit 1001 ;; esac
case "$VER" in ""|*[!A-Za-z0-9._-]*) log_err "ota.update: invalid version"; exit 1001 ;; esac
. "$KIDS_LIB_DIR/ota.sh"
ota_install "$MID" "$VER"
_rc=$?
case "$_rc" in 0) exit 0 ;; 2) exit 1003 ;; *) exit 1005 ;; esac
