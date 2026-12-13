#!/usr/bin/env bash
# =============================================================================
# kids-cloud · Cloudflare DNS-01 通配符证书自动签发（ACME_METHOD=dns-cloudflare）
#
# 作用（契约 §1 / D9 + docs/03 §4）：
#   1) 读取 .env（API_HOST / MQTT_HOST / ACME_EMAIL / CF_DNS_API_TOKEN）
#   2) 用 certbot + certbot-dns-cloudflare 签 *.DOMAIN + DOMAIN 一张通配符证书
#      （同时覆盖 api.DOMAIN 与 mqtt.DOMAIN，nginx 与 EMQX 共用）
#   3) 把 fullchain.pem / privkey.pem 部署到 ./certs 并修正属主（EMQX 容器 uid 1000）
#   4) 安装续期 deploy-hook（renew 后自动复制证书 + nginx reload）
#   5) 立刻 nginx reload（EMQX 默认每 120s 自动重载证书，无需重启）
#
# 前置：
#   - DNS 在 Cloudflare 托管；API_TOKEN 仅 Zone.DNS:Edit 权限且限定该 zone
#   - 以 root/sudo 运行；已安装 certbot + dns-cloudflare 插件：
#       apt-get install -y certbot python3-certbot-dns-cloudflare
#     或 snap：snap install certbot --classic && snap install certbot-dns-cloudflare
#
# 用法：
#   scripts/issue-cert.sh                  # 正式签发 + 部署 + reload
#   scripts/issue-cert.sh --dry-run        # ACME staging dry-run（不消耗配额，验证配置）
#   scripts/issue-cert.sh --staging        # 使用 Let's Encrypt staging 签测试证书
#   scripts/issue-cert.sh --no-reload      # 只签发/部署，不 reload nginx
#   scripts/issue-cert.sh --force          # 证书未到期也强制重签（排障用）
#
# 退出码：0 成功；2 参数/配置错误；3 依赖缺失；4 certbot 失败；5 部署/权限失败。
# 说明：HTTP-01 webroot 备选方案不在本脚本范围（CF 橙云下校验可能被拦），步骤见 docs/03 §4。
# =============================================================================
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${PROJECT_DIR}/.env}"
CERTS_DIR="${CERTS_DIR:-${PROJECT_DIR}/certs}"
RENEW_HOOK_DIR="/etc/letsencrypt/renewal-hooks/deploy"
RENEW_HOOK="${RENEW_HOOK_DIR}/kids-cloud-certs.sh"
CRED_FILE="/etc/letsencrypt/cloudflare-kids.ini"
DRY_RUN=0
STAGING=0
DO_RELOAD=1
FORCE=0

log()  { printf '[%s] [issue-cert] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
warn() { printf '[%s] [issue-cert] WARN: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die()  { local code="${2:-1}"; printf '[%s] [issue-cert] ERROR: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >&2; exit "$code"; }

usage() {
  sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

usage_error() { usage; exit 2; }

env_get() { # 从 .env 只取单行 KEY=VALUE（不做 shell 求值）
  local key="$1" def="${2:-}" line=""
  if [[ -f "$ENV_FILE" ]]; then
    line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" | tail -n1 || true)"
  fi
  if [[ -n "$line" ]]; then
    printf '%s' "${line#*=}" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//'
  else
    printf '%s' "$def"
  fi
}

run_compose() { ( cd -- "${PROJECT_DIR}" && docker compose "$@" ); }

parse_args() {
  for arg in "$@"; do
    case "$arg" in
      --dry-run|-n) DRY_RUN=1 ;;
      --staging)    STAGING=1 ;;
      --no-reload)  DO_RELOAD=0 ;;
      --force)      FORCE=1 ;;
      -h|--help)    usage; exit 0 ;;
      *)            printf '[issue-cert] 未知参数: %s\n' "$arg" >&2; usage_error ;;
    esac
  done
}

