#!/usr/bin/env bash
# =============================================================================
# docs/06 配套脚本 2/3 · e2e-mqtt-test.sh
#
# 云侧 MQTT/TLS 端到端验收，覆盖 docs/02-contracts.md §10：
#   A1 设备正确凭据连接 8883 / 收发     A2 设备错误密码被拒
#   A3 家长正确/错误密码                A4 明文 1883 被拒
#   A5 设备订阅他人 cmd 被拒            A6 设备通配符订阅（+/#/$share）被拒
#   A7 家长访问别人家设备被拒           A8 家长发布自己 cmd allow / 订阅 cmd deny
#   A9 设备伪造家长发布 cmd 被拒        A10 未绑定设备：认证通过、仅能操作自己主题
#   A14 解绑后旧订阅被踢、重连订阅被拒  A15 仅 TLS1.2/1.3，1.0/1.1 失败
# 附加 A1b：设备 LWT offline（retained）验证（契约 §3.2，A1 的补充断言）。
# 负向语义（契约 §5.1/§10 注，v1.3）：EMQX deny_action=disconnect，被拒的 publish/subscribe
# 表现为连接被断开；脚本判据 = 断开 / 收不到消息 / 重连后仍被拒，任一成立即 PASS。
#
# 运行位置：云服务器（能访问 api 443 / mqtt 8883，且有 docker）。
# 依赖：bash >= 4、docker + 镜像 eclipse-mosquitto:2（只用容器内 mosquitto_pub/sub，
#       宿主机无需安装 mosquitto 客户端）、curl（绑定/解绑 API）、openssl（可选）。
# 前置：scripts/export-ca-chain.sh 已导出 CA 链（默认 certs/client-ca.crt）；
#       已用 provision-device.sh 创建设备、已有家长账号（见 --help 的环境变量表）。
#
# 输出：每个用例一行 PASS/FAIL（FAIL 附脱敏诊断），结尾汇总；任一 FAIL → 退出码 1。
# 安全：密码/token/bind_code 不以明文打印；诊断输出统一脱敏。
# =============================================================================
set -uo pipefail

if [ "${BASH_VERSINFO[0]:-0}" -lt 4 ]; then
  echo "需要 bash >= 4（当前 $BASH_VERSION）" >&2
  exit 2
fi

# ------------------------------- 默认值/全局 ---------------------------------
CA_FILE_ARG=""
MQTT_PORT="${MQTT_PORT:-8883}"
MQTT_IMAGE="${MQTT_IMAGE:-eclipse-mosquitto:2}"
MQTT_KEEPALIVE="${MQTT_KEEPALIVE:-45}"
MQTT_TIMEOUT="${MQTT_TIMEOUT:-90}"
MQTT_HOST_NETWORK="${MQTT_HOST_NETWORK:-1}"
CURL_INSECURE="${CURL_INSECURE:-0}"
FW_VERSION="${FW_VERSION:-1.0.0}"

ENV_FILE=""
CHECK_ONLY=0
API_HOST_OVERRIDE=""
MQTT_HOST_OVERRIDE=""
API_BASE_OVERRIDE=""

PASS_COUNT=0
FAIL_COUNT=0
declare -A R_STATE=()
declare -A R_DETAIL=()
CASE_ORDER=(A1 A1b A2 A3 A4 A5 A6 A7 A8 A9 A10 A14 A15)

usage() {
  cat <<'USAGE'
用法：e2e-mqtt-test.sh [选项]

选项：
  --env-file FILE   额外加载环境变量文件（KEY=VALUE，会被 set -a 导出）
  --ca-file FILE    CA 链文件（默认 certs/client-ca.crt，由 export-ca-chain.sh 生成）
  --api-host HOST   API 域名（覆盖环境变量 API_HOST，CF 橙云，如 api.example.com）
  --mqtt-host HOST  MQTT 域名（覆盖环境变量 MQTT_HOST，DNS-only 灰云，如 mqtt.example.com）
  --api-base URL    API 基址（默认 https://${API_HOST}；本机自测可用 http://127.0.0.1:3000）
  --check           只做配置/依赖自检，不连接服务器（输出需要补齐的环境变量）
  -h, --help        显示本帮助

必需环境变量：
  API_HOST            API 域名（Cloudflare 橙云；绑定/解绑 API 用）
  MQTT_HOST           MQTT 域名（Cloudflare DNS-only；8883 直连）
  DEVICE_ID           设备 1（dev: 前缀由脚本补）
  DEVICE_SECRET       设备 1 出厂 secret（provision-device.sh 一次性输出）
  BIND_CODE           设备 1 绑定码（设备未绑定、以及 A14 解绑后恢复绑定时必需）
  PARENT_USER         家长 user_id（usr: 前缀由脚本补）
  PARENT_PASS         家长登录密码（同时是 MQTT 密码）

可选环境变量（影响覆盖度）：
  PARENT_TOKEN        已有 JWT（缺省用 PARENT_USER/PARENT_PASS 调 /api/auth/login 换取）
  DEVICE_ID_2         设备 2（A5/A7 跨设备用例；需绑定到同一家长）
  DEVICE_SECRET_2     设备 2 secret
  DEVICE_2_BIND_CODE  设备 2 绑定码（未绑定时用）
  UNBOUND_DEVICE_ID   未绑定设备（A10）；缺省用"首次运行且尚未绑定的 DEVICE_ID_2"
  UNBOUND_DEVICE_SECRET
  API_BASE / CA_FILE / MQTT_IMAGE / MQTT_PORT / MQTT_KEEPALIVE / MQTT_HOST_NETWORK
  CURL_INSECURE=1     允许 curl 跳过 TLS 校验（仅本机自测，禁止生产使用）

兼容：若未设置 API_HOST/MQTT_HOST 但设置了 DOMAIN，则推导 api.${DOMAIN} / mqtt.${DOMAIN}。

示例（云服务器）：
  export API_HOST=api.example.com MQTT_HOST=mqtt.example.com
  export DEVICE_ID=KIDS-TEST01 DEVICE_SECRET=... BIND_CODE=123456
  export DEVICE_ID_2=KIDS-TEST02 DEVICE_SECRET_2=... DEVICE_2_BIND_CODE=654321
  export PARENT_USER=13800000000 PARENT_PASS='...'
  scripts/e2e-mqtt-test.sh --check      # 先自检
  scripts/e2e-mqtt-test.sh              # 正式执行

注意：本脚本会（解绑前先确认有 BIND_CODE）真实调用 POST /api/unbind 并在 A14 末尾重新绑定设备。
USAGE
}

