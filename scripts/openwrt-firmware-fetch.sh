#!/usr/bin/env bash
# =============================================================================
# OpenWrt 官方固件获取（校验 sha256）—— 供非 x86/64 路由器按 target 取镜像
#
# 用法：
#   scripts/openwrt-firmware-fetch.sh --target x86/64                 # 列出该 target 可用镜像
#   scripts/openwrt-firmware-fetch.sh --target ramips/mt7621          # 列目录（再用 --image 下载）
#   scripts/openwrt-firmware-fetch.sh --target ramips/mt7621 \
#       --image openwrt-23.05.5-ramips-mt7621-xxx-squashfs-sysupgrade.bin --out deliverables
#   scripts/openwrt-firmware-fetch.sh --target x86/64 --image ... --check   # 只校验已下载文件
#
# 说明：
#   - 镜像/target 必须与路由器型号匹配（见 https://firmware-selector.openwrt.org/）；
#   - 下载后自动用官方 sha256sums 校验；校验失败删除文件并非零退出；
#   - 不写入任何系统路径，只写 --out 目录（默认 ./openwrt-firmware）。
# =============================================================================
set -Eeuo pipefail

RELEASE="${OPENWRT_RELEASE:-23.05.5}"
MIRROR="${OPENWRT_MIRROR:-https://downloads.openwrt.org}"
TARGET=""
IMAGE=""
OUT="openwrt-firmware"
CHECK_ONLY=0

die() { printf '[firmware] ERROR: %s\n' "$*" >&2; exit 1; }
log() { printf '[firmware] %s\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --release) RELEASE="$2"; shift 2 ;;
    --target) TARGET="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --mirror) MIRROR="$2"; shift 2 ;;
    --check) CHECK_ONLY=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
done

[ -n "$TARGET" ] || die "缺少 --target（如 x86/64、ramips/mt7621；见 firmware-selector.openwrt.org）"
case "$TARGET" in */*) ;; *) die "--target 形如 ramips/mt7621（含斜杠）" ;; esac
case "$RELEASE" in [0-9]*.[0-9]*.[0-9]*) ;; *) die "--release 形如 23.05.5" ;; esac

BASE="${MIRROR}/releases/${RELEASE}/targets/${TARGET}"
SUMS_URL="${BASE}/sha256sums"
log "target=${TARGET} release=${RELEASE}"

if [ "$CHECK_ONLY" -eq 0 ] && [ -z "$IMAGE" ]; then
  log "可用镜像（首次下载前先看目录；用 --image 指定文件名下载）："
  curl -fsS --max-time 30 "$BASE/" | grep -oE 'href="[^"]+\.(img\.gz|bin|tar\.gz|itb|ubi)"' | sed 's/href="//; s/"$//' | head -40 || die "无法列出镜像（网络/镜像地址）"
  exit 0
fi

[ -n "$IMAGE" ] || die "缺少 --image（文件名）"
case "$IMAGE" in */*|*..*) die "--image 只能是文件基名" ;; esac
mkdir -p -- "$OUT"

if [ "$CHECK_ONLY" -eq 0 ]; then
  log "下载 $IMAGE ..."
  curl -fL --max-time 600 --retry 2 -o "${OUT}/${IMAGE}.part" "${BASE}/${IMAGE}" || die "下载失败"
  mv -- "${OUT}/${IMAGE}.part" "${OUT}/${IMAGE}"
fi

log "校验 sha256 ..."
curl -fsS --max-time 60 -o "${OUT}/sha256sums" "$SUMS_URL" || die "无法获取 sha256sums"
expected="$(awk -v n="$IMAGE" '$2==n || $2=="*"n {print $1; exit}' "${OUT}/sha256sums")"
[ -n "$expected" ] || die "sha256sums 中没有 $IMAGE（该 target 无此镜像）"
actual="$(sha256sum "${OUT}/${IMAGE}" | awk '{print $1}')"
if [ "$expected" != "$actual" ]; then
  rm -f -- "${OUT}/${IMAGE}"
  die "sha256 校验失败（expected=${expected} actual=${actual}），已删除下载文件"
fi
log "OK  ${OUT}/${IMAGE}  sha256=${actual}"
