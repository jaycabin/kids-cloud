#!/bin/sh
# =============================================================================
# kids-remote · block.sh — v1.8 应用/类别/域名阻断（T49b）
#
# 状态持久化（0600）：/etc/kids-remote/blocks/{apps,categories,domains}，每行 `<key> <expire_epoch>`
#   expire=0 永久；分钟到期由 watchdog/daemon 调 block_expire 清理。
# 渲染：
#   * 应用库（APP_CATALOG_FILE，JSON v1）→ 域名 + IP/CIDR；类别 → 应用集合；
#   * 域名解析 nslookup（可 mock）→ IP，写入 block-ips.list（0600）；
#   * nft：state.sh 渲染 blocked.nft 的 @BLOCK4@/@BLOCK6@（drop，位于 whitelist accept 之后
#     → 家长 allow/net.allow 优先；net.block 仍最高）；
#   * dnsmasq：address=/domain/0.0.0.0 片段原子写；若 dnsmasq 目录存在则安装副本（失败仅 WARN）。
# 原子性：先备份状态文件→更新→渲染；nft 应用失败恢复旧文件并返回 1005（fail-closed）。
# =============================================================================
KIDS_BLOCK_LOADED=1
[ "${KIDS_LIB_LOADED:-0}" = 1 ] || {
	KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}
	export KIDS_LIB_DIR
	. "$KIDS_LIB_DIR/lib.sh"
}
. "$KIDS_LIB_DIR/state.sh"
[ -r "$KIDS_LIB_DIR/event.sh" ] && . "$KIDS_LIB_DIR/event.sh"

BLOCK_DIR="$KIDS_STATE_DIR/blocks"
BLOCK_APPS="$BLOCK_DIR/apps"
BLOCK_CATS="$BLOCK_DIR/categories"
BLOCK_DOMS="$BLOCK_DIR/domains"
BLOCK_IPS="$KIDS_STATE_DIR/block-ips.list"
BLOCK_DNSMASQ_CONF="$KIDS_STATE_DIR/dnsmasq-block.conf"
BLOCK_CATALOG=${APP_CATALOG_FILE:-/etc/kids-remote/app-catalog.json}

block_ensure() {
	mkdir -p "$BLOCK_DIR" 2>/dev/null || return 1
	chmod 700 "$BLOCK_DIR" 2>/dev/null || true
	for _f in "$BLOCK_APPS" "$BLOCK_CATS" "$BLOCK_DOMS"; do
		[ -f "$_f" ] || { : >"$_f"; chmod 600 "$_f"; }
	done
	return 0
}

block_catalog_get() { # expr default
	[ -r "$BLOCK_CATALOG" ] || { printf '%s' "$2"; return 0; }
	_v=$(jsonfilter -i "$BLOCK_CATALOG" -e "$1" 2>/dev/null | head -n 1)
	[ -n "$_v" ] && printf '%s' "$_v" || printf '%s' "$2"
}

block_entry_valid() { # type key
	case "$1" in
		apps) case "$2" in [a-z]*) : ;; *) return 1 ;; esac; case "$2" in *[!a-z0-9._-]*) return 1 ;; esac; [ "${#2}" -le 32 ] ;;
		categories) case "$2" in game|video|social|study|other) return 0 ;; esac; return 1 ;;
		domains) case "$2" in ''|.*|-*|*[!a-z0-9.-]*) return 1 ;; esac; [ "${#2}" -ge 3 ] && [ "${#2}" -le 253 ] ;;
		*) return 1 ;;
	esac
}

block_file() { # type -> path
	case "$1" in
		apps) printf '%s' "$BLOCK_APPS" ;;
		categories) printf '%s' "$BLOCK_CATS" ;;
		domains) printf '%s' "$BLOCK_DOMS" ;;
	esac
}

