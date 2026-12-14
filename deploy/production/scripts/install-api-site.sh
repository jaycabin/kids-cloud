#!/usr/bin/env bash
# =============================================================================
# 安装/更新 1Panel OpenResty 的 api 站点配置（带备份、nginx -t、失败自动回滚）。
# 只改 /opt/1panel/www/conf.d/api.jaynb.com.conf；不触碰 admin 站点、不重启容器。
#
# 用法（生产 root）：
#   scripts/install-api-site.sh --check     # 只 diff，不写
#   scripts/install-api-site.sh --apply     # 备份 → 安装 → nginx -t → reload；失败回滚
# 源文件：<deploy>/nginx/api.jaynb.com.conf；目标可用 TARGET=... 覆盖。
# =============================================================================
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="${SRC:-$HERE/../nginx/api.jaynb.com.conf}"
TARGET="${TARGET:-/opt/1panel/www/conf.d/api.jaynb.com.conf}"
FIRMWARE_DIR="${FIRMWARE_DIR:-/opt/1panel/www/sites/api/firmware}"
MODE=""
log() { printf '[install-api-site] %s\n' "$*"; }
die() { printf '[install-api-site][ERROR] %s\n' "$*" >&2; exit 1; }
for a in "$@"; do case "$a" in --check) MODE=check;; --apply) MODE=apply;; -h|--help) sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0;; *) die "未知参数：$a";; esac; done
[[ -n "$MODE" ]] || die "需指定 --check 或 --apply"
[[ -r "$SRC" ]] || die "源配置不存在：$SRC"

if [[ "$MODE" = check ]]; then
  if diff -u "$TARGET" "$SRC" >/dev/null 2>&1; then log "目标已与源配置一致：$TARGET"; else log "存在差异（--check 不修改）："; diff -u "$TARGET" "$SRC" | sed -n '1,80p' || true; fi
  exit 0
fi

[[ "$(id -u)" -eq 0 ]] || die "需要 root（--apply 会写配置并 reload）"
cname="$(docker ps --format '{{.Names}}' 2>/dev/null | grep -E '^1Panel-openresty-' | head -n1 || true)"
[[ -n "$cname" ]] || die "未找到 1Panel-openresty 容器"
backup="${TARGET}.bak-$(date -u +%Y%m%dT%H%M%SZ)"
[[ -f "$TARGET" ]] && cp -a "$TARGET" "$backup"
log "已备份：${backup:-（原文件不存在）}"
mkdir -p "$FIRMWARE_DIR"
install -m 644 "$SRC" "$TARGET"
if ! docker exec "$cname" nginx -t >/tmp/nginx-test.out 2>&1; then
  cat /tmp/nginx-test.out >&2 || true
  if [[ -f "$backup" ]]; then cp -a "$backup" "$TARGET"; fi
  die "nginx -t 失败，已回滚到原配置；未 reload"
fi
log "nginx -t OK：$(grep -E 'syntax is ok|test is successful' /tmp/nginx-test.out | tr '\n' ' ')"
rm -f /tmp/nginx-test.out
if ! docker exec "$cname" nginx -s reload >/dev/null 2>&1; then
  if [[ -f "$backup" ]]; then cp -a "$backup" "$TARGET"; docker exec "$cname" nginx -s reload >/dev/null 2>&1 || true; fi
  die "reload 失败，已回滚"
fi
log "✅ 已安装并 reload；回滚：cp -a ${backup} ${TARGET} && docker exec ${cname} nginx -t && docker exec ${cname} nginx -s reload"
log "验证：curl -sSI https://api.jaynb.com/healthz | grep -iE 'HTTP/|strict-transport|x-frame|nosniff'；curl -sS https://api.jaynb.com/healthz"
