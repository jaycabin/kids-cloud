#!/bin/sh
# 输出设备绑定二维码内容（供产线/标签打印；不含换行之外的控制字符）
# 格式：kidscloud://pair?v=1&d=<device_id>&k=<pair_key>&i=<lan_ip>
DEV=$(uci -q get kids-remote.main.device_id 2>/dev/null)
KEY=$(uci -q get kids-remote.main.pair_key 2>/dev/null)
[ -n "$KEY" ] || KEY=$(cat /etc/kids-remote/pair_key 2>/dev/null)
LAN=$(ip -4 -o addr show br-lan 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1)
printf 'kidscloud://pair?v=1&d=%s&k=%s&i=%s\n' "$DEV" "$KEY" "$LAN"
