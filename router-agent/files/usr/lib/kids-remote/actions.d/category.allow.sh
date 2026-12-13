#!/bin/sh
# action: category.allow.sh — v1.8/T49b 受控动作（固定 argv；参数由 validate.sh 先行校验）
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/block.sh"

CATS=""
while [ $# -gt 0 ]; do
	case "$1" in
		--categories) shift; CATS=${1:-} ;;
		*) log_err "category.allow: unexpected argument rejected"; exit 1001 ;;
	esac
	shift
done
[ -n "$CATS" ] || { log_err "category.allow: --categories required"; exit 1001; }
block_set allow categories 0 $CATS
exit $?
