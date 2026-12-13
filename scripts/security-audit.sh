#!/usr/bin/env bash
# =============================================================================
# security-audit.sh — kids-cloud 生产安全基线**只读**审计
# 版本: v1.0 (2026-12-12)   配套文档: docs/05-安全威胁模型与加固.md
#
# 性质：只读探测。不写仓库、不改系统、不启动/重启任何服务、不发凭据、不订阅业务主题。
#      仅做：读文件/读 /proc/stat、TCP connect、TLS 握手、HTTP GET、openssl s_client。
#      唯一写入是 mktemp -d 临时目录（存 TLS 输出），退出时自动删除。
#
# 依赖（缺失时自动 SKIP，不影响其余检查）：
#   必需: bash>=4, grep, sed, awk, date, openssl(1.1.1+/3.x), curl
#   推荐: git（静态扫描/.env 跟踪）、ss 或 netstat（监听面）、getent（DNS）
#   可选: mosquitto-clients（mosquitto_sub，用于 8883 匿名连接探测）、jq
#         docker / docker compose（发布端口与运行态检查；缺失时优雅跳过并提示）
#         dig（CF/DNS 判断，缺失时回退 getent）
#   环境变量: DISK_WARN_PCT(默认 80) / DISK_FAIL_PCT(默认 90) 调整磁盘阈值（沙箱/CI 用）
#
# 用法:
#   scripts/security-audit.sh [选项]
#     --repo DIR        仓库根目录（默认脚本上级目录）
#     --api-host H      API 域名（默认 $API_HOST 或 api.$DOMAIN）
#     --mqtt-host H     MQTT 域名（默认 $MQTT_HOST 或 mqtt.$DOMAIN）
#     --origin-ip IP    源站公网 IP（用于验证 CF 直连/AOP 是否被绕过；可选）
#     --ca-file PEM     校验 8883/443 证书链用 CA（可选；生产应传入）
#     --repo-only       仅静态检查（不发起任何网络请求，适合 CI/PR）
#     --strict          WARN 也返回非零（默认仅 FAIL 非零）
#     --timeout SEC     单次网络探测超时（默认 8）
#     --help            帮助
#
# 退出码: 0=无 FAIL（WARN 允许）; 1=存在 FAIL（或 --strict 下有 WARN）; 2=参数错误
#
# 映射: 契约 §10 A4/A13/A15/A18 可完全由本脚本覆盖; A1-A3/A5-A12/A14/A16/A17/
#       A19-A21 需要活栈与端侧，见 docs/06 e2e；本脚本只覆盖其"静态/暴露面"部分。
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd -- "$SCRIPT_DIR/.." && pwd)"
API_HOST="${API_HOST:-}"
MQTT_HOST="${MQTT_HOST:-}"
ORIGIN_IP=""
CA_FILE=""
REPO_ONLY=0
STRICT=0
TMO=8

usage() { sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)       REPO="${2:?--repo 需要参数}"; shift 2 ;;
    --api-host)   API_HOST="${2:?--api-host 需要参数}"; shift 2 ;;
    --mqtt-host)  MQTT_HOST="${2:?--mqtt-host 需要参数}"; shift 2 ;;
    --origin-ip)  ORIGIN_IP="${2:?--origin-ip 需要参数}"; shift 2 ;;
    --ca-file)    CA_FILE="${2:?--ca-file 需要参数}"; shift 2 ;;
    --repo-only)  REPO_ONLY=1; shift ;;
    --strict)     STRICT=1; shift ;;
    --timeout)    TMO="${2:?--timeout 需要参数}"; shift 2 ;;
    --help|-h)    usage ;;
    *) printf '未知参数: %s（--help 查看用法）\n' "$1" >&2; exit 2 ;;
  esac
done

# 若仓库里存在 .env 且未显式给出域名，尝试只读取 host 变量（只读）
if [[ -z "$API_HOST" || -z "$MQTT_HOST" ]]; then
  ENV_FILE="$REPO/.env"
  if [[ -r "$ENV_FILE" ]]; then
    _v() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | head -1 | sed 's/^[^=]*=//; s/^"//; s/"$//' | tr -d '\r' || true; }
    [[ -z "$API_HOST" ]] && API_HOST="$(_v API_HOST)"
    [[ -z "$MQTT_HOST" ]] && MQTT_HOST="$(_v MQTT_HOST)"
    DOMAIN_V="$(_v DOMAIN)"
    [[ -z "$API_HOST" && -n "$DOMAIN_V" ]] && API_HOST="api.$DOMAIN_V"
    [[ -z "$MQTT_HOST" && -n "$DOMAIN_V" ]] && MQTT_HOST="mqtt.$DOMAIN_V"
  fi
fi

PASS=0; WARN=0; FAIL=0; SKIP=0
FAIL_MSGS=(); WARN_MSGS=(); SKIP_MSGS=()

ok()   { PASS=$((PASS+1)); printf '  [PASS] %-34s %s\n' "$1" "${2:-}"; }
warn() { WARN=$((WARN+1)); WARN_MSGS+=("$1: ${2:-}"); printf '  [WARN] %-34s %s\n' "$1" "${2:-}"; }
fail() { FAIL=$((FAIL+1)); FAIL_MSGS+=("$1: ${2:-}"); printf '  [FAIL] %-34s %s\n' "$1" "${2:-}"; }
skip() { SKIP=$((SKIP+1)); SKIP_MSGS+=("$1: ${2:-}"); printf '  [SKIP] %-34s %s\n' "$1" "${2:-}"; }
have() { command -v "$1" >/dev/null 2>&1; }
section() { printf '\n=== %s ===\n' "$1"; }

TMPD="$(mktemp -d 2>/dev/null || true)"
cleanup() { [[ -n "${TMPD:-}" && -d "$TMPD" ]] && rm -rf -- "$TMPD" || true; }
trap cleanup EXIT

