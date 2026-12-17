#!/bin/sh
# =============================================================================
# kids-remote · state.sh — 「答题上网」本地状态机 + nftables 受控执行
#
# 状态机（docs/06 §2.1）：
#   locked     默认受限：forward 全 drop，仅放行白名单（答题/学习站点）
#   answering  答题模式开启：与 locked 相同的转发策略（答题页在白名单内）
#   unlocked   限时放行：forward 全通；expires_at 到期自动回 locked
#
# 判定/计时/放行全部在路由器本地；云端只发动作。
# 持久化：/etc/kids-remote/state.json（tmp + mv 原子写，600），sysupgrade 保留。
# NTP 未同步：告警并用单调时间（/proc/uptime）兜底计时，避免系统改时绕过锁定。
#
# nft 执行边界（docs/06 §3.7）：
#   * 只加载 /usr/share/kids-remote/nft/{blocked,allowed}.nft 模板渲染出的
#     /run/kids-remote/nft/active.nft（路径固定）；
#   * 渲染只替换已校验的 IP/CIDR 元素，不使用用户/云端原始字符串拼 nft 表达式；
#   * 白名单条目在写入与读取两侧都做 valid_cidr 校验。
# =============================================================================

[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}

S_STATE='locked'
S_QUIZ_ENABLED=0
S_EXPIRES_AT=0
S_EXPIRES_MONO=0
S_EXPIRES_MONO_AT=0
S_UPDATED_AT=0
S_REWARD_SEC=0
S_REWARD_EXTRA_SEC=0

NFT_TABLE='kids_remote'

# ---------------------------------------------------------------------------
# 状态读写（我们自己生成的一行 JSON，字段受控；用 sed 精确取数，不 eval）
# ---------------------------------------------------------------------------
state_defaults() {
	S_STATE='locked'
	S_QUIZ_ENABLED=0
	S_EXPIRES_AT=0
	S_EXPIRES_MONO=0
	S_EXPIRES_MONO_AT=0
	S_UPDATED_AT=0
	S_REWARD_SEC=0
	S_REWARD_EXTRA_SEC=0
}

state_field_str() {
	[ -s "$KIDS_STATE_FILE" ] || return 0
	sed -n "s/^.*\"$1\":\"\([^\"]*\)\".*$/\1/p" "$KIDS_STATE_FILE" 2>/dev/null | head -n 1
}

state_field_num() {
	[ -s "$KIDS_STATE_FILE" ] || return 0
	sed -n "s/^.*\"$1\":\([0-9][0-9]*\).*$/\1/p" "$KIDS_STATE_FILE" 2>/dev/null | head -n 1
}

state_write() {
	ensure_state_dir
	_tmp="$KIDS_STATE_FILE.tmp.$$"
	printf '{"v":%s,"state":"%s","quiz_enabled":%s,"expires_at":%s,"expires_mono":%s,"expires_mono_at":%s,"reward_sec":%s,"reward_extra_sec":%s,"updated_at":%s}\n' \
		"$KIDS_PROTO_VERSION" "$S_STATE" "$S_QUIZ_ENABLED" "$S_EXPIRES_AT" "$S_EXPIRES_MONO" "$S_EXPIRES_MONO_AT" "$S_REWARD_SEC" "$S_REWARD_EXTRA_SEC" "$(now_epoch)" \
		>"$_tmp" 2>/dev/null || {
		rm -f "$_tmp" 2>/dev/null
		log_err "state: cannot write $KIDS_STATE_FILE"
		return 1
	}
	chmod 600 "$_tmp" 2>/dev/null || true
	mv -f "$_tmp" "$KIDS_STATE_FILE" || {
		rm -f "$_tmp" 2>/dev/null
		log_err "state: atomic rename failed for $KIDS_STATE_FILE"
		return 1
	}
	S_UPDATED_AT=$(now_epoch)
	return 0
}

