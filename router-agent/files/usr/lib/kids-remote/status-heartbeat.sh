#!/bin/sh
# 在线状态保活（APP 150s TTL）：订阅进程存活时每 60s 重发 retained online:true。
# 通过 pidof mosquitto_sub 判断 MQTT 连接仍在；agent 进程退出后由 LWT/优雅停止发 offline。
KIDS_LIB_DIR=${KIDS_LIB_DIR:-/usr/lib/kids-remote}
export KIDS_LIB_DIR
. "$KIDS_LIB_DIR/lib.sh"
config_load
[ "${ENABLED:-1}" = 1 ] || exit 0
. "$KIDS_LIB_DIR/pub_status.sh"
trap 'exit 0' TERM INT
while :; do
	if pidof mosquitto_sub >/dev/null 2>&1; then
		status_publish 1 >/dev/null 2>&1 || true
		heartbeat_write
	fi
	sleep 60 2>/dev/null || sleep 60
done