# TCP 端口是否可连接（只读；不发送数据）
tcp_open() { # host port
  timeout "$TMO" bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$1" "$2" >/dev/null 2>&1
}
is_perm600() { [[ "$(stat -c '%a' "$1" 2>/dev/null || echo '')" == "600" ]]; }
is_perm700() { [[ "$(stat -c '%a' "$1" 2>/dev/null || echo '')" == "700" ]]; }
has_group_other() { local p; p="$(stat -c '%a' "$1" 2>/dev/null || echo '')"; [[ -n "$p" && "${p: -2}" != "00" ]]; }
dir_exists() { [[ -d "$1" ]]; }

# ---------------------------------------------------------------------------
section "0. 环境与工具"
# ---------------------------------------------------------------------------
printf '  仓库: %s\n' "$REPO"
printf '  API_HOST=%s  MQTT_HOST=%s  origin_ip=%s  repo_only=%s\n' \
  "${API_HOST:-<未设置>}" "${MQTT_HOST:-<未设置>}" "${ORIGIN_IP:-<未设置>}" "$REPO_ONLY"
[[ -d "$REPO" ]] && ok "仓库路径可读" "$REPO" || fail "仓库路径不可读" "$REPO"
have openssl && ok "openssl 可用" "$(openssl version 2>/dev/null | head -1)" || fail "openssl 缺失" "TLS 检查将不可用"
have curl    && ok "curl 可用" || warn "curl 缺失" "HTTP 检查跳过"
have git     && ok "git 可用" || warn "git 缺失" ".env 跟踪/静态扫描降级为文件遍历"
have docker  && ok "docker 可用" || skip "docker 缺失" "运行态端口/容器检查跳过（提示：本机无 docker 时属预期）"
have mosquitto_sub && ok "mosquitto_sub 可用" "匿名连接探测已启用" || skip "mosquitto-clients 缺失" "apt install mosquitto-clients 可启用 8883 匿名探测"

# ---------------------------------------------------------------------------
section "1. 静态检查：发布端口 vs 契约 §1"
# ---------------------------------------------------------------------------
COMPOSE_FILES=()
for f in "$REPO"/docker-compose.yml "$REPO"/docker-compose.yaml "$REPO"/compose.yml "$REPO"/compose.yaml \
         "$REPO"/infra/docker-compose.yml "$REPO"/infra/docker-compose.yaml; do
  [[ -f "$f" ]] && COMPOSE_FILES+=("$f")
