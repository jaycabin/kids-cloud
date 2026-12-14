#!/bin/sh
# =============================================================================
# kids-remote · ota.sh — v1.8 OTA 客户端（T49b）
# 唯一入口 manifest-pull：cmd ota.update 只传 manifest_id/version；URL 只来自签名 manifest。
# 流程：设备 JWT → GET /api/device/ota/manifest → Ed25519 验签 + sha256/机型/防降级/
#       空间/维护窗口 → 下载 → sha256 → sync → sysupgrade（保配置）→ 事件/健康检查。
# 失败：拒绝安装（fail-closed），不 brick；旧版本可救援，事件 ota.result 失败原因分类。
# =============================================================================
KIDS_OTA_LOADED=1
[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}
[ -r "$KIDS_LIB_DIR/event.sh" ] && . "$KIDS_LIB_DIR/event.sh"

OTA_DIR="$KIDS_STATE_DIR/ota"
OTA_MANIFEST="$OTA_DIR/manifest.json"
OTA_IMAGE="$OTA_DIR/image.bin"
OTA_TOKEN="$OTA_DIR/device.jwt"
OTA_TOKEN_EXP="$OTA_DIR/device.jwt.exp"
OTA_LAST="$OTA_DIR/last_check"
OTA_PENDING="$OTA_DIR/pending"
OTA_PUBKEY=${OTA_PUBKEY_FILE:-/etc/kids-remote/ota.pub}
OTA_BASE=${EXAM_API_BASE:-}
OTA_TMP="$KIDS_RUN_DIR/ota"

ota_ensure() {
	mkdir -p "$OTA_DIR" "$OTA_TMP" 2>/dev/null || return 1
	chmod 700 "$OTA_DIR" "$OTA_TMP" 2>/dev/null || true
	return 0
}

ota_http() { # method url token bodyfile outfile
	_m=$1; _url=$2; _tok=$3; _bf=$4; _of=$5
	[ -n "$_url" ] || return 2
	if command -v uclient-fetch >/dev/null 2>&1; then
		if [ "$_m" = POST ]; then
			uclient-fetch -q -T 30 -O "$_of" --header "Authorization: Bearer $_tok" --header "Content-Type: application/json" --post-file "$_bf" "$_url" >/dev/null 2>&1
		else
			uclient-fetch -q -T 30 -O "$_of" --header "Authorization: Bearer $_tok" "$_url" >/dev/null 2>&1
		fi
		return $?
	fi
	command -v curl >/dev/null 2>&1 || return 127
	if [ "$_m" = POST ]; then
		curl -fsS --max-time 30 -o "$_of" -H "Authorization: Bearer $_tok" -H "Content-Type: application/json" --data-binary @"$_bf" "$_url" >/dev/null 2>&1
	else
		curl -fsS --max-time 30 -o "$_of" -H "Authorization: Bearer $_tok" "$_url" >/dev/null 2>&1
	fi
	return $?
}

ota_token() {
	[ -n "$OTA_BASE" ] || return 1
	[ -n "${MQTT_SECRET:-}" ] || return 1
	_now=$(now_epoch)
	if [ -s "$OTA_TOKEN" ] && [ -s "$OTA_TOKEN_EXP" ]; then
		_e=$(head -n1 "$OTA_TOKEN_EXP" 2>/dev/null | tr -d ' \n')
		is_uint "$_e" && [ "$_e" -gt $((_now + 30)) ] && {
			_c=$(tr -d ' \r\n' <"$OTA_TOKEN" 2>/dev/null)
			case "$_c" in ''|*[!A-Za-z0-9._-]*) : ;; *) printf '%s' "$_c"; return 0 ;; esac
		}
	fi
	ota_ensure || return 1
	_b="$OTA_TMP/token.body.$$"; _o="$OTA_TMP/token.out.$$"
	printf '{"device_id":"%s","secret":"%s","aud":"ota"}' "$(json_escape "$DEVICE_ID")" "$(json_escape "$MQTT_SECRET")" >"$_b" 2>/dev/null || return 1
	chmod 600 "$_b" 2>/dev/null || true
	ota_http POST "${OTA_BASE%/}/api/device/token" '' "$_b" "$_o" || { rm -f "$_b" "$_o"; return 1; }
	rm -f "$_b" 2>/dev/null
	_t=$(jsonfilter -i "$_o" -e '@.token' 2>/dev/null | head -n1)
	_x=$(jsonfilter -i "$_o" -e '@.expires_in' 2>/dev/null | head -n1)
	rm -f "$_o" 2>/dev/null
	case "$_t" in ''|*[!A-Za-z0-9._-]*) return 1 ;; esac
	is_uint "$_x" || _x=900
	printf '%s\n' "$_t" >"$OTA_TOKEN" 2>/dev/null; chmod 600 "$OTA_TOKEN" 2>/dev/null || true
	printf '%s\n' "$((_now + _x))" >"$OTA_TOKEN_EXP" 2>/dev/null; chmod 600 "$OTA_TOKEN_EXP" 2>/dev/null || true
	printf '%s' "$_t"
}