state_load() {
	state_defaults
	[ -s "$KIDS_STATE_FILE" ] || return 0
	_st=$(state_field_str state)
	case "$_st" in
		locked | answering | unlocked) S_STATE=$_st ;;
		*)
			log_warn 'state: corrupt/missing state field, reset to locked'
			S_STATE=locked
			;;
	esac
	_qe=$(state_field_num quiz_enabled)
	case "$_qe" in
		0 | 1) S_QUIZ_ENABLED=$_qe ;;
		*) S_QUIZ_ENABLED=0 ;;
	esac
	_ea=$(state_field_num expires_at)
	is_uint "$_ea" && S_EXPIRES_AT=$_ea
	_em=$(state_field_num expires_mono)
	is_uint "$_em" && S_EXPIRES_MONO=$_em
	_emat=$(state_field_num expires_mono_at)
	is_uint "$_emat" && S_EXPIRES_MONO_AT=$_emat
	_ua=$(state_field_num updated_at)
	is_uint "$_ua" && S_UPDATED_AT=$_ua
	_rs=$(state_field_num reward_sec)
	is_uint "$_rs" && [ "$_rs" -le 86400 ] && S_REWARD_SEC=$_rs
	_re=$(state_field_num reward_extra_sec)
	is_uint "$_re" && [ "$_re" -le 86400 ] && S_REWARD_EXTRA_SEC=$_re
	return 0
}

state_init() {
	ensure_run_dir
	ensure_state_dir
	if [ ! -s "$KIDS_STATE_FILE" ]; then
		state_defaults
		# 首次启动按 UCI quiz_enabled 初始化：镜像出厂 quiz_enabled=1，开机即进入答题受限态，
		# 不必等云端先下发 quiz.enable。
		case "${QUIZ_ENABLED:-0}" in
			1) S_QUIZ_ENABLED=1 ;;
		esac
		state_write || return 1
	fi
	state_load
	return 0
}

# ---------------------------------------------------------------------------
# 过期判定与迁移
# ---------------------------------------------------------------------------
state_is_expired() {
	[ "$S_STATE" = 'unlocked' ] || return 1
	# expires_at=0 且 expires_mono=0：不限时放行（net.allow 无 minutes）
	[ "$S_EXPIRES_AT" -gt 0 ] || [ "$S_EXPIRES_MONO" -gt 0 ] || return 1
	clock_check >/dev/null 2>&1 || true
	if clock_synced; then
		[ "$S_EXPIRES_AT" -gt 0 ] && [ "$(now_epoch)" -ge "$S_EXPIRES_AT" ]
		return $?
	fi
	if [ "$S_EXPIRES_MONO" -gt 0 ]; then
		[ "$(mono_seconds)" -ge "$S_EXPIRES_MONO" ]
		return $?
	fi
	# 时钟未同步且未记录单调时间：用 epoch 保守判断（epoch 明显不合理时会立即过期）
	[ "$S_EXPIRES_AT" -gt 0 ] && [ "$(now_epoch)" -ge "$S_EXPIRES_AT" ]
}

