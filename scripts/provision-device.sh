#!/usr/bin/env bash
# =============================================================================
# docs/06 配套脚本 3/3 · provision-device.sh
#
# 调用 bind-api 内部接口 I1 创建设备，并输出「一次性」MQTT 凭据与绑定码。
# 契约：docs/02-contracts.md §6.3
#   POST /internal/devices  {"device_id": "...", "model?": "...", "display_name?": "..."}
#   201 {device_id, mqtt_username:"dev:...", mqtt_password:<64 hex>, bind_code:<6 位>, bind_code_version}
#   请求头必须带 x-internal-token: ${INTERNAL_TOKEN}（/internal/* 仅容器网络/loopback）
#
# 运行位置：云服务器（bind-api 发布在 127.0.0.1:3000），不要在公网暴露 /internal/*。
# 依赖：bash >= 4、curl；JSON 解析优先 jq（推荐：apt-get install -y jq），缺失时用 node 兜底。
# 用法：
#   cp .env.example .env && chmod 600 .env          # 先配置 INTERNAL_TOKEN（docs/03）
#   scripts/provision-device.sh --device-id KIDS-TEST01 --model R1 --display-name "客厅路由器"
#   scripts/provision-device.sh --device-id KIDS-TEST02 --json > /dev/shm/kids-device.json
#
# 退出码：0 成功；2 参数错误；3 配置/依赖缺失；4 网络/curl 失败；5 API 返回错误；6 响应解析失败。
# =============================================================================
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$ROOT_DIR/.env"
API_BASE="${API_BASE:-http://127.0.0.1:3000}"
DEVICE_ID=""
MODEL=""
DISPLAY_NAME=""
JSON_OUTPUT=0

usage() {
  cat <<'USAGE'
用法：provision-device.sh --device-id ID [选项]

必填：
  --device-id ID        设备唯一编号（契约 §0：^[A-Za-z0-9_-]{3,64}$，如 KIDS-TEST01）
                        注意：不得与家长 user_id 相同（服务端会校验）

可选：
  --model NAME          设备型号，如 R1（建议 <=32 字符）
  --display-name NAME   展示名，如 "客厅路由器"（<=64 字符）
  --api-base URL        内部 API 基址，默认 http://127.0.0.1:3000
  --env-file FILE       读取 INTERNAL_TOKEN 的 env 文件，默认 <repo>/.env
  --json                只输出 API 原始 JSON（便于管道/自动化；含一次性明文凭据）
  -h, --help            显示本帮助

环境变量：
  INTERNAL_TOKEN        运维内部令牌（契约 §8）；已 export 时优先于 .env
  API_BASE              覆盖内部 API 基址

安全说明（重要）：
  - mqtt_password / bind_code 明文只返回一次，服务端只存 hash；丢失只能走 I2/I3 轮换；
  - 输出不要粘贴到聊天/工单/日志/截图；写入设备后清理终端（clear && history -c）。
USAGE
}

log()  { printf '[provision] %s\n' "$*"; }
warn() { printf '[provision] WARN: %s\n' "$*" >&2; }
die()  { local msg="$1" code="${2:-1}"; printf '[provision] ERROR: %s\n' "$msg" >&2; exit "$code"; }

# ------------------------------- 参数解析 ------------------------------------
while [ "$#" -gt 0 ]; do
  case "$1" in
    --device-id)
      [ "$#" -ge 2 ] || die "--device-id 需要值" 2
      DEVICE_ID="$2"; shift 2 ;;
    --model)
      [ "$#" -ge 2 ] || die "--model 需要值" 2
      MODEL="$2"; shift 2 ;;
    --display-name)
      [ "$#" -ge 2 ] || die "--display-name 需要值" 2
      DISPLAY_NAME="$2"; shift 2 ;;
    --api-base)
      [ "$#" -ge 2 ] || die "--api-base 需要值" 2
      API_BASE="$2"; shift 2 ;;
    --env-file)
      [ "$#" -ge 2 ] || die "--env-file 需要值" 2
      ENV_FILE="$2"; shift 2 ;;
    --json)
      JSON_OUTPUT=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      die "未知参数：$1（--help 查看用法）" 2 ;;
  esac
done

# ------------------------------- 校验 ----------------------------------------
[ -n "$DEVICE_ID" ] || { usage >&2; die "必须提供 --device-id" 2; }
[[ "$DEVICE_ID" =~ ^[A-Za-z0-9_-]{3,64}$ ]] \
  || die "device_id 不合法：${DEVICE_ID}（契约 §0 要求 ^[A-Za-z0-9_-]{3,64}$）" 2