done
if [[ ${#COMPOSE_FILES[@]} -eq 0 ]]; then
  skip "compose 文件" "未找到 docker-compose.yml/compose.yml（可能尚未产出，见 docs/03）"
else
  CF_LIST="$(printf '%s\n' "${COMPOSE_FILES[@]}")"
  printf '  compose: %s\n' "$CF_LIST"
  PORTS_LINES="$(grep -hEn '^\s*-\s*"?([0-9]{1,3}(\.[0-9]{1,3}){3}:)?[0-9]{2,5}:[0-9]{2,5}"?' "${COMPOSE_FILES[@]}" 2>/dev/null || true)"
  if [[ -z "$PORTS_LINES" ]]; then
    warn "发布端口" "compose 中未解析到 ports 映射，请人工核对契约 §1"
  else
    printf '  端口映射:\n%s\n' "$PORTS_LINES" | sed 's/^/    /'
    echo "$PORTS_LINES" | grep -qE '[:"]5432:5432' && fail "postgres 不应发布端口" "发现 5432 映射，违反契约 §1" || ok "postgres 未发布 5432"
    echo "$PORTS_LINES" | grep -qE '(^|[^0-9.])18083:18083' && ! echo "$PORTS_LINES" | grep -q '127.0.0.1:18083:18083' \
      && fail "dashboard 未绑定 loopback" "18083 必须 127.0.0.1:18083:18083" || ok "dashboard 绑定 loopback（或未找到映射）"
    echo "$PORTS_LINES" | grep -qE '(^|[^0-9.])3000:3000' && ! echo "$PORTS_LINES" | grep -q '127.0.0.1:3000:3000' \
      && fail "bind-api 未绑定 loopback" "3000 必须 127.0.0.1:3000:3000" || ok "bind-api 绑定 loopback（或未找到映射）"
    echo "$PORTS_LINES" | grep -qE '(^|[^0-9])8883:8883' && ok "8883 已发布（灰云直连，契约 D8）" || warn "8883 未发布" "MQTT 不可用或映射方式不同，请核对"
    echo "$PORTS_LINES" | grep -qE '(^|[^0-9])1883:1883' && fail "明文 1883 被发布" "必须禁用（A4）" || ok "1883 未发布（A4）"
  fi
  # 镜像 latest / digest
  LATEST_LINES="$(grep -hEn '^\s*image:\s*\S+' "${COMPOSE_FILES[@]}" 2>/dev/null | grep -E ':latest\s*$|image:\s*[^:@/]+/[^:@/]+\s*$' || true)"
  if [[ -n "$LATEST_LINES" ]]; then fail "镜像含 latest/无 tag" "$LATEST_LINES"; else ok "镜像均带显式 tag"; fi
  NODIGEST="$(grep -hE '^\s*image:\s*\S+' "${COMPOSE_FILES[@]}" 2>/dev/null | grep -vc '@sha256:' || true)"
  if [[ "${NODIGEST:-0}" -gt 0 ]]; then warn "镜像未 pin digest" "$NODIGEST 个镜像未带 @sha256:（建议 pin，见 docs/05 C1）"; else ok "镜像均已 pin digest"; fi
  # 资源限制（2C2G）
  if grep -hqE 'mem_limit|memory:' "${COMPOSE_FILES[@]}" 2>/dev/null; then ok "compose 含内存限制（2C2G）"; else warn "compose 缺内存限制" "2C2G 必须为 EMQX/pg/bind-api/nginx 设 mem_limit（docs/05 §4.2）"; fi
  if grep -hqE 'max-size|logging:' "${COMPOSE_FILES[@]}" 2>/dev/null; then ok "compose 含日志上限"; else warn "compose 缺日志上限" "docker 日志需 max-size=10m,max-file=3"; fi
  if grep -hqE 'security_opt|no-new-privileges|read_only|cap_drop' "${COMPOSE_FILES[@]}" 2>/dev/null; then ok "compose 含容器加固项"; else warn "compose 缺容器加固项" "read_only/cap_drop/no-new-privileges 缺失"; fi
fi

# ---------------------------------------------------------------------------
section "2. 静态检查：权限 / .env / 密钥泄露（A18）"
# ---------------------------------------------------------------------------
ENV_FILE="$REPO/.env"
if [[ -f "$ENV_FILE" ]]; then
  if is_perm600 "$ENV_FILE"; then ok ".env 权限 600"; else fail ".env 权限非 600" "当前 $(stat -c '%a' "$ENV_FILE" 2>/dev/null)，应 chmod 600"; fi
  if have git && git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
    if git -C "$REPO" ls-files --error-unmatch .env >/dev/null 2>&1; then fail ".env 被 git 跟踪" "git rm --cached .env 并加入 .gitignore"; else ok ".env 未被 git 跟踪"; fi
    git -C "$REPO" check-ignore -q .env 2>/dev/null && ok ".env 已加入 .gitignore" || warn ".env 未在 .gitignore" "追加 .env 到 .gitignore"
  else
    skip ".env git 跟踪检查" "非 git 仓库或 git 不可用"
  fi
else
  warn ".env 不存在" "若已部署应存在且 600（本机未部署时属预期）"
fi

for d in "$REPO/certs" "$REPO/secrets"; do
  if dir_exists "$d"; then
    if is_perm700 "$d"; then ok "$(basename "$d")/ 权限 700"; else fail "$(basename "$d")/ 权限过宽" "当前 $(stat -c '%a' "$d" 2>/dev/null)，应 700"; fi
    while IFS= read -r k; do
      [[ -z "$k" ]] && continue
      if has_group_other "$k"; then fail "私钥权限过宽" "$k 当前 $(stat -c '%a' "$k" 2>/dev/null)，应 600"; else ok "私钥权限 600" "$(basename "$k")"; fi
      if have git && git -C "$REPO" ls-files --error-unmatch "${k#"$REPO"/}" >/dev/null 2>&1; then fail "私钥被 git 跟踪" "$k"; fi
    done < <(find "$d" -type f \( -name '*.key' -o -name 'privkey*.pem' -o -name '*.pem' \) 2>/dev/null | head -20)
  else
    skip "$(basename "$d")/ 检查" "目录不存在（未部署/证书由 03 管理）"
  fi
done

# 高风险密钥模式（不含 .env 本身；文档中的"模式示例"不会命中）
SECRET_PATTERN='-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk_live_[A-Za-z0-9]{20,}|CF_DNS_API_TOKEN=[A-Za-z0-9_-]{20,}|EMQX_API_SECRET=[A-Za-z0-9]{20,}|postgres(ql)?://[^:/[:space:]]+:[^@[:space:]]+@'
if have git && git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
  HITS="$(git -C "$REPO" grep -nIE "$SECRET_PATTERN" -- . ':!*.md' ':!docs' ':!.env' ':!node_modules' ':!scripts/security-audit.sh' 2>/dev/null || true)"
else
  HITS="$(grep -rnIE --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=docs --exclude=.env \
          --exclude=security-audit.sh --exclude='*.md' "$SECRET_PATTERN" "$REPO" 2>/dev/null || true)"
fi
if [[ -n "$HITS" ]]; then fail "工作区疑似明文密钥" "$(echo "$HITS" | head -5 | tr '\n' '; ')"; else ok "工作区无高置信明文密钥"; fi

# .gitignore 是否覆盖敏感文件
if [[ -f "$REPO/.gitignore" ]]; then
  MISSING_GI=""
  for pat in '.env' 'certs/' '*.key' '*.pem' 'backups/'; do grep -qF "$pat" "$REPO/.gitignore" || MISSING_GI="$MISSING_GI $pat"; done
  [[ -z "$MISSING_GI" ]] && ok ".gitignore 覆盖敏感文件" || warn ".gitignore 缺项" "$MISSING_GI"
else
  warn ".gitignore 缺失" "至少忽略 .env/certs/*.key/*.pem/backups/"
fi

# ---------------------------------------------------------------------------
section "3. 静态检查：OpenWrt 插件 / Android APP 高危模式（A19/A20）"
# ---------------------------------------------------------------------------
OWRT_DIRS=()
for d in "$REPO"/openwrt "$REPO"/openwrt-plugin "$REPO"/device "$REPO"/agent "$REPO"/plugin "$REPO"/router; do
  [[ -d "$d" ]] && OWRT_DIRS+=("$d")
done
if [[ ${#OWRT_DIRS[@]} -eq 0 ]]; then
  skip "OpenWrt 插件静态扫描" "未发现插件源码目录（端侧从零开发中，见 docs/06）"
else
  OW_HITS="$(grep -rnIE --include='*.sh' --include='*.lua' --include='*.uci' --include='*.conf' \
    '(^|[^a-zA-Z_])eval[[:space:]]|sh[[:space:]]+-c|os\.execute|io\.popen|system\([[:space:]]*"' "${OWRT_DIRS[@]}" 2>/dev/null | head -10 || true)"
  [[ -n "$OW_HITS" ]] && fail "OpenWrt 插件疑似命令拼接" "$(echo "$OW_HITS" | tr '\n' '; ')" || ok "OpenWrt 插件无 eval/sh -c"
  OW_PERM="$(find "${OWRT_DIRS[@]}" -maxdepth 3 -type f \( -name '*.secret' -o -name '*secret*' -o -name '*.key' \) 2>/dev/null | head -5)"
  if [[ -n "$OW_PERM" ]]; then
    while IFS= read -r f; do [[ -n "$f" ]] && { has_group_other "$f" && fail "插件凭据文件权限过宽" "$f" || ok "插件凭据文件权限 600" "$(basename "$f")"; }; done <<< "$OW_PERM"
  else
    skip "插件凭据文件" "未发现 *.secret/*.key（验收时在设备上核对 /etc/kids/device.secret 600）"
  fi
fi

ANDROID_MANIFEST="$(find "$REPO" -maxdepth 4 -name 'AndroidManifest.xml' -not -path '*/build/*' 2>/dev/null | head -1)"
if [[ -z "$ANDROID_MANIFEST" ]]; then
  skip "Android 静态扫描" "未发现 AndroidManifest.xml（APP 从零开发中，见 docs/06）"
else
  grep -q 'usesCleartextTraffic="true"' "$ANDROID_MANIFEST" && fail "APP 允许明文 HTTP" "移除 usesCleartextTraffic=true" || ok "APP 未允许明文流量"
  grep -q 'android:debuggable="true"' "$ANDROID_MANIFEST" && fail "APP 可调试" "release 移除 debuggable" || ok "APP 未开 debuggable"
  grep -q 'android:allowBackup="true"' "$ANDROID_MANIFEST" && warn "APP allowBackup=true" "凭据可能被备份导出，改 false 或 backup rules 排除" || ok "APP 禁用备份（或未声明）"
  AND_HITS="$(grep -rnIE --include='*.java' --include='*.kt' --include='*.xml' \
    'ALLOW_ALL_HOSTNAME_VERIFIER|setDefaultHostnameVerifier|TrustManager\[\]|X509TrustManager|HostnameVerifier|@raw/|EncryptedSharedPreferences|KeyStore' \
    "$REPO" --exclude-dir=build --exclude-dir=.git 2>/dev/null | head -12 || true)"
  if [[ -n "$AND_HITS" ]]; then
    echo "$AND_HITS" | grep -qiE 'ALLOW_ALL|setDefaultHostnameVerifier|HostnameVerifier[^\n]*return true' \
      && fail "APP 疑似关闭主机名校验/信任全部" "$(echo "$AND_HITS" | head -3 | tr '\n' '; ')" \
      || ok "APP 证书/Keystore 相关代码需人工复核（已定位）"
  else
    warn "APP 未发现证书/Keystore 代码" "验收：内置 CA + Keystore 凭据存储（docs/05 §4.10）"
  fi
fi

# ---------------------------------------------------------------------------
section "4. 运行态：监听面 / 明文端口 / dashboard（A4）"
# ---------------------------------------------------------------------------
if have ss; then
  for p in 1883 18083 3000 5432; do
    LISTEN="$(ss -lntH 2>/dev/null | awk -v p=":$p" '$4 ~ p"$" {print $4}' || true)"
    if [[ -z "$LISTEN" ]]; then ok "端口 $p 未监听" ""; else
      if echo "$LISTEN" | grep -qE '^(0\.0\.0\.0|\*|\[::\]):'; then fail "端口 $p 对外监听" "$LISTEN（应为 127.0.0.1 或不监听）"; else ok "端口 $p 仅 loopback" "$LISTEN"; fi
    fi
  done
else
  skip "监听面检查" "ss/netstat 不可用"
fi

if tcp_open 127.0.0.1 1883; then fail "1883 明文端口在监听" "EMQX listeners.tcp.default.enable=false"; else ok "1883 未监听（A4）"; fi
if tcp_open 127.0.0.1 8883; then ok "8883 TLS 端口可连接" ""; else skip "8883 未连接" "本机未部署/未启动（属预期）"; fi
# 远程 8883 可达时，反向确认远程 1883 未监听（灰云直连场景，A4）
if [[ "$REPO_ONLY" -eq 0 && -n "$MQTT_HOST" ]]; then
  if tcp_open "$MQTT_HOST" 8883; then
    if tcp_open "$MQTT_HOST" 1883; then fail "远程 1883 明文可连接（A4）" "$MQTT_HOST:1883 必须关闭"; else ok "远程 1883 未监听（A4）"; fi
  else
    skip "远程 1883 探测" "$MQTT_HOST:8883 不可达（未部署/网络不通），无法判定"
  fi
fi

if have curl && tcp_open 127.0.0.1 18083; then
  CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:18083/status 2>/dev/null || true)"
  [[ "$CODE" == "200" ]] && ok "dashboard 仅本机可达（SSH 隧道）" "/status=$CODE" || warn "dashboard 响应异常" "/status=$CODE"
else
  skip "dashboard 探测" "本机未部署或不可达（属预期；务必确认公网 IP:18083 不可达）"
fi

# ---------------------------------------------------------------------------
section "5. 网络面：TLS 版本 / 证书到期 / SAN（A15）"
# ---------------------------------------------------------------------------
tls_probe_addr() { # host port
  if [[ -z "$1" || -z "$2" ]]; then return; fi
  local host="$1" port="$2" out days end san
  if ! tcp_open "$host" "$port"; then skip "TLS $host:$port" "不可连接（未部署/网络不可达）"; return; fi
  out="$(timeout "$TMO" openssl s_client -connect "$host:$port" -servername "$host" -brief </dev/null 2>&1 || true)"
  if echo "$out" | grep -qE 'Protocol version: *TLSv1\.(2|3)'; then ok "TLS $host:$port 仅 1.2/1.3" "$(echo "$out" | grep -oE 'Protocol version: *TLSv1\.[0-9]' | head -1)"; else fail "TLS $host:$port 版本异常" "$(echo "$out" | head -2 | tr '\n' ' ')"; fi
  for old in tls1_0 tls1_1; do
    o="$(timeout "$TMO" openssl s_client -connect "$host:$port" -servername "$host" -"$old" -brief </dev/null 2>&1 || true)"
    if echo "$o" | grep -qE 'Protocol version: *TLSv1( |$|\.0|\.1)'; then fail "TLS 接受旧版本 $old" "$host:$port"; fi
  done
  # 证书：SAN + 到期
  timeout "$TMO" openssl s_client -connect "$host:$port" -servername "$host" -showcerts </dev/null 2>/dev/null > "$TMPD/cert.pem" || true
  if [[ -s "$TMPD/cert.pem" ]]; then
    end="$(openssl x509 -noout -enddate -in "$TMPD/cert.pem" 2>/dev/null | cut -d= -f2 || true)"
    if [[ -n "$end" ]]; then
      days=$(( ( $(date -d "$end" +%s 2>/dev/null || date -j -f '%b %d %T %Y %Z' "$end" +%s 2>/dev/null || echo 0) - $(date +%s) ) / 86400 ))
      if [[ "$days" -lt 7 ]]; then fail "证书即将到期 $host:$port" "剩余 ${days} 天（<7）"; elif [[ "$days" -lt 21 ]]; then warn "证书到期不足 $host:$port" "剩余 ${days} 天（<21，建议核对 certbot 续期）"; else ok "证书有效期 OK $host:$port" "剩余 ${days} 天"; fi
    fi
    san="$(openssl x509 -noout -ext subjectAltName -in "$TMPD/cert.pem" 2>/dev/null || openssl x509 -noout -text -in "$TMPD/cert.pem" 2>/dev/null | grep -A1 'Subject Alternative Name')"
    echo "$san" | grep -q "DNS:$host" && ok "SAN 含 $host" "" || warn "SAN 不含 $host" "证书 SAN 必须覆盖 api/mqtt 域（docs/05 §4.7）"
    if [[ -n "$CA_FILE" && -r "$CA_FILE" ]]; then
      if timeout "$TMO" openssl s_client -connect "$host:$port" -servername "$host" -CAfile "$CA_FILE" -verify_return_error </dev/null >/dev/null 2>&1; then ok "证书链校验通过 $host:$port" ""; else fail "证书链校验失败 $host:$port" "CA=$CA_FILE"; fi
    fi
  fi
}

if [[ "$REPO_ONLY" -eq 1 ]]; then
  skip "TLS 检查" "--repo-only 模式不发起网络请求"
else
  tls_probe_addr "$MQTT_HOST" 8883
  tls_probe_addr "$API_HOST" 443
  # 8883 匿名连接探测（仅当 mosquitto_sub 可用）
  if have mosquitto_sub && [[ -n "$MQTT_HOST" ]] && tcp_open "$MQTT_HOST" 8883; then
    AARGS=( -h "$MQTT_HOST" -p 8883 -t '$SYS/brokers' -C 1 -W 3 )
    [[ -n "$CA_FILE" ]] && AARGS+=( --cafile "$CA_FILE" ) || AARGS+=( --insecure )
    AOUT="$(timeout "$TMO" mosquitto_sub "${AARGS[@]}" 2>&1 || true)"
    if echo "$AOUT" | grep -qiE 'not authori[sz]ed|connection refused|connack'; then ok "8883 拒绝匿名连接" ""; else fail "8883 疑似允许匿名连接" "$(echo "$AOUT" | head -2 | tr '\n' ' ')"; fi
  else
    skip "8883 匿名探测" "需 mosquitto-clients 且 MQTT_HOST 可达；人工：mosquitto_pub -h \$MQTT_HOST -p 8883 --cafile ca.pem -t 'kids/X/status' -m '{}'（不带 -u/-P，期望 not authorised）"
  fi
fi

# ---------------------------------------------------------------------------
section "6. HTTP 面：健康端点 / 鉴权 / 内部接口 / CF（A13/A21）"
# ---------------------------------------------------------------------------
if [[ "$REPO_ONLY" -eq 1 ]]; then
  skip "HTTP 检查" "--repo-only 模式不发起网络请求"
else
  if have curl; then
    CODE="$(curl -s -o /dev/null -w '%{http_code}' -m "$TMO" http://127.0.0.1:3000/healthz 2>/dev/null || true)"
    [[ "$CODE" == "200" ]] && ok "本机 bind-api /healthz" "200" || skip "本机 bind-api 不可达" "code=${CODE:-none}（本机未部署属预期）"
    if [[ -n "$API_HOST" ]]; then
      CODE="$(curl -s -o /dev/null -w '%{http_code}' -m "$TMO" "https://$API_HOST/healthz" 2>/dev/null || true)"
      [[ "$CODE" == "200" ]] && ok "公网 /healthz（经 CF）" "200" || warn "公网 /healthz 异常" "code=${CODE:-none}"
      CODE="$(curl -s -o /dev/null -w '%{http_code}' -m "$TMO" "https://$API_HOST/api/devices" 2>/dev/null || true)"
      [[ "$CODE" == "401" ]] && ok "无 JWT 调 /api/devices=401（A13）" "" || fail "无 JWT 未被正确拒绝（A13）" "code=${CODE:-none}（应为 401，不是 502/200）"
      CODE="$(curl -s -o /dev/null -w '%{http_code}' -m "$TMO" "https://$API_HOST/internal/stats" 2>/dev/null || true)"
      [[ "$CODE" == "404" ]] && ok "公网 /internal 不可达" "404" || fail "公网 /internal 暴露" "code=${CODE:-none}（应为 404）"
      CFRAY="$(curl -sI -m "$TMO" "https://$API_HOST/healthz" 2>/dev/null | grep -ic '^cf-ray:' || true)"
      [[ "${CFRAY:-0}" -gt 0 ]] && ok "api 域经 Cloudflare 代理" "cf-ray 存在" || warn "api 域未见 CF 头" "可能未走橙云/或请求失败（D8）"
      if [[ -n "$ORIGIN_IP" ]]; then
        if curl -sk -o /dev/null -m "$TMO" --resolve "$API_HOST:443:$ORIGIN_IP" "https://$API_HOST/healthz" 2>/dev/null; then
          warn "源站 443 可被直连" "CF 限流/WAF 可被绕过；建议 AOP mTLS 或仅放行 CF 网段（docs/05 §3.13）"
        else
          ok "源站 443 直连被拒（AOP/防火墙）" ""
        fi
      else
        skip "源站直连检查" "未提供 --origin-ip（A21 建议在预发提供）"
      fi
    fi
  fi
fi

# nginx real_ip 配置静态核对（若仓库内已有 nginx.conf）
NGINX_CONF="$(find "$REPO" -maxdepth 4 -type f \( -name 'nginx.conf' -o -name '*.nginx.conf' -o -path '*/conf.d/*.conf' \) 2>/dev/null | head -1)"
if [[ -n "$NGINX_CONF" ]]; then
  grep -q 'real_ip_header[[:space:]]\+CF-Connecting-IP' "$NGINX_CONF" && ok "nginx 使用 CF-Connecting-IP 还原真实 IP" "$(basename "$NGINX_CONF")" \
    || warn "nginx 未配置 CF 真实 IP" "限流/审计会按 CF IP（docs/05 §4.3）"
  grep -q 'set_real_ip_from' "$NGINX_CONF" && ok "nginx 配置 set_real_ip_from" "" || warn "nginx 未配置 set_real_ip_from" "只允许信任 CF 官方网段"
  grep -qE 'ssl_protocols[[:space:]]+TLSv1\.2[[:space:]]+TLSv1\.3' "$NGINX_CONF" && ok "nginx ssl_protocols 仅 1.2/1.3" "" || warn "nginx ssl_protocols 未显式限定" "显式写 TLSv1.2 TLSv1.3"
else
  skip "nginx 配置静态核对" "仓库中未找到 nginx.conf（见 docs/03）"
fi

# ---------------------------------------------------------------------------
section "7. 2C2G 容量 / 日志 / swap / 磁盘"
# ---------------------------------------------------------------------------
if [[ "$REPO_ONLY" -eq 1 ]]; then
  skip "宿主 2C2G 检查" "--repo-only 跳过宿主运行态（在部署宿主机用全量模式执行）"
else
if [[ -r /proc/meminfo ]]; then
  MEM_MB="$(awk '/MemTotal/{printf "%d", $2/1024}' /proc/meminfo)"
  if [[ "$MEM_MB" -le 2600 ]]; then ok "主机内存符合 2C2G 档" "${MEM_MB}MB"; else warn "主机内存" "${MEM_MB}MB（非 2C2G 档，请核对 D7）"; fi
else
  skip "内存检查" "/proc/meminfo 不可读"
fi
if swapon --show 2>/dev/null | grep -q .; then ok "swap 已启用" "$(swapon --show --noheadings 2>/dev/null | awk '{print $1" "$3}' | head -1)"; else warn "未启用 swap" "2C2G 建议 2G swap（docs/05 §4.1）"; fi
SWAPPINESS="$(cat /proc/sys/vm/swappiness 2>/dev/null || echo '')"
[[ -n "$SWAPPINESS" ]] && { [[ "$SWAPPINESS" -le 30 ]] && ok "vm.swappiness 合理" "$SWAPPINESS" || warn "vm.swappiness 偏高" "$SWAPPINESS（建议 ≤10~30）"; }
for mp in / /var/lib/docker /var; do
  [[ -d "$mp" ]] || continue
  USE="$(df -P "$mp" 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}')"
  [[ -z "$USE" ]] && continue
  if [[ "$USE" -ge "${DISK_FAIL_PCT:-90}" ]]; then fail "磁盘使用率过高 $mp" "${USE}%（≥${DISK_FAIL_PCT:-90}）"; elif [[ "$USE" -ge "${DISK_WARN_PCT:-80}" ]]; then warn "磁盘使用率偏高 $mp" "${USE}%（≥${DISK_WARN_PCT:-80}）"; else ok "磁盘使用率 OK $mp" "${USE}%"; fi
done
if have journalctl; then
  JDU="$(journalctl --disk-usage 2>/dev/null | grep -oE '[0-9.]+[MKGT]' | head -1 || true)"
  [[ -n "$JDU" ]] && ok "journald 磁盘占用" "$JDU" || skip "journald 用量" "无权限/不可读"
fi
if have dmesg && dmesg -T >/dev/null 2>&1; then
  OOMN="$(dmesg -T 2>/dev/null | grep -ci 'out of memory' || true)"
  [[ "${OOMN:-0}" -eq 0 ]] && ok "无历史 OOM 记录" "" || warn "发现历史 OOM 记录" "$OOMN 条（检查容器 mem_limit）"
else
  skip "OOM 记录检查" "dmesg 不可读（需 root）"
fi
if have docker && [[ -n "${CF_LIST:-}" ]]; then
  if ( cd "$REPO" && docker compose ps >/dev/null 2>&1 ); then
    PS_OUT="$(cd "$REPO" && docker compose ps --format '{{.Service}} {{.Ports}}' 2>/dev/null || true)"
    echo "  compose ps:" ; echo "$PS_OUT" | sed 's/^/    /'
    echo "$PS_OUT" | grep -qE '0\.0\.0\.0:(18083|3000)' && fail "运行时 18083/3000 对外发布" "$PS_OUT" || ok "运行时 18083/3000 未对外发布"
    echo "$PS_OUT" | grep -qE ':(5432)->' && fail "运行时 postgres 对外发布" "$PS_OUT" || ok "运行时 postgres 未发布端口"
    STATS="$(docker stats --no-stream --format '{{.Name}} {{.MemPerc}}' 2>/dev/null || true)"
    HIGH="$(echo "$STATS" | awk '{gsub(/%/,"",$2); if ($2+0>85) print}' || true)"
    [[ -z "$HIGH" ]] && ok "容器内存 <85% 限额" "" || warn "容器内存接近限额" "$(echo "$HIGH" | tr '\n' '; ')"
  else
    skip "docker compose 运行态" "docker 存在但 compose 未运行/未初始化（本机无 docker 属预期）"
  fi
fi
# 宿主日志上限静态检查
if [[ -r /etc/docker/daemon.json ]]; then
  if grep -q 'max-size' /etc/docker/daemon.json; then ok "docker daemon 日志上限已配置" ""; else warn "docker 日志无上限" "daemon.json 加 log-opts.max-size=10m"; fi
else
  skip "daemon.json" "/etc/docker/daemon.json 不存在（本机无 docker 属预期）"
fi
fi

# ---------------------------------------------------------------------------
section "8. EMQX fail-open 兜底核验（残留默认 ACL 源 / no_match / deny_action / 匿名 / 1883）"
# ---------------------------------------------------------------------------
# 契约 v1.1 §5 要求：唯一 HTTP 认证 + 唯一 HTTP ACL + no_match=deny + deny_action=disconnect，
# 并必须删除 EMQX 默认 ACL 文件源（默认 acl.conf 以 {allow, all} 结尾，属 fail-open）。
EMQX_CONFS=()
while IFS= read -r f; do
  [[ -n "$f" ]] && EMQX_CONFS+=("$f")
done < <(find "$REPO" -maxdepth 4 -type f \( -name 'emqx.conf' -o -path '*emqx*/*.conf' \) 2>/dev/null | grep -v '/docs/' | head -5)
if [[ ${#EMQX_CONFS[@]} -eq 0 ]]; then
  skip "EMQX 配置静态核验" "未找到 emqx.conf（见 docs/03）；无 docker 时按本节末尾人工命令核对"
else
  printf '  emqx 配置: %s\n' "${EMQX_CONFS[*]}"
  ## 先去掉 # 注释行/行内注释再匹配，避免把注释里的 "acl.conf/默认 sources" 当成生效配置
  ECFG="$(for f in "${EMQX_CONFS[@]}"; do sed -E 's/#.*$//' "$f"; done)"
  if echo "$ECFG" | grep -qE 'authorization[[:space:]]*(=|\{)'; then
    echo "$ECFG" | grep -qE 'no_match[[:space:]]*=[[:space:]]*deny' && ok "EMQX no_match=deny" \
      || fail "EMQX no_match 非 deny（默认 allow=fail-open）" "契约 v1.1 强制 deny"
    if echo "$ECFG" | grep -qE 'deny_action[[:space:]]*=[[:space:]]*disconnect'; then ok "EMQX deny_action=disconnect（v1.1）"
    elif echo "$ECFG" | grep -qE 'deny_action[[:space:]]*=[[:space:]]*ignore'; then fail "EMQX deny_action=ignore（v1.1 要求 disconnect）" "被拒 pub/sub 会被静默丢弃"
    else fail "EMQX 未显式 deny_action=disconnect" "默认 ignore，契约 v1.1 要求 disconnect"; fi
    echo "$ECFG" | grep -qE 'type[[:space:]]*=[[:space:]]*(file|built_in_database)' && fail "EMQX 残留 ACL 文件/内置库源" "默认 acl.conf 末条 {allow, all}=fail-open，必须删除该 source" \
      || ok "EMQX 无 ACL 文件/内置库源"
    echo "$ECFG" | grep -qE '(type|backend)[[:space:]]*=[[:space:]]*http' && ok "EMQX ACL 使用 HTTP 源" || fail "EMQX 未见 HTTP ACL 源" "ACL 必须实时查库（契约 §5）"
    if echo "$ECFG" | grep -qE 'cache[[:space:]]*\{'; then
      if echo "$ECFG" | grep -A4 -E 'cache[[:space:]]*\{' | grep -qE 'enable[[:space:]]*=[[:space:]]*false'; then ok "EMQX 授权缓存已关闭（解绑即时生效）"; else warn "EMQX 授权缓存开启" "解绑/改密存在 TTL 窗口，建议 enable=false（v1.1 §6.4）"; fi
    fi
  else
    warn "EMQX 配置无 authorization 块" "可能经环境变量/Dashboard 配置，需运行态核验（见下）"
  fi
  if echo "$ECFG" | grep -qE 'authentication[[:space:]]*(=|\{)'; then
    echo "$ECFG" | grep -qE 'mechanism[[:space:]]*=[[:space:]]*(jwt|scram)|backend[[:space:]]*=[[:space:]]*(jwt|built_in_database|postgresql|mysql|mongodb|redis|ldap)' \
      && fail "EMQX 存在第二个认证器" "认证链遇 503→ignore 可能落到其他认证器而放行（仅留 HTTP）" \
      || ok "EMQX 认证无其他后端（应仅 HTTP）"
    echo "$ECFG" | grep -qE 'backend[[:space:]]*=[[:space:]]*http' && ok "EMQX 认证使用 HTTP 源（契约 §4）" || fail "EMQX 未见 HTTP 认证源" "契约 §4"
  else
    warn "EMQX 配置无 authentication 块" "EMQX 默认不启用认证=全部放行，必须配置 HTTP 认证"
  fi
  if echo "$ECFG" | grep -qE 'tcp\.default[[:space:]]*\{'; then
    echo "$ECFG" | grep -A4 -E 'tcp\.default[[:space:]]*\{' | grep -qE 'enable[[:space:]]*=[[:space:]]*false' \
      && ok "EMQX 1883 listener 已禁用（A4）" || fail "EMQX 1883 listener 未禁用" "listeners.tcp.default.enable=false"
  else
    warn "EMQX 配置未显式禁用 tcp listener" "默认 1883 开启，必须 listeners.tcp.default.enable=false"
  fi
  ## flapping_detect 在 5.8 文档中标注为企业版功能：OSS 镜像启动前必须实测配置是否被接受
  if echo "$ECFG" | grep -qE 'flapping_detect[[:space:]]*\{'; then
    warn "配置含 flapping_detect（企业版功能[R12]）" "OSS 5.8 可能因未知配置项启动失败/不生效，上线前实测；不支持则删块并用 max_connections+iptables hashlimit 替代"
  fi
fi

if have docker && [[ -n "${CF_LIST:-}" ]] && ( cd "$REPO" && docker compose ps --services 2>/dev/null | grep -qx emqx ); then
  AUTHZ_OUT="$( cd "$REPO" && timeout "$TMO" docker compose exec -T emqx sh -c 'emqx ctl conf show authorization' 2>/dev/null || true )"
  if [[ -n "$AUTHZ_OUT" ]]; then
    echo "$AUTHZ_OUT" | grep -qE 'no_match[[:space:]]*=[[:space:]]*deny' && ok "运行态 no_match=deny" \
      || fail "运行态 no_match 非 deny" "$(echo "$AUTHZ_OUT" | grep -i no_match | head -1)"
    echo "$AUTHZ_OUT" | grep -qE 'deny_action[[:space:]]*=[[:space:]]*disconnect' && ok "运行态 deny_action=disconnect" \
      || fail "运行态 deny_action 非 disconnect" "$(echo "$AUTHZ_OUT" | grep -i deny_action | head -1)"
    echo "$AUTHZ_OUT" | grep -qiE 'type *= *file' && fail "运行态残留 ACL 文件源" "删除该 source 后 reload" || ok "运行态无 ACL 文件源"
  else
    skip "运行态 authorization 核验" "无法 docker compose exec emqx（未运行/权限不足）"
  fi
  AUTHN_OUT="$( cd "$REPO" && timeout "$TMO" docker compose exec -T emqx sh -c 'emqx ctl conf show authentication' 2>/dev/null || true )"
  if [[ -n "$AUTHN_OUT" ]]; then
    echo "$AUTHN_OUT" | grep -qiE 'mechanism *= *(jwt|scram)|type *= *(jwt|built_in_database|postgresql|mysql)' \
      && fail "运行态存在第二认证器" "仅保留 HTTP 认证" || ok "运行态认证仅 HTTP"
  fi
  LISTEN_OUT="$( cd "$REPO" && timeout "$TMO" docker compose exec -T emqx sh -c 'emqx ctl conf show listeners' 2>/dev/null || true )"
  if [[ -n "$LISTEN_OUT" ]]; then
    if echo "$LISTEN_OUT" | grep -A5 -iE 'tcp' | grep -qE 'enable *= *false'; then ok "运行态 1883 listener 已禁用"; else warn "运行态 1883 listener 需人工复核" "$(echo "$LISTEN_OUT" | grep -iE 'tcp|1883' | head -2 | tr '\n' ' ')"; fi
  fi
  ACLFILE_HIT="$( cd "$REPO" && timeout "$TMO" docker compose exec -T emqx sh -c "grep -c 'allow, all' /opt/emqx/etc/acl.conf 2>/dev/null || true" 2>/dev/null || true )"
  if [[ "${ACLFILE_HIT:-0}" =~ ^[0-9]+$ && "${ACLFILE_HIT:-0}" -gt 0 ]]; then
    warn "默认 acl.conf 仍含 {allow, all}" "未启用 file 源则无实际放行；确认 sources 无 file"
  fi
else
  skip "运行态 EMQX 核验" "无 docker 或 emqx 未运行（本机无 docker 属预期）"
  printf '    人工核对（部署宿主机，只读）：\n'
  printf '      docker compose exec -T emqx emqx ctl conf show authorization\n'
  printf '      docker compose exec -T emqx emqx ctl conf show authentication\n'
  printf '      docker compose exec -T emqx sh -c "grep -n %s /opt/emqx/etc/acl.conf || echo no-default-allow-all"\n' "'allow, all'"
  printf '      docker compose exec -T emqx emqx ctl conf show listeners | grep -A6 -i tcp\n'
  printf '      ss -lnt | grep -E ":1883" || echo 1883-not-listening\n'
  printf '      mosquitto_pub -h <MQTT_HOST> -p 8883 --cafile ca.pem -t "kids/X/status" -m "{}"  # 无凭据，期望 not authorised\n'
  printf '    期望: no_match=deny / deny_action=disconnect / sources 仅 http 无 file / 1883 未监听 / 匿名被拒\n'
fi

# ---------------------------------------------------------------------------
section "摘要"
# ---------------------------------------------------------------------------
printf '  PASS=%d  WARN=%d  FAIL=%d  SKIP=%d\n' "$PASS" "$WARN" "$FAIL" "$SKIP"
if [[ ${#FAIL_MSGS[@]} -gt 0 ]]; then
  printf '\n  FAIL 明细:\n'
  for m in "${FAIL_MSGS[@]}"; do printf '    - %s\n' "$m"; done
fi
if [[ ${#WARN_MSGS[@]} -gt 0 ]]; then
  printf '\n  WARN 明细（需人工确认）:\n'
  for m in "${WARN_MSGS[@]}"; do printf '    - %s\n' "$m"; done
fi
if [[ ${#SKIP_MSGS[@]} -gt 0 ]]; then
  printf '\n  SKIP 说明:\n'
  for m in "${SKIP_MSGS[@]}"; do printf '    - %s\n' "$m"; done
fi
printf '\n  提示: 只读审计结束，未修改任何文件/服务。\n'
printf '  映射: A4/A13/A15/A18 由本脚本覆盖；A1-A3/A5-A12/A14/A16/A17/A19-A21 需 docs/06 e2e 活栈验证。\n'

if [[ "$FAIL" -gt 0 ]]; then
  printf '\n  结论: FAIL（%d 项必须修复）\n' "$FAIL"
  exit 1
fi
if [[ "$STRICT" -eq 1 && "$WARN" -gt 0 ]]; then
  printf '\n  结论: WARN（--strict 下视为失败）\n'
  exit 1
fi
printf '\n  结论: PASS（无 FAIL；WARN 需人工确认）\n'
exit 0