state_set_locked() { # [quiz_enabled]
	S_STATE='locked'
	S_EXPIRES_AT=0
	S_EXPIRES_MONO=0
	S_EXPIRES_MONO_AT=0
	S_REWARD_SEC=0
	S_REWARD_EXTRA_SEC=0
	[ $# -ge 1 ] && S_QUIZ_ENABLED=$1
	state_write || return 1
	log_info "state -> locked (quiz_enabled=$S_QUIZ_ENABLED)"
	return 0
}

state_set_answering() {
	S_STATE='answering'
	S_QUIZ_ENABLED=1
	S_EXPIRES_AT=0
	S_EXPIRES_MONO=0
	S_EXPIRES_MONO_AT=0
	S_REWARD_SEC=0
	S_REWARD_EXTRA_SEC=0
	state_write || return 1
	log_info 'state -> answering (quiz_enabled=1)'
	return 0
}

# 关闭答题模式 = 直接放行（docs/06 §2.1 冻结动作表）：
# state=unlocked、quiz_enabled=0、不限时；直到 quiz.enable / net.block / 重启恢复。
state_set_quiz_disabled() {
	S_STATE='unlocked'
	S_QUIZ_ENABLED=0
	S_EXPIRES_AT=0
	S_EXPIRES_MONO=0
	S_EXPIRES_MONO_AT=0
	S_REWARD_SEC=0
	S_REWARD_EXTRA_SEC=0
	state_write || return 1
	log_info 'state -> unlocked (quiz_enabled=0, quiz disabled => internet allowed)'
	return 0
}

# 状态快照/回滚：nft 策略应用失败时把本地状态恢复到应用前，保持“状态=已落地规则”一致，
# 避免出现「state 说 unlocked、内核规则仍是 blocked」或反向的漂移。
SNAP_STATE=''
SNAP_QUIZ_ENABLED=0
SNAP_EXPIRES_AT=0
SNAP_EXPIRES_MONO=0
SNAP_EXPIRES_MONO_AT=0
SNAP_REWARD_SEC=0
SNAP_REWARD_EXTRA_SEC=0

state_snapshot() {
	SNAP_STATE=$S_STATE
	SNAP_QUIZ_ENABLED=$S_QUIZ_ENABLED
	SNAP_EXPIRES_AT=$S_EXPIRES_AT
	SNAP_EXPIRES_MONO=$S_EXPIRES_MONO
	SNAP_EXPIRES_MONO_AT=$S_EXPIRES_MONO_AT
	SNAP_REWARD_SEC=$S_REWARD_SEC
	SNAP_REWARD_EXTRA_SEC=$S_REWARD_EXTRA_SEC
	return 0
}

state_restore_snapshot() {
	[ -n "$SNAP_STATE" ] || return 1
	S_STATE=$SNAP_STATE
	S_QUIZ_ENABLED=$SNAP_QUIZ_ENABLED
	S_EXPIRES_AT=$SNAP_EXPIRES_AT
	S_EXPIRES_MONO=$SNAP_EXPIRES_MONO
	S_EXPIRES_MONO_AT=$SNAP_EXPIRES_MONO_AT
	S_REWARD_SEC=$SNAP_REWARD_SEC
	S_REWARD_EXTRA_SEC=$SNAP_REWARD_EXTRA_SEC
	state_write || return 1
	log_warn "state rolled back to '$S_STATE' after nft policy failure (fail-closed)"
	return 0
}

state_set_unlocked() { # seconds（0=不限时）
	_secs=${1:-0}
	is_uint "$_secs" || _secs=0
	S_STATE='unlocked'
	S_REWARD_SEC=0
	S_REWARD_EXTRA_SEC=0
	if [ "$_secs" -gt 0 ]; then
		S_EXPIRES_AT=$(($(now_epoch) + _secs))
		clock_check >/dev/null 2>&1 || true
		if clock_synced; then
			S_EXPIRES_MONO=0
			S_EXPIRES_MONO_AT=0
		else
			# F03：未校时同时记录 mono 截止点与设置时刻；校时后由 state_reclock 按 mono 重算 expires_at
			_mono_now=$(mono_seconds)
			S_EXPIRES_MONO=$((_mono_now + _secs))
			S_EXPIRES_MONO_AT=$_mono_now
			log_warn 'clock not synchronised: using monotonic clock for unlock expiry'
		fi
	else
		S_EXPIRES_AT=0
		S_EXPIRES_MONO=0
		S_EXPIRES_MONO_AT=0
	fi
	state_write || return 1
	log_info "state -> unlocked (expires_at=$S_EXPIRES_AT expires_mono=$S_EXPIRES_MONO)"
	return 0
}

state_extend() { # seconds（仅 unlocked 有效）
	[ "$S_STATE" = 'unlocked' ] || return 1
	_secs=${1:-0}
	is_uint "$_secs" || return 1
	[ "$_secs" -gt 0 ] || return 1
	if [ "$S_EXPIRES_AT" -gt 0 ]; then
		S_EXPIRES_AT=$((S_EXPIRES_AT + _secs))
	fi
	if [ "$S_EXPIRES_MONO" -gt 0 ]; then
		S_EXPIRES_MONO=$((S_EXPIRES_MONO + _secs))
	fi
	state_write || return 1
	log_info "state -> unlocked extended (+${_secs}s, expires_at=$S_EXPIRES_AT expires_mono=$S_EXPIRES_MONO)"
	return 0
}

state_summary_json() {
	printf '{"state":"%s","quiz_enabled":%s,"expires_at":%s,"reward_sec":%s,"reward_extra_sec":%s,"updated_at":%s}' \
		"$S_STATE" "$S_QUIZ_ENABLED" "$S_EXPIRES_AT" "$S_REWARD_SEC" "$S_REWARD_EXTRA_SEC" "$S_UPDATED_AT"
}

# 答题奖励策略（state 已 load 后调用）：
#   REWARD_MODE=block|halve；REWARD_KIND=fresh|halve|blocked；REWARD_SECONDS=本次通过可获得的秒数
#   block：放行期间不可再答题；到点后首次通过 = 完整 quiz_unlock_minutes
#   halve：放行期间可再答，本次奖励 = 上次奖励/2（向下取整，最低 60s）；本轮奖励总额封顶 2×基础时长
quiz_reward_decide() { # base_minutes mode
	_qrd_base=$(( ${1:-15} * 60 ))
	_qrd_mode=${2:-block}
	case "$_qrd_mode" in halve) ;; *) _qrd_mode='block' ;; esac
	REWARD_MODE=$_qrd_mode
	REWARD_KIND='fresh'
	REWARD_SECONDS=$_qrd_base
	if [ "${S_STATE:-locked}" = 'unlocked' ]; then
		if [ "$_qrd_mode" = 'block' ] || { [ "${S_EXPIRES_AT:-0}" -le 0 ] && [ "${S_EXPIRES_MONO:-0}" -le 0 ]; }; then
			REWARD_KIND='blocked'
			REWARD_SECONDS=0
			return 0
		fi
		_qrd_prev=${S_REWARD_SEC:-0}
		[ "$_qrd_prev" -gt 0 ] || _qrd_prev=$_qrd_base
		[ "$_qrd_prev" -le 86400 ] || _qrd_prev=86400
		_qrd_bonus=$((_qrd_prev / 2))
		[ "$_qrd_bonus" -ge 60 ] || _qrd_bonus=60
		_qrd_remain=$((_qrd_base - ${S_REWARD_EXTRA_SEC:-0}))
		[ "$_qrd_remain" -gt 0 ] || _qrd_remain=0
		[ "$_qrd_bonus" -gt "$_qrd_remain" ] && _qrd_bonus=$_qrd_remain
		REWARD_KIND='halve'
		REWARD_SECONDS=$_qrd_bonus
		return 0
	fi
	return 0
}

