#!/bin/sh
# action: app.block.sh — v1.8/T49b 受控动作（固定 argv；参数由 validate.sh 先行校验）
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/block.sh"

APPS=""; MIN=0
while [ $# -gt 0 ]; do
	case "$1" in
		--apps) shift; APPS=${1:-} ;;
		--minutes) shift; MIN=${1:-0} ;;
		*) log_err "app.block: unexpected argument rejected"; exit 1001 ;;
	esac
	shift
done
[ -n "$APPS" ] || { log_err "app.block: --apps required"; exit 1001; }
block_set block apps "$MIN" $APPS
exit $?
