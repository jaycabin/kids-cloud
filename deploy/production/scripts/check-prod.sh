#!/usr/bin/env bash
# =============================================================================
# 生产只读巡检（不启动/不重启/不改配置/不删数据）：
#   容器状态与健康、API/Admin HTTPS、MQTT TLS/证书、证书到期、磁盘/内存/swap、
#   备份新鲜度、EMQX 在线客户端、status-bridge 近期错误。
# 用法：scripts/check-prod.sh        # 退出码 0=无 FAIL；1=有 FAIL
# 建议 cron（只读但会登录）：*/15 * * * * ...（先人工确认告警通道）
# =============================================================================
set -uo pipefail
PASS=0; WARN=0; FAIL=0
pass() { printf '  [PASS] %s\n' "$*"; PASS=$((PASS+1)); }
warn() { printf '  [WARN] %s\n' "$*"; WARN=$((WARN+1)); }
fail() { printf '  [FAIL] %s\n' "$*"; FAIL=$((FAIL+1)); }
have() { command -v "$1" >/dev/null 2>&1; }
API_HOST="${API_HOST:-api.jaynb.com}"
ADMIN_HOST="${ADMIN_HOST:-admin.jaynb.com}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/kids-cloud}"
OPENRESTY_CERT="/opt/1panel/www/sites/api/ssl/fullchain.pem"
ADMIN_CERT="/opt/1panel/www/sites/admin/ssl/fullchain.pem"
EMQX_CERT="/opt/1panel/docker/compose/kids-cloud/emqx/certs/fullchain.pem"

echo "== 1) 容器 =="
if have docker; then
  declare -A EXPECT=( [kids-admin-postgres]="healthy" [kids-admin-api]="healthy" [kids-bind-api]="healthy" [kids-emqx]="running" [kids-status-bridge]="running" [kids-ingest-worker]="healthy" )
  for c in "${!EXPECT[@]}"; do
    st="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$c" 2>/dev/null || echo 'missing missing')"
    [[ "$st" == *missing* ]] && { fail "容器 $c 不存在"; continue; }
    want="${EXPECT[$c]}"
    if [[ "$want" == healthy && "$st" == "running healthy" ]] || [[ "$want" == running && "$st" == running* ]]; then pass "$c: $st"; else fail "$c: $st（期望 $want）"; fi
  done
else
  fail "缺少 docker"
fi

echo "== 2) HTTPS 健康 =="
code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 "https://${API_HOST}/healthz" 2>/dev/null || echo 000)"
[[ "$code" == 200 ]] && pass "https://${API_HOST}/healthz = 200" || fail "https://${API_HOST}/healthz = $code"
code2="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 "https://${ADMIN_HOST}/api/admin/health" 2>/dev/null || echo 000)"
code2b="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3001/api/admin/health 2>/dev/null || echo 000)"
[[ "$code2b" == 200 ]] && pass "127.0.0.1:3001/api/admin/health = 200（源站）" || fail "127.0.0.1:3001/api/admin/health = $code2b"
if [[ "$code2" == 200 ]]; then pass "https://${ADMIN_HOST}/api/admin/health = 200"
elif [[ "$code2" == 403 ]]; then warn "https://${ADMIN_HOST}/api/admin/health = 403（可能 CF 挑战 cf-mitigated；查 CF 安全规则，非源站故障）"
else fail "https://${ADMIN_HOST}/api/admin/health = $code2"; fi
code3="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/healthz 2>/dev/null || echo 000)"
[[ "$code3" == 200 ]] && pass "127.0.0.1:3000/healthz = 200" || warn "127.0.0.1:3000/healthz = $code3"
code4="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3003/healthz 2>/dev/null || echo 000)"
[[ "$code4" == 200 ]] && pass "127.0.0.1:3003/healthz (ingest-worker) = 200" || warn "127.0.0.1:3003/healthz = $code4"