ota_hex2bin() { awk -v h="$1" 'function hx(c){return index("0123456789abcdef",c)-1}
	BEGIN{n=length(h);for(i=1;i<=n;i+=2)printf "%c",hx(substr(h,i,1))*16+hx(substr(h,i+1,1))}' >"$2" 2>/dev/null; }

ota_ver_norm() { printf '%s' "$1" | awk -F. '{printf "%d%03d%03d", $1+0, $2+0, $3+0}'; }
ota_version_gt() { # a b -> 0 if a>b
	_a=$(ota_ver_norm "$1"); _b=$(ota_ver_norm "$2")
	[ "$_a" -gt "$_b" ] 2>/dev/null
}

ota_window_minutes() { # HH:MM -> minutes; 非法/空 -> 0（避免 dash 把 08 当八进制）
	_v=${1:-00:00}; _h=${_v%%:*}; _m=${_v#*:}
	case "${_h}${_m}" in *[!0-9]*) printf '0\n'; return 0 ;; esac
	# 去掉前导 0，避免 dash 把 08 当八进制/非法数
	_h=$(printf '%s' "${_h:-0}" | sed 's/^0*//'); [ -n "$_h" ] || _h=0
	_m=$(printf '%s' "${_m:-0}" | sed 's/^0*//'); [ -n "$_m" ] || _m=0
	printf '%s\n' "$((_h * 60 + _m))"
}

ota_in_window() {
	[ "${KIDS_OTA_FORCE_WINDOW:-0}" = 1 ] && return 0
	_now=$(date +%H:%M 2>/dev/null || printf '00:00')
	case "$_now" in [0-9][0-9]:[0-9][0-9]) : ;; *) return 0 ;; esac
	_s=${OTA_WINDOW_START:-03:00}; _e=${OTA_WINDOW_END:-05:00}
	_a=$(ota_window_minutes "$_now")
	_ss=$(ota_window_minutes "$_s")
	_ee=$(ota_window_minutes "$_e")
	if [ "$_ss" -le "$_ee" ]; then [ "$_a" -ge "$_ss" ] && [ "$_a" -le "$_ee" ]; else [ "$_a" -ge "$_ss" ] || [ "$_a" -le "$_ee" ]; fi
}

ota_manifest_field() { jsonfilter -i "$1" -e "$2" 2>/dev/null | head -n1; }

ota_manifest_verify() { # manifest file -> 0; sets OTA_M_* vars
	_m=$1
	[ -s "$_m" ] || return 1
	_v=$(ota_manifest_field "$_m" '@.version')
	_sha=$(ota_manifest_field "$_m" '@.sha256')
	_url=$(ota_manifest_field "$_m" '@.url')
	_model=$(ota_manifest_field "$_m" '@.model')
	_min=$(ota_manifest_field "$_m" '@.min_version')
	_sig=$(ota_manifest_field "$_m" '@.signature')
	[ -n "$_v" ] && [ -n "$_sha" ] && [ -n "$_url" ] && [ -n "$_model" ] && [ -n "$_sig" ] || return 1
	case "$_v" in *[!0-9A-Za-z._-]*) return 1 ;; esac
	case "$_sha" in *[!0-9a-f]*|'') return 1 ;; esac
	[ "${#_sha}" = 64 ] || return 1
	case "$_url" in https://*) : ;; *) return 1 ;; esac
	case "$_sig" in ''|*[!0-9a-fA-F]*) return 1 ;; esac
	# 机型：all 或 DEVICE_MODEL 精确匹配
	[ "$_model" = all ] || [ "$_model" = "${DEVICE_MODEL:-unknown}" ] || return 5
	# 防降级：目标必须 > 当前版本；manifest min_version 不得高于当前
	ota_version_gt "$_v" "$KIDS_VERSION" || return 3
	if [ -n "$_min" ]; then
		ota_version_gt "$_min" "$KIDS_VERSION" && return 3
	fi
	# Ed25519 验签（canonical: version\nsha256\nurl\nmodel\nmin_version\n）
	[ -r "$OTA_PUBKEY" ] || return 6
	command -v openssl >/dev/null 2>&1 || return 6
	ota_ensure || return 1
	_c="$OTA_TMP/canon.$$"; _s="$OTA_TMP/sig.$$"
	printf '%s\n%s\n%s\n%s\n%s\n' "$_v" "$_sha" "$_url" "$_model" "${_min:-0}" >"$_c" 2>/dev/null || return 1
	ota_hex2bin "$_sig" "$_s" || { rm -f "$_c" "$_s"; return 7; }
	if ! openssl pkeyutl -verify -pubin -inkey "$OTA_PUBKEY" -rawin -in "$_c" -sigfile "$_s" >/dev/null 2>&1; then
		rm -f "$_c" "$_s" 2>/dev/null
		return 4
	fi
	rm -f "$_c" "$_s" 2>/dev/null
	OTA_M_VERSION=$_v; OTA_M_SHA=$_sha; OTA_M_URL=$_url; OTA_M_MODEL=$_model; OTA_M_MIN=$_min
	return 0
}

