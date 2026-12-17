#!/bin/sh
# =============================================================================
# kids-remote · validate.sh — 指令 payload 校验（契约 §3.2/§3.6，docs/06 §3.6）
#
# 硬约束：
#   * 禁止 eval / sh -c 拼接；解析结果只放在 V_* 变量里，动作分发用固定 case。
#   * v=1；id 8–64 位 hex 或 uuid；action ^[a-z][a-z0-9._-]*$ <=32 且本地白名单；
#     params 为 object <=2048 且每个动作 schema 严格（未知 key 拒绝）；
#     ts 与本地时钟偏差 >120s 丢弃；ttl 默认 30（1..300）且 ts+ttl 已过丢弃；
#     payload <=4096；id 去重（最近 1000 条 / 300s，文件持久化）。
#   * 返回码：0 可执行（V_CODE=0）；否则非 0，V_CODE 为要回的 result code
#     （1001 invalid_payload / 1002 unsupported_action / 1003 expired /
#       1006 permission_denied）。1004 busy 由 agent 在执行互斥处决定。
#
# 校验通过后注意：V_MINUTES/V_CIDR 是「已校验的标量」，agent 以位置参数传给
# actions.d 脚本（argv，不经 shell 再解析）；动作脚本内部还会二次校验。
# =============================================================================

[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}

V_CODE=0
V_MSG='ok'
V_ID=''
V_ACTION=''
V_MINUTES=''
V_CIDR=''
V_GRADE=''
V_MAC=''
V_APPS=''
V_CATEGORIES=''
V_DOMAIN=''
V_MANIFEST_ID=''
V_PAPER_ID=''
V_DURATION=''
V_MODE=''
V_PAPER_TOKEN=''
V_TTL=30
V_TS=0
V_DUP=0
V_DUP_CODE=0
DEDUPE_CODE=0

# ---------------------------------------------------------------------------
# 基础 JSON 取数（jsonfilter；OpenWrt 依赖包）
# 注意：只用 -s/-e，输出经命令替换取得；不把结果拼进任何命令字符串。
# ---------------------------------------------------------------------------
jf_get() { # payload expression
	jsonfilter -s "$1" -e "$2" 2>/dev/null || true
}

json_valid() {
	jsonfilter -s "$1" -e '@' >/dev/null 2>&1
}

# 从 payload 中取某个 key 的对象原文（花括号平衡、尊重字符串转义）。
# 不依赖 jsonfilter 的对象输出行为（不同版本可能只输出标量）；返回值保持原始
# 字节（用于 2048 字节上限判断），且只做只读解析、不 eval。
json_object_raw() { # payload key
	printf '%s' "${1:-}" | awk -v want="${2:-}" '
		BEGIN { s = "" }
		{ s = s $0 "\n" }
		END {
			n = length(s)
			key = "\"" want "\""
			ws = " \t\r\n"
			pos = 1
			while (pos <= n) {
				rest = substr(s, pos)
				idx = index(rest, key)
				if (idx == 0) exit
				i = pos + idx - 1 + length(key)
				while (i <= n && index(ws, substr(s, i, 1)) > 0) i++
				if (i <= n && substr(s, i, 1) == ":") {
					i++
					while (i <= n && index(ws, substr(s, i, 1)) > 0) i++
					if (i <= n && substr(s, i, 1) == "{") {
						start = i
						depth = 0
						instr = 0
						esc = 0
						for (j = i; j <= n; j++) {
							c = substr(s, j, 1)
							if (instr) {
								if (esc) esc = 0
								else if (c == "\\") esc = 1
								else if (c == "\"") instr = 0
							} else {
								if (c == "\"") instr = 1
								else if (c == "{") depth++
								else if (c == "}") {
									depth--
									if (depth == 0) {
										print substr(s, start, j - start + 1)
										exit
									}
								}
							}
						}
					}
				}
				pos = pos + idx + length(key) - 1
			}
		}
	'
}

# 从「非法但 id 可提取」的 payload 里尽力取 id，用于回 1001（APP 配对）
id_lenient() {
	case "${1:-}" in
		*'"id"'*) : ;;
		*) return 0 ;;
	esac
	_rid=$(printf '%s' "$1" | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([0-9a-f-]\{8,64\}\)".*/\1/p' | head -n 1)
	if [ -n "$_rid" ] && valid_id "$_rid"; then
		printf '%s' "$_rid"
	fi
	return 0
}

# ---------------------------------------------------------------------------
# 动作白名单
# ---------------------------------------------------------------------------
action_known() {
	case " $KIDS_KNOWN_ACTIONS " in
		*" ${1:-} "*) return 0 ;;
	esac
	return 1
}

