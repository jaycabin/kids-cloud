# =============================================================================
# kids-remote · OpenWrt package（「答题上网」路由器插件）
#
# 目标平台：OpenWrt 23.05（docs/06 §3.1 / 契约 D10）。纯 shell + procd + UCI，
# 无编译产物，PKGARCH:=all。
#
# 依赖说明：
#   +mosquitto-client-ssl  TLS MQTT 客户端（mosquitto_sub/mosquitto_pub）
#   +jsonfilter            OpenWrt 自带 JSON 解析（validate.sh 使用）
#   +nftables              动作执行（nft -f 固定规则文件）
#   +jshn                  UCI/JSON shell 辅助（OpenWrt 基础库）
#   +ca-bundle             系统根证书兜底（CA 链由 provision 工装写入）
#   +chrony                NTP 校时（契约 §3.2；也可换成 openntpd/busybox ntpd，
#                          见 README「NTP 依赖」一节）
#   +uhttpd                本地答题页（M4b，独立 uhttpd 实例 / CGI；默认关闭）
#   +openssl-util          答题页 HMAC-SHA256 会话令牌（quiz.key，600）
#
# 本目录未在本机用 OpenWrt SDK 构建（环境无 SDK/make），见 README「未验证项」。
#
# 构建（有 SDK 的机器）：
#   cp -r router-agent openwrt/package/kids-remote
#   cd openwrt && make package/kids-remote/compile V=s
# 产物：bin/packages/*/base/kids-remote_<PKG_VERSION>-<PKG_RELEASE>_all.ipk
# =============================================================================

include $(TOPDIR)/rules.mk

PKG_NAME:=kids-remote
PKG_VERSION:=1.3.1
PKG_RELEASE:=1

PKG_LICENSE:=MIT
PKG_MAINTAINER:=kids-cloud project

include $(INCLUDE_DIR)/package.mk

define Package/kids-remote
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Kids quiz-based internet control agent (MQTT + nftables + local quiz portal)
  URL:=https://example.com/kids-cloud
  DEPENDS:=+mosquitto-client-ssl +jsonfilter +nftables +jshn +ca-bundle +chrony +uhttpd +openssl-util +uclient-fetch
  PKGARCH:=all
endef

define Package/kids-remote/description
  「答题上网」路由器代理：MQTT over TLS 长连接订阅 kids/{device_id}/cmd，
  本地校验（时间戳/TTL/id 去重/动作白名单/参数白名单）后执行受控动作
  （答题放行、限时解锁、nftables 断网/放行/白名单），并回 cmd/result。
  另含可选本地答题页（uhttpd CGI，默认关闭）：题库/答案/HMAC 会话/判题/放行
  全部在路由器本地完成（答案不出服务端），通过后调用受控动作 quiz.unlock。
  云端只下发控制指令，不保存答题内容。
endef

# /etc/config/kids-remote 是 UCI 配置，升级保留
define Package/kids-remote/conffiles
/etc/config/kids-remote
/etc/kids-remote/questions.json
endef

define Build/Prepare
endef

define Build/Configure
endef

define Build/Compile
endef

define Package/kids-remote/install
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./files/etc/config/kids-remote $(1)/etc/config/kids-remote

	$(INSTALL_DIR) $(1)/etc/kids-remote
	# 题库含答案：INSTALL_CONF = 0600；opkg conffiles 升级保留用户修改
	$(INSTALL_CONF) ./files/etc/kids-remote/questions.json $(1)/etc/kids-remote/questions.json

	$(INSTALL_DIR) $(1)/etc/uci-defaults
	$(INSTALL_BIN) ./files/etc/uci-defaults/95-kids-quiz-portal $(1)/etc/uci-defaults/95-kids-quiz-portal
	$(INSTALL_BIN) ./files/etc/uci-defaults/96-kids-remote-provision $(1)/etc/uci-defaults/96-kids-remote-provision
	$(INSTALL_BIN) ./files/etc/uci-defaults/97-kids-remote-migrate-v18 $(1)/etc/uci-defaults/97-kids-remote-migrate-v18

	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/etc/init.d/kids-remote $(1)/etc/init.d/kids-remote

	$(INSTALL_DIR) $(1)/usr/lib/kids-remote/actions.d
	$(INSTALL_DATA) ./files/usr/lib/kids-remote/quiz.sh $(1)/usr/lib/kids-remote/quiz.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/lib.sh $(1)/usr/lib/kids-remote/lib.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/mqtt.sh $(1)/usr/lib/kids-remote/mqtt.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/lwt.sh $(1)/usr/lib/kids-remote/lwt.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/validate.sh $(1)/usr/lib/kids-remote/validate.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/state.sh $(1)/usr/lib/kids-remote/state.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/result.sh $(1)/usr/lib/kids-remote/result.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/pub_status.sh $(1)/usr/lib/kids-remote/pub_status.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/agent.sh $(1)/usr/lib/kids-remote/agent.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/watchdog.sh $(1)/usr/lib/kids-remote/watchdog.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/quiz.enable.sh $(1)/usr/lib/kids-remote/actions.d/quiz.enable.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/quiz.disable.sh $(1)/usr/lib/kids-remote/actions.d/quiz.disable.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/quiz.unlock.sh $(1)/usr/lib/kids-remote/actions.d/quiz.unlock.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/quiz.extend.sh $(1)/usr/lib/kids-remote/actions.d/quiz.extend.sh
