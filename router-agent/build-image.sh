#!/usr/bin/env bash
# =============================================================================
# OpenWrt 定制镜像构建（ImageBuilder，Linux 构建机；仓库版）
#
# 支持：x86/64（UEFI/Legacy）、ARM64（aarch64，机型需选定 OpenWrt target/profile）。
# 产物：$OUT/openwrt-* 镜像 + SHA256SUMS + manifest.json（可选分离签名 *.sig）
#
# 用法（推荐 preset）：
#   ./build-image.sh --preset x86_64-uefi      # x86/64 UEFI 单镜像
#   ./build-image.sh --preset x86_64-legacy    # x86/64 Legacy 单镜像
#   ./build-image.sh --preset x86_64           # x86/64 UEFI+Legacy 双镜像（默认）
#   ./build-image.sh --preset arm64-generic --target mediatek/filogic \
#                    --profile glinet_gl-mt3000 --model kids-arm64-mt3000
#
# 兼容旧用法（环境变量直接指定）：
#   TARGET=x86/64 PROFILE=generic VERSION=24.10.7 ./build-image.sh
#
# 常用参数：
#   --out <dir>                 产物目录（默认 $OUT=/mnt/out）
#   --work <dir>                ImageBuilder 缓存/构建目录（默认 /opt/openwrt）
#   --model <m>                 manifest 型号标识（默认由 preset 推导）
#   --fw-version <v>            固件版本（01-32 位 [0-9A-Za-z._-]，默认 0.1.0）
#   --source-date-epoch <sec>   可复现时间戳（默认取 git commit time）
#   --no-reproducible           关闭可复现参数（不建议；manifest 会标记）
#   --expect-imagebuilder-sha256 <hex>  固定 ImageBuilder 压缩包 sha256（强烈建议）
#   --double-build              连续构建两次并比对 sha256（可复现自检，耗时翻倍）
#   --sign --sign-key <abs path> 离线 Ed25519 私钥签名（manifest+镜像生成 .sig；密钥不得在仓库内）
#   --ota-pubkey <file>         写入镜像 /etc/kids-remote/ota.pub（Ed25519 公钥；拒绝私钥）
#   --sbom <file>               额外 SBOM 输入（默认自动生成最小 sbom.json）
#   环境 DEVICE_ID              仅测试镜像可固定；默认留空，首启按 MAC 生成 ow-<mac>
#   环境 ALLOW_FIXED_DEVICE_ID  固定 DEVICE_ID 时必须显式=1；manifest 会标记 test_only=true
#   环境 EXAM_API_BASE          OTA/考试 API 基址（如 https://api.jaynb.com）；为空则 OTA 不检查
#   环境 OTA_ENABLED            1 开启 ota.check/ota.update（需 --ota-pubkey）
#   环境 DISABLE_DROPBEAR       1 移除 dropbear（无 SSH，生产硬化用）
#
# 依赖：bash、curl、tar、xz/zstd、python3、make、gcc、git、openssl（--sign 时）。
# 安全：本脚本不写入任何云端密钥；签名私钥只用于本地签名且绝不复制/打印。
# =============================================================================
set -Eeuo pipefail

# ---- 初始值（环境变量兼容） ----
VERSION="${VERSION:-24.10.5}"
TARGET="${TARGET:-}"
PROFILE="${PROFILE:-}"
BOOT="${BOOT:-}"
MIRROR="${MIRROR:-https://downloads.openwrt.org}"
WORK="${WORK:-/opt/openwrt}"
OUT="${OUT:-/mnt/out}"
ROOTFS_PARTSIZE="${ROOTFS_PARTSIZE:-256}"
PKG_EXTRA="${PKG_EXTRA:-}"
CLEAN="${CLEAN:-0}"
DEVICE_ID="${DEVICE_ID:-}"
EXAM_API_BASE="${EXAM_API_BASE:-}"
OTA_ENABLED="${OTA_ENABLED:-0}"
ALLOW_FIXED_DEVICE_ID="${ALLOW_FIXED_DEVICE_ID:-0}"
MQTT_HOST="${MQTT_HOST:-}"
MQTT_PORT="${MQTT_PORT:-}"
ROOT_PASSWORD="${ROOT_PASSWORD:-}"
DEFAULT_GRADE="${DEFAULT_GRADE:-}"
OTA_PUBKEY_SHA256="${OTA_PUBKEY_SHA256:-}"
PAIR_KEY="${PAIR_KEY:-}"
DISABLE_DROPBEAR="${DISABLE_DROPBEAR:-0}"
ENABLE_PORTAL="${ENABLE_PORTAL:-0}"
MODEL="${MODEL:-}"
FW_VERSION="${FW_VERSION:-0.1.0}"
BUILD_ID="${BUILD_ID:-}"
GIT_SHA="${GIT_SHA:-}"
ARCH="${ARCH:-}"
PRESET="${PRESET:-}"
REPRODUCIBLE="${REPRODUCIBLE:-1}"
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-}"
DOUBLE_BUILD="${DOUBLE_BUILD:-0}"
EXPECT_IB_SHA256="${EXPECT_IB_SHA256:-}"
MANIFEST_OUT="${MANIFEST_OUT:-}"
SIGN="${SIGN:-0}"
SIGN_KEY="${SIGN_KEY:-}"
SIGN_KEY_ID="${SIGN_KEY_ID:-}"
SBOM_INPUT="${SBOM:-}"

CLI_TARGET='' CLI_PROFILE='' CLI_BOOT='' CLI_OUT='' CLI_WORK='' CLI_MODEL=''
CLI_FW_VERSION='' CLI_SDE='' CLI_SIGN_KEY='' CLI_SIGN_KEY_ID='' CLI_MANIFEST_OUT=''
CLI_EXPECT_IB_SHA='' CLI_SBOM='' CLI_BUILD_ID='' CLI_GIT_SHA='' CLI_VERSION=''
CLI_DOUBLE_BUILD='' CLI_REPRODUCIBLE='' CLI_PKG_EXTRA=''