log()  { printf '[e2e] %s\n' "$*"; }
warn() { printf '[e2e] WARN: %s\n' "$*" >&2; }
fatal() {
  printf '\n[e2e] FATAL: %s\n' "$*" >&2
  if declare -F cleanup >/dev/null 2>&1; then cleanup; fi
  exit 3
}

pass() { R_STATE["$1"]=PASS; R_DETAIL["$1"]="${2:-}"; PASS_COUNT=$((PASS_COUNT + 1)); printf '[PASS] %-4s %s\n' "$1" "${2:-}"; }
fail() { R_STATE["$1"]=FAIL; R_DETAIL["$1"]="${2:-}"; FAIL_COUNT=$((FAIL_COUNT + 1)); printf '[FAIL] %-4s %s\n' "$1" "${2:-}"; }

# ------------------------------- 参数解析 ------------------------------------
while [ "$#" -gt 0 ]; do
  case "$1" in
    --env-file)   [ "$#" -ge 2 ] || fatal "--env-file 需要值"; ENV_FILE="$2"; shift 2 ;;
    --ca-file)    [ "$#" -ge 2 ] || fatal "--ca-file 需要值"; CA_FILE_ARG="$2"; shift 2 ;;
    --api-host)   [ "$#" -ge 2 ] || fatal "--api-host 需要值"; API_HOST_OVERRIDE="$2"; shift 2 ;;
    --mqtt-host)  [ "$#" -ge 2 ] || fatal "--mqtt-host 需要值"; MQTT_HOST_OVERRIDE="$2"; shift 2 ;;
    --api-base)   [ "$#" -ge 2 ] || fatal "--api-base 需要值"; API_BASE_OVERRIDE="$2"; shift 2 ;;
    --check)      CHECK_ONLY=1; shift ;;
    -h|--help)    usage; exit 0 ;;
    *)            fatal "未知参数：$1（--help 查看用法）" ;;
  esac
done

if [ -n "$ENV_FILE" ]; then
  [ -r "$ENV_FILE" ] || fatal "env 文件不可读：$ENV_FILE"
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

DOMAIN="${DOMAIN:-}"
API_HOST="${API_HOST_OVERRIDE:-${API_HOST:-}}"
MQTT_HOST="${MQTT_HOST_OVERRIDE:-${MQTT_HOST:-}}"
if [ -z "$API_HOST" ] && [ -n "$DOMAIN" ]; then API_HOST="api.${DOMAIN}"; fi
if [ -z "$MQTT_HOST" ] && [ -n "$DOMAIN" ]; then MQTT_HOST="mqtt.${DOMAIN}"; fi
DEVICE_ID="${DEVICE_ID:-}"
DEVICE_SECRET="${DEVICE_SECRET:-}"
BIND_CODE="${BIND_CODE:-}"
DEVICE_ID_2="${DEVICE_ID_2:-}"
DEVICE_SECRET_2="${DEVICE_SECRET_2:-}"
DEVICE_2_BIND_CODE="${DEVICE_2_BIND_CODE:-${DEVICE_ID_2_BIND_CODE:-}}"
PARENT_USER="${PARENT_USER:-}"
PARENT_PASS="${PARENT_PASS:-}"
PARENT_TOKEN="${PARENT_TOKEN:-}"
UNBOUND_DEVICE_ID="${UNBOUND_DEVICE_ID:-}"
UNBOUND_DEVICE_SECRET="${UNBOUND_DEVICE_SECRET:-}"
API_BASE="${API_BASE_OVERRIDE:-${API_BASE:-https://${API_HOST}}}"
CA_FILE="${CA_FILE_ARG:-${CA_FILE:-certs/client-ca.crt}}"
TOKEN=""
HAVE_D2=0
A10_ID=""; A10_SECRET=""; A10_PLAN="none"
OWNED=""
CA_DIR=""; CA_NAME=""; CA_IN_CONTAINER=""
TMP=""
PID_LIST=()
DOCKER_LABEL="kids-e2e-$(date +%s)-$$"

# ------------------------------- 基础工具 ------------------------------------
hex16() { printf '%04x%04x%04x%04x' "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM"; }
now_ts() { date +%s; }
app_cid() { printf 'app:%s:%s' "$PARENT_USER" "$(hex16)"; }

cmd_payload() {
  printf '{"v":1,"id":"%s","ts":%s,"action":"net.block","params":{"domain":"example.com"},"ttl":30}' "$1" "$(now_ts)"
}
status_online() {
  printf '{"v":1,"device_id":"%s","online":true,"fw":"%s","ts":%s}' "$1" "$FW_VERSION" "$(now_ts)"
}
status_offline() {
  printf '{"v":1,"device_id":"%s","online":false,"ts":%s}' "$1" "$(now_ts)"
}
result_payload() {
  printf '{"v":1,"id":"%s","device_id":"%s","code":0,"msg":"ok","ts":%s,"data":{}}' "$1" "$2" "$(now_ts)"
}

# 诊断输出脱敏：把已知 secret/token/bind_code 替换为 ***
redact_stream() {
  DEVICE_SECRET="$DEVICE_SECRET" DEVICE_SECRET_2="$DEVICE_SECRET_2" \
  UNBOUND_DEVICE_SECRET="$UNBOUND_DEVICE_SECRET" PARENT_PASS="$PARENT_PASS" \
  PARENT_TOKEN="$PARENT_TOKEN" BIND_CODE="$BIND_CODE" \
  DEVICE_2_BIND_CODE="$DEVICE_2_BIND_CODE" awk '
    function red(line, s,   i) {
      if (s == "") return line
      while ((i = index(line, s)) > 0)
        line = substr(line, 1, i - 1) "***" substr(line, i + length(s))
      return line
    }
    { print red(red(red(red(red(red(red($0,
        ENVIRON["DEVICE_SECRET"]), ENVIRON["DEVICE_SECRET_2"]), ENVIRON["UNBOUND_DEVICE_SECRET"]),
        ENVIRON["PARENT_PASS"]), ENVIRON["PARENT_TOKEN"]), ENVIRON["BIND_CODE"]),
        ENVIRON["DEVICE_2_BIND_CODE"]) }
  '
}

