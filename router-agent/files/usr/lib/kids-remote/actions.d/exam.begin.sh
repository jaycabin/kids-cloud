#!/bin/sh
# action: exam.begin.sh — v1.8/T49b 受控动作（固定 argv；参数由 validate.sh 先行校验）
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/block.sh"

PID=""; DUR=""; PTOK=""
while [ $# -gt 0 ]; do
	case "$1" in
		--paper-id) shift; PID=${1:-} ;;
		--duration-sec) shift; DUR=${1:-} ;;
		--paper-token) shift; PTOK=${1:-} ;;
		*) log_err "exam.begin: unexpected argument rejected"; exit 1001 ;;
	esac
	shift
done
case "$PID" in ""|*[!A-Za-z0-9._-]*) log_err "exam.begin: invalid paper-id"; exit 1001 ;; esac
valid_uint_range "$DUR" 60 7200 || { log_err "exam.begin: invalid duration"; exit 1001; }
case "$PTOK" in ""|*[!A-Za-z0-9._-]*) log_err "exam.begin: invalid paper-token"; exit 1001 ;; esac
log_info "exam.begin accepted paper=$PID duration=${DUR}s"
exit 0