derive_domain() {
  # 从 API_HOST / MQTT_HOST 推导根域：api.example.com + mqtt.example.com → example.com
  local api="$1" mqtt="$2" base=""
  if [[ -n "${ACME_DOMAIN:-}" ]]; then printf '%s' "$ACME_DOMAIN"; return 0; fi
  if [[ "$api" == api.* ]]; then base="${api#api.}"; elif [[ "$mqtt" == mqtt.* ]]; then base="${mqtt#mqtt.}"; fi
  [[ -n "$base" ]] || return 1
  [[ "$api" == "api.${base}" ]] || return 1
  [[ "$mqtt" == "mqtt.${base}" ]] || return 1
  printf '%s' "$base"
}

install_renew_hook() {
  local hook_tmp
  hook_tmp="$(mktemp)"
  cat > "$hook_tmp" <<HOOK
#!/usr/bin/env bash
# 由 scripts/issue-cert.sh 自动安装：Let's Encrypt 续期后部署证书并重载 nginx。
set -Eeuo pipefail
LINEAGE_DIR="/etc/letsencrypt/live/${DOMAIN}"
CERTS_DIR="${CERTS_DIR}"
cp -L "\${LINEAGE_DIR}/fullchain.pem" "\${LINEAGE_DIR}/privkey.pem" "\${CERTS_DIR}/"
chown 1000:1000 "\${CERTS_DIR}/fullchain.pem" "\${CERTS_DIR}/privkey.pem" 2>/dev/null || true
chmod 640 "\${CERTS_DIR}/privkey.pem"
chmod 644 "\${CERTS_DIR}/fullchain.pem"
if command -v docker >/dev/null 2>&1 && [ -f "${PROJECT_DIR}/docker-compose.yml" ]; then
  ( cd "${PROJECT_DIR}" && docker compose exec -T nginx nginx -s reload ) || true
fi
# EMQX 默认每 120s 自动重新加载证书，无需重启；若立即生效可手动 restart（会断连）。
HOOK
  install -d -m 755 "$RENEW_HOOK_DIR"
  install -m 755 "$hook_tmp" "$RENEW_HOOK"
  rm -f -- "$hook_tmp"
  log "已安装续期 deploy-hook: ${RENEW_HOOK}"
}

deploy_certs() {
  local lineage="/etc/letsencrypt/live/${DOMAIN}" src
  [[ -r "${lineage}/fullchain.pem" && -r "${lineage}/privkey.pem" ]] \
    || die "certbot 产物不存在: ${lineage}（签发失败？）" 4
  install -d -m 750 "$CERTS_DIR"
  for src in fullchain.pem privkey.pem; do
    cp -L "${lineage}/${src}" "${CERTS_DIR}/${src}.tmp"
    mv -f "${CERTS_DIR}/${src}.tmp" "${CERTS_DIR}/${src}"
  done
  # EMQX 容器内以 uid/gid 1000 运行，必须可读私钥；nginx 以 root 读取
  chown 1000:1000 "${CERTS_DIR}/fullchain.pem" "${CERTS_DIR}/privkey.pem" 2>/dev/null \
    || warn "chown 1000:1000 失败（非 root？EMQX 可能读不到私钥）"
  chmod 644 "${CERTS_DIR}/fullchain.pem"
  chmod 640 "${CERTS_DIR}/privkey.pem"
  log "证书已部署到 ${CERTS_DIR}/{fullchain.pem,privkey.pem}"
}

reload_nginx() {
  [[ "$DO_RELOAD" -eq 1 ]] || { log "--no-reload：跳过 nginx reload"; return 0; }
  if run_compose ps --status running --services 2>/dev/null | grep -qx nginx; then
    run_compose exec -T nginx nginx -s reload && log "nginx 已 reload（零中断）"
  else
    warn "nginx 未运行，跳过 reload（首次部署时 nginx 启动会自动加载新证书）"
  fi
}

verify_cert() {
  local fullchain="${CERTS_DIR}/fullchain.pem"
  [[ -r "$fullchain" ]] || { warn "无证书可校验"; return 0; }
  log "证书有效期：$(openssl x509 -in "$fullchain" -noout -enddate 2>/dev/null || echo unknown)"
  log "SAN：$(openssl x509 -in "$fullchain" -noout -text 2>/dev/null | grep -A1 'Subject Alternative Name' | tail -1 | sed 's/^ *//' || echo unknown)"
}

