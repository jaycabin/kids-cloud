# sysops.sh - 原生系统管理操作（替代 LuCI：防火墙/DHCP/接口/软件包/服务/系统/诊断）
# 所有函数把 JSON 片段写到 stdout；校验失败设置 SYS_ERR 并返回 1。

sys_valid_ipv4() {
	case "${1:-}" in '' | *[!0-9.]*) return 1 ;; esac
	printf '%s' "$1" | awk -F. 'NF!=4{exit 1} {for(i=1;i<=4;i++){if($i=="" || $i<0 || $i>255) exit 1}}'
}
sys_valid_mac() { printf '%s' "$1" | grep -Eq '^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$'; }
sys_valid_port() {
	case "$1" in *-*) _a=${1%-*}; _b=${1#*-}; case "$_a$_b" in '' | *[!0-9]*) return 1 ;; esac; [ "$_a" -ge 1 ] && [ "$_b" -le 65535 ] && [ "$_a" -le "$_b" ] ;; *) case "$1" in '' | *[!0-9]*) return 1 ;; esac; [ "$1" -ge 1 ] && [ "$1" -le 65535 ] ;; esac
}
sys_valid_zone() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9_]{1,16}$'; }
sys_valid_leasetime() { printf '%s' "$1" | grep -Eq '^([0-9]+[smhdw]?|infinite)$'; }
sys_valid_domain() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9.-]{1,63}$'; }

# 防火墙：默认策略 + zones + redirects
fw_get_json() {
	printf '"firewall":{"input":"%s","output":"%s","forward":"%s"' "$(esc "$(uci -q get firewall.@defaults[0].input || echo ACCEPT)")" "$(esc "$(uci -q get firewall.@defaults[0].output || echo ACCEPT)")" "$(esc "$(uci -q get firewall.@defaults[0].forward || echo REJECT)")"
	printf ',"zones":['
	_zf=1
	for _z in $(uci show firewall 2>/dev/null | sed -n 's/^\(firewall\.[^=.]*\)=zone$/\1/p'); do
		[ "$_zf" = 1 ] || printf ','
		printf '{"id":"%s","name":"%s","network":"%s","input":"%s","output":"%s","forward":"%s"}' "$(esc "$_z")" "$(esc "$(uci -q get "$_z.name")")" "$(esc "$(uci -q get "$_z.network")")" "$(esc "$(uci -q get "$_z.input")")" "$(esc "$(uci -q get "$_z.output")")" "$(esc "$(uci -q get "$_z.forward")")"
		_zf=0
	done
	printf ']'
	printf ',"redirects":['
	_rf=1
	for _r in $(uci show firewall 2>/dev/null | sed -n 's/^\(firewall\.[^=.]*\)=redirect$/\1/p'); do
		[ "$_rf" = 1 ] || printf ','
		printf '{"id":"%s","name":"%s","proto":"%s","src":"%s","dest":"%s","src_dport":"%s","dest_ip":"%s","dest_port":"%s","enabled":"%s"}' "$(esc "$_r")" "$(esc "$(uci -q get "$_r.name")")" "$(esc "$(uci -q get "$_r.proto")")" "$(esc "$(uci -q get "$_r.src")")" "$(esc "$(uci -q get "$_r.dest")")" "$(esc "$(uci -q get "$_r.src_dport")")" "$(esc "$(uci -q get "$_r.dest_ip")")" "$(esc "$(uci -q get "$_r.dest_port")")" "$(esc "$(uci -q get "$_r.enabled")")"
		_rf=0
	done
	printf ']'
	printf '}'
}