diag() { # <file>：取最后 2 行并脱敏（不打印完整输出，避免密码/token 泄漏）
  local f="$1"
  if [ ! -s "$f" ]; then printf '(无输出)'; return 0; fi
  tail -n 2 "$f" | redact_stream | tr '\n' ' ' | cut -c1-280
}

# EMQX deny_action=disconnect（契约 §5.1）：被拒的 publish/subscribe 会断开连接。
# 负向用例判据 = 连接被断开 / 收不到消息 / 重连后仍被拒，任一成立即可（契约 §10 注）。
deny_signal() { # <log-file> -> 失败证据描述
  local f="$1"
  if grep -qiE 'connection lost|connection reset|socket error|disconnected|disconnect|connection error|broken pipe|server closed' \
       "$f" 2>/dev/null; then
    printf '连接被断开(deny_action=disconnect)'
  elif [ -s "$f" ]; then
    printf '无投递(未收到消息)'
  else
    printf '无投递(超时/静默丢弃)'
  fi
}

# ------------------------------- docker / MQTT --------------------------------
MQ_BASE=()
TLS_BASE=()
TLS_COMMON=()

build_mqtt_commands() {
  MQ_BASE=(docker run --rm --label "$DOCKER_LABEL")
  [ "$MQTT_HOST_NETWORK" = 1 ] && MQ_BASE+=(--network host)
  MQ_BASE+=(-v "${CA_DIR}:/certs:ro")
  TLS_BASE=(-h "$MQTT_HOST" -p "$MQTT_PORT" --cafile "$CA_IN_CONTAINER" -V mqttv311 -k "$MQTT_KEEPALIVE")
  TLS_COMMON=("${TLS_BASE[@]}" --tls-version tlsv1.2)
}

mq() { # mq pub|sub <mosquitto 参数...>
  local tool="$1" t
  shift
  t="${MQ_CALL_TIMEOUT:-$MQTT_TIMEOUT}"
  timeout "$t" "${MQ_BASE[@]}" --entrypoint "/usr/bin/mosquitto_${tool}" "$MQTT_IMAGE" "$@"
}

mq_sub_dev() { # did secret topic [额外参数...]
  local did="$1" secret="$2" topic="$3"
  shift 3
  mq sub "${TLS_COMMON[@]}" -u "dev:${did}" -P "$secret" -i "dev:${did}" -t "$topic" -q 1 "$@"
}
mq_pub_dev() { # did secret topic msg [qos] [retain]
  local did="$1" secret="$2" topic="$3" msg="$4" qos="${5:-1}" retain="${6:-0}"
  local a=("${TLS_COMMON[@]}" -u "dev:${did}" -P "$secret" -i "dev:${did}" -t "$topic" -m "$msg" -q "$qos")
  [ "$retain" = 1 ] && a+=(-r)
  mq pub "${a[@]}"
}
mq_pub_parent() { # topic msg [额外参数...]
  local topic="$1" msg="$2"
  shift 2
  mq pub "${TLS_COMMON[@]}" -u "usr:${PARENT_USER}" -P "$PARENT_PASS" -i "$(app_cid)" \
    -t "$topic" -m "$msg" -q 1 "$@"
}
mq_sub_parent() { # topic [额外参数...]
  local topic="$1"
  shift
  mq sub "${TLS_COMMON[@]}" -u "usr:${PARENT_USER}" -P "$PARENT_PASS" -i "$(app_cid)" -t "$topic" -q 1 "$@"
}

spawn_capture() { # outfile pidvar cmd...
  # 注意：不能在本函数内声明与调用方 pidvar 同名的 local（bash 动态作用域会遮蔽，
  # 导致 printf -v 写不到调用方变量）。
  local out="$1" pidvar="$2" lpid
  shift 2
  "$@" >"$out" 2>&1 &
  lpid=$!
  printf -v "$pidvar" '%s' "$lpid"
  PID_LIST+=("$lpid")
}

wait_timeout() { # pid seconds -> 返回子进程退出码（超时被杀则 137）
  local pid="$1" max="$2" w rc
  # 看门狗用独立 `sh -c`：避免 bash 子 shell 继承 EXIT 陷阱的竞态（复位前被 SIGTERM 命中），
  # 否则看门狗可能提前退出、主 shell 的 cleanup 有极小概率在子 shell 中被误触发。
  sh -c 'sleep "$1"; kill -9 "$2" 2>/dev/null' _ "$max" "$pid" &
  w=$!
  wait "$pid"
  rc=$?
  kill "$w" 2>/dev/null || true
  return "$rc"
}

publish_parent_retry() { # topic msg [次数]
  local topic="$1" msg="$2" n="${3:-2}" i rc=1
  for ((i = 0; i < n; i++)); do
    if mq_pub_parent "$topic" "$msg" >"$TMP/pub-last.log" 2>&1; then rc=0; fi
    sleep 1
  done
  return "$rc"
}

ensure_status_retained() { # did secret
  mq_pub_dev "$1" "$2" "kids/$1/status" "$(status_online "$1")" 1 1 >"$TMP/status-$1.log" 2>&1
}

