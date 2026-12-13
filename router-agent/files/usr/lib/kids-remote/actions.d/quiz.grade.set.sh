#!/bin/sh
# =============================================================================
# action: quiz.grade.set — 云端下发年级绑定（家长 APP 选择 → 云端 → 路由器）
#
# 参数：
#   --grade g1..g12|guest   必填，年级标识
#   --mac aa:bb:cc:dd:ee:ff 可选，按设备绑定；缺省写 default（整机默认年级）
#   --dry-run               只打印，不写盘
#
# 存储：/etc/kids-remote/grades.map，每行 `<key> <grade>`，key 为 MAC 或 default。
#   portal 按客户端 MAC 查表；查不到用 default；再查不到用 UCI quiz_default_grade。
# 原子写：同目录临时文件 + mv；权限 600。
# 退出码：0 成功；1001 参数非法；1005 写盘失败。
# =============================================================================
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"

GRADE=''
MAC=''
DRY_RUN=0

while [ $# -gt 0 ]; do
	case "$1" in
		--grade)
			shift
			GRADE=${1:-}
			[ -n "$GRADE" ] || {
				log_err 'quiz.grade.set: --grade requires a value'
				exit 1001
			}
			;;
		--mac)
			shift
			MAC=${1:-}
			[ -n "$MAC" ] || {
				log_err 'quiz.grade.set: --mac requires a value'
				exit 1001
			}
			;;
		--dry-run) DRY_RUN=1 ;;
		*)
			log_err "quiz.grade.set: unexpected argument rejected"
			exit 1001
			;;
	esac
	shift
done

valid_grade "$GRADE" || {
	log_err "quiz.grade.set: invalid grade"
	exit 1001
}

if [ -n "$MAC" ]; then
	valid_mac "$MAC" || {
		log_err "quiz.grade.set: invalid mac"
		exit 1001
	}
	MAC=$(printf '%s' "$MAC" | tr 'A-F' 'a-f')
	KEY=$MAC
else
	KEY='default'
fi

config_load
STATE_DIR=${KIDS_STATE_DIR:-/etc/kids-remote}
MAP="$STATE_DIR/grades.map"

if [ "$DRY_RUN" = 1 ]; then
	log_info "dry-run quiz.grade.set key=$KEY grade=$GRADE"
	printf '%s %s\n' "$KEY" "$GRADE"
	exit 0
fi

mkdir -p "$STATE_DIR" 2>/dev/null || {
	log_err "quiz.grade.set: cannot create $STATE_DIR"
	exit 1005
}

TMP="$MAP.$$"
{
	if [ -f "$MAP" ] && [ -r "$MAP" ]; then
		awk -v k="$KEY" '$1 != k' "$MAP"
	fi
	printf '%s %s\n' "$KEY" "$GRADE"
} >"$TMP" 2>/dev/null || {
	rm -f "$TMP"
	log_err "quiz.grade.set: write temp failed"
	exit 1005
}
chmod 600 "$TMP" 2>/dev/null || true
mv -f "$TMP" "$MAP" 2>/dev/null || {
	rm -f "$TMP"
	log_err "quiz.grade.set: replace map failed"
	exit 1005
}
chmod 600 "$MAP" 2>/dev/null || true

log_info "quiz.grade.set key=$KEY grade=$GRADE"
exit 0
