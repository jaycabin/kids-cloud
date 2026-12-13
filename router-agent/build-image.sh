#!/usr/bin/env bash
# =============================================================================
# OpenWrt 定制镜像构建（在 Linux 构建机上执行；仓库版）
#
# 用法：
#   ./build-image.sh
#   TARGET=x86/64 PROFILE=generic VERSION=24.10.7 ./build-image.sh
#   TARGET=mediatek/filogic PROFILE=glinet_gl-mt3000 ./build-image.sh
#   PAIR_KEY=<32hex> DEVICE_ID=ow-... ./build-image.sh
#   （也可 source profiles/x86_64.env 后执行）
#
# 依赖：bash、curl、tar、xz、python3、make、gcc 等（Ubuntu 构建机已预装）
# 产物：$OUT/ 下的 openwrt-*.img.gz 等 + sha256
# =============================================================================
set -euo pipefail

VERSION="${VERSION:-24.10.5}"
TARGET="${TARGET:-x86/64}"
PROFILE="${PROFILE:-generic}"
MIRROR="${MIRROR:-https://downloads.openwrt.org}"
WORK="${WORK:-/opt/openwrt}"
OUT="${OUT:-/mnt/out}"
ROOTFS_PARTSIZE="${ROOTFS_PARTSIZE:-256}"
PKG_EXTRA="${PKG_EXTRA:-}"
CLEAN="${CLEAN:-0}"
DEVICE_ID="${DEVICE_ID:-}"
MQTT_HOST="${MQTT_HOST:-}"
MQTT_PORT="${MQTT_PORT:-}"
ROOT_PASSWORD="${ROOT_PASSWORD:-}"
DEFAULT_GRADE="${DEFAULT_GRADE:-}"
PAIR_KEY="${PAIR_KEY:-}"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"

TARGET_SLUG="$(printf '%s' "$TARGET" | tr '/' '-')"
IB_NAME="openwrt-imagebuilder-${VERSION}-${TARGET_SLUG}.Linux-x86_64"
IB_DIR="$WORK/$IB_NAME"
BASE_URL="$MIRROR/releases/$VERSION/targets/$TARGET"

log() { printf '[build] %s\n' "$*"; }
die() { printf '[build] ERROR: %s\n' "$*" >&2; exit 1; }

command -v make >/dev/null || die "make 缺失"
command -v curl >/dev/null || die "curl 缺失"
command -v python3 >/dev/null || die "python3 缺失"

mkdir -p "$WORK" "$OUT"

# --- ImageBuilder -----------------------------------------------------------
if [ ! -d "$IB_DIR" ]; then
	IB_TAR=''
	for _ext in tar.zst tar.xz; do
		_url="$BASE_URL/$IB_NAME.$_ext"
		log "下载 $IB_NAME.$_ext"
		if curl -fL --retry 3 --retry-delay 2 -o "$WORK/$IB_NAME.$_ext" "$_url"; then
			IB_TAR="$WORK/$IB_NAME.$_ext"
			break
		fi
	done
	[ -n "$IB_TAR" ] || die "ImageBuilder 下载失败：$BASE_URL"
	if ! tar -C "$WORK" -xf "$IB_TAR"; then
		case "$IB_TAR" in
			*.zst) command -v zstd >/dev/null || die "需要 zstd 解压"; zstd -dc "$IB_TAR" | tar -C "$WORK" -xf - || die "解压失败" ;;
			*) die "解压失败：$IB_TAR" ;;
		esac
	fi
fi
[ -d "$IB_DIR" ] || die "ImageBuilder 目录不存在：$IB_DIR"

if [ "$CLEAN" = 1 ]; then
	log "清理上次构建"
	rm -rf "$IB_DIR/bin" "$IB_DIR/build_dir" "$IB_DIR/tmp"
fi

# --- 包清单 -----------------------------------------------------------------
PKGS="$(grep -vE '^[[:space:]]*(#|$)' "$HERE/packages-common.txt" | paste -sd' ' -)"
[ -n "$PKG_EXTRA" ] && PKGS="$PKGS $PKG_EXTRA"
log "packages: $PKGS"

# --- 文件层 + 题库 ----------------------------------------------------------
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -a "$HERE/files/." "$STAGE/"
# image-files：仅镜像使用的覆盖层（如 /etc/config/network），不进入 .ipk
if [ -d "$HERE/image-files" ]; then
	cp -a "$HERE/image-files/." "$STAGE/"
fi
mkdir -p "$STAGE/etc/kids-remote"

BANKS_DIR="$HERE/quiz-bank/banks"
if compgen -G "$BANKS_DIR/questions.*.json" >/dev/null 2>&1; then
	log "校验年级题库"
	for b in "$BANKS_DIR"/questions.*.json; do
		python3 "$HERE/tools/validate_bank.py" "$b" >/dev/null || die "题库校验失败: $b"
	done
	mkdir -p "$STAGE/etc/kids-remote/banks"
	cp "$BANKS_DIR"/questions.*.json "$STAGE/etc/kids-remote/banks/"
	chmod 600 "$STAGE/etc/kids-remote/banks/"*.json
	printf 'production\n' >"$STAGE/etc/kids-remote/bank-mode"
	log "年级题库: $(ls "$STAGE/etc/kids-remote/banks" | wc -l) 个"
