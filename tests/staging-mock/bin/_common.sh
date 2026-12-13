#!/usr/bin/env bash
# tests/staging-mock/bin/_common.sh
# shim 共享工具：场景读取 + 调用记录。仅供 tests/staging-mock/bin/* 使用。
# 场景变量由 run.sh 写入 $MOCK_STATE_DIR/scenario.env（key=value）。
set -u

mock_die() { printf '[staging-mock] %s\n' "$*" >&2; exit 2; }

mock_state() {
  [[ -n "${MOCK_STATE_DIR:-}" && -d "${MOCK_STATE_DIR}" ]] \
    || mock_die "MOCK_STATE_DIR 未设置；请通过 tests/staging-mock/run.sh 运行（勿直接调用 shim）"
  printf '%s' "$MOCK_STATE_DIR"
}

mock_scenario() { # key [default]
  local k="$1" d="${2:-}" f v
  f="$(mock_state)/scenario.env"
  if [[ -r "$f" ]]; then
    v="$(grep -E "^${k}=" "$f" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
    if [[ -n "$v" ]]; then printf '%s' "$v"; return 0; fi
  fi
  printf '%s' "$d"
}

mock_record() { printf '%s\n' "$*" >> "$(mock_state)/calls.log"; }

mock_http_date() { date -u '+%a, %d %b %Y %H:%M:%S GMT'; }

mock_unescape_cfg() { # curl --config 值反转义（\\ -> \，\" -> "，\n -> 换行）
  local v="$1"
  v="${v//\\\\/\\}"
  v="${v//\\\"/\"}"
  v="${v//\\n/$'\n'}"
  v="${v//\\t/$'\t'}"
  printf '%s' "$v"
}

mock_cfg_value() { # 解析 curl --config 的 "value"：去外层引号后反转义
  local v="$1"
  v="${v#\"}"; v="${v%\"}"
  mock_unescape_cfg "$v"
}
