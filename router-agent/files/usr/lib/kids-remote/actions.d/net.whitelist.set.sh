#!/bin/sh
# =============================================================================
# action: net.whitelist.set — 设置「锁定态仍放行」的目的地白名单（IP/CIDR）
#
# nftables 只能匹配 IP/CIDR，不能匹配域名；因此参数只接受 IPv4/IPv6 地址或
# CIDR。单个 action 设置一条（替换旧白名单）；默认值来自 UCI quiz_whitelist。
# 参数：--cidr X（必填；严格校验字符/结构；绝不拼进 nft 表达式）
# 行为：写 /etc/kids-remote/whitelist.txt（原子），随后按当前状态重放策略
#       （locked/answering 时新白名单立即生效；unlocked 时无需改动转发规则）。
# 退出码：0 成功；1001 参数非法；1005 内部错误
# =============================================================================
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIDS_LIB_DIR=${KIDS_LIB_DIR:-$(dirname -- "$SELF_DIR")}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
. "$KIDS_LIB_DIR/state.sh"

KIDS_DRY_RUN=${KIDS_DRY_RUN:-0}
CIDR=''
while [ $# -gt 0 ]; do
	case "$1" in
		--cidr)
			shift
			CIDR=${1:-}
			[ -n "$CIDR" ] || {
				log_err 'net.whitelist.set: --cidr requires a value'
				exit 1001
			}
			;;
		--dry-run) KIDS_DRY_RUN=1 ;;
		*)
			log_err 'net.whitelist.set: unexpected argument rejected'
			exit 1001
			;;
	esac
	shift
done
export KIDS_DRY_RUN

# 二次校验（即使 agent 已校验也不信任传入参数）
valid_cidr "$CIDR" || {
	log_err 'net.whitelist.set: invalid cidr rejected'
	exit 1001
}

config_load
state_init || exit 1005
state_load
state_snapshot
state_whitelist_set "$CIDR" || exit 1005
state_load
state_policy_commit "$S_STATE" || exit $?
log_info "net.whitelist.set done (state=$S_STATE)"
exit 0