fw_redirect_add() {
	_n=$(jget '@.name'); _proto=$(jget '@.proto'); _src=$(jget '@.src'); _dest=$(jget '@.dest'); _sport=$(jget '@.src_dport'); _ip=$(jget '@.dest_ip'); _dport=$(jget '@.dest_port')
	[ -n "$_n" ] || _n='port-forward'
	printf '%s' "$_n" | grep -Eq '^[A-Za-z0-9_. -]{1,32}$' || { SYS_ERR='invalid_name'; return 1; }
	case "$_proto" in tcp | udp | tcpudp) ;; *) SYS_ERR='invalid_proto'; return 1 ;; esac
	sys_valid_zone "$_src" || { SYS_ERR='invalid_src'; return 1; }
	sys_valid_zone "$_dest" || { SYS_ERR='invalid_dest'; return 1; }
	sys_valid_port "$_sport" || { SYS_ERR='invalid_src_dport'; return 1; }
	sys_valid_ipv4 "$_ip" || { SYS_ERR='invalid_dest_ip'; return 1; }
	[ -z "$_dport" ] || sys_valid_port "$_dport" || { SYS_ERR='invalid_dest_port'; return 1; }
	[ -z "$_dport" ] && _dport=$_sport
	uci -q add firewall redirect >/dev/null 2>&1 || { SYS_ERR='write_failed'; return 1; }
	_sec=$(uci show firewall 2>/dev/null | sed -n 's/^\(firewall\.[^=.]*\)=redirect$/\1/p' | tail -n 1)
	[ -n "$_sec" ] || { SYS_ERR='write_failed'; return 1; }
	uci set "$_sec.name=$_n"
	uci set "$_sec.target=DNAT"
	uci set "$_sec.src=$_src"
	uci set "$_sec.src_dport=$_sport"
	uci set "$_sec.dest=$_dest"
	uci set "$_sec.dest_ip=$_ip"
	uci set "$_sec.dest_port=$_dport"
	uci set "$_sec.proto=$_proto"
	uci set "$_sec.enabled=1"
	uci commit firewall || { SYS_ERR='write_failed'; return 1; }
	( sleep 1; /etc/init.d/firewall reload ) >/dev/null 2>&1 &
	return 0
}

fw_redirect_del() {
	_id=$(jget '@.id')
	printf '%s' "$_id" | grep -Eq '^firewall\.[A-Za-z0-9_]+$|^firewall\.@redirect\[[0-9]+\]$' || { SYS_ERR='invalid_id'; return 1; }
	[ "$(uci -q get "$_id" 2>/dev/null)" = 'redirect' ] || { SYS_ERR='not_found'; return 1; }
	uci delete "$_id" >/dev/null 2>&1 || { SYS_ERR='write_failed'; return 1; }
	uci commit firewall || { SYS_ERR='write_failed'; return 1; }
	( sleep 1; /etc/init.d/firewall reload ) >/dev/null 2>&1 &
	return 0
}

# DHCP / DNS
dhcp_get_json() {
	printf '"dhcp":{"interface":"%s","start":"%s","limit":"%s","leasetime":"%s","domain":"%s","dnsmasq_servers":"%s"' "$(esc "$(uci -q get dhcp.lan.interface || echo lan)")" "$(esc "$(uci -q get dhcp.lan.start || echo 100)")" "$(esc "$(uci -q get dhcp.lan.limit || echo 150)")" "$(esc "$(uci -q get dhcp.lan.leasetime || echo 12h)")" "$(esc "$(uci -q get dhcp.@dnsmasq[0].domain || echo lan)")" "$(esc "$(uci -q get dhcp.@dnsmasq[0].server 2>/dev/null || true)")"
	printf ',"hosts":['
	_hf=1
	for _h in $(uci show dhcp 2>/dev/null | sed -n 's/^\(dhcp\.[^=.]*\)=host$/\1/p'); do
		[ "$_hf" = 1 ] || printf ','
		printf '{"id":"%s","name":"%s","mac":"%s","ip":"%s"}' "$(esc "$_h")" "$(esc "$(uci -q get "$_h.name")")" "$(esc "$(uci -q get "$_h.mac")")" "$(esc "$(uci -q get "$_h.ip")")"
		_hf=0
	done
	printf ']'
	printf '}'
}

