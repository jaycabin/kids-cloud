#!/usr/bin/env bash
# =============================================================================
# docs/06 配套脚本 1/3 · export-ca-chain.sh
#
# 从 MQTT over TLS 端点（MQTT_HOST:8883）导出「CA 链（中间证书 + 根证书）」，
# 剔除服务器叶子证书，写出到 certs/client-ca.crt，并用 openssl verify 自检。
#
# 为什么必须放 CA 链而不是叶子证书：
#   路由器 mosquitto_* 的 --cafile 与 Android network_security_config 内置的是
#   「信任锚」；放叶子证书会在下次证书续期（CF DNS-01 通配符，约 90 天）后立刻失效。
#   契约 §9：路由器 TLS CA = CA 链（根+中间），不是服务器叶子证书。
#
# 只读网络操作：只做一次 TLS 握手读取证书；除 --out 指定的文件外不写持久文件
# （临时文件在 $TMPDIR，退出时自动清理）。
#
# 依赖：bash >= 4.0、openssl >= 1.1.1（s_client/x509/verify）、coreutils timeout（可选）
# 用法：
#   MQTT_HOST=mqtt.example.com ./scripts/export-ca-chain.sh
#   ./scripts/export-ca-chain.sh --host mqtt.example.com --port 8883 --out certs/client-ca.crt
#   ./scripts/export-ca-chain.sh --host mqtt.example.com --root ./root.pem       # 服务端未发根证书
#   ./scripts/export-ca-chain.sh --host 203.0.113.10 --no-sni                     # 用 IP 直连排障
# =============================================================================
set -euo pipefail

HOST="${MQTT_HOST:-}"
PORT="8883"
OUT="certs/client-ca.crt"
SNI=""
SNI_SET=0
ROOT_EXTRA=""
SYS_BUNDLE=""
CONNECT_TIMEOUT="${CONNECT_TIMEOUT:-20}"

usage() {
  cat <<'USAGE'
用法：export-ca-chain.sh [选项]

  --host HOST          TLS 端点域名（默认取环境变量 MQTT_HOST，契约 §9 的 mqtt.{DOMAIN}）
  --port PORT          端口，默认 8883
  --out FILE           CA 链输出路径，默认 certs/client-ca.crt
  --sni NAME           显式指定 SNI（默认：HOST 为域名时用 HOST，为 IP 时不发 SNI）
  --no-sni             不发送 SNI（IP 直连排障场景）
  --root FILE          服务器未发送根证书时，手动提供根证书（PEM，可含多张）
  --system-bundle FILE 指定系统 CA bundle（默认自动探测 /etc/ssl/certs 等），用于补齐根证书
  --timeout SECONDS    握手超时，默认 20
  -h, --help           显示本帮助

输出：CA 链文件（中间证书在前、根证书在后，已剔除服务器叶子证书）+ openssl verify 自检结果。
退出码：0 成功；2 握手/未取到证书；3 只返回叶证书且无法组链；4 无法补齐根证书；5 verify 失败。
USAGE
}

log() { printf '[ca-chain] %s\n' "$*"; }
warn() { printf '[ca-chain] WARN: %s\n' "$*" >&2; }
die() { local msg="$1" code="${2:-1}"; printf '[ca-chain] ERROR: %s\n' "$msg" >&2; exit "$code"; }

TMP=""
cleanup() { [ -n "$TMP" ] && rm -rf "$TMP"; }
trap cleanup EXIT