usage() { sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
log() { printf '[build] %s\n' "$*"; }
warn() { printf '[build] WARN: %s\n' "$*" >&2; }
die() { printf '[build] ERROR: %s\n' "$*" >&2; exit 1; }
need_cmd() { command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --preset) PRESET="$2"; shift 2 ;;
    --preset=*) PRESET="${1#*=}"; shift ;;
    --target) CLI_TARGET="$2"; shift 2 ;;
    --target=*) CLI_TARGET="${1#*=}"; shift ;;
    --profile) CLI_PROFILE="$2"; shift 2 ;;
    --profile=*) CLI_PROFILE="${1#*=}"; shift ;;
    --boot) CLI_BOOT="$2"; shift 2 ;;
    --boot=*) CLI_BOOT="${1#*=}"; shift ;;
    --out) CLI_OUT="$2"; shift 2 ;;
    --out=*) CLI_OUT="${1#*=}"; shift ;;
    --work) CLI_WORK="$2"; shift 2 ;;
    --work=*) CLI_WORK="${1#*=}"; shift ;;
    --model) CLI_MODEL="$2"; shift 2 ;;
    --model=*) CLI_MODEL="${1#*=}"; shift ;;
    --fw-version) CLI_FW_VERSION="$2"; shift 2 ;;
    --fw-version=*) CLI_FW_VERSION="${1#*=}"; shift ;;
    --version) CLI_VERSION="$2"; shift 2 ;;
    --version=*) CLI_VERSION="${1#*=}"; shift ;;
    --build-id) CLI_BUILD_ID="$2"; shift 2 ;;
    --build-id=*) CLI_BUILD_ID="${1#*=}"; shift ;;
    --git-sha) CLI_GIT_SHA="$2"; shift 2 ;;
    --git-sha=*) CLI_GIT_SHA="${1#*=}"; shift ;;
    --source-date-epoch) CLI_SDE="$2"; shift 2 ;;
    --source-date-epoch=*) CLI_SDE="${1#*=}"; shift ;;
    --reproducible) CLI_REPRODUCIBLE=1; shift ;;
    --no-reproducible) CLI_REPRODUCIBLE=0; shift ;;
    --double-build) CLI_DOUBLE_BUILD=1; shift ;;
    --expect-imagebuilder-sha256) CLI_EXPECT_IB_SHA="$2"; shift 2 ;;
    --expect-imagebuilder-sha256=*) CLI_EXPECT_IB_SHA="${1#*=}"; shift ;;
    --sign) SIGN=1; shift ;;
    --sign-key) CLI_SIGN_KEY="$2"; shift 2 ;;
    --sign-key=*) CLI_SIGN_KEY="${1#*=}"; shift ;;
    --sign-key-id) CLI_SIGN_KEY_ID="$2"; shift 2 ;;
    --sign-key-id=*) CLI_SIGN_KEY_ID="${1#*=}"; shift ;;
    --manifest-out) CLI_MANIFEST_OUT="$2"; shift 2 ;;
    --manifest-out=*) CLI_MANIFEST_OUT="${1#*=}"; shift ;;
    --ota-pubkey) CLI_OTA_PUBKEY="$2"; shift 2 ;;
    --ota-pubkey=*) CLI_OTA_PUBKEY="${1#*=}"; shift ;;
    --ca-bundle) CLI_CA_BUNDLE="$2"; shift 2 ;;
    --ca-bundle=*) CLI_CA_BUNDLE="${1#*=}"; shift ;;
    --sbom) CLI_SBOM="$2"; shift 2 ;;
    --sbom=*) CLI_SBOM="${1#*=}"; shift ;;
    --pkg-extra) CLI_PKG_EXTRA="$2"; shift 2 ;;
    --pkg-extra=*) CLI_PKG_EXTRA="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
done

# 量产身份门禁：本脚本不生成固定机器身份。固定 DEVICE_ID 只能用于联调/测试镜像，
# 必须显式 ALLOW_FIXED_DEVICE_ID=1；量产镜像必须留空，让首启按 MAC 生成 ow-<mac> 并走产线注入。
if [[ -n "$DEVICE_ID" && "${ALLOW_FIXED_DEVICE_ID}" != "1" ]]; then
  die "固定 DEVICE_ID=${DEVICE_ID} 仅允许测试镜像；量产请删除 DEVICE_ID，由首启按 MAC 生成，或显式 ALLOW_FIXED_DEVICE_ID=1 并标记 test-only"
fi
if [[ "${ALLOW_FIXED_DEVICE_ID}" == "1" && -z "$DEVICE_ID" ]]; then
  die "ALLOW_FIXED_DEVICE_ID=1 需要同时提供固定的 DEVICE_ID"
fi
VERSION="${CLI_VERSION:-$VERSION}"
OUT="${CLI_OUT:-$OUT}"
WORK="${CLI_WORK:-$WORK}"
MODEL="${CLI_MODEL:-$MODEL}"
FW_VERSION="${CLI_FW_VERSION:-$FW_VERSION}"
MANIFEST_OUT="${CLI_MANIFEST_OUT:-$MANIFEST_OUT}"
EXPECT_IB_SHA256="${CLI_EXPECT_IB_SHA:-$EXPECT_IB_SHA256}"
SIGN_KEY="${CLI_SIGN_KEY:-$SIGN_KEY}"
SIGN_KEY_ID="${CLI_SIGN_KEY_ID:-$SIGN_KEY_ID}"
SBOM_INPUT="${CLI_SBOM:-$SBOM_INPUT}"
BUILD_ID="${CLI_BUILD_ID:-$BUILD_ID}"
GIT_SHA="${CLI_GIT_SHA:-$GIT_SHA}"
SOURCE_DATE_EPOCH="${CLI_SDE:-$SOURCE_DATE_EPOCH}"
DOUBLE_BUILD="${CLI_DOUBLE_BUILD:-$DOUBLE_BUILD}"
REPRODUCIBLE="${CLI_REPRODUCIBLE:-$REPRODUCIBLE}"
PKG_EXTRA="${CLI_PKG_EXTRA:-$PKG_EXTRA}"
if [[ -n "$CLI_BOOT" ]]; then BOOT="$CLI_BOOT"; fi
TARGET="${CLI_TARGET:-$TARGET}"
PROFILE="${CLI_PROFILE:-$PROFILE}"