# ---------------------------------------------------------------------------
# 白名单（nftables 只能匹配 IP/CIDR，不能匹配域名）
# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# walled garden（v1.8/T49a）：版本化的放行 IP/CIDR 列表（域名由云端解析后下发）
#   * 列表/版本写在 $KIDS_STATE_DIR，0600；渲染进 blocked.nft 的 anonymous nft set；
#   * 版本原子替换：state_wg_set 先写候选列表+版本，nft -f 成功后才算生效；
#     nft 失败时旧 active.nft/旧内核规则保留（state_apply_policy 语义），列表不丢；
#   * 只允许 IP/CIDR（nft 不能匹配域名）；非法行整行拒绝（fail-closed，不清空旧列表）。
# ---------------------------------------------------------------------------
state_wg_file() { printf '%s' "${KIDS_WG_FILE:-$KIDS_STATE_DIR/walled-garden.list}"; }
state_wg_version_file() { printf '%s' "$(state_wg_file).version"; }
state_wg_version() {
	_f=$(state_wg_version_file)
	[ -r "$_f" ] || { printf '0'; return 0; }
	_v=$(head -n 1 "$_f" 2>/dev/null | tr -d ' \n')
	is_uint "${_v:-}" && printf '%s' "$_v" || printf '0'
}
state_wg_get() {
	_f=$(state_wg_file)
	[ -s "$_f" ] || return 0
	while IFS= read -r _e; do
		valid_cidr "$_e" || continue
		printf '%s\n' "$_e"
	done <"$_f"
}
state_wg_get4() { state_wg_get | awk 'index($0, ":") == 0 { if (n++) printf ", "; printf "%s", $0 }'; }
state_block_file() { printf '%s' "$KIDS_STATE_DIR/block-ips.list"; }
state_block_get() { _f=$(state_block_file); [ -s "$_f" ] || return 0; while IFS= read -r _e; do valid_cidr "$_e" || continue; printf '%s\n' "$_e"; done <"$_f"; }
state_block_get4() { state_block_get | awk 'index($0, ":") == 0 { if (n++) printf ", "; printf "%s", $0 }'; }
state_block_get6() { state_block_get | awk 'index($0, ":") > 0 { if (n++) printf ", "; printf "%s", $0 }'; }
state_wg_get6() { state_wg_get | awk 'index($0, ":") > 0 { if (n++) printf ", "; printf "%s", $0 }'; }
state_wg_set() { # version cidr...
	_wgv=$1
	shift
	valid_uint_range "$_wgv" 0 65535 || {
		log_err 'walled garden: invalid version'
		return 1
	}
	[ $# -gt 0 ] || {
		log_err 'walled garden: refusing empty list'
		return 1
	}
	ensure_state_dir
	_tmp="$(state_wg_file).tmp.$$"
	: >"$_tmp" 2>/dev/null || return 1
	_n=0
	for _e in "$@"; do
		case "$_e" in
			*[!0-9A-Fa-f:./]*) log_err 'walled garden: invalid entry rejected'; rm -f "$_tmp"; return 1 ;;
		esac
		valid_cidr "$_e" || {
			log_err 'walled garden: invalid cidr rejected'
			rm -f "$_tmp" 2>/dev/null
			return 1
		}
		printf '%s\n' "$_e" >>"$_tmp"
		_n=$((_n + 1))
	done
	[ "$_n" -le 256 ] || {
		log_err 'walled garden: too many entries'
		rm -f "$_tmp" 2>/dev/null
		return 1
	}
	chmod 600 "$_tmp" 2>/dev/null || true
	mv -f "$_tmp" "$(state_wg_file)" || {
		rm -f "$_tmp" 2>/dev/null
		return 1
	}
	_vtmp="$(state_wg_version_file).tmp.$$"
	printf '%s\n' "$_wgv" >"$_vtmp" 2>/dev/null || {
		rm -f "$_vtmp" 2>/dev/null
		return 1
	}
	chmod 600 "$_vtmp" 2>/dev/null || true
	mv -f "$_vtmp" "$(state_wg_version_file)" || {
		rm -f "$_vtmp" 2>/dev/null
		return 1
	}
	log_info "walled garden updated (version=$_wgv entries=$_n)"
	return 0
}