# ------------------------------- HTTP API ------------------------------------
HTTP_CODE=""
HTTP_BODY=""
json_escape() { local s="$1"; s=${s//\\/\\\\}; s=${s//\"/\\\"}; printf '%s' "$s"; }

api_request() { # METHOD PATH [JSON]
  local method="$1" path="$2" data="${3:-}" args=()
  args=(-sS -m 12 -o "$TMP/http.body" -w '%{http_code}' -X "$method" "$API_BASE$path"
        -H 'Content-Type: application/json' -H 'Accept: application/json')
  [ "$CURL_INSECURE" = 1 ] && args+=(-k)
  [ -n "$TOKEN" ] && args+=(-H "Authorization: Bearer $TOKEN")
  [ -n "$data" ] && args+=(--data "$data")
  HTTP_CODE="$(curl "${args[@]}" 2>"$TMP/http.err")" || HTTP_CODE="000"
  HTTP_BODY="$(cat "$TMP/http.body" 2>/dev/null || true)"
}

ensure_token() {
  TOKEN="$PARENT_TOKEN"
  [ -n "$TOKEN" ] && return 0
  api_request POST /api/auth/login \
    "{\"user_id\":\"$(json_escape "$PARENT_USER")\",\"password\":\"$(json_escape "$PARENT_PASS")\"}"
  if [ "$HTTP_CODE" = 200 ]; then
    TOKEN="$(printf '%s' "$HTTP_BODY" \
      | grep -oE '"token"[[:space:]]*:[[:space:]]*"[^"]*"' \
      | sed -E 's/.*:[[:space:]]*"//; s/"$//' | head -n1)"
    [ -n "$TOKEN" ] && return 0
  fi
  fatal "登录失败（HTTP $HTTP_CODE）：$(printf '%s' "$HTTP_BODY" | redact_stream)；检查 PARENT_USER/PARENT_PASS 或提供 PARENT_TOKEN"
}

refresh_devices() {
  api_request GET /api/devices
  [ "$HTTP_CODE" = 200 ] || fatal "GET /api/devices 失败（HTTP $HTTP_CODE）；PARENT_TOKEN 是否过期？"
  OWNED="$(printf '%s' "$HTTP_BODY" \
    | grep -oE '"device_id"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]{3,64}"' \
    | sed -E 's/.*"([A-Za-z0-9_-]{3,64})"$/\1/' || true)"
}

device_owned() { printf '%s\n' "$OWNED" | grep -qxF -- "$1" 2>/dev/null; }

bind_device() { # did bind_code
  local did="$1" code="$2" mutex
  api_request POST /api/bind "{\"device_id\":\"$(json_escape "$did")\",\"bind_code\":\"$(json_escape "$code")\"}"
  case "$HTTP_CODE" in
    200) return 0 ;;
    409) BIND_FAIL="设备已被绑定（409 already_bound）"; return 0 ;;
    *) BIND_FAIL="HTTP $HTTP_CODE $(printf '%s' "$HTTP_BODY" | redact_stream)"; return 1 ;;
  esac
}