# ---- preset 矩阵（x86/64 UEFI/Legacy + ARM64 模板） ----
case "$PRESET" in
  x86_64|x86_64-both)
    TARGET="${TARGET:-x86/64}"; PROFILE="${PROFILE:-generic}"; BOOT="${BOOT:-both}"
    ARCH='x86_64'; MODEL="${MODEL:-kids-x86-64}" ;;
  x86_64-uefi)
    TARGET="${TARGET:-x86/64}"; PROFILE="${PROFILE:-generic}"; BOOT='uefi'
    ARCH='x86_64'; MODEL="${MODEL:-kids-x86-64}" ;;
  x86_64-legacy)
    TARGET="${TARGET:-x86/64}"; PROFILE="${PROFILE:-generic}"; BOOT='legacy'
    ARCH='x86_64'; MODEL="${MODEL:-kids-x86-64}" ;;
  arm64-generic)
    TARGET="${TARGET:-${ARM64_TARGET:-mediatek/filogic}}"
    PROFILE="${PROFILE:-${ARM64_PROFILE:-}}"
    BOOT="${BOOT:-both}"; ARCH='arm64'
    if [[ -z "$PROFILE" ]]; then
      die "ARM64 模板需要具体机型 profile（本模板不承诺任意 aarch64 设备）。候选 target：mediatek/filogic、rockchip/armv8、qualcommax/ipq60xx；示例：--profile glinet_gl-mt3000 或 RAMIPS。请用 --target/--profile（或 ARM64_TARGET/ARM64_PROFILE）指定并在真机验证无线/复位/回滚。"
    fi
    MODEL="${MODEL:-kids-arm64-${PROFILE//\//-}}" ;;
  '') ;;
  *) die "未知 preset：${PRESET}（支持 x86_64、x86_64-uefi、x86_64-legacy、arm64-generic）" ;;
esac

