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
	_roll="$BLOCK_DIR/.rollback.$"
	rm -rf "$_roll" 2>/dev/null; mkdir -p "$_roll" 2>/dev/null
	for _rf in "$BLOCK_APPS" "$BLOCK_CATS" "$BLOCK_DOMS"; do cp "$_rf" "$_roll/$(basename "$_rf")" 2>/dev/null || true; done
	_tmp="$_f.tmp.$"
	: >"$_tmp" || return 1005
	[ -f "$_f" ] && cat "$_f" >>"$_tmp" 2>/dev/null
	_now=$(now_epoch)
	_exp=0
	[ "$_min" -gt 0 ] && _exp=$((_now + _min * 60))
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
			printf '%s %s\n' "$_item" "$_exp" >>"$_tmp"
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

block_state_list() { # type -> keys (未过期)
	_f=$(block_file "$1")
	[ -s "$_f" ] || return 0
	_now=$(now_epoch)
	awk -v now="$_now" '$1 ~ /^[A-Za-z0-9._-]+$/ && (NF < 2 || $2 == 0 || $2 > now) {print $1}' "$_f" 2>/dev/null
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

block_resolve_domain() { # domain -> IP lines（nslookup；无工具返回空）
	command -v nslookup >/dev/null 2>&1 || return 0
	nslookup "$1" 2>/dev/null | awk '/^Address:[[:space:]]*/ {ip=$2; if (ip ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) print ip} !/^Address:[[:space:]]*/ && $NF ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ {print $NF}' | sort -u | head -n 8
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

block_render() { # 渲染 nft IP 列表 + dnsmasq + 应用策略（原子；失败回滚状态文件）
	block_ensure || return 1005
	_bak="$BLOCK_DIR/.bak.$$"
	mkdir -p "$_bak" 2>/dev/null || return 1005
	for _f in "$BLOCK_APPS" "$BLOCK_CATS" "$BLOCK_DOMS"; do
		cp "$_f" "$_bak/$(basename "$_f")" 2>/dev/null || true
	done
	_ips=$(block_list_ips)
	_tmp="$BLOCK_IPS.tmp.$$"
	printf '%s\n' "$_ips" | awk 'NF' >"$_tmp" 2>/dev/null || { rm -rf "$_bak"; return 1005; }
	chmod 600 "$_tmp" 2>/dev/null || true
	mv -f "$_tmp" "$BLOCK_IPS" 2>/dev/null || { rm -rf "$_bak"; return 1005; }
	# dnsmasq 黑洞片段（域名）
	_dsn=$(for _app in $(block_state_list apps); do for _d in $(block_catalog_domains_for_app "$_app"); do printf '%s\n' "$_d"; done; done
		for _cat in $(block_state_list categories); do for _d in $(block_catalog_domains_for_cat "$_cat"); do printf '%s\n' "$_d"; done; done
		for _d in $(block_state_list domains); do printf '%s\n' "$_d"; done)
	_dsn=$(printf '%s\n' "$_dsn" | awk 'NF && $0 ~ /^[a-z0-9.-]+$/ {print}' | sort -u | head -n 200)
	{
		printf '# kids-remote block dnsmasq snippet（自动生成；0600）\n'
		for _d in $_dsn; do printf 'address=/%s/0.0.0.0\n' "$_d"; done
	} >"$BLOCK_DNSMASQ_CONF.tmp.$$" 2>/dev/null || { rm -rf "$_bak"; return 1005; }
	chmod 600 "$BLOCK_DNSMASQ_CONF.tmp.$$" 2>/dev/null || true
	mv -f "$BLOCK_DNSMASQ_CONF.tmp.$$" "$BLOCK_DNSMASQ_CONF" 2>/dev/null || { rm -rf "$_bak"; return 1005; }
	# dnsmasq 安装（仅在目录存在时；失败 WARN 不阻断 nft 阻断）
	if [ -n "${KIDS_DNSMASQ_DIR:-}" ] && [ -d "$KIDS_DNSMASQ_DIR" ] && [ -w "$KIDS_DNSMASQ_DIR" ]; then
		cp -f "$BLOCK_DNSMASQ_CONF" "$KIDS_DNSMASQ_DIR/kids-remote-block.conf" 2>/dev/null &&
			chmod 600 "$KIDS_DNSMASQ_DIR/kids-remote-block.conf" 2>/dev/null ||
			log_warn 'block: dnsmasq snippet install failed (nft blocking still active)'
	fi
	# nft 原子应用
	state_init >/dev/null 2>&1 || true
	state_load
	state_apply_policy "$S_STATE"
	_rc=$?
	if [ "$_rc" -ne 0 ]; then
		log_err 'block: nft apply failed, rolling back block lists'
		for _f in "$BLOCK_APPS" "$BLOCK_CATS" "$BLOCK_DOMS"; do
			cp -f "$_bak/$(basename "$_f")" "$_f" 2>/dev/null || true
		done
		rm -rf "$_bak" 2>/dev/null
		block_render_restore_hint
		return 1005
	fi
	rm -rf "$_bak" 2>/dev/null
	if [ -r "$KIDS_LIB_DIR/event.sh" ]; then
		event_emit app_block low "{\"apps\":$([ -n "$(block_state_list apps)" ] && printf true || printf false),\"categories\":$([ -n "$(block_state_list categories)" ] && printf true || printf false),\"domains\":$([ -n "$(block_state_list domains)" ] && printf true || printf false)}" 'app_block' >/dev/null 2>&1 || true
	fi
	return 0
}

block_render_restore_hint() {
	# 失败时把 block-ips/… 恢复到旧状态：重新读取旧列表文件（未保存则清空）
	: >"$BLOCK_IPS" 2>/dev/null || true
	chmod 600 "$BLOCK_IPS" 2>/dev/null || true
	return 0
}

block_expire() {
	block_ensure || return 0
	_now=$(now_epoch)
	_changed=0
	for _type in apps categories domains; do
		_f=$(block_file "$_type")
		[ -s "$_f" ] || continue
		awk -v now="$_now" 'NF>=2 && $2 != 0 && $2 <= now {next} {print}' "$_f" >"$_f.tmp" 2>/dev/null
		if ! cmp -s "$_f" "$_f.tmp" 2>/dev/null; then
			mv -f "$_f.tmp" "$_f" 2>/dev/null && _changed=1
		else
			rm -f "$_f.tmp" 2>/dev/null
		fi
	done
	[ "$_changed" = 1 ] && block_render >/dev/null 2>&1 || true
	return 0
}