# ------------------------------- 参数解析 -----------------------------------
while [ "$#" -gt 0 ]; do
  case "$1" in
    --host)
      [ "$#" -ge 2 ] || die "--host 需要值"
      HOST="$2"; shift 2 ;;
    --port)
      [ "$#" -ge 2 ] || die "--port 需要值"
      PORT="$2"; shift 2 ;;
    --out)
      [ "$#" -ge 2 ] || die "--out 需要值"
      OUT="$2"; shift 2 ;;
    --sni)
      [ "$#" -ge 2 ] || die "--sni 需要值"
      SNI="$2"; SNI_SET=1; shift 2 ;;
    --no-sni)
      SNI=""; SNI_SET=1; shift ;;
    --root)
      [ "$#" -ge 2 ] || die "--root 需要值"
      ROOT_EXTRA="$2"; shift 2 ;;
    --system-bundle)
      [ "$#" -ge 2 ] || die "--system-bundle 需要值"
      SYS_BUNDLE="$2"; shift 2 ;;
    --timeout)
      [ "$#" -ge 2 ] || die "--timeout 需要值"
      CONNECT_TIMEOUT="$2"; shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    --)
      shift; break ;;
    -*)
      die "未知参数：$1（--help 查看用法）" ;;
    *)
      if [ -z "$HOST" ]; then HOST="$1"; shift
      else die "多余位置参数：$1"; fi ;;
  esac
done

[ -n "$HOST" ] || { usage >&2; die "必须指定 --host 或设置环境变量 MQTT_HOST"; }
case "$PORT" in ''|*[!0-9]*) die "端口必须是数字：$PORT" ;; esac
case "$CONNECT_TIMEOUT" in ''|*[!0-9]*) die "--timeout 必须是整数秒" ;; esac
command -v openssl >/dev/null 2>&1 || die "需要 openssl（>= 1.1.1）"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/kids-ca-chain.XXXXXX") || die "无法创建临时目录"