$(INSTALL_BIN) ./files/usr/lib/kids-remote/genquiz.sh $(1)/usr/lib/kids-remote/genquiz.sh
$(INSTALL_DATA) ./files/usr/lib/kids-remote/genquiz.awk $(1)/usr/lib/kids-remote/genquiz.awk
$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/quiz.policy.set.sh $(1)/usr/lib/kids-remote/actions.d/quiz.policy.set.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/net.block.sh $(1)/usr/lib/kids-remote/actions.d/net.block.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/net.allow.sh $(1)/usr/lib/kids-remote/actions.d/net.allow.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/net.whitelist.set.sh $(1)/usr/lib/kids-remote/actions.d/net.whitelist.set.sh
	# 年级同步（T39）：云端 quiz.grade.set 写 grades.map，portal 按 MAC 选年级题库
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/quiz.grade.set.sh $(1)/usr/lib/kids-remote/actions.d/quiz.grade.set.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/app.block.sh $(1)/usr/lib/kids-remote/actions.d/app.block.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/app.allow.sh $(1)/usr/lib/kids-remote/actions.d/app.allow.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/category.block.sh $(1)/usr/lib/kids-remote/actions.d/category.block.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/category.allow.sh $(1)/usr/lib/kids-remote/actions.d/category.allow.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/net.domain.block.sh $(1)/usr/lib/kids-remote/actions.d/net.domain.block.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/net.domain.allow.sh $(1)/usr/lib/kids-remote/actions.d/net.domain.allow.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/exam.begin.sh $(1)/usr/lib/kids-remote/actions.d/exam.begin.sh
	$(INSTALL_BIN) ./files/usr/lib/kids-remote/actions.d/ota.update.sh $(1)/usr/lib/kids-remote/actions.d/ota.update.sh

	$(INSTALL_DIR) $(1)/usr/share/kids-remote/nft
	$(INSTALL_DATA) ./files/usr/share/kids-remote/nft/blocked.nft $(1)/usr/share/kids-remote/nft/blocked.nft
	$(INSTALL_DATA) ./files/usr/share/kids-remote/nft/allowed.nft $(1)/usr/share/kids-remote/nft/allowed.nft
	# 默认题库参考副本（公开内容）：运行时与用户题库比对，防止默认答案被用于放行
	$(INSTALL_DATA) ./files/usr/share/kids-remote/questions.default.json $(1)/usr/share/kids-remote/questions.default.json
	$(INSTALL_DATA) ./files/usr/share/kids-remote/gcm-ghash.awk $(1)/usr/share/kids-remote/gcm-ghash.awk

	# 本地答题页（M4b，默认关闭）：真实 CGI 在 docroot 之外；www/cgi-bin/quiz 是固定 exec 包装
	$(INSTALL_DIR) $(1)/usr/share/kids-remote/cgi-bin
	$(INSTALL_DATA) ./files/usr/lib/kids-remote/exam.sh $(1)/usr/lib/kids-remote/exam.sh
	$(INSTALL_DATA) ./files/usr/lib/kids-remote/telemetry.sh $(1)/usr/lib/kids-remote/telemetry.sh
	$(INSTALL_DATA) ./files/usr/lib/kids-remote/event.sh $(1)/usr/lib/kids-remote/event.sh
	$(INSTALL_DATA) ./files/usr/lib/kids-remote/block.sh $(1)/usr/lib/kids-remote/block.sh
	$(INSTALL_DATA) ./files/usr/lib/kids-remote/ota.sh $(1)/usr/lib/kids-remote/ota.sh
	$(INSTALL_BIN) ./files/usr/share/kids-remote/cgi-bin/quiz $(1)/usr/share/kids-remote/cgi-bin/quiz
	$(INSTALL_BIN) ./files/usr/share/kids-remote/cgi-bin/exam $(1)/usr/share/kids-remote/cgi-bin/exam
	# 本地 APP 直连 API（T39）：配对/status/受控动作；与 portal 共用 uhttpd
	$(INSTALL_BIN) ./files/usr/share/kids-remote/cgi-bin/api $(1)/usr/share/kids-remote/cgi-bin/api

	$(INSTALL_DIR) $(1)/usr/share/kids-remote/www/cgi-bin
	$(INSTALL_BIN) ./files/usr/share/kids-remote/www/cgi-bin/quiz $(1)/usr/share/kids-remote/www/cgi-bin/quiz
	$(INSTALL_BIN) ./files/usr/share/kids-remote/www/cgi-bin/exam $(1)/usr/share/kids-remote/www/cgi-bin/exam
	$(INSTALL_BIN) ./files/usr/share/kids-remote/www/cgi-bin/api $(1)/usr/share/kids-remote/www/cgi-bin/api
	$(INSTALL_DATA) ./files/usr/share/kids-remote/www/index.html $(1)/usr/share/kids-remote/www/index.html
	$(INSTALL_DATA) ./files/usr/share/kids-remote/www/app.js $(1)/usr/share/kids-remote/www/app.js
	$(INSTALL_DATA) ./files/usr/share/kids-remote/www/style.css $(1)/usr/share/kids-remote/www/style.css