block_set() { # block|allow type minutes items...
	_mode=$1
	_type=$2
	_min=$3
	shift 3
	is_uint "$_min" || _min=0
	block_ensure || return 1005
	_f=$(block_file "$_type")
	_roll="$BLOCK_DIR/.rollback.$$"
	rm -rf "$_roll" 2>/dev/null; mkdir -p "$_roll" 2>/dev/null
	for _rf in "$BLOCK_APPS" "$BLOCK_CATS" "$BLOCK_DOMS"; do cp "$_rf" "$_roll/$(basename "$_rf")" 2>/dev/null || true; done
	_tmp="$_f.tmp.$$"
	: >"$_tmp" || return 1005
	[ -f "$_f" ] && cat "$_f" >>"$_tmp" 2>/dev/null
	_now=$(now_epoch)
	_mono_now=$(mono_seconds)
	_exp=0
	_expm=0
	if [ "$_min" -gt 0 ]; then
		_exp=$((_now + _min * 60))
		# F23：仅未校时时保存 mono 到期点（校时后以墙钟为准，避免墙钟/单调微小漂移被误判/延长）
		clock_check >/dev/null 2>&1 || true
		if ! clock_synced; then
			_expm=$((_mono_now + _min * 60))
		else
			_mono_now=0
		fi
	fi
	for _item in "$@"; do
		block_entry_valid "$_type" "$_item" || {
			rm -f "$_tmp" 2>/dev/null
			log_err "block: invalid $_type entry rejected"
			return 1001
		}
		# 删旧行再按需追加
		awk -v k="$_item" '$1 != k' "$_tmp" >"$_tmp.2" 2>/dev/null || : >"$_tmp.2"
		mv -f "$_tmp.2" "$_tmp" 2>/dev/null
	done
	if [ "$_mode" = block ]; then
		for _item in "$@"; do
			# F23：保存墙钟到期、mono 到期点与设置时刻（用于识别重启后 mono 回退）
			printf '%s %s %s %s\n' "$_item" "$_exp" "$_expm" "$([ "$_expm" -gt 0 ] && printf '%s' "$_mono_now" || printf 0)" >>"$_tmp"
		done
	fi
	chmod 600 "$_tmp" 2>/dev/null || true
	mv -f "$_tmp" "$_f" 2>/dev/null || { rm -f "$_tmp"; return 1005; }
	block_render
	_rr=$?
	if [ "$_rr" -ne 0 ]; then
		for _rf in "$BLOCK_APPS" "$BLOCK_CATS" "$BLOCK_DOMS"; do cp -f "$_roll/$(basename "$_rf")" "$_rf" 2>/dev/null || true; done
		rm -rf "$_roll" 2>/dev/null
		return "$_rr"
	fi
	rm -rf "$_roll" 2>/dev/null
	return 0
}

block_clock_state() {
	_blk_now=$(now_epoch)
	_blk_mono=$(mono_seconds)
	clock_check >/dev/null 2>&1 || true
	if clock_synced; then _blk_synced=1; else _blk_synced=0; fi
}

block_state_list() { # type -> keys (未过期；F23：校时用墙钟，未校时用 mono 到期点)
	_f=$(block_file "$1")
	[ -s "$_f" ] || return 0
	block_clock_state
	awk -v now="$_blk_now" -v mono="$_blk_mono" -v synced="$_blk_synced" '
		function isexp(ex, exm, mat) {
			# 重启后 mono 回退：mono 截止点失效，退回墙钟
			if (exm > 0 && mat > 0 && mono < mat) exm = 0
			if (synced == 1) {
				if (exm > 0) {
					rem = exm - mono
					if (rem <= 0) return 1
					if (ex == 0 || ex - now > rem + 5 || ex - now < rem - 5) ex = now + rem
				}
				return (ex != 0 && now >= ex)
			}
			if (exm > 0) return (mono >= exm)
			return (ex != 0 && now >= ex)
		}
		$1 ~ /^[A-Za-z0-9._-]+$/ && !isexp($2 + 0, $3 + 0, $4 + 0) {print $1}' "$_f" 2>/dev/null
}