# ------------------------------- 前置检查 ------------------------------------
preflight_env() {
  local missing=() v
  for v in API_HOST MQTT_HOST DEVICE_ID DEVICE_SECRET PARENT_USER PARENT_PASS; do
    if [ -z "${!v}" ]; then missing+=("$v"); fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    fatal "缺少必需环境变量：${missing[*]}（--check 查看完整列表）"
  fi
  [[ "$DEVICE_ID" =~ ^[A-Za-z0-9_-]{3,64}$ ]] || fatal "DEVICE_ID 不合法：^[A-Za-z0-9_-]{3,64}$"
  [[ "$PARENT_USER" =~ ^[A-Za-z0-9_-]{3,64}$ ]] || fatal "PARENT_USER 不合法：^[A-Za-z0-9_-]{3,64}$"
  [[ "$API_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || fatal "API_HOST 不合法：$API_HOST"
  [[ "$MQTT_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || fatal "MQTT_HOST 不合法：$MQTT_HOST"
  case "$MQTT_PORT" in ''|*[!0-9]*) fatal "MQTT_PORT 必须是数字" ;; esac

  [ -n "$BIND_CODE" ] || warn "未设置 BIND_CODE：若设备尚未绑定会失败；A14 将跳过（destructive 用例需要它恢复绑定）"
  if [ -z "$DEVICE_ID_2" ] || [ -z "$DEVICE_SECRET_2" ]; then
    warn "未完整设置 DEVICE_ID_2/DEVICE_SECRET_2：A5/A7 将 FAIL（跨设备用例需要第二台已绑定设备）"
  fi
  if [ -z "$UNBOUND_DEVICE_ID" ] && [ -z "$DEVICE_ID_2" ]; then
    warn "未设置 UNBOUND_DEVICE_ID/SECRET：A10 需要一台未绑定设备（或用首次运行的 DEVICE_ID_2）"
  fi
}

preflight_runtime() {
  command -v docker >/dev/null 2>&1 || fatal "需要 docker（e2e 通过容器运行 mosquitto_pub/sub）"
  docker info >/dev/null 2>&1 || fatal "docker daemon 不可用（未启动或无权限；可将用户加入 docker 组）"
  if ! docker image inspect "$MQTT_IMAGE" >/dev/null 2>&1; then
    log "本地无镜像 $MQTT_IMAGE，尝试 docker pull"
    docker pull "$MQTT_IMAGE" >/dev/null 2>&1 || fatal "docker pull $MQTT_IMAGE 失败（检查网络/镜像源）"
  fi
  command -v curl >/dev/null 2>&1 || fatal "需要 curl（绑定/解绑 API 用例）"
  [ -f "$CA_FILE" ] || fatal "CA 文件不存在：$CA_FILE（先运行 scripts/export-ca-chain.sh --host $MQTT_HOST）"
  local n
  n="$(grep -c -- '-----BEGIN CERTIFICATE-----' "$CA_FILE" 2>/dev/null || true)"
  [ "${n:-0}" -ge 2 ] || warn "CA 文件只有 ${n:-0} 张证书：若含服务器叶子证书，续期后会立即失效（docs/06 §6）"
  CA_DIR="$(cd "$(dirname "$CA_FILE")" && pwd)"
  CA_NAME="$(basename "$CA_FILE")"
  CA_IN_CONTAINER="/certs/$CA_NAME"
  log "API=$API_BASE  MQTT=$MQTT_HOST:$MQTT_PORT  CA=$CA_FILE(${n:-0} 张)"
}

cleanup() {
  # 显式调用（main 结束 / fatal 退出），不使用 EXIT trap：
  # bash 在 fork 出的子 shell 里复位陷阱存在竞态，子 shell 可能误跑 cleanup 删掉 TMP。
  local p
  for p in "${PID_LIST[@]:-}"; do
    [ -n "$p" ] && kill -9 "$p" 2>/dev/null
  done
  if command -v docker >/dev/null 2>&1 && [ -n "${DOCKER_LABEL:-}" ]; then
    docker ps -q --filter "label=$DOCKER_LABEL" 2>/dev/null | xargs -r docker kill >/dev/null 2>&1
  fi
  [ -n "${TMP:-}" ] && rm -rf "$TMP"
  return 0
}

# ------------------------------- 用例 ----------------------------------------
case_a1() {
  local id sublog out subpid rc pubok=0
  id="$(hex16)"
  if ! ensure_status_retained "$DEVICE_ID" "$DEVICE_SECRET"; then
    fail A1 "设备发布 retained status 失败：$(diag "$TMP/status-$DEVICE_ID.log")"; return
  fi
  sublog="$TMP/a1-sub.log"
  spawn_capture "$sublog" subpid mq_sub_dev "$DEVICE_ID" "$DEVICE_SECRET" "kids/$DEVICE_ID/cmd" -C 1 -W 12
  sleep 2
  if publish_parent_retry "kids/$DEVICE_ID/cmd" "$(cmd_payload "$id")" 2; then pubok=1; fi
  wait_timeout "$subpid" 15; rc=$?
  if [ "$pubok" -ne 1 ]; then
    fail A1 "家长发布 cmd 失败（未绑定或 ACL 拒绝）：$(diag "$TMP/pub-last.log")"; return
  fi
  if [ "$rc" -eq 0 ] && grep -q -- "$id" "$sublog"; then
    pass A1 "设备 TLS 连接成功，发布 retained status + 收到家长 cmd（id=$id）"
  else
    fail A1 "设备未收到 cmd（sub rc=$rc）：$(diag "$sublog")"
  fi
}

case_a1b() {
  local cname dargs out
  cname="kids-e2e-will-$$-$RANDOM"
  dargs=(docker run -d --rm --name "$cname" --label "$DOCKER_LABEL")
  [ "$MQTT_HOST_NETWORK" = 1 ] && dargs+=(--network host)
  dargs+=(-v "${CA_DIR}:/certs:ro" --entrypoint /usr/bin/mosquitto_sub "$MQTT_IMAGE"
    "${TLS_COMMON[@]}" -u "dev:${DEVICE_ID}" -P "$DEVICE_SECRET" -i "dev:${DEVICE_ID}"
    -t "kids/$DEVICE_ID/cmd" -q 1 -W 60
    --will-topic "kids/$DEVICE_ID/status"
    --will-payload "$(status_offline "$DEVICE_ID")"
    --will-qos 1 --will-retain)
  if ! "${dargs[@]}" >"$TMP/a1b-start.log" 2>&1; then
    fail A1b "启动 LWT 测试客户端失败：$(diag "$TMP/a1b-start.log")"; return
  fi
  sleep 2
  docker kill "$cname" >/dev/null 2>&1 || true
  docker rm -f "$cname" >/dev/null 2>&1 || true
  sleep 1
  out="$TMP/a1b-sub.log"
  if ! mq_sub_parent "kids/$DEVICE_ID/status" -C 1 -W 8 >"$out" 2>&1; then
    fail A1b "家长读取 status 失败：$(diag "$out")"; return
  fi
  if grep -q '"online":false' "$out"; then
    pass A1b "异常断开后 LWT 生效：retained status = online:false"
  else
    fail A1b "未收到 LWT offline（retained 仍为在线？）：$(diag "$out")"
  fi
  ensure_status_retained "$DEVICE_ID" "$DEVICE_SECRET" || true
}

case_a2() {
  local bad out rc hit
  bad="0000000000000000000000000000000000000000000000000000000000000000"
  out="$TMP/a2.log"
  mq pub "${TLS_COMMON[@]}" -u "dev:${DEVICE_ID}" -P "$bad" -i "dev:${DEVICE_ID}" \
    -t "kids/$DEVICE_ID/status" -m '{}' -q 1 >"$out" 2>&1
  rc=$?
  hit="$(grep -oiE 'not authori[sz]ed|connection refused|Connection error' "$out" 2>/dev/null | head -n1 || true)"
  if [ "$rc" -ne 0 ]; then
    pass A2 "设备错误密码被拒绝（rc=$rc${hit:+，$hit}）"
  else
    fail A2 "设备错误密码仍然连接成功（认证被绕过？）"
  fi
}

case_a3() {
  local out rc ok=0 bad rc2
  ensure_status_retained "$DEVICE_ID" "$DEVICE_SECRET" >/dev/null 2>&1 || true
  out="$TMP/a3-ok.log"
  mq_sub_parent "kids/$DEVICE_ID/status" -C 1 -W 8 >"$out" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ] && grep -q '"online":true' "$out"; then ok=1; fi
  bad="bad-pass-$(hex16)"
  mq pub "${TLS_COMMON[@]}" -u "usr:${PARENT_USER}" -P "$bad" -i "$(app_cid)" \
    -t "kids/$DEVICE_ID/status" -m '{}' -q 1 >"$TMP/a3-bad.log" 2>&1
  rc2=$?
  if [ "$ok" -eq 1 ] && [ "$rc2" -ne 0 ]; then
    pass A3 "家长正确密码连接成功（读到 retained status）；错误密码被拒（rc=$rc2）"
  else
    fail A3 "家长认证异常（正确凭据 sub rc=$rc，错误密码 pub rc=$rc2）：$(diag "$TMP/a3-bad.log")"
  fi
}

case_a4() {
  local out rc
  out="$TMP/a4.log"
  MQ_CALL_TIMEOUT=15 mq pub -h "$MQTT_HOST" -p 1883 -V mqttv311 \
    -u "dev:${DEVICE_ID}" -P "$DEVICE_SECRET" -i "dev:${DEVICE_ID}" \
    -t "kids/$DEVICE_ID/status" -m '{}' -q 0 >"$out" 2>&1
  rc=$?
  if [ "$rc" -ne 0 ]; then
    pass A4 "明文 1883 不可用（rc=$rc，$(grep -oiE 'refused|timed out|unable' "$out" 2>/dev/null | head -n1 || echo '连接失败'))"
  else
    fail A4 "明文 1883 连接成功——端口不应监听"
  fi
}

case_a5() {
  local id out1="$TMP/a5-d1.log" out2="$TMP/a5-d2.log" p1 p2 rc1 rc2
  [ "$HAVE_D2" -eq 1 ] || { fail A5 "缺少第二台已绑定设备（DEVICE_ID_2/DEVICE_SECRET_2/DEVICE_2_BIND_CODE）"; return; }
  id="$(hex16)"
  spawn_capture "$out2" p2 mq_sub_dev "$DEVICE_ID_2" "$DEVICE_SECRET_2" "kids/${DEVICE_ID_2}/cmd" -C 1 -W 12
  spawn_capture "$out1" p1 mq_sub_dev "$DEVICE_ID" "$DEVICE_SECRET" "kids/${DEVICE_ID_2}/cmd" -C 1 -W 12
  sleep 2
  publish_parent_retry "kids/${DEVICE_ID_2}/cmd" "$(cmd_payload "$id")" 2 || true
  wait_timeout "$p2" 15; rc2=$?
  wait_timeout "$p1" 15; rc1=$?
  if [ "$rc2" -eq 0 ] && grep -q -- "$id" "$out2" && ! grep -q -- "$id" "$out1"; then
    pass A5 "设备无法订阅他人 cmd（对照组 D2 收到消息；D1：$(deny_signal "$out1")）"
  else
    fail A5 "跨设备订阅未被拒绝（D1 rc=$rc1 / D2 rc=$rc2）：$(diag "$out1")"
  fi
}

case_a6() {
  local topics=("kids/+/cmd" "#" "\$share/g/kids/${DEVICE_ID}/cmd")
  local names=("kids/+/cmd" "#" "\$share/...")
  local idx=0 t out pid rc id bad=0 ev=""
  for t in "${topics[@]}"; do
    id="$(hex16)"
    out="$TMP/a6-$idx.log"
    spawn_capture "$out" pid mq_sub_dev "$DEVICE_ID" "$DEVICE_SECRET" "$t" -C 1 -W 6
    sleep 2
    mq_pub_parent "kids/$DEVICE_ID/cmd" "$(cmd_payload "$id")" >/dev/null 2>&1 || true
    wait_timeout "$pid" 10; rc=$?
    ev="$ev ${names[$idx]}→$(deny_signal "$out");"
    idx=$((idx + 1))
    if [ "$rc" -eq 0 ] || grep -q -- "$id" "$out"; then bad=1; fi
  done
  if [ "$bad" -eq 0 ]; then
    pass A6 "通配符订阅全部被 ACL 拒绝（${ev}）"
  else
    fail A6 "存在被允许的通配符订阅（安全缺陷）"
  fi
}

case_a7() {
  local out1="$TMP/a7-status.log" out2="$TMP/a7-pub.log" p2 rc1 rc2 pubrc id ok1=0
  [ "$HAVE_D2" -eq 1 ] || { fail A7 "缺少第二台已绑定设备（DEVICE_ID_2/DEVICE_SECRET_2/DEVICE_2_BIND_CODE）"; return; }
  if ! ensure_status_retained "$DEVICE_ID_2" "$DEVICE_SECRET_2"; then
    fail A7 "D2 发布 retained status 失败：$(diag "$TMP/status-$DEVICE_ID_2.log")"; return
  fi
  mq_sub_parent "kids/${DEVICE_ID_2}/status" -C 1 -W 6 >"$out1" 2>&1
  rc1=$?
  if [ "$rc1" -ne 0 ] && ! grep -q '"online"' "$out1" 2>/dev/null; then ok1=1; fi
  id="$(hex16)"
  spawn_capture "$out2" p2 mq_sub_dev "$DEVICE_ID_2" "$DEVICE_SECRET_2" "kids/${DEVICE_ID_2}/cmd" -C 1 -W 6
  sleep 2
  mq_pub_parent "kids/${DEVICE_ID_2}/cmd" "$(cmd_payload "$id")" >"$TMP/a7-pubcmd.log" 2>&1
  pubrc=$?
  wait_timeout "$p2" 10; rc2=$?
  if [ "$ok1" -eq 1 ] && ! grep -q -- "$id" "$out2"; then
    pass A7 "家长无法访问他人设备（sub status：$(deny_signal "$out1")；pub 他人 cmd rc=$pubrc→$(deny_signal "$TMP/a7-pubcmd.log")，D2 未收到）"
  else
    fail A7 "家长越权访问未被拒绝（status sub rc=$rc1，D2 cmd rc=$rc2）：$(diag "$out2")"
  fi
}

case_a8() {
  local id id2 out1="$TMP/a8-dev.log" out2="$TMP/a8-parentsub.log" p rc rc2 ok1=0 ok2=0
  id="$(hex16)"
  spawn_capture "$out1" p mq_sub_dev "$DEVICE_ID" "$DEVICE_SECRET" "kids/$DEVICE_ID/cmd" -C 1 -W 12
  sleep 2
  publish_parent_retry "kids/$DEVICE_ID/cmd" "$(cmd_payload "$id")" 2 || true
  wait_timeout "$p" 15; rc=$?
  [ "$rc" -eq 0 ] && grep -q -- "$id" "$out1" && ok1=1
  id2="$(hex16)"
  spawn_capture "$out2" p mq_sub_parent "kids/$DEVICE_ID/cmd" -C 1 -W 6
  sleep 2
  mq_pub_parent "kids/$DEVICE_ID/cmd" "$(cmd_payload "$id2")" >/dev/null 2>&1 || true
  wait_timeout "$p" 10; rc2=$?
  if [ "$rc2" -ne 0 ] && ! grep -q -- "$id2" "$out2"; then ok2=1; fi
  if [ "$ok1" -eq 1 ] && [ "$ok2" -eq 1 ]; then
    pass A8 "家长发布自己设备 cmd 被允许（设备收到）；家长订阅 cmd 被拒（$(deny_signal "$out2")）"
  else
    fail A8 "家长 ACL 行为异常（pub→device rc=$rc / sub rc=$rc2）：$(diag "$out2")"
  fi
}

case_a9() {
  local id out="$TMP/a9-sub.log" p rc pubrc
  id="$(hex16)"
  spawn_capture "$out" p mq_sub_dev "$DEVICE_ID" "$DEVICE_SECRET" "kids/$DEVICE_ID/cmd" -C 1 -W 8
  sleep 2
  mq pub "${TLS_COMMON[@]}" -u "dev:${DEVICE_ID}" -P "$DEVICE_SECRET" \
    -i "dev:${DEVICE_ID}-forged" -t "kids/$DEVICE_ID/cmd" -m "$(cmd_payload "$id")" -q 1 \
    >"$TMP/a9-pub.log" 2>&1
  pubrc=$?
  wait_timeout "$p" 12; rc=$?
  if ! grep -q -- "$id" "$out"; then
    pass A9 "设备伪造家长发布 cmd 被拒绝（pub rc=$pubrc：$(deny_signal "$TMP/a9-pub.log")；授权订阅端未收到）"
  else
    fail A9 "设备可以发布 cmd（伪造家长成功，ACL 缺陷）"
  fi
}

case_a10() {
  local did="$A10_ID" secret="$A10_SECRET" out="$TMP/a10-cross.log" p rc1 rc2 rc3 id
  if [ -z "$did" ] || [ -z "$secret" ]; then
    fail A10 "缺少未绑定设备凭据：设置 UNBOUND_DEVICE_ID/UNBOUND_DEVICE_SECRET（或首次运行时用未绑定的 DEVICE_ID_2）"
    return
  fi
  mq_pub_dev "$did" "$secret" "kids/${did}/status" "$(status_online "$did")" 1 1 >"$TMP/a10-status.log" 2>&1
  rc1=$?
  mq_pub_dev "$did" "$secret" "kids/${did}/cmd/result" "$(result_payload "$(hex16)" "$did")" 1 0 >"$TMP/a10-result.log" 2>&1
  rc2=$?
  id="$(hex16)"
  spawn_capture "$out" p mq_sub_dev "$did" "$secret" "kids/${DEVICE_ID}/cmd" -C 1 -W 6
  sleep 2
  mq_pub_parent "kids/$DEVICE_ID/cmd" "$(cmd_payload "$id")" >/dev/null 2>&1 || true
  wait_timeout "$p" 10; rc3=$?
  if [ "$rc1" -eq 0 ] && [ "$rc2" -eq 0 ] && ! grep -q -- "$id" "$out"; then
    pass A10 "未绑定设备认证通过、仅能操作自己主题（越权订阅：$(deny_signal "$out")；$did）"
  else
    fail A10 "未绑定设备行为异常（self-status rc=$rc1，self-result rc=$rc2，越权 sub rc=$rc3）：$(diag "$out")"
  fi
}

case_a14() {
  local out="$TMP/a14-long.log" p rc elapsed start kicked=0 denied=0 restored=0 pre_rc rc4
  [ -n "$BIND_CODE" ] || { fail A14 "缺少 BIND_CODE：解绑后无法恢复绑定，拒绝执行 destructive 用例（请先 provision 时记录）"; return; }
  ensure_status_retained "$DEVICE_ID" "$DEVICE_SECRET" >/dev/null 2>&1 || true
  mq_sub_parent "kids/$DEVICE_ID/status" -C 1 -W 8 >"$TMP/a14-pre.log" 2>&1
  pre_rc=$?
  if [ "$pre_rc" -ne 0 ] || ! grep -q '"online":true' "$TMP/a14-pre.log"; then
    fail A14 "正对照失败：家长当前无法订阅自家设备 status"; return
  fi
  spawn_capture "$out" p mq_sub_parent "kids/$DEVICE_ID/status" -W 40
  sleep 2
  api_request POST /api/unbind "{\"device_id\":\"$(json_escape "$DEVICE_ID")\"}"
  if [ "$HTTP_CODE" != 204 ]; then
    kill -9 "$p" 2>/dev/null || true
    fail A14 "解绑失败（HTTP $HTTP_CODE）：$(printf '%s' "$HTTP_BODY" | redact_stream)；非 owner 或 API 异常"; return
  fi
  start=$SECONDS
  wait_timeout "$p" 15; rc=$?
  elapsed=$((SECONDS - start))
  if [ "$elapsed" -lt 15 ] && [ "$rc" -ne 0 ]; then kicked=1; fi
  ensure_status_retained "$DEVICE_ID" "$DEVICE_SECRET" >/dev/null 2>&1 || true
  mq_sub_parent "kids/$DEVICE_ID/status" -C 1 -W 6 >"$TMP/a14-after.log" 2>&1
  rc4=$?
  if [ "$rc4" -ne 0 ] && ! grep -q '"online"' "$TMP/a14-after.log" 2>/dev/null; then denied=1; fi
  if bind_device "$DEVICE_ID" "$BIND_CODE"; then
    refresh_devices
    ensure_status_retained "$DEVICE_ID" "$DEVICE_SECRET" >/dev/null 2>&1 || true
    mq_sub_parent "kids/$DEVICE_ID/status" -C 1 -W 8 >"$TMP/a14-restore.log" 2>&1
    [ $? -eq 0 ] && grep -q '"online":true' "$TMP/a14-restore.log" && restored=1
  fi
  if [ "$kicked" -eq 1 ] && [ "$denied" -eq 1 ] && [ "$restored" -eq 1 ]; then
    pass A14 "解绑后旧会话被踢（${elapsed}s 内连接断开）、重连订阅被拒；重新绑定后恢复（判据=写库→踢会话→清授权缓存，契约 §6.4/§10 注）"
  else
    fail A14 "解绑回收异常（kicked=$kicked denied=$denied restored=$restored）；kicked=0 时检查 EMQX_API_* 是否配置（§6.3 踢会话）"
  fi
}

case_a15() {
  local ver out rc ok12=0 ok13=0 ok11=0 ok10=0 detail=""
  for ver in tlsv1.2 tlsv1.3; do
    out="$TMP/a15-$ver.log"
    mq pub "${TLS_BASE[@]}" --tls-version "$ver" -u "dev:${DEVICE_ID}" -P "$DEVICE_SECRET" \
      -i "dev:${DEVICE_ID}" -t "kids/$DEVICE_ID/status" -m "$(status_online "$DEVICE_ID")" -q 1 -r \
      >"$out" 2>&1
    rc=$?
    detail="$detail $ver=$rc"
    case "$ver" in
      tlsv1.2) [ "$rc" -eq 0 ] && ok12=1 ;;
      tlsv1.3) [ "$rc" -eq 0 ] && ok13=1 ;;
    esac
  done
  for ver in tlsv1.1 tlsv1.0; do
    out="$TMP/a15-$ver.log"
    mq pub "${TLS_BASE[@]}" --tls-version "$ver" -u "dev:${DEVICE_ID}" -P "$DEVICE_SECRET" \
      -i "dev:${DEVICE_ID}" -t "kids/$DEVICE_ID/status" -m '{}' -q 0 >"$out" 2>&1
    rc=$?
    detail="$detail $ver=$rc"
    case "$ver" in
      tlsv1.1) [ "$rc" -ne 0 ] && ok11=1 ;;
      tlsv1.0) [ "$rc" -ne 0 ] && ok10=1 ;;
    esac
  done
  if [ "$ok12" -eq 1 ] && [ "$ok13" -eq 1 ] && [ "$ok11" -eq 1 ] && [ "$ok10" -eq 1 ]; then
    pass A15 "TLS 1.2/1.3 可用，1.0/1.1 被拒（rc:$detail）"
  else
    fail A15 "TLS 版本策略不符（rc:$detail；注意容器内 openssl 可能已禁用 1.0/1.1，禁用即安全）"
  fi
}