main() {
  parse_args "$@"
  [[ "$(id -u)" -eq 0 ]] || die "需要 root 权限（写 /etc/letsencrypt、reload 容器），请用 sudo 运行" 2
  command -v openssl >/dev/null 2>&1 || die "缺少 openssl" 3
  command -v certbot >/dev/null 2>&1 || die "缺少 certbot（apt-get install -y certbot python3-certbot-dns-cloudflare）" 3
  certbot plugins 2>/dev/null | grep -qi 'dns-cloudflare' \
    || die "certbot 缺少 dns-cloudflare 插件（apt-get install -y python3-certbot-dns-cloudflare）" 3

  local api_host mqtt_host acme_email acme_method cf_token domain
  api_host="$(env_get API_HOST)"
  mqtt_host="$(env_get MQTT_HOST)"
  acme_email="$(env_get ACME_EMAIL)"
  acme_method="$(env_get ACME_METHOD dns-cloudflare)"
  cf_token="$(env_get CF_DNS_API_TOKEN)"
  [[ -n "$api_host" && -n "$mqtt_host" ]] || die "${ENV_FILE} 缺少 API_HOST/MQTT_HOST" 2
  [[ "$acme_method" == "dns-cloudflare" ]] \
    || die "ACME_METHOD=${acme_method}；本脚本只自动化 dns-cloudflare，webroot 手工步骤见 docs/03 §4" 2
  [[ -n "$cf_token" ]] || die "${ENV_FILE} 缺少 CF_DNS_API_TOKEN（Zone.DNS:Edit，限定 zone）" 2
  [[ -n "$acme_email" ]] || die "${ENV_FILE} 缺少 ACME_EMAIL" 2
  domain="$(derive_domain "$api_host" "$mqtt_host")" \
    || die "无法从 API_HOST=${api_host} / MQTT_HOST=${mqtt_host} 推导同一根域（应形如 api.X / mqtt.X）；可在 .env 加 ACME_DOMAIN" 2
  log "根域=${domain}  覆盖 SAN=api.${domain} / mqtt.${domain} / *.${domain}"

  # Cloudflare 凭据文件（certbot 要求 600，仅 root 可读；续期也用它）
  install -d -m 700 /etc/letsencrypt
  printf 'dns_cloudflare_api_token = %s\n' "$cf_token" > "$CRED_FILE"
  chmod 600 "$CRED_FILE"
  log "已写入 Cloudflare 凭据: ${CRED_FILE}（600）"

  local -a certbot_args=(
    certonly --non-interactive --agree-tos --no-eff-email
    --dns-cloudflare --dns-cloudflare-credentials "$CRED_FILE"
    --dns-cloudflare-propagation-seconds 30
    --cert-name "$domain" -d "$domain" -d "*.${domain}"
    --email "$acme_email"
    --deploy-hook "bash ${RENEW_HOOK}"
  )
  [[ "$DRY_RUN" -eq 1 ]] && certbot_args+=(--dry-run)
  [[ "$STAGING" -eq 1 ]] && certbot_args+=(--staging)
  [[ "$FORCE" -eq 1 ]] && certbot_args+=(--force-renewal)

  # deploy-hook 必须在签发前就位（首次签发时 certbot 也会调用它）
  install_renew_hook
  log "开始签发（certbot ${certbot_args[*]}）"
  certbot "${certbot_args[@]}" || die "certbot 签发失败（检查 CF token 权限 / DNS 传播 / 配额）" 4

  if [[ "$STAGING" -eq 1 || "$DRY_RUN" -eq 1 ]]; then
    log "staging/dry-run 完成：证书未部署（正式证书请去掉 --dry-run/--staging 重跑）"
    verify_cert
    exit 0
  fi

  deploy_certs
  reload_nginx
  verify_cert
  log "完成。验证："
  log "  curl -fsS https://${api_host}/healthz"
  log "  openssl s_client -connect ${mqtt_host}:8883 -servername ${mqtt_host} </dev/null | openssl x509 -noout -enddate"
  log "续期：certbot renew 由系统 timer 自动跑，deploy-hook 会复制证书并 reload nginx"
}

main "$@"