action_enabled() { # UCI cmd_whitelist 只能收窄，不能扩展已知动作集合
	_list=${CMD_WHITELIST:-$KIDS_KNOWN_ACTIONS}
	case " $_list " in
		*" ${1:-} "*) return 0 ;;
	esac
	return 1
}

# ---------------------------------------------------------------------------
# params schema
# ---------------------------------------------------------------------------
params_keys() { # params_json -> "k1 k2 "
	printf '%s' "${1:-}" | grep -o '"[A-Za-z_][A-Za-z0-9_]*"[[:space:]]*:' 2>/dev/null |
		sed -e 's/[[:space:]]*:$//' -e 's/^"//' -e 's/"$//' | sort -u | tr '\n' ' '
	return 0
}

params_schema_ok() { # allowed_keys params_json
	_allowed=$1
	_pj=${2:-}
	[ -n "$_pj" ] || return 0 # 缺省 params == {}
	case "$_pj" in
		\{*\}) : ;;
		*) return 1 ;;
	esac
	# 只允许标量字段：禁止嵌套对象/数组进入动作参数
	_inner=${_pj#\{}}
	_inner=${_inner%\}}
	case "$_inner" in
		*'{'* | *'['*) return 1 ;;
	esac
	for _k in $(params_keys "$_pj"); do
		case " $_allowed " in
			*" $_k "*) : ;;
			*) return 1 ;;
		esac
	done
	return 0
}

# 扩展 schema：允许指定字段为字符串数组（app/category 动作专用），其余仍禁止嵌套
params_schema_ok_arrays() { # allowed_keys array_keys params_json
	_allowed=$1
	_arrays=$2
	_pj=${3:-}
	[ -n "$_pj" ] || return 0
	case "$_pj" in \{*\}) : ;; *) return 1 ;; esac
	for _k in $(params_keys "$_pj"); do
		case " $_allowed " in *" $_k "*) : ;; *) return 1 ;; esac
	done
	# 去掉已知数组字段后，剩余部分不得再有对象/数组（防嵌套注入）
	_stripped=$(printf '%s' "$_pj" | sed -E 's/"(apps|categories)"[[:space:]]*:[[:space:]]*\[[^]]*\]//g')
	_stripped=${_stripped#\{}; _stripped=${_stripped%\}}
	case "$_stripped" in *'{'* | *'['*) return 1 ;; esac
	return 0
}

_invalid() { # code msg

	V_CODE=$1
	V_MSG=$2
	return 0
}

# ---------------------------------------------------------------------------
# 去重（文件持久化：$KIDS_RUN_DIR/recent_ids，行格式 "id<TAB>epoch<TAB>code"）
# 幂等语义：QoS1 重复投递 / APP 重试沿用同 id 时，不重放动作，直接回缓存 code。
# ---------------------------------------------------------------------------
dedupe_file() { printf '%s/recent_ids' "$KIDS_RUN_DIR"; }

dedupe_lookup() { # id -> rc0 命中，DEDUPE_CODE=缓存 code
	_df=$(dedupe_file)
	DEDUPE_CODE=0
	[ -s "$_df" ] || return 1
	_now=$(now_epoch)
	_code=$(awk -F'\t' -v want="$1" -v now="$_now" -v ttl="$KIDS_DEDUPE_TTL" \
		'$1 == want && (now - $2) <= ttl { print $3; exit }' "$_df" 2>/dev/null)
	[ -n "$_code" ] || return 1
	is_uint "$_code" || _code=1005
	DEDUPE_CODE=$_code
	return 0
}

dedupe_store() { # id code
	ensure_run_dir
	_df=$(dedupe_file)
	_now=$(now_epoch)
	printf '%s\t%s\t%s\n' "$1" "$_now" "${2:-1005}" >>"$_df" 2>/dev/null || return 1
	_tmp="$_df.tmp.$$"
	awk -F'\t' -v now="$_now" -v ttl="$KIDS_DEDUPE_TTL" 'NF >= 3 && (now - $2) <= ttl' "$_df" 2>/dev/null |
		tail -n "$KIDS_DEDUPE_MAX" >"$_tmp" 2>/dev/null && mv -f "$_tmp" "$_df"
	return 0
}

dedupe_clear() {
	rm -f "$(dedupe_file)" 2>/dev/null || true
	return 0
}

dedupe_count() {
	_df=$(dedupe_file)
	[ -f "$_df" ] || {
		printf '0'
		return 0
	}
	wc -l <"$_df" 2>/dev/null | tr -d ' '
}