# ------------------------------- 汇总/清理 -----------------------------------
print_summary() {
  local id total=$((PASS_COUNT + FAIL_COUNT))
  printf '\n================ 验收结果汇总（%d 用例）================\n' "$total"
  for id in "${CASE_ORDER[@]}"; do
    printf '  %-4s %-5s %s\n' "$id" "${R_STATE[$id]:-MISSING}" "${R_DETAIL[$id]:-}"
  done
  printf '  ------------------------------------------------------\n'
  printf '  PASS=%d  FAIL=%d\n' "$PASS_COUNT" "$FAIL_COUNT"
  if [ "$FAIL_COUNT" -eq 0 ]; then
    printf '  结论：MQTT/TLS 云侧验收通过（A1–A10、A14、A15；A1b 为 LWT 补充）\n'
  else
    printf '  结论：存在 FAIL，禁止接入真实用户（见 docs/06 §5 排障与 docs/03/04 定位）\n'
  fi
}

# ------------------------------- --check 模式 --------------------------------
run_check() {
  local rc=0 missing=()
  printf '== e2e 配置自检（--check）==\n'
  printf '  API_BASE   : %s\n' "$API_BASE"
  printf '  MQTT_HOST  : %s:%s\n' "${MQTT_HOST:-<unset>}" "$MQTT_PORT"
  printf '  CA_FILE    : %s\n' "$CA_FILE"
  printf '  DEVICE_ID  : %s\n' "${DEVICE_ID:-<unset>}"
  printf '  PARENT_USER: %s\n' "${PARENT_USER:-<unset>}"
  for v in API_HOST MQTT_HOST DEVICE_ID DEVICE_SECRET PARENT_USER PARENT_PASS; do
    [ -n "${!v}" ] || missing+=("$v")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    printf '  [FAIL] 缺少必需变量：%s\n' "${missing[*]}"
    rc=3
  else
    printf '  [OK]   必需环境变量齐全\n'
  fi
  if [ -f "$CA_FILE" ]; then
    printf '  [OK]   CA 文件存在（%s 张证书）\n' "$(grep -c -- '-----BEGIN CERTIFICATE-----' "$CA_FILE" 2>/dev/null || echo 0)"
  else
    printf '  [FAIL] CA 文件不存在：先运行 scripts/export-ca-chain.sh --host %s\n' "${MQTT_HOST:-<MQTT_HOST>}"
    rc=3
  fi
  command -v docker >/dev/null 2>&1 && printf '  [OK]   docker 可用\n' || { printf '  [FAIL] 未找到 docker\n'; rc=3; }
  command -v curl >/dev/null 2>&1 && printf '  [OK]   curl 可用\n' || { printf '  [FAIL] 未找到 curl\n'; rc=3; }
  [ -n "$BIND_CODE" ] && printf '  [OK]   BIND_CODE 已设置\n' || printf '  [WARN] 未设置 BIND_CODE（A14 不可执行）\n'
  { [ -n "$DEVICE_ID_2" ] && [ -n "$DEVICE_SECRET_2" ]; } \
    && printf '  [OK]   第二台设备已设置（A5/A7 可执行）\n' \
    || printf '  [WARN] 未设置第二台设备（A5/A7 会 FAIL）\n'
  printf '  说明：A1–A10、A14、A15 为云侧回归；A19/A20/A21 见 docs/06 §5/§6 手工步骤。\n'
  return "$rc"
}