state_whitelist_defaults() {
	printf '%s' "${QUIZ_WHITELIST:-203.0.113.0/24 2001:db8::/32}"
}

state_whitelist_ensure() {
	ensure_state_dir
	[ -s "$KIDS_WHITELIST_FILE" ] && return 0
	_tmp="$KIDS_WHITELIST_FILE.tmp.$$"
	: >"$_tmp" 2>/dev/null || return 1
	for _e in $(state_whitelist_defaults); do
		valid_cidr "$_e" || continue
		printf '%s\n' "$_e" >>"$_tmp"
	done
	chmod 600 "$_tmp" 2>/dev/null || true
	mv -f "$_tmp" "$KIDS_WHITELIST_FILE" 2>/dev/null || {
		rm -f "$_tmp" 2>/dev/null
		return 1
	}
	return 0
}

state_whitelist_get() {
	state_whitelist_ensure >/dev/null 2>&1 || true
	[ -s "$KIDS_WHITELIST_FILE" ] || return 0
	while IFS= read -r _e; do
		valid_cidr "$_e" || {
			log_warn 'whitelist: invalid entry skipped (read-side validation)'
			continue
		}
		printf '%s\n' "$_e"
	done <"$KIDS_WHITELIST_FILE"
}

# nft set 元素（逗号分隔）；IPv4/IPv6 分 set
state_whitelist_get4() {
	state_whitelist_get | awk 'index($0, ":") == 0 { if (n++) printf ", "; printf "%s", $0 }'
}