# ---------------------------------------------------------------------------
# 主校验入口
# ---------------------------------------------------------------------------
validate_payload() { # payload
	V_CODE=0
	V_MSG='ok'
	V_ID=''
	V_ACTION=''
	V_MINUTES=''
	V_CIDR=''
	V_GRADE=''
	V_MAC=''
	V_APPS=''
	V_CATEGORIES=''
	V_DOMAIN=''
	V_MANIFEST_ID=''
	V_PAPER_ID=''
	V_DURATION=''
	V_PAPER_TOKEN=''
	V_TTL=$KIDS_DEFAULT_TTL
	V_TS=0
	V_DUP=0
	V_DUP_CODE=0

	_payload=${1:-}
	_size=$(printf '%s' "$_payload" | wc -c | tr -d ' ')
	is_uint "$_size" || _size=0
	[ "$_size" -gt 0 ] || {
		_invalid 1001 'empty payload'
		return 1
	}
	[ "$_size" -le "$KIDS_MAX_PAYLOAD" ] || {
		_invalid 1001 'payload exceeds 4096 bytes'
		return 1
	}
	json_valid "$_payload" || {
		_invalid 1001 'invalid json'
		return 1
	}

	# v
	_v=$(jf_get "$_payload" '@.v')
	[ "$_v" = "$KIDS_PROTO_VERSION" ] || {
		_invalid 1001 'unsupported protocol version'
		return 1
	}

	# id
	_id=$(jf_get "$_payload" '@.id')
	valid_id "$_id" || {
		_invalid 1001 'invalid id (8-64 hex or uuid)'
		return 1
	}
	V_ID=$_id

	# 去重（命中：不重放，回缓存 result code）
	if dedupe_lookup "$_id"; then
		V_DUP=1
		V_DUP_CODE=$DEDUPE_CODE
		V_CODE=$DEDUPE_CODE
		V_MSG='duplicate id, replay cached result'
		return 0
	fi

	# action：语法 -> 已知 -> 本地白名单
	_action=$(jf_get "$_payload" '@.action')
	valid_action_syntax "$_action" || {
		_invalid 1001 'invalid action syntax'
		return 1
	}
	action_known "$_action" || {
		_invalid 1002 'unsupported action'
		return 1
	}
	action_enabled "$_action" || {
		_invalid 1006 'action disabled by local policy'
		return 1
	}
	V_ACTION=$_action

	# params：本地 awk 取对象原文（不依赖 jsonfilter 的对象输出，字节上限更准）
	_params=$(json_object_raw "$_payload" params)
	if [ -z "$_params" ]; then
		case "$_payload" in
			*'"params"'*)
				_invalid 1001 'params must be a json object'
				return 1
				;;
		esac
		_params='{}'
	fi
	_psize=$(printf '%s' "$_params" | wc -c | tr -d ' ')
	is_uint "$_psize" || _psize=0
	[ "$_psize" -le "$KIDS_MAX_PARAMS" ] || {
		_invalid 1001 'params exceeds 2048 bytes'
		return 1
	}

	case "$_action" in
		quiz.unlock)
			params_schema_ok 'minutes' "$_params" || {
				_invalid 1001 'params schema violation'
				return 1
			}
			_min=$(jf_get "$_payload" '@.params.minutes')
			[ -n "$_min" ] || _min=${QUIZ_UNLOCK_MINUTES:-15}
			valid_uint_range "$_min" 1 "${MAX_UNLOCK_MINUTES:-240}" || {
				_invalid 1001 'minutes out of range'
				return 1
			}
			V_MINUTES=$_min
			;;
		quiz.extend)
			# F18：extend 必须显式 minutes，不再静默补默认（避免误延长 15 分钟）
			params_schema_ok 'minutes' "$_params" || {
				_invalid 1001 'params schema violation'
				return 1
			}
			_min=$(jf_get "$_payload" '@.params.minutes')
			[ -n "$_min" ] || {
				_invalid 1001 'minutes required for quiz.extend'
				return 1
			}
			valid_uint_range "$_min" 1 "${MAX_UNLOCK_MINUTES:-240}" || {
				_invalid 1001 'minutes out of range'
				return 1
			}
			V_MINUTES=$_min
			;;
		net.allow)
			params_schema_ok 'minutes' "$_params" || {
				_invalid 1001 'params schema violation'
				return 1
			}
			_min=$(jf_get "$_payload" '@.params.minutes')
			if [ -z "$_min" ]; then
				_min=0 # 0 = 不限时放行，直到 net.block / 重启恢复
			else
				valid_uint_range "$_min" 1 "${MAX_UNLOCK_MINUTES:-240}" || {
					_invalid 1001 'minutes out of range'
					return 1
				}
			fi
			V_MINUTES=$_min
			;;
		net.whitelist.set)
			params_schema_ok 'cidr' "$_params" || {
				_invalid 1001 'params schema violation'
				return 1
			}
			_cidr=$(jf_get "$_payload" '@.params.cidr')
			valid_cidr "$_cidr" || {
				_invalid 1001 'invalid cidr (IP/CIDR only)'
				return 1
			}
			V_CIDR=$_cidr
			;;
		quiz.policy.set)
			# params: {"mode":"block"|"halve", "minutes":1..240(可选)}
			params_schema_ok 'mode minutes' "$_params" || {
				_invalid 1001 'params schema violation (mode, minutes?)'
				return 1
			}
			_mode=$(jf_get "$_payload" '@.params.mode')
			case "$_mode" in block | halve) : ;; *)
				_invalid 1001 'invalid mode (block|halve)'
				return 1
				;;
			esac
			_min=$(jf_get "$_payload" '@.params.minutes')
			if [ -n "$_min" ]; then
				valid_uint_range "$_min" 1 "${MAX_UNLOCK_MINUTES:-240}" || {
					_invalid 1001 'minutes out of range'
					return 1
				}
			else
				_min=0
			fi
			V_MODE=$_mode
			V_MINUTES=$_min
			;;
		quiz.grade.set)
			# params: {"grade":"g1".."g12"|"guest", "mac":"aa:bb:cc:dd:ee:ff"(可选)}
			params_schema_ok 'grade mac' "$_params" || {
				_invalid 1001 'params schema violation (grade, mac?)'
				return 1
			}
			_grade=$(jf_get "$_payload" '@.params.grade')
			valid_grade "$_grade" || {
				_invalid 1001 'invalid grade (g1..g12|guest)'
				return 1
			}
			_mac=$(jf_get "$_payload" '@.params.mac')
			if [ -n "$_mac" ]; then
				valid_mac "$_mac" || {
					_invalid 1001 'invalid mac (aa:bb:cc:dd:ee:ff)'
					return 1
				}
				V_MAC=$(printf '%s' "$_mac" | tr 'A-F' 'a-f')
			fi
			V_GRADE=$_grade
			;;
		app.block | app.allow)
			params_schema_ok_arrays 'apps minutes' 'apps' "$_params" || {
				_invalid 1001 'params schema violation (apps[], minutes?)'
				return 1
			}
			_apps=$(jf_get "$_payload" '@.params.apps[*]')
			_n=0
			for _a in $_apps; do
				case "$_a" in [a-z]*) : ;; *) _invalid 1001 'invalid app key'; return 1 ;; esac
				case "$_a" in *[!a-z0-9._-]*) _invalid 1001 'invalid app key'; return 1 ;; esac
				[ "${#_a}" -le 32 ] || { _invalid 1001 'app key too long'; return 1; }
				_n=$((_n + 1))
			done
			[ "$_n" -ge 1 ] && [ "$_n" -le 20 ] || { _invalid 1001 'apps must be 1..20'; return 1; }
			_min=$(jf_get "$_payload" '@.params.minutes')
			if [ -n "$_min" ]; then valid_uint_range "$_min" 1 1440 || { _invalid 1001 'minutes out of range'; return 1; }; else _min=0; fi
			V_APPS=$_apps
			V_MINUTES=$_min
			;;
		category.block | category.allow)
			params_schema_ok_arrays 'categories minutes' 'categories' "$_params" || {
				_invalid 1001 'params schema violation (categories[], minutes?)'
				return 1
			}
			_cats=$(jf_get "$_payload" '@.params.categories[*]')
			_n=0
			for _c in $_cats; do
				case "$_c" in game | video | social | study | other) : ;; *) _invalid 1001 'invalid category'; return 1 ;; esac
				_n=$((_n + 1))
			done
			[ "$_n" -ge 1 ] && [ "$_n" -le 5 ] || { _invalid 1001 'categories must be 1..5'; return 1; }
			_min=$(jf_get "$_payload" '@.params.minutes')
			if [ -n "$_min" ]; then valid_uint_range "$_min" 1 1440 || { _invalid 1001 'minutes out of range'; return 1; }; else _min=0; fi
			V_CATEGORIES=$_cats
			V_MINUTES=$_min
			;;
		net.domain.block | net.domain.allow)
			params_schema_ok 'domain minutes' "$_params" || { _invalid 1001 'params schema violation (domain, minutes?)'; return 1; }
			_dom=$(jf_get "$_payload" '@.params.domain')
			[ "${#_dom}" -ge 3 ] && [ "${#_dom}" -le 253 ] || { _invalid 1001 'invalid domain'; return 1; }
			case "$_dom" in *[!a-z0-9.-]* | .* | -*) _invalid 1001 'invalid domain'; return 1 ;; esac
			V_DOMAIN=$_dom
			_min=$(jf_get "$_payload" '@.params.minutes')
			if [ -n "$_min" ]; then valid_uint_range "$_min" 0 1440 || { _invalid 1001 'minutes out of range'; return 1; }; else _min=0; fi
			V_MINUTES=$_min
			;;
		ota.update)
			params_schema_ok 'manifest_id version' "$_params" || { _invalid 1001 'params schema violation (manifest_id, version)'; return 1; }
			_mid=$(jf_get "$_payload" '@.params.manifest_id')
			_ver=$(jf_get "$_payload" '@.params.version')
			case "$_mid" in '' | *[!A-Za-z0-9._-]*) _invalid 1001 'invalid manifest_id'; return 1 ;; esac
			case "$_ver" in '' | *[!A-Za-z0-9._-]*) _invalid 1001 'invalid version'; return 1 ;; esac
			V_MANIFEST_ID=$_mid
			V_VERSION=$_ver
			;;
		exam.begin)
			params_schema_ok 'paper_id duration_sec paper_token' "$_params" || { _invalid 1001 'params schema violation'; return 1; }
			_pid=$(jf_get "$_payload" '@.params.paper_id')
			_dur=$(jf_get "$_payload" '@.params.duration_sec')
			_ptok=$(jf_get "$_payload" '@.params.paper_token')
			case "$_pid" in '' | *[!A-Za-z0-9._-]*) _invalid 1001 'invalid paper_id'; return 1 ;; esac
			valid_uint_range "$_dur" 60 7200 || { _invalid 1001 'duration_sec out of range'; return 1; }
			case "$_ptok" in '' | *[!A-Za-z0-9._-]*) _invalid 1001 'invalid paper_token'; return 1 ;; esac
			V_PAPER_ID=$_pid
			V_DURATION=$_dur
			V_PAPER_TOKEN=$_ptok
			;;
		*)
			params_schema_ok '' "$_params" || {
				_invalid 1001 'params schema violation'
				return 1
			}
			;;
	esac

	# ts（契约 §3.2：偏差 >120s 丢弃，回 1003）
	_ts=$(jf_get "$_payload" '@.ts')
	is_uint "$_ts" || {
		_invalid 1001 'invalid ts'
		return 1
	}
	[ "${#_ts}" -ge 9 ] && [ "${#_ts}" -le 12 ] || {
		_invalid 1001 'invalid ts'
		return 1
	}
	V_TS=$_ts
	_now=$(now_epoch)
	_skew=$((_ts - _now))
	[ "$_skew" -lt 0 ] && _skew=$((-_skew))
	[ "$_skew" -le "$KIDS_MAX_TS_SKEW" ] || {
		_invalid 1003 "ts skew ${_skew}s exceeds 120s"
		return 1
	}

	# ttl（默认 30，1..300；ts+ttl 已过 -> 1003）
	_ttl=$(jf_get "$_payload" '@.ttl')
	[ -n "$_ttl" ] || _ttl=$KIDS_DEFAULT_TTL
	valid_uint_range "$_ttl" 1 "$KIDS_MAX_TTL" || {
		_invalid 1001 'invalid ttl'
		return 1
	}
	V_TTL=$_ttl
	[ "$_now" -lt $((_ts + _ttl)) ] || {
		_invalid 1003 'ttl expired'
		return 1
	}

	V_CODE=0
	V_MSG='ok'
	return 0
}

# 直接执行：validate.sh '<json>' 便于排障（输出 code 与已解析字段）
case "${0##*/}" in
	validate.sh)
		config_load
		clock_check >/dev/null 2>&1 || true
		validate_payload "${1:-}"
		_rc=$?
		printf 'code=%s msg="%s" id=%s action=%s minutes=%s cidr=%s grade=%s mac=%s ttl=%s dup=%s\n' \
			"$V_CODE" "$V_MSG" "$V_ID" "$V_ACTION" "$V_MINUTES" "$V_CIDR" "$V_GRADE" "$V_MAC" "$V_TTL" "$V_DUP"
		exit $_rc
		;;
esac