dhcp_set() {
	_st=$(jget '@.start'); _li=$(jget '@.limit'); _lt=$(jget '@.leasetime'); _dm=$(jget '@.domain')
	[ -n "$_st$_li$_lt$_dm" ] || { SYS_ERR='invalid_payload'; return 1; }
	if [ -n "$_st" ]; then case "$_st" in '' | *[!0-9]*) SYS_ERR='invalid_start'; return 1 ;; esac; [ "$_st" -ge 1 ] && [ "$_st" -le 250 ] || { SYS_ERR='invalid_start'; return 1; }; fi
	if [ -n "$_li" ]; then case "$_li" in '' | *[!0-9]*) SYS_ERR='invalid_limit'; return 1 ;; esac; [ "$_li" -ge 1 ] && [ "$_li" -le 250 ] || { SYS_ERR='invalid_limit'; return 1; }; fi
	if [ -n "$_lt" ]; then sys_valid_leasetime "$_lt" || { SYS_ERR='invalid_leasetime'; return 1; }; fi
	if [ -n "$_dm" ]; then sys_valid_domain "$_dm" || { SYS_ERR='invalid_domain'; return 1; }; fi
	[ -n "$_st" ] && uci set "dhcp.lan.start=$_st"
	[ -n "$_li" ] && uci set "dhcp.lan.limit=$_li"
	[ -n "$_lt" ] && uci set "dhcp.lan.leasetime=$_lt"
	[ -n "$_dm" ] && uci set "dhcp.@dnsmasq[0].domain=$_dm"
	uci commit dhcp || { SYS_ERR='write_failed'; return 1; }
	( sleep 1; /etc/init.d/dnsmasq reload ) >/dev/null 2>&1 &
	return 0
}

dhcp_host_add() {
	_n=$(jget '@.name'); _m=$(jget '@.mac'); _ip=$(jget '@.ip')
	printf '%s' "$_n" | grep -Eq '^[A-Za-z0-9_.-]{1,32}$' || { SYS_ERR='invalid_name'; return 1; }
	_m=$(printf '%s' "$_m" | tr 'A-F' 'a-f')
	sys_valid_mac "$_m" || { SYS_ERR='invalid_mac'; return 1; }
	sys_valid_ipv4 "$_ip" || { SYS_ERR='invalid_ip'; return 1; }
	uci -q add dhcp host >/dev/null 2>&1 || { SYS_ERR='write_failed'; return 1; }
	_sec=$(uci show dhcp 2>/dev/null | sed -n 's/^\(dhcp\.[^=.]*\)=host$/\1/p' | tail -n 1)
	[ -n "$_sec" ] || { SYS_ERR='write_failed'; return 1; }
	uci set "$_sec.name=$_n"
	uci set "$_sec.mac=$_m"
	uci set "$_sec.ip=$_ip"
	uci commit dhcp || { SYS_ERR='write_failed'; return 1; }
	( sleep 1; /etc/init.d/dnsmasq reload ) >/dev/null 2>&1 &
	return 0
}

dhcp_host_del() {
	_id=$(jget '@.id')
	printf '%s' "$_id" | grep -Eq '^dhcp\.[A-Za-z0-9_]+$|^dhcp\.@host\[[0-9]+\]$' || { SYS_ERR='invalid_id'; return 1; }
	[ "$(uci -q get "$_id" 2>/dev/null)" = 'host' ] || { SYS_ERR='not_found'; return 1; }
	uci delete "$_id" >/dev/null 2>&1 || { SYS_ERR='write_failed'; return 1; }
	uci commit dhcp || { SYS_ERR='write_failed'; return 1; }
	( sleep 1; /etc/init.d/dnsmasq reload ) >/dev/null 2>&1 &
	return 0
}