state_whitelist_get6() {
	state_whitelist_get | awk 'index($0, ":") > 0 { if (n++) printf ", "; printf "%s", $0 }'
}

state_whitelist_set() { # cidr...
	ensure_state_dir
	_tmp="$KIDS_WHITELIST_FILE.tmp.$$"
	: >"$_tmp" 2>/dev/null || return 1
	_n=0
	for _e in "$@"; do
		valid_cidr "$_e" || {
			log_err 'whitelist: invalid cidr rejected'
			rm -f "$_tmp" 2>/dev/null
			return 1
		}
		printf '%s\n' "$_e" >>"$_tmp"
		_n=$((_n + 1))
	done
	[ "$_n" -gt 0 ] || {
		log_err 'whitelist: refusing to set empty whitelist'
		rm -f "$_tmp" 2>/dev/null
		return 1
	}
	chmod 600 "$_tmp" 2>/dev/null || true
	mv -f "$_tmp" "$KIDS_WHITELIST_FILE" || {
		rm -f "$_tmp" 2>/dev/null
		return 1
	}
	log_info "whitelist updated ($_n entries)"
	return 0
}

# ---------------------------------------------------------------------------
# nftables 受控执行（固定模板 + 固定输出路径）
# ---------------------------------------------------------------------------
state_policy_template() { # state -> blocked|allowed
	case "${1:-$S_STATE}" in
		unlocked) printf 'allowed' ;;
		*) printf 'blocked' ;;
	esac
}