# 旧环境变量用法兜底（无 preset）
TARGET="${TARGET:-x86/64}"
PROFILE="${PROFILE:-generic}"
BOOT="${BOOT:-both}"
if [[ -z "$ARCH" ]]; then
  case "$TARGET" in
    x86/*|x86|x86_64) ARCH='x86_64' ;;
    *aarch64*|*arm64*|*mediatek/*|*rockchip/*|*qualcommax/*|*ipq*|*bcm*) ARCH='arm64' ;;
    *) ARCH='other' ;;
  esac
fi
if [[ -z "$MODEL" ]]; then
  if [[ "$ARCH" = 'x86_64' ]]; then MODEL='kids-x86-64'; else MODEL="kids-${ARCH}-$(printf '%s' "$PROFILE" | tr '/' '-')"; fi
fi
REPO="${REPO:-$(cd "$(dirname "$0")/.." && pwd)}"

# ---- 参数校验（早于下载/构建） ----
[[ "$VERSION" =~ ^[0-9A-Za-z._-]{1,32}$ ]] || die "OpenWrt 版本非法：${VERSION}"
[[ "$TARGET" =~ ^[A-Za-z0-9_]+/[A-Za-z0-9_]+$ ]] || die "TARGET 非法（应如 x86/64、mediatek/filogic）：${TARGET}"
[[ "$PROFILE" =~ ^[A-Za-z0-9_.-]+$ ]] || die "PROFILE 非法：${PROFILE}"
[[ "$MODEL" =~ ^[0-9A-Za-z._-]{1,32}$ ]] || die "MODEL 非法（1-32 位 [0-9A-Za-z._-]）：${MODEL}"
[[ "$FW_VERSION" =~ ^[0-9A-Za-z._-]{1,32}$ ]] || die "FW_VERSION 非法（1-32 位 [0-9A-Za-z._-]）：${FW_VERSION}"
case "$BOOT" in both|uefi|legacy) : ;; *) die "BOOT 仅支持 both|uefi|legacy（收到：${BOOT}）" ;; esac
[[ "$ROOTFS_PARTSIZE" =~ ^[0-9]+$ ]] || die "ROOTFS_PARTSIZE 必须是数字"
[[ "$REPRODUCIBLE" =~ ^[01]$ ]] || die "REPRODUCIBLE 仅支持 0/1"
[[ "$DOUBLE_BUILD" =~ ^[01]$ ]] || die "DOUBLE_BUILD 仅支持 0/1"
if [[ -n "$EXPECT_IB_SHA256" ]]; then
  [[ "$EXPECT_IB_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "--expect-imagebuilder-sha256 必须是 64 位小写 hex"
fi
if [[ "$SIGN" = '1' ]]; then
  [[ -n "$SIGN_KEY" ]] || die "--sign 需要 --sign-key <离线 Ed25519 私钥绝对路径>（私钥不得放入仓库）"
  SIGN_KEY_ID="${SIGN_KEY_ID:-}"
fi
if [[ -n "${CLI_OTA_PUBKEY:-}" ]]; then
  [[ -f "$CLI_OTA_PUBKEY" ]] || die "--ota-pubkey 文件不存在：$CLI_OTA_PUBKEY"
  grep -q "BEGIN PUBLIC KEY" "$CLI_OTA_PUBKEY" || die "--ota-pubkey 必须是 PEM 公钥（BEGIN PUBLIC KEY）"
  grep -q "PRIVATE KEY" "$CLI_OTA_PUBKEY" && die "--ota-pubkey 不能是私钥；私钥不得进入镜像/仓库"
  if command -v openssl >/dev/null 2>&1; then
    openssl pkey -pubin -in "$CLI_OTA_PUBKEY" -noout >/dev/null 2>&1 || die "--ota-pubkey 不是合法公钥"
  fi
fi

need_cmd make; need_cmd curl; need_cmd python3; need_cmd tar
command -v sha256sum >/dev/null || die "缺少命令：sha256sum"
if command -v git >/dev/null 2>&1 && git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  if [[ -z "$GIT_SHA" ]]; then GIT_SHA="$(git -C "$REPO" rev-parse HEAD)"; fi
  GIT_DIRTY='false'
  if [[ -n "$(git -C "$REPO" status --porcelain --untracked-files=no 2>/dev/null | head -n1)" ]]; then GIT_DIRTY='true'; fi
else
  [[ -n "$GIT_SHA" ]] || die "无法确定 git sha（非 git 工作区请用 --git-sha <sha> 指定）"
  GIT_DIRTY='unknown'
fi
[[ "$GIT_SHA" =~ ^[0-9a-f]{7,40}$ ]] || die "git sha 非法：${GIT_SHA}"
if [[ "$REPRODUCIBLE" = '1' ]]; then
  if [[ -z "$SOURCE_DATE_EPOCH" ]]; then
    if command -v git >/dev/null 2>&1 && git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      SOURCE_DATE_EPOCH="$(git -C "$REPO" log -1 --format=%ct)"
    else
      die "可复现构建需要 --source-date-epoch（本目录无 git）"
    fi
  fi
  [[ "$SOURCE_DATE_EPOCH" =~ ^[0-9]+$ ]] || die "SOURCE_DATE_EPOCH 必须是整数秒"
else
  SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(date -u +%s)}"
fi
[[ -z "$BUILD_ID" ]] && BUILD_ID="$(date -u +%Y%m%dT%H%M%SZ)"
[[ "$BUILD_ID" =~ ^[0-9A-Za-z._TZ:+-]{1,32}$ ]] || die "BUILD_ID 非法：${BUILD_ID}"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
TARGET_SLUG="$(printf '%s' "$TARGET" | tr '/' '-')"
IB_NAME="openwrt-imagebuilder-${VERSION}-${TARGET_SLUG}.Linux-x86_64"
IB_DIR="$WORK/$IB_NAME"
IB_TAR_CACHE="$WORK/$IB_NAME.tar"
BASE_URL="$MIRROR/releases/$VERSION/targets/$TARGET"
IB_URL=''

mkdir -p "$WORK" "$OUT"
MANIFEST_DIR="${MANIFEST_OUT:-$OUT}"
mkdir -p "$MANIFEST_DIR"
MANIFEST_PATH="${MANIFEST_DIR}/manifest.json"

STAGE="$(mktemp -d)"
TMP="${WORK}/.build-tmp-${BUILD_ID//[^A-Za-z0-9]/_}"
mkdir -p "$TMP"
cleanup() { rm -rf "$STAGE" "$TMP"; }
trap cleanup EXIT

# ---- 签名私钥校验（绝不复制/打印内容；且禁止放在仓库内） ----
SIGN_KEY_PUB=''
KEY_FINGERPRINT=''
if [[ "$SIGN" = '1' ]]; then
  need_cmd openssl
  [[ "$SIGN_KEY" = /* ]] || die "--sign-key 必须是绝对路径（避免相对路径误提交）"
  [[ -f "$SIGN_KEY" ]] || die "签名私钥不存在：${SIGN_KEY}"
  case "$(cd "$(dirname "$SIGN_KEY")" && pwd)/$(basename "$SIGN_KEY")" in
    "$REPO"/*) die "签名私钥不得放在仓库目录内（${REPO}）；请移到仓库外并 chmod 600" ;;
  esac
  key_mode="$(stat -c '%a' "$SIGN_KEY" 2>/dev/null || stat -f '%Lp' "$SIGN_KEY" 2>/dev/null || echo '')"
  case "$key_mode" in
    600|400) : ;;
    *) warn "签名私钥权限为 ${key_mode:-未知}，建议 chmod 600（不阻断构建）" ;;
  esac
  SIGN_KEY_PUB="$TMP/signing-public.pem"
  openssl pkey -in "$SIGN_KEY" -pubout -out "$SIGN_KEY_PUB" 2>/dev/null || die "无法读取签名私钥（需要 Ed25519 PEM PKCS8）"
  key_type="$(openssl pkey -in "$SIGN_KEY" -noout -text 2>/dev/null | head -n1 || true)"
  case "$key_type" in
    *ED25519*|*Ed25519*) : ;;
    *) die "签名私钥必须为 Ed25519（当前：${key_type:-未知}）" ;;
  esac
  KEY_FINGERPRINT="$(openssl pkey -pubin -in "$SIGN_KEY_PUB" -outform DER 2>/dev/null | sha256sum | cut -d' ' -f1)"
  [[ "$KEY_FINGERPRINT" =~ ^[0-9a-f]{64}$ ]] || die "无法计算签名公钥指纹"
  SIGN_KEY_ID="${SIGN_KEY_ID:-${KEY_FINGERPRINT:0:16}}"
  log "离线签名：key_id=${SIGN_KEY_ID}（私钥不复制、不打印）"
fi

# ---- ImageBuilder（固定版本 + sha256 可校验） ----
if [[ ! -d "$IB_DIR" ]]; then
  IB_TAR=''
  for _ext in tar.zst tar.xz; do
    _url="$BASE_URL/$IB_NAME.$_ext"
    log "下载 $IB_NAME.$_ext"
    if curl -fL --retry 3 --retry-delay 2 -o "$IB_TAR_CACHE.$_ext" "$_url"; then
      IB_TAR="$IB_TAR_CACHE.$_ext"; IB_URL="$_url"; break
    fi
  done
  [[ -n "$IB_TAR" ]] || die "ImageBuilder 下载失败：$BASE_URL"
  IB_SHA256="$(sha256sum "$IB_TAR" | cut -d' ' -f1)"
  if [[ -n "$EXPECT_IB_SHA256" && "$IB_SHA256" != "$EXPECT_IB_SHA256" ]]; then
    die "ImageBuilder sha256 不匹配：期望 ${EXPECT_IB_SHA256}，实际 ${IB_SHA256}"
  fi
  if ! tar -C "$WORK" -xf "$IB_TAR"; then
    case "$IB_TAR" in
      *.zst) need_cmd zstd; zstd -dc "$IB_TAR" | tar -C "$WORK" -xf - || die "解压失败" ;;
      *) die "解压失败：$IB_TAR" ;;
    esac
  fi
  printf '%s\n' "$IB_SHA256" >"$IB_DIR/.imagebuilder-sha256"
  rm -f "$IB_TAR"
else
  log "复用已解压 ImageBuilder：$IB_DIR"
  if [[ -f "$IB_DIR/.imagebuilder-sha256" ]]; then
    IB_SHA256="$(cat "$IB_DIR/.imagebuilder-sha256")"
  else
    [[ -n "$EXPECT_IB_SHA256" ]] || die "复用缓存 ImageBuilder 但缺少 sha256 记录；请设置 --expect-imagebuilder-sha256 或 CLEAN=1 重建"
    IB_SHA256="$EXPECT_IB_SHA256"
  fi
fi
[[ "$IB_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "ImageBuilder sha256 记录非法"
if [[ -n "$EXPECT_IB_SHA256" && "$IB_SHA256" != "$EXPECT_IB_SHA256" ]]; then
  die "缓存 ImageBuilder sha256 与 --expect-imagebuilder-sha256 不匹配：期望 ${EXPECT_IB_SHA256}，实际 ${IB_SHA256}"
fi
[ -d "$IB_DIR" ] || die "ImageBuilder 目录不存在：$IB_DIR"
IB_PINNED='false'; [[ -n "$EXPECT_IB_SHA256" ]] && IB_PINNED='true'

if [[ "$CLEAN" = '1' ]]; then
  log "清理上次构建"
  rm -rf "$IB_DIR/bin" "$IB_DIR/build_dir" "$IB_DIR/tmp"
fi

# ---- 包清单 ----
PKGS="$(grep -vE '^[[:space:]]*(#|$)' "$HERE/packages-common.txt" | paste -sd' ' -)"
[[ -n "$PKG_EXTRA" ]] && PKGS="$PKGS $PKG_EXTRA"
if [[ "$DISABLE_DROPBEAR" = "1" ]]; then PKGS="$PKGS -dropbear"; log "dropbear 已禁用（-dropbear）"; fi
IFS=' ' read -r -a PKG_ARRAY <<<"$PKGS"
log "packages(${#PKG_ARRAY[@]}): $PKGS"

# ---- 文件层/题库/身份（与原逻辑一致） ----
cp -a "$HERE/files/." "$STAGE/"
if [[ -d "$HERE/image-files" ]]; then cp -a "$HERE/image-files/." "$STAGE/"; fi
# 版本注入：脚本/包内默认值可能滞后，镜像以构建参数 FW_VERSION 为准
mkdir -p "$STAGE/etc/kids-remote"
printf "%s\n" "$FW_VERSION" >"$STAGE/etc/kids-remote/version"
chmod 644 "$STAGE/etc/kids-remote/version"
# 让 ImageBuilder 镜像也登记 sysupgrade 保留路径（包 postinst 在镜像构建时不执行）。
mkdir -p "$STAGE/etc"
for _p in /etc/config/kids-remote /etc/kids-remote/client-ca.crt /etc/kids-remote/ota.pub /etc/kids-remote/pair_key /etc/kids-remote/pair.token /etc/kids-remote/quiz.key /etc/kids-remote/questions.json /etc/kids-remote/banks/ /etc/kids-remote/grades.map /etc/kids-remote/ota/ /etc/kids-remote/state.json /etc/kids-remote/whitelist.txt /etc/kids-remote/walled-garden.list /etc/kids-remote/block-ips.list /etc/kids-remote/dnsmasq-block.conf /etc/kids-remote/blocks/ /etc/kids-remote/exam/; do
  grep -qxF "$_p" "$STAGE/etc/sysupgrade.conf" 2>/dev/null || echo "$_p" >> "$STAGE/etc/sysupgrade.conf"
done
mkdir -p "$STAGE/etc/kids-remote"

BANKS_DIR="$HERE/quiz-bank/banks"
VARIANT='demo'
if compgen -G "$BANKS_DIR/questions.*.json" >/dev/null 2>&1; then
  log "校验年级题库"
  for b in "$BANKS_DIR"/questions.*.json; do
    python3 "$HERE/tools/validate_bank.py" "$b" >/dev/null || die "题库校验失败: $b"
  done
  mkdir -p "$STAGE/etc/kids-remote/banks"
  cp "$BANKS_DIR"/questions.*.json "$STAGE/etc/kids-remote/banks/"
  chmod 600 "$STAGE/etc/kids-remote/banks/"*.json
  printf 'production\n' >"$STAGE/etc/kids-remote/bank-mode"
  VARIANT='production'
  log "年级题库: $(ls "$STAGE/etc/kids-remote/banks" | wc -l) 个"
else
  log "未提供 router-agent/quiz-bank/banks/questions.*.json，使用示例题库（demo 模式）"
  printf 'demo\n' >"$STAGE/etc/kids-remote/bank-mode"
fi
chmod 600 "$STAGE/etc/kids-remote/questions.json" 2>/dev/null || true
chmod 644 "$STAGE/etc/config/kids-remote"

set_opt() { sed -i "s#^\([[:space:]]*option $1\) .*#\1 '$2'#" "$STAGE/etc/config/kids-remote"; }
case "$DEVICE_ID" in *[!A-Za-z0-9._-]*) die "DEVICE_ID 只允许 [A-Za-z0-9._-]" ;; esac
case "$MQTT_HOST" in *[!A-Za-z0-9._-]*) die "MQTT_HOST 只允许主机名字符" ;; esac
case "$MQTT_PORT" in *[!0-9]*) [[ -z "$MQTT_PORT" ]] || die "MQTT_PORT 必须是数字" ;; esac
set_opt device_id "$DEVICE_ID"
if [[ -n "$DEVICE_ID" ]]; then set_opt clientid "dev:$DEVICE_ID"; set_opt username "dev:$DEVICE_ID"; else set_opt clientid ''; set_opt username ''; fi
[[ -n "$MQTT_HOST" ]] && set_opt mqtt_host "$MQTT_HOST"
[[ -n "$MQTT_PORT" ]] && set_opt mqtt_port "$MQTT_PORT"
[[ "$ENABLE_PORTAL" = '1' ]] && { set_opt quiz_portal_enabled '1'; set_opt quiz_enabled '1'; }
case "$PAIR_KEY" in
  '') : ;;
  *[!0-9a-fA-F]*) die "PAIR_KEY 只允许 hex" ;;
  *) [[ ${#PAIR_KEY} -ge 16 ]] || die "PAIR_KEY 至少 16 hex"; set_opt pair_key "$PAIR_KEY" ;;
esac
set_opt pair_allow_wifi_key '0'
[[ -n "$EXAM_API_BASE" ]] && set_opt exam_api_base "$EXAM_API_BASE"
set_opt ota_enabled "$OTA_ENABLED"
if [[ -n "$ROOT_PASSWORD" ]]; then
  need_cmd openssl
  HASH="$(openssl passwd -6 "$ROOT_PASSWORD")"
  cat >"$STAGE/etc/uci-defaults/97-root-password" <<EOF
#!/bin/sh
[ -n "\$IPKG_INSTROOT" ] && exit 0
printf '%s\n' 'root:${HASH}' | chpasswd -e
exit 0
EOF
  chmod 755 "$STAGE/etc/uci-defaults/97-root-password"
  warn "已写入测试 root 密码（仅本次镜像；生产镜像不要带 ROOT_PASSWORD）"
fi
if [[ -n "$DEFAULT_GRADE" ]]; then
  case "$DEFAULT_GRADE" in g1|g2|g3|g4|g5|g6|g7|g8|g9|g10|g11|g12|guest) : ;; *) die "DEFAULT_GRADE 非法：${DEFAULT_GRADE}" ;; esac
  set_opt quiz_default_grade "$DEFAULT_GRADE"
fi
find "$STAGE" -type f \( -name '*.sh' -o -path '*/etc/init.d/*' -o -path '*/cgi-bin/*' -o -name '95-*' -o -name '96-*' \) -exec chmod 755 {} +

# 设备型号必须与 manifest model 一致，否则 OTA 验签的机型检查 (rc=5) 会失败。
if [[ -f "$STAGE/etc/config/kids-remote" ]]; then
  sed -i "s/option device_model .*/option device_model '${MODEL}'/" "$STAGE/etc/config/kids-remote"