# 接口与路由
net_get_json() {
	printf '"lan":{"ipaddr":"%s","netmask":"%s"},"wan":{"proto":"%s","ifname":"%s"}' "$(esc "$(uci -q get network.lan.ipaddr || echo 192.168.1.1)")" "$(esc "$(uci -q get network.lan.netmask || echo 255.255.255.0)")" "$(esc "$(uci -q get network.wan.proto || echo dhcp)")" "$(esc "$(uci -q get network.wan.ifname || echo eth1)")"
	printf ',"routes":['
	_r1=1
	ip route 2>/dev/null | while IFS= read -r _line; do
		[ -n "$_line" ] || continue
		[ "$_r1" = 1 ] || printf ','
		printf '"%s"' "$(esc "$_line")"
		_r1=0
	done
	printf ']'
	printf ',"addrs":['
	_a1=1
	ip -4 addr show 2>/dev/null | awk '/^[0-9]+: /{ifn=$2} /inet /{print ifn" "$2}' | while read -r _ifn _addr; do
		[ "$_a1" = 1 ] || printf ','
		printf '{"iface":"%s","addr":"%s"}' "$(esc "$_ifn")" "$(esc "$_addr")"
		_a1=0
	done
	printf ']'
}

net_set_json() {
	_get=$(jget '@.get')
	if [ -n "$_get" ]; then return 0; fi
	_ip=$(jget '@.ip'); _mask=$(jget '@.netmask')
	[ -n "$_ip" ] || { SYS_ERR='invalid_ip'; return 1; }
	sys_valid_ipv4 "$_ip" || { SYS_ERR='invalid_ip'; return 1; }
	[ -z "$_mask" ] && _mask=255.255.255.0
	sys_valid_ipv4 "$_mask" || { SYS_ERR='invalid_netmask'; return 1; }
	uci set "network.lan.ipaddr=$_ip"
	uci set "network.lan.netmask=$_mask"
	uci commit network || { SYS_ERR='write_failed'; return 1; }
	( sleep 2; /etc/init.d/network reload ) >/dev/null 2>&1 &
	return 0
}

# 软件包
pkg_list_json() {
	printf '"packages":['
	opkg list-installed 2>/dev/null | awk -F ' - ' '{gsub(/\\/, "\\\\", $1); gsub(/"/, "\\\"", $1); gsub(/\\/, "\\\\", $2); gsub(/"/, "\\\"", $2); printf "%s{\"name\":\"%s\",\"version\":\"%s\"}", (n++ ? "," : ""), $1, $2}'
	printf ']'
}

pkg_run() { # action name
	_act=$1; _name=$2
	printf '%s' "$_name" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._+-]{0,59}$' || { SYS_ERR='invalid_package'; return 1; }
	case "$_act" in install | remove) ;; *) SYS_ERR='invalid_action'; return 1 ;; esac
	_opkg_act=$_act
	_out=$(opkg "$_act" "$_name" 2>&1)
	_rc=$?
	_out=$(printf '%s' "$_out" | tail -n 6)
	SYS_OUT=$(printf '%s' "$_out" | tr '\n' '|')
	[ "$_rc" = 0 ] || { SYS_ERR='opkg_failed'; return 1; }
	return 0
}

# 服务（init.d）
svc_list_json() {
	printf '"services":['
	_sf=1
	for _s in /etc/init.d/*; do
		[ -f "$_s" ] || continue
		_sn=${_s##*/}
		_en=false
		ls /etc/rc.d/S*"$_sn" >/dev/null 2>&1 && _en=true
		[ "$_sf" = 1 ] || printf ','
		printf '{"name":"%s","enabled":%s}' "$(esc "$_sn")" "$_en"
		_sf=0
	done
	printf ']'
}