# 渲染候选规则文件（不直接覆盖 active.nft）：nft -f 成功后才 mv 为 active.nft。
# 规则文件是「单次 nft -f 原子事务」的脚本，见 templates 头部说明。
state_render_ruleset() { # template_name -> $KIDS_NFT_DIR/active.nft.new
	_tpl="$KIDS_SHARE_DIR/nft/$1.nft"
	[ -f "$_tpl" ] || {
		log_err "nft: template missing: $_tpl"
		return 1
	}
	ensure_run_dir
	mkdir -p "$KIDS_NFT_DIR" 2>/dev/null || true
	_wl4=$(state_whitelist_get4)
	_wl6=$(state_whitelist_get6)
	# walled garden（版本化列表；为空时整段删除，保持 legacy 行为）
	_wg4=$(state_wg_get4)
	_wg6=$(state_wg_get6)
	# v1.8/T49b：应用/类别/域名阻断 IP（drop，位于 whitelist accept 之后 → 家长 allow 优先）
	_blk4=$(state_block_get4)
	_blk6=$(state_block_get6)
	_wgver=$(state_wg_version)
	_wg_enabled=${WALLED_GARDEN_VERSION:-0}
	if [ "$_wgver" -le 0 ] && [ "$_wg_enabled" -gt 0 ]; then
		_wgver=$_wg_enabled
	fi
	if [ "$_wgver" -le 0 ] || { [ -z "$_wg4" ] && [ -z "$_wg6" ]; }; then
		_wg4=''
		_wg6=''
		_wgver=0
	fi
	# 可选 captive redirect（默认关）：仅 blocked 模板含占位行；关闭时整段删除。
	# 只在 locked/answering 态注入，unlocked 模板无该段。
	# 守卫（T23 P2）：captive=1 但 portal=0 时禁止渲染 redirect——答题页未启动时
	# 把 LAN→外网 tcp/80 重定向到 8080 会形成黑洞；只 WARN 并忽略该配置。
	_cap=${QUIZ_CAPTIVE_REDIRECT:-0}
	_cap_if=${QUIZ_CAPTIVE_IF:-br-lan}
	_cap_port=${QUIZ_PORTAL_PORT:-8080}
	if [ "$_cap" = 1 ] && [ "${QUIZ_PORTAL_ENABLED:-0}" != 1 ]; then
		log_warn 'quiz_captive_redirect=1 requires quiz_portal_enabled=1; captive redirect ignored (avoid tcp/80 blackhole)'
		_cap=0
	fi
	_out="$KIDS_NFT_DIR/active.nft.new"
	_tmp="$_out.tmp.$$"
	awk -v w4="$_wl4" -v w6="$_wl6" -v wg4="$_wg4" -v wg6="$_wg6" -v wgver="$_wgver" \
		-v blk4="$_blk4" -v blk6="$_blk6" \
		-v cap="$_cap" -v cif="$_cap_if" -v cport="$_cap_port" '
		BEGIN { skip = 0 }
		/@CAPTIVE_BEGIN@/ { if (cap == "1") next; skip = 1; next }
		/@CAPTIVE_END@/ { if (skip) skip = 0; next }
		skip { next }
		/@WHITELIST4@/ { if (w4 == "") next; gsub(/@WHITELIST4@/, w4) }
		/@WHITELIST6@/ { if (w6 == "") next; gsub(/@WHITELIST6@/, w6) }
		/@WG4@/ { if (wg4 == "") next; gsub(/@WG4@/, wg4) }
		/@WG6@/ { if (wg6 == "") next; gsub(/@WG6@/, wg6) }
		/@WGVER@/ { gsub(/@WGVER@/, wgver) }
		/@BLOCK4@/ { if (blk4 == "") next; gsub(/@BLOCK4@/, blk4) }
		/@BLOCK6@/ { if (blk6 == "") next; gsub(/@BLOCK6@/, blk6) }
		{
			if (cap == "1") {
				gsub(/@CAPTIVE_IF@/, cif)
				gsub(/@CAPTIVE_PORT@/, cport)
			}
			print
		}
	' "$_tpl" >"$_tmp" || {
		rm -f "$_tmp" 2>/dev/null
		return 1
	}
	mv -f "$_tmp" "$_out" || {
		rm -f "$_tmp" 2>/dev/null
		return 1
	}
	return 0
}

# 策略是否处于「上次应用失败、待重试」状态（watchdog 会周期性补偿）
state_policy_pending() {
	[ -f "$KIDS_RUN_DIR/apply_failed" ]
}

state_policy_mark_failed() {
	ensure_run_dir
	printf '%s\n' "$(now_epoch)" >"$KIDS_RUN_DIR/apply_failed" 2>/dev/null || true
}

state_policy_clear_failed() {
	rm -f "$KIDS_RUN_DIR/apply_failed" 2>/dev/null || true
}

# 单次 nft -f 原子事务应用策略：
#   * 文件内 add table + flush table + 规则（见模板头部），整批提交；
#   * nft -f 返回非 0 → 事务整体回滚（内核侧旧规则不变），旧 active.nft 不动，返回 1005；
#   * 成功后才把候选文件原子替换为 active.nft（审计/排查用）。
# 不再单独调用 `nft delete table`——那会造成「先删后加」的 fail-open 窗口。
state_apply_policy() { # [state] -> 0 | 1005
	_state=${1:-$S_STATE}
	if [ "${KIDS_DRY_RUN:-0}" = 1 ]; then
		log_info "dry-run: skip nft policy for state=$_state"
		return 0
	fi
	_tpl=$(state_policy_template "$_state")
	_candidate="$KIDS_NFT_DIR/active.nft.new"
	state_render_ruleset "$_tpl" || {
		log_err "nft: render failed for state=$_state"
		state_policy_mark_failed
		return 1005
	}
	if ! nft -f "$_candidate"; then
		log_err "nft: atomic apply failed for state=$_state (previous rules kept; will retry)"
		rm -f "$_candidate" 2>/dev/null
		state_policy_mark_failed
		return 1005
	fi
	mv -f "$_candidate" "$KIDS_NFT_DIR/active.nft" 2>/dev/null || true
	state_policy_clear_failed
	log_info "nft policy applied (atomic) state=$_state file=$KIDS_NFT_DIR/active.nft"
	return 0
}