fi
# 设备 MQTT 只信 CA 链；镜像必须内置（公开证书，不是密钥），否则首次启动即 "CA chain not found"。
_CA_SRC="${CLI_CA_BUNDLE:-}"
if [[ -z "$_CA_SRC" ]]; then
  for _c in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do
    [[ -r "$_c" ]] && { _CA_SRC="$_c"; break; }
  done
fi
if [[ -n "$_CA_SRC" ]]; then
  [[ -r "$_CA_SRC" ]] || die "--ca-bundle 文件不可读：$_CA_SRC"
  mkdir -p "$STAGE/etc/kids-remote"
  cp -f "$_CA_SRC" "$STAGE/etc/kids-remote/client-ca.crt"
  chmod 600 "$STAGE/etc/kids-remote/client-ca.crt"
  log "CA 链已写入镜像：/etc/kids-remote/client-ca.crt（来自 $_CA_SRC）"
else
  warn "未找到 CA 链；设备 MQTT 首次启动会失败，请用 --ca-bundle 指定"
fi

OVERLAY_SHA="$(tar --sort=name --mtime="@${SOURCE_DATE_EPOCH}" --owner=0 --group=0 --numeric-owner -cf - -C "$STAGE" . 2>/dev/null | sha256sum | cut -d' ' -f1)"