svc_set() {
	_n=$(jget '@.name'); _en=$(jget '@.enabled')
	printf '%s' "$_n" | grep -Eq '^[A-Za-z0-9_.-]{1,48}$' || { SYS_ERR='invalid_service'; return 1; }
	[ -x "/etc/init.d/$_n" ] || { SYS_ERR='not_found'; return 1; }
	case "$_en" in 1 | true) /etc/init.d/"$_n" enable >/dev/null 2>&1 || { SYS_ERR='write_failed'; return 1; } ;; 0 | false) /etc/init.d/"$_n" disable >/dev/null 2>&1 || { SYS_ERR='write_failed'; return 1; } ;; *) SYS_ERR='invalid_enabled'; return 1 ;; esac
	return 0
}

# 系统信息（主机名/时区/NTP）
system_get_json() {
	printf '"hostname":"%s","timezone":"%s","zonename":"%s","ntp":"%s","localtime":"%s","kernel":"%s"' "$(esc "$(uci -q get system.@system[0].hostname || echo OpenWrt)")" "$(esc "$(uci -q get system.@system[0].timezone || echo UTC)")" "$(esc "$(uci -q get system.@system[0].zonename || echo UTC)")" "$(esc "$(uci -q get system.ntp.server 2>/dev/null || true)")" "$(esc "$(date 2>/dev/null || true)")" "$(esc "$(uname -r 2>/dev/null || true)")"
}

system_set() {
	_h=$(jget '@.hostname'); _tz=$(jget '@.timezone'); _zn=$(jget '@.zonename'); _ntp=$(jget '@.ntp')
	[ -n "$_h$_tz$_zn$_ntp" ] || { SYS_ERR='invalid_payload'; return 1; }
	if [ -n "$_h" ]; then printf '%s' "$_h" | grep -Eq '^[A-Za-z0-9-]{1,63}$' || { SYS_ERR='invalid_hostname'; return 1; }; fi
	if [ -n "$_tz" ]; then printf '%s' "$_tz" | grep -Eq '^[A-Za-z0-9_+/-]{1,40}$' || { SYS_ERR='invalid_timezone'; return 1; }; fi
	if [ -n "$_zn" ]; then printf '%s' "$_zn" | grep -Eq '^[A-Za-z0-9_+/-]{1,40}$' || { SYS_ERR='invalid_zonename'; return 1; }; fi
	if [ -n "$_ntp" ]; then
		case "$_ntp" in *[!A-Za-z0-9._\ -]*) SYS_ERR='invalid_ntp'; return 1 ;; esac
		_cnt=$(printf '%s' "$_ntp" | wc -w)
		[ "$_cnt" -le 4 ] || { SYS_ERR='invalid_ntp'; return 1; }
	fi
	[ -n "$_h" ] && uci set "system.@system[0].hostname=$_h"
	[ -n "$_tz" ] && uci set "system.@system[0].timezone=$_tz"
	[ -n "$_zn" ] && uci set "system.@system[0].zonename=$_zn"
	[ -n "$_ntp" ] && uci set "system.ntp.server=$_ntp"
	uci commit system || { SYS_ERR='write_failed'; return 1; }
	[ -n "$_h" ] && hostname "$_h" 2>/dev/null
	( sleep 1; /etc/init.d/sysntpd restart ) >/dev/null 2>&1 &
	return 0
}

# 诊断 ping
diag_ping_json() {
	_host=$(jget '@.host'); _cnt=$(jget '@.count')
	printf '%s' "$_host" | grep -Eq '^[A-Za-z0-9.:-]{1,64}$' || { SYS_ERR='invalid_host'; return 1; }
	[ -z "$_cnt" ] && _cnt=3
	case "$_cnt" in '' | *[!0-9]*) SYS_ERR='invalid_count'; return 1 ;; esac
	[ "$_cnt" -ge 1 ] && [ "$_cnt" -le 5 ] || { SYS_ERR='invalid_count'; return 1; }
	_out=$(ping -c "$_cnt" -W 2 "$_host" 2>&1)
	printf '"output":"%s"' "$(esc_nl "$_out")"
}