# 默认 SNI：域名必须发 SNI（CF 通配符证书 + EMQX 都依赖），纯 IP 不发。
if [ "$SNI_SET" -eq 0 ]; then
  if [[ "$HOST" == *:* ]] || [[ "$HOST" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    SNI=""
  else
    SNI="$HOST"
  fi
fi

# ------------------------------- 抓取证书链 ---------------------------------
RAW="$TMP/sclient.txt"
ERR="$TMP/sclient.err"
SCLIENT=(openssl s_client -showcerts -connect "${HOST}:${PORT}")
[ -n "$SNI" ] && SCLIENT+=(-servername "$SNI")

log "TLS 握手：${HOST}:${PORT}${SNI:+ (SNI=$SNI)}"
set +e
if command -v timeout >/dev/null 2>&1; then
  timeout "$CONNECT_TIMEOUT" "${SCLIENT[@]}" </dev/null >"$RAW" 2>"$ERR"
else
  "${SCLIENT[@]}" </dev/null >"$RAW" 2>"$ERR"
fi
rc=$?
set -e

if ! grep -q -- '-----BEGIN CERTIFICATE-----' "$RAW"; then
  log "握手失败，未取到服务器证书（openssl 退出码 $rc）"
  sed -n '1,15p' "$ERR" >&2 || true
  cat >&2 <<EOF
排障提示：
  - 8883 是否被安全组/云防火墙拦截：nc -vz ${HOST} ${PORT}
  - MQTT 域名必须是 Cloudflare DNS-only 子域（灰云），橙云代理会挡 8883（docs/06 §6）
  - 服务端证书/SAN 是否包含 ${HOST}：openssl s_client -connect ${HOST}:${PORT} -servername ${HOST}
  - 私钥权限/EMQX 容器证书挂载是否正确（docs/03）
EOF
  exit 2
fi

# 按 PEM BEGIN 行切分证书（顺序与服务器发送一致：第 1 张是叶子证书）
split_certs() { # <pem-file> <out-dir>
  local src="$1" dir="$2"
  mkdir -p "$dir"
  awk -v dir="$dir" '
    /^-----BEGIN CERTIFICATE-----/ { n++; file = sprintf("%s/cert-%02d.pem", dir, n - 1) }
    n > 0 { print > file }
  ' "$src"
}
split_certs "$RAW" "$TMP/all"
if [ ! -e "$TMP/all/cert-00.pem" ]; then
  die "服务器返回内容中没有可解析的 PEM 证书（检查服务端 TLS 配置）" 2
fi
CERTS=( "$TMP"/all/cert-*.pem )
COUNT=${#CERTS[@]}
log "服务器返回 ${COUNT} 张证书"

cert_ident() { # <file> <subject|issuer>
  openssl x509 -in "$1" -noout "-$2" -nameopt RFC2253 2>/dev/null \
    | head -n 1 | sed "s/^$2=//"
}
is_self_signed() { [ "$(cert_ident "$1" subject)" = "$(cert_ident "$1" issuer)" ]; }

for f in "${CERTS[@]}"; do
  openssl x509 -in "$f" -noout >/dev/null 2>&1 || die "证书解析失败：$f" 2
done

# ------------------------------- 组链（剔除叶子） ----------------------------
LEAF="${CERTS[0]}"
CHAIN=()
LEAF_NOTE=""
if [ "$COUNT" -ge 2 ]; then
  for ((i = 1; i < COUNT; i++)); do CHAIN+=( "${CERTS[$i]}" ); done
  LEAF_NOTE="服务器发送 ${COUNT} 张，已剔除叶子证书 1 张"
elif [ -n "$ROOT_EXTRA" ]; then
  LEAF_NOTE="服务器只发送 1 张叶子证书，改用 --root 提供根证书组链"
else
  die "服务器只返回 1 张证书（叶子证书），没有中间证书，无法组成 CA 链。
  - 正确做法：TLS 服务端证书文件应包含完整链（nginx ssl_certificate / EMQX ssl certfile 用 fullchain.pem）；
  - 临时做法：--root /path/to/root.pem 手动提供根证书（仍建议修复服务端链配置）。" 3
fi

# --root 提供的 PEM（可多张）作为补链候选
EXTRA_CANDIDATES=()
if [ -n "$ROOT_EXTRA" ]; then
  [ -r "$ROOT_EXTRA" ] || die "--root 文件不可读：$ROOT_EXTRA"
  split_certs "$ROOT_EXTRA" "$TMP/root"
  for f in "$TMP"/root/cert-*.pem; do [ -e "$f" ] && EXTRA_CANDIDATES+=( "$f" ); done
  [ "${#EXTRA_CANDIDATES[@]}" -gt 0 ] || die "--root 文件中未找到 PEM 证书：$ROOT_EXTRA"
  if [ "${#CHAIN[@]}" -eq 0 ]; then
    for f in "${EXTRA_CANDIDATES[@]}"; do CHAIN+=( "$f" ); done
  fi
fi

if [ "${#CHAIN[@]}" -eq 0 ]; then
  die "CA 链为空（服务器未发送中间证书且未提供 --root）" 3
fi

# 若链末端不是自签名根证书，尝试用系统信任库/--root 补齐（LE 通常只发 leaf+intermediate）
LAST="${CHAIN[$((${#CHAIN[@]} - 1))]}"
if ! is_self_signed "$LAST"; then
  SYS_CANDIDATES=()
  if [ -z "$SYS_BUNDLE" ]; then
    for cand in /etc/ssl/certs/ca-certificates.crt \
                /etc/pki/tls/certs/ca-bundle.crt \
                /etc/ssl/cert.pem \
                /etc/ssl/certs/ca-bundle.crt; do
      if [ -r "$cand" ]; then SYS_BUNDLE="$cand"; break; fi
    done
  fi
  if [ -n "$SYS_BUNDLE" ] && [ -r "$SYS_BUNDLE" ]; then
    log "链末端非自签名根证书，尝试从系统信任库补齐：$SYS_BUNDLE"
    split_certs "$SYS_BUNDLE" "$TMP/sys"
    for f in "$TMP"/sys/cert-*.pem; do [ -e "$f" ] && SYS_CANDIDATES+=( "$f" ); done
  fi

  depth=1
  while ! is_self_signed "$LAST"; do
    depth=$((depth + 1))
    [ "$depth" -le 8 ] || die "证书链超过 8 层仍未找到自签名根证书" 4
    issuer="$(cert_ident "$LAST" issuer)"
    found=""
    for cand in "${EXTRA_CANDIDATES[@]}"; do
      if [ "$(cert_ident "$cand" subject)" = "$issuer" ]; then found="$cand"; break; fi
    done
    if [ -z "$found" ]; then
      for cand in "${SYS_CANDIDATES[@]}"; do
        if [ "$(cert_ident "$cand" subject)" = "$issuer" ]; then found="$cand"; break; fi
      done
    fi
    if [ -z "$found" ]; then
      cat >&2 <<EOF
[ca-chain] ERROR: 无法补齐根证书，CA 链不完整（端侧校验会失败）。
  链末端 subject = $(cert_ident "$LAST" subject)
  缺少 issuer   = ${issuer}
解决：
  1) --root /path/to/root.pem 指定根证书（PEM）；或
  2) 确认服务端 TLS 证书文件含完整链（fullchain.pem）；
  3) 系统 CA bundle 缺失时用 --system-bundle 指定。
