#!/usr/bin/env bash
# =============================================================================
# 证书同步：acme.sh（api.jaynb.com，SAN 含 mqtt.jaynb.com）→ 1Panel 站点 + EMQX 证书目录；
# 变化时校验并 reload OpenResty；EMQX 证书由 EMQX 自动重载（约 120s）或维护窗口重启。
# acme.sh 由 root cron（0/6/12/18 点）续期；本脚本建议 cron 在续期后 20 分钟运行，
# 实现「续期后自动生效」（当前现网证书为手工拷贝，无 Le_Real/reload hook）。
#
# 用法：scripts/sync-certs.sh [--check] [--no-reload]
#   --check     只比对 hash（不写、不 reload）；有漂移 → exit 1
#   --no-reload 写入但不 reload OpenResty
# 环境：KIDS_CLOUD_DIR（默认 /opt/1panel/docker/compose/kids-cloud）
# =============================================================================
set -Eeuo pipefail

ACME_DIR="${ACME_DIR:-/root/.acme.sh/api.jaynb.com_ecc}"
ACME_FULL="${ACME_FULL:-$ACME_DIR/fullchain.cer}"
ACME_KEY="${ACME_KEY:-$ACME_DIR/api.jaynb.com.key}"
SITE_CERT_DIR="${SITE_CERT_DIR:-/opt/1panel/www/sites/api/ssl}"
KIDS_CLOUD_DIR="${KIDS_CLOUD_DIR:-/opt/1panel/docker/compose/kids-cloud}"
EMQX_CERT_DIR="${EMQX_CERT_DIR:-$KIDS_CLOUD_DIR/emqx/certs}"
OLD_EMQX_CERT_DIR="${OLD_EMQX_CERT_DIR:-/opt/1panel/docker/compose/kids-admin/emqx-prod-certs}"
CHECK_ONLY=0
NO_RELOAD=0

log() { printf '[sync-certs][%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
warn() { printf '[sync-certs][WARN] %s\n' "$*" >&2; }
die() { printf '[sync-certs][ERROR] %s\n' "$*" >&2; exit 1; }

for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --no-reload) NO_RELOAD=1 ;;
    -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "未知参数：$arg" ;;
  esac
done

[[ "$(id -u)" -eq 0 ]] || die "需要 root"
[[ -r "$ACME_FULL" && -r "$ACME_KEY" ]] || die "找不到 acme 证书：$ACME_FULL / $ACME_KEY（确认域名/目录）"
command -v openssl >/dev/null 2>&1 || die "缺少 openssl"

# 源证书/私钥匹配 + 有效期/SAN 校验（不输出私钥）
src_pub="$(openssl x509 -in "$ACME_FULL" -pubkey -noout 2>/dev/null | sha256sum | cut -d' ' -f1)"
key_pub="$(openssl pkey -in "$ACME_KEY" -pubout 2>/dev/null | sha256sum | cut -d' ' -f1)"
[[ -n "$src_pub" && "$src_pub" = "$key_pub" ]] || die "acme 证书与私钥不匹配"
if ! openssl x509 -in "$ACME_FULL" -noout -checkend 604800 >/dev/null 2>&1; then
  warn "acme 证书 7 天内到期或已过期（检查 acme.sh cron/续期日志）"
fi
san="$(openssl x509 -in "$ACME_FULL" -noout -ext subjectAltName 2>/dev/null | tr -d ' ' | tr '\n' ' ')"
[[ "$san" == *"DNS:api.jaynb.com"* && "$san" == *"DNS:mqtt.jaynb.com"* ]] || warn "SAN 未同时包含 api/mqtt：${san}"
src_sha="$(sha256sum "$ACME_FULL" | cut -d' ' -f1)"
log "acme 证书：$(openssl x509 -in "$ACME_FULL" -noout -enddate 2>/dev/null) SAN 含 api+mqtt"

declare -a TARGET_DIRS=("$SITE_CERT_DIR" "$EMQX_CERT_DIR")
[[ -d "$OLD_EMQX_CERT_DIR" ]] && TARGET_DIRS+=("$OLD_EMQX_CERT_DIR")

changed=0
for dir in "${TARGET_DIRS[@]}"; do
  cur="$(sha256sum "$dir/fullchain.pem" 2>/dev/null | cut -d' ' -f1 || true)"
  if [[ "$cur" == "$src_sha" ]]; then
    log "已是最新：$dir"
    continue
  fi
  changed=1
  if [[ "$CHECK_ONLY" = '1' ]]; then
    log "需要同步：$dir（当前 ${cur:0:8}… ≠ acme ${src_sha:0:8}…）"
    continue
  fi
  mkdir -p "$dir"
  tmpf="$dir/.fullchain.pem.tmp.$$"; tmpk="$dir/.privkey.pem.tmp.$$"
  trap 'rm -f "$tmpf" "$tmpk"' EXIT
  install -m 644 "$ACME_FULL" "$tmpf"
  install -m 600 "$ACME_KEY" "$tmpk"
  mv -f "$tmpf" "$dir/fullchain.pem"
  mv -f "$tmpk" "$dir/privkey.pem"
  trap - EXIT
  log "已更新：$dir（fullchain 644 / privkey 600）"
done

if [[ "$CHECK_ONLY" = '1' ]]; then
  [[ "$changed" = '0' ]] && { log "✅ 全部证书与 acme 一致"; exit 0; }
  log "❌ 证书存在漂移（--check 不写入）；运行不带 --check 同步"
  exit 1
fi

if [[ "$NO_RELOAD" = '1' ]]; then
  log "--no-reload：跳过 OpenResty reload；EMQX 约 120s 自动重载。"
  exit 0
fi

# OpenResty reload（仅当证书有变化）
if [[ "$changed" = '1' ]]; then
  cname="$(docker ps --format '{{.Names}}' 2>/dev/null | grep -E '^1Panel-openresty-' | head -n1 || true)"
  if [[ -n "$cname" ]]; then
    docker exec "$cname" nginx -t >/dev/null 2>&1 || die "nginx -t 失败，未 reload（证书文件已更新，需人工检查）"
    docker exec "$cname" nginx -s reload >/dev/null 2>&1 || die "OpenResty reload 失败"
    log "OpenResty(${cname}) nginx -t OK 并已 reload"
  else
    warn "未找到 1Panel-openresty 容器，跳过 nginx reload（请手动在 1Panel 重载）"
  fi
  if docker inspect kids-emqx >/dev/null 2>&1; then
    log "EMQX 证书已更新；EMQX 约 120s 自动重载（或维护窗口内重启 kids-emqx）。验证：openssl s_client -connect mqtt.jaynb.com:8883 -servername mqtt.jaynb.com"
  fi
else
  log "证书无变化，无需 reload"
fi