# 动作脚本用：state 已持久化为目标状态，再提交 nft；失败则回滚本地状态（fail-closed）。
# 返回 0 或 1005（shell 退出码见 code_exit_status）。
state_policy_commit() { # [state]
	state_apply_policy "${1:-$S_STATE}"
	_rc=$?
	if [ "$_rc" -ne 0 ]; then
		state_restore_snapshot || true
		return "$_rc"
	fi
	return 0
}

# 检查到期并自动回 locked；发生迁移时应用 blocked 规则
# 返回 0=发生迁移且规则已落地；1=无迁移或迁移后规则应用失败（失败会置 apply_failed，
# watchdog 下个周期用 state_apply_current_policy 重试，期间旧规则保持 fail-closed）。
# F03：RTC 未校时设置的解锁用 mono 截止点计时；一旦时钟同步（NTP/RTC 变可信），
# 绝对 expires_at 若仍按旧墙钟会立即过期或长期不过期 → 按 mono 剩余时间重算并持久化。
state_reclock() {
	[ "$S_STATE" = 'unlocked' ] || return 0
	[ "$S_EXPIRES_MONO" -gt 0 ] || return 0
	clock_check >/dev/null 2>&1 || true
	clock_synced || return 0
	_now=$(now_epoch); is_uint "$_now" || return 0
	_mono=$(mono_seconds); is_uint "$_mono" || return 0
	# 单调时钟回退（重启）：mono 截止点失效，不能用它重算；清掉 mono 元数据，按现有墙钟（可能保守过期）
	if [ "$S_EXPIRES_MONO_AT" -gt 0 ] && [ "$_mono" -lt "$S_EXPIRES_MONO_AT" ]; then
		log_warn 'state: monotonic clock went backwards (reboot?); discarding mono expiry (fail-closed by wall clock)'
		S_EXPIRES_MONO=0
		S_EXPIRES_MONO_AT=0
		state_write || true
		return 0
	fi
	_rem=$((S_EXPIRES_MONO - _mono))
	_new=$((_now + _rem))
	[ "$_new" -lt 1 ] && _new=1
	_diff=$((_new - S_EXPIRES_AT))
	[ "$_diff" -lt 0 ] && _diff=$((-_diff))
	if [ "$_diff" -gt 2 ]; then
		_old=$S_EXPIRES_AT
		S_EXPIRES_AT=$_new
		state_write || return 0
		log_info "state: clock synced; unlock expiry rebased from mono (expires_at $_old -> $S_EXPIRES_AT, remaining=${_rem}s)"
	fi
	return 0
}

state_reconcile() {
	state_load
	state_reclock
	if state_is_expired; then
		log_info 'unlock expired: auto transition unlocked -> locked'
		# F04：定时放行到期只回收网络，不清 quiz_enabled（仅 net.block 可清 0），
		# 否则本地门户/家长无法再次解锁，必须重新 quiz.enable。
		state_set_locked "${S_QUIZ_ENABLED:-0}" || return 1
		state_apply_policy locked || return 1
		return 0
	fi
	return 1
}

# 启动时把持久化状态对应的规则落到 nft（重启后 fail-closed 恢复）
state_apply_current_policy() {
	state_load
	state_apply_policy "$S_STATE"
}