# ---- 构建 ----
# OTA 公钥必须在 ImageBuilder 打包前进入 STAGE；否则 manifest 有 pubkey、镜像里没有。
if [[ -n "${CLI_OTA_PUBKEY:-}" ]]; then
  mkdir -p "$STAGE/etc/kids-remote"
  cp -f "$CLI_OTA_PUBKEY" "$STAGE/etc/kids-remote/ota.pub"
  chmod 644 "$STAGE/etc/kids-remote/ota.pub"
  OTA_PUBKEY_SHA256="$(sha256sum "$STAGE/etc/kids-remote/ota.pub" | cut -d' ' -f1)"
  export OTA_PUBKEY_SHA256
  log "OTA 公钥已写入镜像：/etc/kids-remote/ota.pub (sha256=${OTA_PUBKEY_SHA256:0:16}…)"
fi

build_once() {
  log "make image target=${TARGET} profile=${PROFILE} version=${VERSION} reproducible=${REPRODUCIBLE} sde=${SOURCE_DATE_EPOCH}"
  SOURCE_DATE_EPOCH="$SOURCE_DATE_EPOCH" TZ=UTC LC_ALL=C make -C "$IB_DIR" image \
    PROFILE="$PROFILE" PACKAGES="$PKGS" FILES="$STAGE" ROOTFS_PARTSIZE="$ROOTFS_PARTSIZE"
}
build_once

