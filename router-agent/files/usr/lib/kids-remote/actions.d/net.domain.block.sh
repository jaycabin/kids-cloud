#!/bin/sh
# action: net.domain.block.sh — v1.8/T49b 受控动作（固定 argv；参数由 validate.sh 先行校验）
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/block.sh"

DOM=""; MIN=0
while [ $# -gt 0 ]; do
	case "$1" in
		--domain) shift; DOM=${1:-} ;;
		--minutes) shift; MIN=${1:-0} ;;
		*) log_err "net.domain.block: unexpected argument rejected"; exit 1001 ;;
	esac
	shift
done
[ -n "$DOM" ] || { log_err "net.domain.block: --domain required"; exit 1001; }
block_set block domains "$MIN" "$DOM"
exit $?