block_catalog_domains_for_app() {
	[ -r "$BLOCK_CATALOG" ] || return 0
	jsonfilter -i "$BLOCK_CATALOG" -e "@.apps.$1.domains[*]" 2>/dev/null | head -n 20
}
block_catalog_ips_for_app() {
	[ -r "$BLOCK_CATALOG" ] || return 0
	jsonfilter -i "$BLOCK_CATALOG" -e "@.apps.$1.ips[*]" 2>/dev/null | head -n 20
}
block_catalog_domains_for_cat() {
	[ -r "$BLOCK_CATALOG" ] || return 0
	jsonfilter -i "$BLOCK_CATALOG" -e "@.categories.$1[*]" 2>/dev/null | head -n 40
}

block_resolve_domain() { # domain -> IP lines（nslookup；只取 Name 之后 Answer/Address 段，排除 Server/上游 DNS 地址——F07）
	command -v nslookup >/dev/null 2>&1 || return 0
	nslookup "$1" 2>/dev/null | awk '
		/^Name:/ { seen = 1; next }
		seen && /^Address/ {
			for (i = 1; i <= NF; i++) {
				ip = $i
				sub(/#.*/, "", ip)
				if (ip ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) print ip
			}
		}
	' | sort -u | head -n 8
}

block_list_ips() { # -> unique IP/CIDR lines
	_ips=''
	_dns=''
	for _app in $(block_state_list apps); do
		for _ip in $(block_catalog_ips_for_app "$_app"); do
			case "$_ip" in *[!0-9A-Fa-f:./]*) continue ;; esac
			valid_cidr "$_ip" && _ips="$_ips$_ip
"

		done
		for _d in $(block_catalog_domains_for_app "$_app"); do
			_dns="$_dns$_d
"

		done
	done
	for _cat in $(block_state_list categories); do
		for _d in $(block_catalog_domains_for_cat "$_cat"); do
			_dns="$_dns$_d
"

		done
	done
	for _d in $(block_state_list domains); do
		_dns="$_dns$_d
"

	done
	_dns=$(printf '%s' "$_dns" | awk 'NF && $0 ~ /^[a-z0-9.-]+$/ {print}' | sort -u)
	for _d in $_dns; do
		for _ip in $(block_resolve_domain "$_d"); do
			_ips="$_ips$_ip
"

		done
	done
	printf '%s' "$_ips" | awk 'NF {print}' | sort -u
}

block_dnsmasq_reload() {
	_dns_init=${KIDS_DNSMASQ_INIT:-/etc/init.d/dnsmasq}
	if [ -x "$_dns_init" ]; then
		if "$_dns_init" reload >/dev/null 2>&1; then
			log_info 'block: dnsmasq reloaded for updated domain blackhole rules'
		elif "$_dns_init" restart >/dev/null 2>&1; then
			log_info 'block: dnsmasq restarted for updated domain blackhole rules'
		else
			log_warn 'block: dnsmasq reload/restart failed; domain blackhole may apply only after manual reload'
		fi
	else
		log_warn 'block: dnsmasq init script unavailable; domain blackhole will apply after next dnsmasq restart'
	fi
	return 0
}

# 失败回滚：状态文件 + block-ips + 本地/已安装 dnsmasq 片段全部恢复到操作前（F06）
block_restore_bak() { # backup_dir
	_rb=$1
	[ -d "$_rb" ] || return 0
	for _f in "$BLOCK_APPS" "$BLOCK_CATS" "$BLOCK_DOMS"; do
		[ -f "$_rb/$(basename "$_f")" ] && cp -f "$_rb/$(basename "$_f")" "$_f" 2>/dev/null || true
	done
	if [ -f "$_rb/block-ips.list" ]; then
		cp -f "$_rb/block-ips.list" "$BLOCK_IPS" 2>/dev/null || true
		chmod 600 "$BLOCK_IPS" 2>/dev/null || true
	else
		: >"$BLOCK_IPS" 2>/dev/null || true
		chmod 600 "$BLOCK_IPS" 2>/dev/null || true
	fi
	if [ -f "$_rb/dnsmasq-block.conf" ]; then
		cp -f "$_rb/dnsmasq-block.conf" "$BLOCK_DNSMASQ_CONF" 2>/dev/null || true
		chmod 600 "$BLOCK_DNSMASQ_CONF" 2>/dev/null || true
	else
		rm -f "$BLOCK_DNSMASQ_CONF" 2>/dev/null || true
	fi
	if [ -n "${KIDS_DNSMASQ_DIR:-}" ] && [ -d "$KIDS_DNSMASQ_DIR" ]; then
		if [ -f "$_rb/kids-remote-block.conf" ]; then
			cp -f "$_rb/kids-remote-block.conf" "$KIDS_DNSMASQ_DIR/kids-remote-block.conf" 2>/dev/null || true
		else
			rm -f "$KIDS_DNSMASQ_DIR/kids-remote-block.conf" 2>/dev/null || true
		fi
	fi
	return 0
}