echo "== 3) MQTT TLS 与证书 =="
if have openssl; then
  out="$(echo | timeout 8 openssl s_client -connect 127.0.0.1:8883 -servername mqtt.jaynb.com 2>/dev/null || true)"
  if echo "$out" | grep -q 'Verify return code: 0'; then pass "8883 TLS 握手校验通过"; else fail "8883 TLS 握手/校验证书失败"; fi
  if echo "$out" | grep -qE 'Protocol *: *TLSv1\.[23]'; then pass "8883 协议 TLS1.2/1.3"; else warn "8883 协议未确认"; fi
  for f in "$OPENRESTY_CERT" "$EMQX_CERT" "$ADMIN_CERT"; do
    [[ -r "$f" ]] || { warn "证书文件不存在：$f"; continue; }
    end="$(openssl x509 -in "$f" -noout -enddate 2>/dev/null | cut -d= -f2-)"
    if openssl x509 -in "$f" -noout -checkend 604800 >/dev/null 2>&1; then
      pass "$(basename "$(dirname "$f")") 证书剩余 >7 天（到期 $end）"
    elif openssl x509 -in "$f" -noout -checkend 2592000 >/dev/null 2>&1; then
      warn "$(basename "$(dirname "$f")") 证书 <30 天（到期 $end）"
    else
      fail "$(basename "$(dirname "$f")") 证书 <7 天或已过期（到期 $end）"
    fi
  done
  # 现网 api 站点证书与 emqx 证书应一致
  a="$(sha256sum "$OPENRESTY_CERT" 2>/dev/null | cut -d' ' -f1)"; b="$(sha256sum "$EMQX_CERT" 2>/dev/null | cut -d' ' -f1)"
  [[ -n "$a" && "$a" == "$b" ]] && pass "api 站点与 EMQX 证书一致" || warn "api 站点与 EMQX 证书 hash 不一致（运行 sync-certs.sh）"
  if ss -ltn 2>/dev/null | grep -qE ':1883\b'; then fail "宿主 1883 被监听（应只容器内）"; else pass "宿主未监听明文 1883"; fi
else
  warn "缺少 openssl"
fi

echo "== 4) 主机资源 =="
disk="$(df -P / | awk 'NR==2{print $5}' | tr -d '%')"
if [[ "$disk" -ge 92 ]]; then fail "根盘使用 ${disk}%（极高，先清盘/扩容）"; elif [[ "$disk" -ge 85 ]]; then warn "根盘使用 ${disk}%（建议清理/扩容）"; else pass "根盘使用 ${disk}%"; fi
avail_mb="$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)"
[[ "$avail_mb" -ge 256 ]] && pass "可用内存 ${avail_mb}MB" || warn "可用内存仅 ${avail_mb}MB（检查 swap/负载；建议 2C4G）"
if have swapon; then swapon --show 2>/dev/null | grep -q . && pass "swap 已启用" || warn "未启用 swap"; fi

echo "== 5) 备份 =="
latest="$(ls -1t "$BACKUP_DIR"/kids-*.dump 2>/dev/null | head -n1 || true)"
if [[ -z "$latest" ]]; then fail "无 postgres 备份（$BACKUP_DIR）"; else
  age_h=$(( ( $(date +%s) - $(stat -c %Y "$latest") ) / 3600 ))
  [[ "$age_h" -le 36 ]] && pass "最新备份 ${age_h}h 前：$(basename "$latest")（$(du -h "$latest" | cut -f1)）" || warn "最新备份 ${age_h}h 前（>36h）"
fi

echo "== 6) EMQX / status-bridge / 数据库只读 =="
if have docker; then
  if docker exec kids-emqx sh -c 'emqx ctl status >/dev/null 2>&1'; then pass "emqx ctl status OK"; else fail "emqx ctl status 失败"; fi
  n="$(docker exec kids-emqx sh -c 'emqx ctl clients list 2>/dev/null | grep -c "clientid:"' 2>/dev/null || echo '?')"
  [[ "$n" =~ ^[0-9]+$ ]] && pass "EMQX 当前客户端数=${n}" || warn "EMQX 客户端数无法读取"
  dbok="$(docker exec kids-admin-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "select 1"' 2>/dev/null | tr -d '[:space:]' || true)"
  [[ "$dbok" == 1 ]] && pass "postgres 只读 SELECT 1 OK" || fail "postgres SELECT 1 失败"
  errs="$(docker logs --since 1h kids-status-bridge 2>&1 | grep -ciE 'error|failed' || true)"
  [[ "${errs:-0}" -le 3 ]] && pass "status-bridge 近 1h 错误日志 ${errs} 条" || warn "status-bridge 近 1h 错误日志 ${errs} 条（查看 docker logs kids-status-bridge）"
fi

echo
echo "== 汇总：PASS=${PASS} WARN=${WARN} FAIL=${FAIL} =="
[[ "$FAIL" -eq 0 ]]