ota_fetch_manifest() { # -> manifest file; sets OTA_FETCH_RC
	ota_ensure || return 1
	_t=$(ota_token 2>/dev/null) || { OTA_FETCH_RC=token; return 1; }
	_o="$OTA_TMP/manifest.$$"
	if ! ota_http GET "${OTA_BASE%/}/api/device/ota/manifest" "$_t" '' "$_o"; then
		rm -f "$_o" 2>/dev/null; OTA_FETCH_RC=network; return 1
	fi
	chmod 600 "$_o" 2>/dev/null || true
	mv -f "$_o" "$OTA_MANIFEST" 2>/dev/null || { rm -f "$_o"; OTA_FETCH_RC=io; return 1; }
	chmod 600 "$OTA_MANIFEST" 2>/dev/null || true
	return 0
}

ota_check() { # [force]
	# config_load 可能在 source 之后执行；每次调用时重新取 API base。
	OTA_BASE=${EXAM_API_BASE:-$OTA_BASE}
	# N24：关闭 OTA / 无 API base 时不再静默 return 0；调用方明确看到失败。
	[ "${OTA_ENABLED:-0}" = 1 ] || return 1
	[ -n "${OTA_BASE:-}" ] || return 1
	ota_ensure || return 1
	_now=$(now_epoch)
	if [ "${1:-}" != force ] && [ -s "$OTA_LAST" ]; then
		_l=$(head -n1 "$OTA_LAST" 2>/dev/null | tr -d ' \n')
		is_uint "$_l" && [ $((_now - _l)) -lt "${OTA_CHECK_INTERVAL:-86400}" ] && return 0
	fi
	ota_fetch_manifest || { ota_emit ota.result '{"ok":false,"reason":"'${OTA_FETCH_RC:-network}'"}' >/dev/null 2>&1; return 1; }
	ota_manifest_verify "$OTA_MANIFEST"
	_rc=$?
	if [ "$_rc" -ne 0 ]; then
		ota_emit ota.result "{\"ok\":false,\"reason\":\"verify_rc_$_rc\"}" >/dev/null 2>&1
		return 1
	fi
	# F16：manifest 拉取+验签成功后才写 last_check；失败后下一轮可重试，不再等 24h。
	printf '%s\n' "$_now" >"$OTA_LAST" 2>/dev/null || true
	chmod 600 "$OTA_LAST" 2>/dev/null || true
	ota_emit ota.available "{\"version\":\"$(json_escape "$OTA_M_VERSION")\",\"model\":\"$(json_escape "$OTA_M_MODEL")\"}" >/dev/null 2>&1 || true
	[ "${OTA_AUTO_INSTALL:-0}" = 1 ] && [ "${OTA_ENABLED:-0}" = 1 ] && ota_in_window && ota_install "" "$OTA_M_VERSION" >/dev/null 2>&1 || true
	return 0
}

ota_emit() { # type data
	[ -r "$KIDS_LIB_DIR/event.sh" ] || return 0
	event_emit "$1" "${2:-low}" "${3:-}" "$1" >/dev/null 2>&1 || true
}