EOF
      exit 4
    fi
    cp "$found" "$TMP/append-$depth.pem"
    CHAIN+=( "$TMP/append-$depth.pem" )
    LAST="$found"
    log "已补齐：$(cert_ident "$LAST" subject)"
  done
fi

# ------------------------------- 写出 + 自检 --------------------------------
mkdir -p "$(dirname -- "$OUT")"
cat "${CHAIN[@]}" >"$OUT"
chmod 0644 "$OUT"

VERIFY_OUT="$TMP/verify.out"
if ! openssl verify -CAfile "$OUT" -untrusted "$OUT" "$LEAF" >"$VERIFY_OUT" 2>&1; then
  warn "openssl verify 未通过 —— 输出的 CA 链无法校验服务器证书，不能下发端侧："
  sed -n '1,20p' "$VERIFY_OUT" >&2 || true
  warn "文件保留在 $OUT 供排障，请修复后重跑（勿直接使用）。"
  exit 5
fi
log "openssl verify 通过：叶子证书 ← CA 链（$OUT）"

# 叶子证书域名/有效期检查（提前暴露 SNI/CN 不匹配与即将过期问题）
LEAF_SUBJECT="$(cert_ident "$LEAF" subject)"
LEAF_END="$(openssl x509 -in "$LEAF" -noout -enddate 2>/dev/null | cut -d= -f2)"
# openssl 3.x 的 -checkhost/-checkip 退出码不可靠，解析输出文本判断
if [[ "$HOST" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  CERT_MATCH_OUT="$(openssl x509 -in "$LEAF" -noout -checkip "$HOST" 2>&1 || true)"
  CERT_MATCH_HINT="叶子证书不含 IP $HOST（--host 请改用证书 SAN 中的域名；APP/路由器按域名校验）"
else
  CERT_MATCH_OUT="$(openssl x509 -in "$LEAF" -noout -checkhost "$HOST" 2>&1 || true)"
  CERT_MATCH_HINT="叶子证书与 $HOST 不匹配（SNI/CN/SAN）。CF DNS-01 通配符 *.DOMAIN 只覆盖一级子域，mqtt.{DOMAIN}/api.{DOMAIN} 必须被 SAN 覆盖（docs/03）"
fi
if printf '%s' "$CERT_MATCH_OUT" | grep -q 'does match'; then
  log "叶子证书域名校验通过：$HOST"
else
  warn "$CERT_MATCH_HINT"
fi
if ! openssl x509 -in "$LEAF" -noout -checkend 1209600 >/dev/null 2>&1; then
  warn "服务器叶子证书 14 天内到期：续期后请重新导出并分发 CA（中间/根通常不变）"
fi

FIRST_SUBJECT="$(cert_ident "${CHAIN[0]}" subject)"
FPR="$(openssl x509 -in "${CHAIN[0]}" -noout -fingerprint -sha256 2>/dev/null | sed 's/^.*=//')"
log "OK · $OUT（${LEAF_NOTE}；最终 CA 链 ${#CHAIN[@]} 张）"
log "  服务器叶子: $LEAF_SUBJECT"
log "  有效至    : ${LEAF_END:-unknown}"
log "  CA 根/首张: $FIRST_SUBJECT"
log "  SHA256    : ${FPR:-n/a}"
log "  路由器   : mosquitto_sub --cafile /etc/kids-remote/client-ca.crt ...（docs/06 §3.3）"
log "  Android  : 嵌入 res/raw/client_ca.pem + network_security_config（docs/06 §4.3）"
log "  续期     : 证书续期后重跑本脚本；CA 链变化时需重新分发（保留旧文件可回滚）"