if [ ${#MODEL} -gt 32 ]; then warn "model 超过 32 字符，建议缩短"; fi
if [ ${#DISPLAY_NAME} -gt 64 ]; then die "display_name 超过 64 字符（契约 §7 约束）" 2; fi
case "$MODEL$DISPLAY_NAME" in
  *[[:cntrl:]]*) die "model/display_name 不得包含控制字符" 2 ;;
esac
command -v curl >/dev/null 2>&1 || die "需要 curl" 3

# INTERNAL_TOKEN：环境变量优先，其次 .env（键值文件，支持 KEY=value / KEY="value" / export KEY=value）
if [ -z "${INTERNAL_TOKEN:-}" ]; then
  [ -r "$ENV_FILE" ] || die "未找到 $ENV_FILE，且环境变量 INTERNAL_TOKEN 未设置。
  先执行：cp .env.example .env && chmod 600 .env，并填入 INTERNAL_TOKEN（生成：openssl rand -hex 32）" 3
  INTERNAL_TOKEN="$(sed -n -E 's/^[[:space:]]*(export[[:space:]]+)?INTERNAL_TOKEN[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | head -n1 | tr -d '\r')"
  if [ -n "$INTERNAL_TOKEN" ]; then
    case "$INTERNAL_TOKEN" in
      \"*\") INTERNAL_TOKEN="${INTERNAL_TOKEN:1:${#INTERNAL_TOKEN}-2}" ;;
      \'*\') INTERNAL_TOKEN="${INTERNAL_TOKEN:1:${#INTERNAL_TOKEN}-2}" ;;
    esac
  fi
  [ -n "$INTERNAL_TOKEN" ] || die ".env 中未找到 INTERNAL_TOKEN（检查 $ENV_FILE）" 3
fi
[ ${#INTERNAL_TOKEN} -ge 16 ] || warn "INTERNAL_TOKEN 长度偏短（契约 §8 建议 32 字节 hex = 64 字符）"
case "$API_BASE" in
  http://127.0.0.1:*|http://localhost:*|https://*) : ;;
  *) warn "API_BASE 非 loopback：/internal/* 仅应经容器网络或 SSH 隧道访问，禁止公网暴露" ;;
esac

# ------------------------------- 构造请求 ------------------------------------
json_escape() { local s="$1"; s=${s//\\/\\\\}; s=${s//\"/\\\"}; printf '%s' "$s"; }

build_body() {
  if command -v jq >/dev/null 2>&1; then
    jq -cn --arg id "$DEVICE_ID" --arg model "$MODEL" --arg name "$DISPLAY_NAME" \
      '{device_id: $id}
       + (if $model != "" then {model: $model} else {} end)
       + (if $name != "" then {display_name: $name} else {} end)'
  else
    local b="{\"device_id\":\"$(json_escape "$DEVICE_ID")\""
    [ -n "$MODEL" ] && b="$b,\"model\":\"$(json_escape "$MODEL")\""
    [ -n "$DISPLAY_NAME" ] && b="$b,\"display_name\":\"$(json_escape "$DISPLAY_NAME")\""
    printf '%s}' "$b"
  fi
}

# JSON 字段解析：jq 优先，node 兜底（两者都没有则明确提示安装 jq）
json_field() { # <file> <key>
  local file="$1" key="$2"
  if command -v jq >/dev/null 2>&1; then
    jq -r --arg k "$key" 'if has($k) then .[$k] else empty end' "$file" 2>/dev/null
  else
    node -e '
      const fs = require("fs");
      const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const v = d[process.argv[2]];
      if (v === undefined || v === null) process.exit(3);
      process.stdout.write(String(v));
    ' "$file" "$key" 2>/dev/null
  fi
}

if ! command -v jq >/dev/null 2>&1; then
  command -v node >/dev/null 2>&1 \
    || die "需要 jq 或 node 解析 JSON 响应。建议安装 jq：apt-get install -y jq" 3
  warn "未安装 jq，使用 node 兜底解析（推荐安装 jq）"
fi

BODY="$(build_body)"
RESP="$(mktemp "${TMPDIR:-/tmp}/kids-provision.XXXXXX")"
ERRF="$(mktemp "${TMPDIR:-/tmp}/kids-provision-err.XXXXXX")"
cleanup_tmp() { rm -f "$RESP" "$ERRF"; }
trap cleanup_tmp EXIT

log "POST ${API_BASE}/internal/devices（device_id=${DEVICE_ID}）"
set +e
HTTP_CODE="$(curl -sS --connect-timeout 5 -m 15 -o "$RESP" -w '%{http_code}' \
  -X POST "${API_BASE}/internal/devices" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -H "x-internal-token: ${INTERNAL_TOKEN}" \
  --data "$BODY" 2>"$ERRF")"
CURL_RC=$?
set -e

if [ "$CURL_RC" -ne 0 ] || [ "${HTTP_CODE:-000}" = "000" ]; then
  echo "[provision] ERROR: 请求失败（curl rc=$CURL_RC）：$(sed -n '1,3p' "$ERRF" 2>/dev/null | tr '\n' ' ')" >&2
  echo "  排查：bind-api 是否已启动并在 127.0.0.1:3000 监听；docker compose ps；docs/03 §排障" >&2
  exit 4
fi

case "$HTTP_CODE" in
  201) : ;;
  400)
    echo "[provision] ERROR: 参数被拒绝（HTTP 400）：$(cat "$RESP")" >&2
    echo "  常见原因：device_id 不合法，或与既有家长 user_id 冲突（契约 §6.3）" >&2
    exit 5 ;;
  401|403)
    echo "[provision] ERROR: 内部令牌被拒绝（HTTP $HTTP_CODE）" >&2
    echo "  检查 .env 中 INTERNAL_TOKEN 与 bind-api 容器环境变量是否一致（改后需 docker compose up -d bind-api）" >&2
    exit 5 ;;
  409)
    echo "[provision] ERROR: device_id 已存在（HTTP 409）：$(cat "$RESP")" >&2
    echo "  换一个 device_id；轮换凭据请用 I2 rotate-secret（docs/03）" >&2
    exit 5 ;;
  *)
    echo "[provision] ERROR: API 返回 HTTP $HTTP_CODE：$(cat "$RESP")" >&2
    exit 5 ;;
esac

# ------------------------------- 解析响应 ------------------------------------
MQTT_USERNAME="$(json_field "$RESP" mqtt_username || true)"
MQTT_PASSWORD="$(json_field "$RESP" mqtt_password || true)"
BIND_CODE="$(json_field "$RESP" bind_code || true)"
BIND_CODE_VERSION="$(json_field "$RESP" bind_code_version || true)"
RET_DEVICE_ID="$(json_field "$RESP" device_id || true)"

if [ -z "$MQTT_USERNAME" ] || [ -z "$MQTT_PASSWORD" ] || [ -z "$BIND_CODE" ]; then
  echo "[provision] ERROR: 响应缺少契约字段（mqtt_username/mqtt_password/bind_code）：$(cat "$RESP")" >&2
  exit 6
fi

# 与契约格式对齐的校验（只告警，不阻断；以服务端返回为准，便于暴露实现偏差）
[ "$RET_DEVICE_ID" = "$DEVICE_ID" ] || warn "响应 device_id（${RET_DEVICE_ID}）与请求不一致"
[ "$MQTT_USERNAME" = "dev:${DEVICE_ID}" ] || warn "mqtt_username 与契约不一致（期望 dev:${DEVICE_ID}）：${MQTT_USERNAME}"
[[ "$MQTT_PASSWORD" =~ ^[a-f0-9]{64}$ ]] || warn "mqtt_password 不是 64 位 hex（契约 §6.3）"
[[ "$BIND_CODE" =~ ^[0-9]{6}$ ]] || warn "bind_code 不是 6 位十进制（契约 §4）"

if [ "$JSON_OUTPUT" -eq 1 ]; then
  # 自动化模式：stdout 只给原始 JSON，提示走 stderr
  cat "$RESP"
  cat >&2 <<'EOF'
[provision] WARN: --json 输出含一次性明文凭据（mqtt_password/bind_code），请勿落盘到仓库/日志；
            写入设备后删除该文件：shred -u <file>（或 rm -P）。
EOF
  exit 0
fi

# ------------------------------- 展示（一次性） ------------------------------
cat <<EOF

============================================================
设备创建成功（一次性凭据，仅本次显示）
============================================================
  device_id        : ${DEVICE_ID}
  model            : ${MODEL:-<未设置>}
  display_name     : ${DISPLAY_NAME:-<未设置>}
  MQTT username    : ${MQTT_USERNAME}
  MQTT password    : ${MQTT_PASSWORD}
  bind_code        : ${BIND_CODE}
  bind_code_version: ${BIND_CODE_VERSION:-<未知>}
============================================================
安全提示（务必执行）：
  1) 立即写入设备：OpenWrt 插件凭据文件 /etc/config/kids-remote（chmod 600 root:root），
     不要写入仓库/git/工单/聊天/截图/CI 日志。
  2) bind_code 贴标到机身；转售/补货用 I3 rotate-bind-code 轮换，不要口头传播。
  3) 写入完成后清理终端记录： export HISTFILE=/dev/null; clear
     或退出登录后： history -c
  4) 服务端只存 hash，明文丢失只能走 I2 rotate-secret / I3 rotate-bind-code 轮换。
  5) 本机联调可从设备侧验证：sh scripts/e2e-mqtt-test.sh --check 后按 docs/06 §5 执行。
EOF

log "完成。设备已进入 devices 表（status=active，未绑定），下一步：APP 用 bind_code 绑定（契约 §6.2 P5）"