ota_install() { # [manifest_id version]
	OTA_BASE=${EXAM_API_BASE:-$OTA_BASE}
	[ "${OTA_ENABLED:-0}" = 1 ] || return 1
	ota_ensure || return 1
	[ -s "$OTA_MANIFEST" ] || { ota_check force >/dev/null 2>&1 || true; }
	[ -s "$OTA_MANIFEST" ] || { ota_emit ota.result '{"ok":false,"reason":"manifest_missing"}'; return 1; }
	ota_manifest_verify "$OTA_MANIFEST"
	_rc=$?
	[ "$_rc" -eq 0 ] || { ota_emit ota.result "{\"ok\":false,\"reason\":\"verify_rc_$_rc\"}"; return 1; }
	# F17：manifest_id 是商家固件记录 id，不在签名 manifest 中，不能用它和 version 比较。
	# 真正的版本校验只看第 2 参数（version）；第 1 参数仅作任务关联，必须为数字/短标识但不参与验签。
	case "${1:-}" in *[!A-Za-z0-9._-]*) ota_emit ota.result '{"ok":false,"reason":"manifest_id_invalid"}'; return 1 ;; esac
	[ -n "${2:-}" ] && [ "$2" != "$OTA_M_VERSION" ] && { ota_emit ota.result '{"ok":false,"reason":"version_mismatch"}'; return 1; }
	ota_in_window || { ota_emit ota.result '{"ok":false,"reason":"outside_window"}'; return 2; }
	# 空间：>= 镜像 2 倍（manifest size 可选；默认要求 16MB）
	_need=${OTA_MIN_FREE_KB:-32768}
	_free=$(df -k "$OTA_DIR" 2>/dev/null | awk 'NR==2 {print $4}')
	case "$_free" in ''|*[!0-9]*) _free=0 ;; esac
	[ "$_free" -ge "$_need" ] || { ota_emit ota.result '{"ok":false,"reason":"no_space"}'; return 1; }
	ota_emit ota.progress '{"phase":"download","pct":0}' >/dev/null 2>&1 || true
	if ! ota_http GET "$OTA_M_URL" '' '' "$OTA_IMAGE"; then
		rm -f "$OTA_IMAGE" 2>/dev/null
		ota_emit ota.result '{"ok":false,"reason":"download_failed"}' >/dev/null 2>&1
		return 1
	fi
	_sha=$(sha256sum "$OTA_IMAGE" 2>/dev/null | cut -c1-64)
	if [ "$_sha" != "$OTA_M_SHA" ]; then
		rm -f "$OTA_IMAGE" 2>/dev/null
		ota_emit ota.result '{"ok":false,"reason":"sha256_mismatch"}' >/dev/null 2>&1
		return 1
	fi
	sync 2>/dev/null || true
	ota_emit ota.progress '{"phase":"install","pct":50}' >/dev/null 2>&1 || true
	ota_emit ota.result "{\"ok\":true,\"phase\":\"install\",\"version\":\"$(json_escape "$OTA_M_VERSION")\"}" >/dev/null 2>&1 || true
	printf 'version=%s\nfrom=%s\nts=%s\n' "$OTA_M_VERSION" "$KIDS_VERSION" "$(now_epoch)" >"$OTA_PENDING" 2>/dev/null || true
	chmod 600 "$OTA_PENDING" 2>/dev/null || true
	# sysupgrade 保留 /etc/config（不加 -n）；/etc/kids-remote 已登记 sysupgrade.conf
	sysupgrade -q "$OTA_IMAGE" >/dev/null 2>&1 || {
		rm -f "$OTA_PENDING" 2>/dev/null
		ota_emit ota.result '{"ok":false,"reason":"sysupgrade_failed"}' >/dev/null 2>&1
		return 1
	}
	return 0
}

ota_health_check() {
	[ -s "$OTA_PENDING" ] || return 0
	_v=$(sed -n 's/^version=//p' "$OTA_PENDING" 2>/dev/null | head -n1)
	if [ "$_v" = "$KIDS_VERSION" ]; then
		rm -f "$OTA_PENDING" 2>/dev/null
		ota_emit ota.result "{\"ok\":true,\"phase\":\"booted\",\"version\":\"$(json_escape "$_v")\"}" >/dev/null 2>&1 || true
	else
		ota_emit ota.result "{\"ok\":false,\"reason\":\"rollback_required\",\"target\":\"$(json_escape "$_v")\",\"current\":\"$(json_escape "$KIDS_VERSION")\"}" >/dev/null 2>&1 || true
	fi
	return 0
}

ota_tick() {
	ota_health_check >/dev/null 2>&1 || true
	ota_check >/dev/null 2>&1 || true
}