ART_DIR="$IB_DIR/bin/targets/$TARGET"
[[ -d "$ART_DIR" ]] || die "产物目录不存在：$ART_DIR"

classify_boot() {
  local name="$1"
  case "$name" in
    *combined-efi*|*-efi.*) echo uefi ;;
    *combined.img*|*.img.gz|*.img) echo legacy ;;
    *sysupgrade*) echo sysupgrade ;;
    *factory*) echo factory ;;
    *.itb) echo itb ;;
    *) echo unknown ;;
  esac
}
boot_selected() {
  local boot="$1"
  case "$BOOT" in
    both) return 0 ;;
    uefi) [[ "$boot" = 'uefi' ]] ;;
    legacy) [[ "$boot" = 'legacy' ]] ;;
    *) return 1 ;;
  esac
}
collect_artifacts() { # dest
  local dest="$1" f base boot count=0
  mkdir -p "$dest"
  for pat in '*.img.gz' '*.img' '*.itb' '*.bin' '*.tar.gz'; do
    for f in "$ART_DIR"/$pat; do
      [[ -e "$f" ]] || continue
      base="$(basename "$f")"
      boot="$(classify_boot "$base")"
      boot_selected "$boot" || continue
      cp -f "$f" "$dest"/
      count=$((count + 1))
    done
  done
  [[ "$count" -gt 0 ]] || die "没有找到匹配 boot=${BOOT} 的镜像产物（产物目录：${ART_DIR}）"
  echo "$count"
}
rm -rf "${TMP}/first" "${TMP}/second"
BUILT_LIST="$TMP/built.txt"
collect_artifacts "${TMP}/first" >/dev/null
( cd "${TMP}/first" && ls -1 ) >"$BUILT_LIST"
cp -f "${TMP}/first"/* "$OUT"/

DOUBLE_VERIFIED='false'
if [[ "$DOUBLE_BUILD" = '1' ]]; then
  log "可复现自检：第二次构建并比对 sha256（耗时翻倍）"
  rm -rf "$IB_DIR/bin"
  build_once
  collect_artifacts "${TMP}/second" >/dev/null
  for f in "${TMP}/first"/*; do
    base="$(basename "$f")"
    [[ -f "${TMP}/second/$base" ]] || die "双构建产物不一致：第二次缺少 ${base}"
    a="$(sha256sum "$f" | cut -d' ' -f1)"; b="$(sha256sum "${TMP}/second/$base" | cut -d' ' -f1)"
    [[ "$a" = "$b" ]] || die "双构建 sha256 不一致：${base}（${a} != ${b}）；请检查 ImageBuilder/包源是否固定"
  done
  DOUBLE_VERIFIED='true'
fi

# ---- 产物信息（sha256/size/boot） ----
ARTIFACTS_TSV="$TMP/artifacts.tsv"
: >"$ARTIFACTS_TSV"
while IFS= read -r base; do
  [[ -n "$base" ]] || continue
  f="$OUT/$base"
  boot="$(classify_boot "$base")"
  size="$(stat -c '%s' "$f" 2>/dev/null || stat -f '%z' "$f")"
  sha="$(sha256sum "$f" | cut -d' ' -f1)"
  printf '%s\t%s\t%s\t%s\n' "$base" "$size" "$sha" "$boot" >>"$ARTIFACTS_TSV"
done <"$BUILT_LIST"
[[ -s "$ARTIFACTS_TSV" ]] || die "产物清单为空"

# ---- 最小 SBOM（可替换/增强；记录包与构建来源） ----
export MODEL FW_VERSION VERSION TARGET PROFILE ARCH BUILD_ID GIT_SHA GIT_DIRTY VARIANT BOOT
export REPRODUCIBLE SOURCE_DATE_EPOCH IB_NAME IB_URL IB_SHA256 IB_PINNED OVERLAY_SHA
export DOUBLE_VERIFIED PKG_LIST="$PKGS" MANIFEST_PATH ARTIFACTS_TSV
export SIGN_ENABLED="$SIGN" SIGN_KEY_ID="${SIGN_KEY_ID:-}"
SBOM_FILE="$OUT/sbom.json"
export SBOM_FILE
if [[ -n "$SBOM_INPUT" ]]; then
  [[ -f "$SBOM_INPUT" ]] || die "SBOM 输入不存在：${SBOM_INPUT}"
  cp -f "$SBOM_INPUT" "$SBOM_FILE"
fi
SBOM_JSON_INPUT="$SBOM_INPUT"
python3 - "$SBOM_FILE" "$SBOM_JSON_INPUT" <<'PY'
import json, os, sys
out, given = sys.argv[1], sys.argv[2]
if given:
    sys.exit(0)
pkgs = os.environ.get("PKG_LIST", "").split()
doc = {
    "bomFormat": "CycloneDX",
    "specVersion": "1.5",
    "version": 1,
    "metadata": {
        "component": {"type": "firmware", "name": os.environ.get("MODEL", ""), "version": os.environ.get("FW_VERSION", "")},
        "properties": [
            {"name": "kids:openwrt", "value": os.environ.get("OWRT_VERSION", "")},
            {"name": "kids:target", "value": os.environ.get("TARGET", "")},
            {"name": "kids:profile", "value": os.environ.get("PROFILE", "")},
            {"name": "kids:git_sha", "value": os.environ.get("GIT_SHA", "")},
            {"name": "kids:build_id", "value": os.environ.get("BUILD_ID", "")},
        ],
    },
    "components": [{"type": "library", "name": p} for p in pkgs],
}
with open(out, "w") as fh:
    json.dump(doc, fh, indent=2, sort_keys=True)
    fh.write("\n")
PY

SBOM_SHA="$(sha256sum "$SBOM_FILE" | cut -d' ' -f1)"

# ---- manifest.json（可选签名；签名在写盘后执行） ----
export SBOM_SHA DEVICE_ID ALLOW_FIXED_DEVICE_ID
python3 - <<'PY'
import json, os
env = os.environ
artifacts = []
with open(env["ARTIFACTS_TSV"]) as fh:
    for line in fh:
        line = line.rstrip("\n")
        if not line:
            continue
        name, size, sha, boot = line.split("\t")
        artifacts.append({"file": name, "size": int(size), "sha256": sha, "boot": boot})
manifest = {
    "schema": "kids.firmware.manifest/v1",
    "kind": "firmware",
    "generated_at": __import__("datetime").datetime.fromtimestamp(int(env["SOURCE_DATE_EPOCH"]), __import__("datetime").timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "model": env["MODEL"],
    "version": env["FW_VERSION"],
    "openwrt": env["VERSION"],
    "target": env["TARGET"],
    "profile": env["PROFILE"],
    "arch": env["ARCH"],
    "variant": env["VARIANT"],
    "boot_mode": env["BOOT"],
    "build_id": env["BUILD_ID"],
    "git_sha": env["GIT_SHA"],
    "git_dirty": env["GIT_DIRTY"],
    "reproducible": {
        "enabled": env["REPRODUCIBLE"] == "1",
        "source_date_epoch": int(env["SOURCE_DATE_EPOCH"]),
        "overlay_sha256": env["OVERLAY_SHA"],
        "double_build_verified": env["DOUBLE_VERIFIED"] == "true",
        "imagebuilder_sha256_pinned": env["IB_PINNED"] == "true",
    },
    "imagebuilder": {
        "name": env["IB_NAME"],
        "url": env["IB_URL"] or None,
        "sha256": env["IB_SHA256"],
        "version": env["VERSION"],
    },
    "packages": env.get("PKG_LIST", "").split(),
    "sbom": {"file": os.path.basename(env["SBOM_FILE"]) if env.get("SBOM_FILE") else "sbom.json", "sha256": env["SBOM_SHA"]},
    "device_identity": {
        "mode": "fixed-test-only" if env.get("DEVICE_ID") else "per-device-first-boot",
        "fixed_device_id": env.get("DEVICE_ID") or None,
        "test_only": bool(env.get("DEVICE_ID")),
        "allow_fixed_device_id": env.get("ALLOW_FIXED_DEVICE_ID") == "1",
        "production_note": "fixed-test-only images MUST NOT be shipped; production uses empty device_id and factory provisioning"
    },
    "ota": {
        "pubkey_path": "/etc/kids-remote/ota.pub" if env.get("OTA_PUBKEY_SHA256") else None,
        "pubkey_sha256": env.get("OTA_PUBKEY_SHA256") or None,
    },
    "signing": {
        "algorithm": "ed25519",
        "key_id": env.get("SIGN_KEY_ID") or None,
        "signed": env.get("SIGN_ENABLED") == "1",
        "manifest_sig": "manifest.json.sig" if env.get("SIGN_ENABLED") == "1" else None,
        "artifact_sig_suffix": ".sig",
    },
    "artifacts": artifacts,
}
with open(env["MANIFEST_PATH"], "w") as fh:
    json.dump(manifest, fh, indent=2, sort_keys=True)
    fh.write("\n")
PY
[[ -f "$MANIFEST_PATH" ]] || die "manifest 生成失败"

# ---- 离线签名（manifest + 每个镜像；绝不打印私钥） ----
if [[ "$SIGN" = '1' ]]; then
  log "Ed25519 离线签名：manifest+镜像（key_id=${SIGN_KEY_ID}）"
  sign_one() {
    local f="$1"
    openssl pkeyutl -sign -rawin -inkey "$SIGN_KEY" -in "$f" -out "${f}.sig" 2>/dev/null \
      || die "签名失败：$(basename "$f")（需要 OpenSSL 3.x 且密钥为 Ed25519）"
    openssl pkeyutl -verify -pubin -inkey "$SIGN_KEY_PUB" -rawin -in "$f" -sigfile "${f}.sig" >/dev/null 2>&1 \
      || die "签名自校验失败：$(basename "$f")"
  }
  sign_one "$MANIFEST_PATH"
  while IFS= read -r base; do
    [[ -n "$base" ]] && sign_one "$OUT/$base"
  done <"$BUILT_LIST"
  log "签名完成（*.sig 为 base64 分离签名；公钥指纹 ${KEY_FINGERPRINT:0:16}…）"
fi

# ---- SHA256SUMS（含 manifest；签名文件不列入） ----
(
  cd "$OUT"
  : >SHA256SUMS
  while IFS= read -r base; do
    [[ -n "$base" ]] && sha256sum "$base" >>SHA256SUMS
  done <"$BUILT_LIST"
  [[ -e sbom.json ]] && sha256sum sbom.json >>SHA256SUMS
  sha256sum "$(basename "$MANIFEST_PATH")" >>SHA256SUMS 2>/dev/null || true
)
log "产物："
( cd "$OUT" && ls -lh --time-style=+%Y-%m-%d\ %H:%M openwrt-* sbom.json manifest.json 2>/dev/null || ls -lh )
log "manifest: ${MANIFEST_PATH}"
log "签名: $([[ "$SIGN" = '1' ]] && echo "已签（${SIGN_KEY_ID}）" || echo '未签（UNVERIFIED；生产发布必须离线签名）')"
log "校验: node scripts/verify-image.mjs --manifest \"${MANIFEST_PATH}\"$([[ "$SIGN" = '1' ]] && echo " --pubkey <ed25519-public.pem> --require-signature")"
log "完成（model=${MODEL} fw=${FW_VERSION} openwrt=${VERSION} boot=${BOOT}）"