# ------------------------------- 主流程 --------------------------------------
main() {
  if [ "$CHECK_ONLY" -eq 1 ]; then
    run_check
    exit $?
  fi
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/kids-e2e.XXXXXX")" || fatal "无法创建临时目录"

  preflight_env
  preflight_runtime
  build_mqtt_commands

  ensure_token
  refresh_devices
  if ! device_owned "$DEVICE_ID"; then
    [ -n "$BIND_CODE" ] || fatal "设备 $DEVICE_ID 未绑定到 $PARENT_USER，且未提供 BIND_CODE"
    bind_device "$DEVICE_ID" "$BIND_CODE" || fatal "绑定设备失败：$BIND_FAIL"
    refresh_devices
    device_owned "$DEVICE_ID" || fatal "绑定后 devices 列表仍无 $DEVICE_ID（可能已被他人绑定）"
    log "已将 $DEVICE_ID 绑定到 $PARENT_USER"
  fi

  # A10 的未绑定设备来源：显式指定 > 首次运行时尚未绑定的 DEVICE_ID_2
  if [ -n "$UNBOUND_DEVICE_ID" ] && [ -n "$UNBOUND_DEVICE_SECRET" ]; then
    A10_ID="$UNBOUND_DEVICE_ID"; A10_SECRET="$UNBOUND_DEVICE_SECRET"; A10_PLAN="explicit"
  elif [ -n "$DEVICE_ID_2" ] && [ -n "$DEVICE_SECRET_2" ] && ! device_owned "$DEVICE_ID_2"; then
    A10_ID="$DEVICE_ID_2"; A10_SECRET="$DEVICE_SECRET_2"; A10_PLAN="prebind_d2"
    log "A10 使用尚未绑定的 $DEVICE_ID_2 作未绑定设备（跑完后自动绑定用于 A5/A7）"
  fi

  printf '\n== 开始执行 MQTT/TLS 验收（A1–A10、A14、A15，含 A1b）==\n'
  case_a1
  if [ "$A10_PLAN" = "prebind_d2" ]; then case_a10; fi
  case_a1b
  case_a2
  case_a3
  case_a4
  # 绑定第二台设备（跨设备用例）
  if [ -n "$DEVICE_ID_2" ] && [ -n "$DEVICE_SECRET_2" ]; then
    if device_owned "$DEVICE_ID_2"; then
      HAVE_D2=1
    elif [ -n "$DEVICE_2_BIND_CODE" ]; then
      if bind_device "$DEVICE_ID_2" "$DEVICE_2_BIND_CODE"; then
        refresh_devices
        device_owned "$DEVICE_ID_2" && HAVE_D2=1
      else
        warn "第二台设备绑定失败：$BIND_FAIL"
      fi
    else
      warn "第二台设备 $DEVICE_ID_2 未绑定且未提供 DEVICE_2_BIND_CODE"
    fi
  fi
  case_a5
  case_a6
  case_a7
  case_a8
  case_a9
  if [ "$A10_PLAN" != "prebind_d2" ]; then case_a10; fi
  case_a14
  case_a15

  print_summary
  cleanup
  if [ "$FAIL_COUNT" -gt 0 ]; then exit 1; fi
  exit 0
}

main "$@"