else
	log "未提供 router-agent/quiz-bank/banks/questions.*.json，使用示例题库（demo 模式）"
	printf 'demo\n' >"$STAGE/etc/kids-remote/bank-mode"
fi
chmod 600 "$STAGE/etc/kids-remote/questions.json" 2>/dev/null || true
chmod 644 "$STAGE/etc/config/kids-remote"

# --- 云端身份（构建期可写死；不写含 secret 的字段） --------------------------
set_opt() { # key value
	sed -i "s#^\([[:space:]]*option $1\) .*#\1 '$2'#" "$STAGE/etc/config/kids-remote"
}
case "$DEVICE_ID" in
	*[!A-Za-z0-9._-]*) die "DEVICE_ID 只允许 [A-Za-z0-9._-]" ;;
esac
case "$MQTT_HOST" in
	*[!A-Za-z0-9._-]*) die "MQTT_HOST 只允许主机名字符" ;;
esac
case "$MQTT_PORT" in
	*[!0-9]*) [ -z "$MQTT_PORT" ] || die "MQTT_PORT 必须是数字" ;;
esac
set_opt device_id "$DEVICE_ID"
if [ -n "$DEVICE_ID" ]; then
	set_opt clientid "dev:$DEVICE_ID"
	set_opt username "dev:$DEVICE_ID"
else
	set_opt clientid ''
	set_opt username ''
fi
[ -n "$MQTT_HOST" ] && set_opt mqtt_host "$MQTT_HOST"
[ -n "$MQTT_PORT" ] && set_opt mqtt_port "$MQTT_PORT"
[ "${ENABLE_PORTAL:-0}" = 1 ] && {
	set_opt quiz_portal_enabled '1'
	set_opt quiz_enabled '1'
}
case "$PAIR_KEY" in
	'') : ;;
	*[!0-9a-fA-F]*) die "PAIR_KEY 只允许 hex" ;;
	*)
		[ "${#PAIR_KEY}" -ge 16 ] || die "PAIR_KEY 至少 16 hex"
		set_opt pair_key "$PAIR_KEY"
		;;
esac
# 配对密钥不允许用 Wi-Fi 密码（受管孩子知道 PSK；安全默认关闭）
set_opt pair_allow_wifi_key '0'

# --- 测试镜像专用：root 密码 / 默认年级（生产镜像不要带 ROOT_PASSWORD） --------
if [ -n "$ROOT_PASSWORD" ]; then
	command -v openssl >/dev/null || die "ROOT_PASSWORD 需要 openssl（构建机）"
	HASH=$(openssl passwd -6 "$ROOT_PASSWORD")
	cat >"$STAGE/etc/uci-defaults/97-root-password" <<EOF
#!/bin/sh
[ -n "\$IPKG_INSTROOT" ] && exit 0
printf '%s\n' 'root:${HASH}' | chpasswd -e
exit 0
EOF
	chmod 755 "$STAGE/etc/uci-defaults/97-root-password"
	log "已写入测试 root 密码（仅本次镜像）"
fi
if [ -n "$DEFAULT_GRADE" ]; then
	case "$DEFAULT_GRADE" in
		g1 | g2 | g3 | g4 | g5 | g6 | g7 | g8 | g9 | g10 | g11 | g12 | guest) : ;;
		*) die "DEFAULT_GRADE 非法：$DEFAULT_GRADE" ;;
	esac
	set_opt quiz_default_grade "$DEFAULT_GRADE"
fi

# Windows 共享会丢可执行位，这里统一补
find "$STAGE" -type f \
	\( -name '*.sh' -o -path '*/etc/init.d/*' -o -path '*/cgi-bin/*' \
	   -o -name '95-*' -o -name '96-*' \) -exec chmod 755 {} +

# --- 构建 -------------------------------------------------------------------
log "make image target=$TARGET profile=$PROFILE version=$VERSION"
make -C "$IB_DIR" image \
	PROFILE="$PROFILE" \
	PACKAGES="$PKGS" \
	FILES="$STAGE" \
	ROOTFS_PARTSIZE="$ROOTFS_PARTSIZE"

# --- 收集产物 ---------------------------------------------------------------
ART_DIR="$IB_DIR/bin/targets/$TARGET"
[ -d "$ART_DIR" ] || die "产物目录不存在：$ART_DIR"
mkdir -p "$OUT"

found=0
for pat in '*.img.gz' '*.img' '*.itb' '*.bin' '*.tar.gz'; do
	for f in "$ART_DIR"/$pat; do
		[ -e "$f" ] || continue
		cp -f "$f" "$OUT"/
		found=1
	done
done
[ "$found" = 1 ] || die "没有找到镜像产物"

log "产物："
( cd "$OUT" && ls -lh --time-style=+%Y-%m-%d\ %H:%M openwrt-* 2>/dev/null || ls -lh openwrt-* )
( cd "$OUT" && sha256sum openwrt-* 2>/dev/null | tee SHA256SUMS || true )
log "完成"
