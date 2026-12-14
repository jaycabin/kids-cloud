#!/bin/sh
# 本地 API 验收（docs/22 A 部分）
# 用法：BASE=http://10.10.10.1:8081 PAIR_KEY=<pair_key> sh local-api-v1.sh
# 依赖：curl、sed、date。可在构建机/PC 对运行中的路由器执行。
set -u
BASE=${BASE:-http://10.10.10.1:8081}
PAIR_KEY=${PAIR_KEY:-}
TS=${TS:-$(date +%s)}
TS=${TS:-$(date +%s)}
[ -n "$PAIR_KEY" ] || { echo "PAIR_KEY required"; exit 2; }

PASS=0
FAIL=0
check() {
	if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); printf 'PASS %s\n' "$1"
	else FAIL=$((FAIL + 1)); printf 'FAIL %s (want %s got %s)\n' "$1" "$2" "$3"; fi
}
code_of() { sed -n 's/.*"code":\([0-9-]*\).*/\1/p' | head -n1; }
token_of() { sed -n 's/.*"token":"\([0-9a-f]*\)".*/\1/p' | head -n1; }
post() { # id action params
	curl -s -X POST -H "$AUTH" -H 'Content-Type: application/json' \
		-d "{\"v\":1,\"id\":\"$1\",\"ts\":$TS,\"ttl\":30,\"action\":\"$2\",\"params\":$3}" \
		"$BASE/cgi-bin/api?op=cmd"
}

st=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/cgi-bin/api?op=status")
check "status without token 401" 401 "$st"

body=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"key":"deadbeef"}' "$BASE/cgi-bin/api?op=pair")
check "pair wrong key 403 pair_denied" pair_denied "$(printf '%s' "$body" | sed -n 's/.*"code":"\([a-z_]*\)".*/\1/p')"

resp=$(curl -s -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' -d "{\"key\":\"$PAIR_KEY\"}" "$BASE/cgi-bin/api?op=pair")
body=$(printf '%s' "$resp" | sed '$d')
st=$(printf '%s' "$resp" | tail -n1)
TOKEN=$(printf '%s' "$body" | token_of)
check "pair ok status" 200 "$st"
check "pair token 32hex" 32 "${#TOKEN}"
[ -n "$TOKEN" ] || { echo "no token, abort"; exit 1; }
AUTH="Authorization: Bearer $TOKEN"

body=$(curl -s -H "$AUTH" "$BASE/cgi-bin/api?op=status")
for f in '"model"' '"capabilities"' '"lan_ip"' '"portal_enabled"' '"local_api_enabled"' '"server_time"' '"state"' '"grade_default"' '"fw"'; do
	printf '%s' "$body" | grep -q "$f" && r=ok || r=missing
	check "status field $f" ok "$r"
done

body=$(post 0123456789ab0001 does.notexist '{}')
check "unknown action 1002" 1002 "$(printf '%s' "$body" | code_of)"

i=0
for spec in \
	"app.block:{\"apps\":[\"com.example.app\"],\"minutes\":5}" \
	"app.allow:{\"apps\":[\"com.example.app\"]}" \
	"category.block:{\"categories\":[\"game\"],\"minutes\":5}" \
	"category.allow:{\"categories\":[\"game\"]}" \
	"net.domain.block:{\"domain\":\"example.com\",\"minutes\":5}" \
	"net.domain.allow:{\"domain\":\"example.com\"}" \
	"exam.begin:{\"paper_id\":\"p1\",\"duration_sec\":600,\"paper_token\":\"tok1\"}" \
	"ota.update:{\"manifest_id\":\"m-1\",\"version\":\"1.3.0\"}"; do
	i=$((i + 1))
	act=${spec%%:*}
	par=${spec#*:}
	body=$(post "$(printf '%016x' $((0xBB00 + i)))" "$act" "$par")
	c=$(printf '%s' "$body" | code_of)
	[ "$c" != 1002 ] && r=ok || r=unsupported
	check "dispatch $act (code=$c)" ok "$r"
done

body1=$(post 0123456789ab0002 quiz.unlock '{"minutes":1}')
body2=$(post 0123456789ab0002 quiz.unlock '{"minutes":1}')
check "idempotent same code" "$(printf '%s' "$body1" | code_of)" "$(printf '%s' "$body2" | code_of)"

st=200
i=0
while [ "$i" -lt 70 ]; do
	st=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "$AUTH" -H 'Content-Type: application/json' \
		-d "{\"v\":1,\"id\":\"$(printf '%016x' $((0xDD00 + i)))\",\"ts\":$TS,\"ttl\":30,\"action\":\"quiz.unlock\",\"params\":{\"minutes\":1}}" \
		"$BASE/cgi-bin/api?op=cmd")
	[ "$st" = 429 ] && break
	i=$((i + 1))
done
check "cmd rate limited 429" 429 "$st"

printf '\nRESULT pass=%s fail=%s\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ]