endef

# postinst：创建运行/状态/CA 目录，收紧配置权限，登记 sysupgrade 保留路径。
# 注意：不在包内写入 secret/CA；由 provision 工装在设备上写入（chmod 600）。
# KIDS_SIM_ROOT：仅用于 tools/simulate-install.mjs 的离线生命周期模拟（把写入重定向到
# 临时 rootfs）；生产环境该变量为空，所有路径与行为保持不变。
define Package/kids-remote/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
_R="$${KIDS_SIM_ROOT:-}"
if [ -n "$$_R" ] && [ ! -d "$$_R" ]; then
	echo 'kids-remote postinst: KIDS_SIM_ROOT is not a directory' >&2
	exit 1
fi
mkdir -p "$${_R}/etc/kids-remote" "$${_R}/run/kids-remote"
chmod 700 "$${_R}/etc/kids-remote"
chmod 755 "$${_R}/run/kids-remote"
chmod 600 "$${_R}/etc/config/kids-remote" 2>/dev/null
# sysupgrade 保留：/etc/config/ 本身默认保留；/etc/kids-remote/（CA 链 + 状态 + 题库/key）需登记。
# 等价的手动命令见 README「sysupgrade 保留」。
for _p in /etc/config/kids-remote /etc/kids-remote/client-ca.crt /etc/kids-remote/ota.pub /etc/kids-remote/pair_key /etc/kids-remote/pair.token /etc/kids-remote/quiz.key /etc/kids-remote/questions.json /etc/kids-remote/banks/ /etc/kids-remote/grades.map /etc/kids-remote/ota/ /etc/kids-remote/state.json /etc/kids-remote/whitelist.txt /etc/kids-remote/walled-garden.list /etc/kids-remote/block-ips.list /etc/kids-remote/dnsmasq-block.conf /etc/kids-remote/blocks/ /etc/kids-remote/exam/; do
	grep -qxF "$$_p" "$${_R}/etc/sysupgrade.conf" 2>/dev/null || echo "$$_p" >> "$${_R}/etc/sysupgrade.conf"
done
# 本地答题页运行条件（quiz.key 随机生成 600、题库 600、目录权限）：幂等脚本，
# postinst 与首次启动/sysupgrade 都会走同一份逻辑（/etc/uci-defaults/）。
if [ -n "$$_R" ]; then
	[ -x "$${_R}/etc/uci-defaults/95-kids-quiz-portal" ] && KIDS_SIM_ROOT="$$_R" sh "$${_R}/etc/uci-defaults/95-kids-quiz-portal"
	[ -x "$${_R}/etc/uci-defaults/96-kids-remote-provision" ] && KIDS_SIM_ROOT="$$_R" sh "$${_R}/etc/uci-defaults/96-kids-remote-provision"
else
	[ -x /etc/uci-defaults/95-kids-quiz-portal ] && /etc/uci-defaults/95-kids-quiz-portal
	[ -x /etc/uci-defaults/96-kids-remote-provision ] && /etc/uci-defaults/96-kids-remote-provision
fi
chmod 600 "$${_R}/etc/kids-remote/questions.json" 2>/dev/null
# 目录结构就绪后启用服务（首次 provision 前 enabled=0 也不会有副作用）
if [ -n "$$_R" ]; then
	[ -x "$${_R}/etc/init.d/kids-remote" ] && KIDS_SIM_ROOT="$$_R" sh "$${_R}/etc/init.d/kids-remote" enable 2>/dev/null
else
	[ -x /etc/init.d/kids-remote ] && /etc/init.d/kids-remote enable 2>/dev/null
fi
exit 0
endef

define Package/kids-remote/prerm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
_R="$${KIDS_SIM_ROOT:-}"
if [ -n "$$_R" ]; then
	[ -x "$${_R}/etc/init.d/kids-remote" ] && KIDS_SIM_ROOT="$$_R" sh "$${_R}/etc/init.d/kids-remote" stop 2>/dev/null || true
	[ -x "$${_R}/etc/init.d/kids-remote" ] && KIDS_SIM_ROOT="$$_R" sh "$${_R}/etc/init.d/kids-remote" disable 2>/dev/null || true
else
	/etc/init.d/kids-remote stop 2>/dev/null || true
	/etc/init.d/kids-remote disable 2>/dev/null || true
fi
exit 0
endef

define Package/kids-remote/postrm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
_R="$${KIDS_SIM_ROOT:-}"
# 卸载：清理运行时目录（/run 可安全删除）；/etc/kids-remote 与 UCI 配置（conffiles）保留，
# 需要彻底清理时执行 README「卸载」中的手动步骤。
rm -rf "$${_R}/run/kids-remote" 2>/dev/null || true
exit 0
endef

$(eval $(call BuildPackage,kids-remote))