block_render() { # 渲染 nft IP 列表 + dnsmasq + 应用策略（原子；失败完整回滚）
	block_ensure || return 1005
	_bak="$BLOCK_DIR/.bak.$$"
	rm -rf "$_bak" 2>/dev/null
	mkdir -p "$_bak" 2>/dev/null || return 1005
	for _f in "$BLOCK_APPS" "$BLOCK_CATS" "$BLOCK_DOMS"; do
		cp "$_f" "$_bak/$(basename "$_f")" 2>/dev/null || true
	done
	[ -f "$BLOCK_IPS" ] && cp "$BLOCK_IPS" "$_bak/block-ips.list" 2>/dev/null || true
	[ -f "$BLOCK_DNSMASQ_CONF" ] && cp "$BLOCK_DNSMASQ_CONF" "$_bak/dnsmasq-block.conf" 2>/dev/null || true
	_dns_dir=''
	if [ -n "${KIDS_DNSMASQ_DIR:-}" ] && [ -d "$KIDS_DNSMASQ_DIR" ] && [ -w "$KIDS_DNSMASQ_DIR" ]; then
		_dns_dir="$KIDS_DNSMASQ_DIR"
		[ -f "$_dns_dir/kids-remote-block.conf" ] && cp "$_dns_dir/kids-remote-block.conf" "$_bak/kids-remote-block.conf" 2>/dev/null || true
	fi
	_ips=$(block_list_ips)
	_tmp="$BLOCK_IPS.tmp.$$"
	printf '%s\n' "$_ips" | awk 'NF' >"$_tmp" 2>/dev/null || {
		block_restore_bak "$_bak"; rm -rf "$_bak"; return 1005
	}
	chmod 600 "$_tmp" 2>/dev/null || true
	mv -f "$_tmp" "$BLOCK_IPS" 2>/dev/null || {
		rm -f "$_tmp" 2>/dev/null; block_restore_bak "$_bak"; rm -rf "$_bak"; return 1005
	}
	# dnsmasq 黑洞片段（域名）
	_dsn=$(for _app in $(block_state_list apps); do for _d in $(block_catalog_domains_for_app "$_app"); do printf '%s\n' "$_d"; done; done
		for _cat in $(block_state_list categories); do for _d in $(block_catalog_domains_for_cat "$_cat"); do printf '%s\n' "$_d"; done; done
		for _d in $(block_state_list domains); do printf '%s\n' "$_d"; done)
	_dsn=$(printf '%s\n' "$_dsn" | awk 'NF && $0 ~ /^[a-z0-9.-]+$/ {print}' | sort -u | head -n 200)
	{
		printf '# kids-remote block dnsmasq snippet（自动生成；0600）\n'
		for _d in $_dsn; do printf 'address=/%s/0.0.0.0\n' "$_d"; done
	} >"$BLOCK_DNSMASQ_CONF.tmp.$$" 2>/dev/null || {
		rm -f "$BLOCK_DNSMASQ_CONF.tmp.$$" 2>/dev/null; block_restore_bak "$_bak"; rm -rf "$_bak"; return 1005
	}
	chmod 600 "$BLOCK_DNSMASQ_CONF.tmp.$$" 2>/dev/null || true
	mv -f "$BLOCK_DNSMASQ_CONF.tmp.$$" "$BLOCK_DNSMASQ_CONF" 2>/dev/null || {
		rm -f "$BLOCK_DNSMASQ_CONF.tmp.$$" 2>/dev/null; block_restore_bak "$_bak"; rm -rf "$_bak"; return 1005
	}
	# dnsmasq 安装 + reload（F08：写入后不 reload 会等到重启才生效）
	_need_reload=0
	if [ -n "$_dns_dir" ]; then
		if [ ! -f "$_dns_dir/kids-remote-block.conf" ] || ! cmp -s "$BLOCK_DNSMASQ_CONF" "$_dns_dir/kids-remote-block.conf"; then
			if cp -f "$BLOCK_DNSMASQ_CONF" "$_dns_dir/kids-remote-block.conf" 2>/dev/null &&
				chmod 600 "$_dns_dir/kids-remote-block.conf" 2>/dev/null; then
				_need_reload=1
			else
				log_warn 'block: dnsmasq snippet install failed (nft blocking still active)'
			fi
		fi
	fi
	if [ "$_need_reload" = 1 ]; then
		block_dnsmasq_reload
	fi
	# nft 原子应用
	state_init >/dev/null 2>&1 || true
	state_load
	state_apply_policy "$S_STATE"
	_rc=$?
	if [ "$_rc" -ne 0 ]; then
		log_err 'block: nft apply failed, rolling back block lists/block-ips/dnsmasq'
		block_restore_bak "$_bak"
		# 已 reload 过新规则：回滚文件后必须再次 reload，避免运行中的 dnsmasq 仍持有新黑洞
		[ "$_need_reload" = 1 ] && block_dnsmasq_reload
		rm -rf "$_bak" 2>/dev/null
		return 1005
	fi
	rm -rf "$_bak" 2>/dev/null
	if [ -r "$KIDS_LIB_DIR/event.sh" ]; then
		event_emit app_block low "{\"apps\":$([ -n "$(block_state_list apps)" ] && printf true || printf false),\"categories\":$([ -n "$(block_state_list categories)" ] && printf true || printf false),\"domains\":$([ -n "$(block_state_list domains)" ] && printf true || printf false)}" 'app_block' >/dev/null 2>&1 || true
	fi
	return 0
}

