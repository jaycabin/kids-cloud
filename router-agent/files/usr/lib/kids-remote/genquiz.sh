#!/bin/sh
# genquiz.sh — 答题门户动态出题包装（生成一轮新题到临时文件；不写入 /etc，不占闪存）
# 用法：genquiz.sh --grade g5 --count 5 --out /run/kids-remote/rounds/round.xxxxxxxx.json --prefix dxxxxxxxx [--seed N]
# 退出码：0 成功；1 参数/生成失败
GRADE=g5
COUNT=5
OUT=''
PREFIX='d00000000'
SEED=''
BOOST=0
while [ $# -gt 0 ]; do
	case "$1" in
		--grade) shift; GRADE=${1:-} ;;
		--count) shift; COUNT=${1:-} ;;
		--out) shift; OUT=${1:-} ;;
		--prefix) shift; PREFIX=${1:-} ;;
		--seed) shift; SEED=${1:-} ;;
		--boost) shift; BOOST=${1:-0} ;;
		*) exit 1 ;;
	esac
	shift
done
printf '%s' "$GRADE" | grep -Eq '^[a-z0-9]{1,12}$' || exit 1
case "$COUNT" in '' | *[!0-9]*) exit 1 ;; esac
[ "$COUNT" -ge 1 ] && [ "$COUNT" -le 20 ] || exit 1
case "$BOOST" in '' | *[!0-9]*) exit 1 ;; esac
[ "$BOOST" -ge 0 ] && [ "$BOOST" -le 6 ] || exit 1
printf '%s' "$PREFIX" | grep -Eq '^[a-z0-9]{1,10}$' || exit 1
[ -n "$OUT" ] || exit 1

SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
AWK_FILE="$SELF_DIR/genquiz.awk"
[ -r "$AWK_FILE" ] || exit 1

if [ -z "$SEED" ]; then
	SEED=$(od -An -N4 -tu4 /dev/urandom 2>/dev/null | tr -d ' \n')
fi
[ -n "$SEED" ] || SEED=$(date +%s 2>/dev/null || echo 1)

TMP="$OUT.tmp.$$"
awk -v grade="$GRADE" -v count="$COUNT" -v prefix="$PREFIX" -v seed="$SEED" -v boost="$BOOST" -f "$AWK_FILE" >"$TMP" 2>/dev/null || {
	rm -f "$TMP" 2>/dev/null
	exit 1
}
[ -s "$TMP" ] || {
	rm -f "$TMP" 2>/dev/null
	exit 1
}
mv -f "$TMP" "$OUT" || {
	rm -f "$TMP" 2>/dev/null
	exit 1
}
exit 0