block_expire() {
	block_ensure || return 0
	block_clock_state
	_changed=0
	for _type in apps categories domains; do
		_f=$(block_file "$_type")
		[ -s "$_f" ] || continue
		# F23：校时后按 mono 剩余对齐墙钟到期；未校时按 mono 到期点；删除到期项
		awk -v now="$_blk_now" -v mono="$_blk_mono" -v synced="$_blk_synced" '
			function isexp(ex, exm, mat) {
				if (exm > 0 && mat > 0 && mono < mat) exm = 0
				if (synced == 1) {
					if (exm > 0) {
						rem = exm - mono
						if (rem <= 0) return 1
						if (ex == 0 || ex - now > rem + 5 || ex - now < rem - 5) ex = now + rem
					}
					return (ex != 0 && now >= ex)
				}
				if (exm > 0) return (mono >= exm)
				return (ex != 0 && now >= ex)
			}
			NF >= 2 {
				key = $1; ex = $2 + 0; exm = $3 + 0; mat = $4 + 0
				if (exm > 0 && mat > 0 && mono < mat) { exm = 0; mat = 0 }
				if (synced == 1 && exm > 0) {
					rem = exm - mono
					want = now + rem; if (want < 1) want = 1
					if (rem <= 0) ex = 1
					else if (ex == 0 || ex - now > rem + 5 || ex - now < rem - 5) ex = want
				}
				if (!isexp(ex, exm, mat)) print key, ex, exm, mat
			}' "$_f" >"$_f.tmp.$$" 2>/dev/null
		if ! cmp -s "$_f" "$_f.tmp.$$" 2>/dev/null; then
			mv -f "$_f.tmp.$$" "$_f" 2>/dev/null && _changed=1
		else
			rm -f "$_f.tmp.$$" 2>/dev/null
		fi
	done
	[ "$_changed" = 1 ] && block_render >/dev/null 2>&1 || true
	return 0
}
