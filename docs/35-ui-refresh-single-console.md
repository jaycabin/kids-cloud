# 35 · 答题页 UI 重做 + 管理台原生合并（移除 LuCI）

日期：2026-12-15

## 为什么之前有两个后台

- **自研管理台**（`/`，80 端口）：产品化界面，概览/网络/Wi-Fi/答题/年级/云端/日志/系统。
- **LuCI**（`/cgi-bin/luci/`）：OpenWrt 原生后台，防火墙、DHCP/DNS、路由、软件包、刷机/备份等。

本批不再 iframe 嵌入，而是把需要的 LuCI 功能**原生实现进自研管理台**，并从镜像中**移除 LuCI 软件包**：

- `packages-common.txt` 删除 `luci*` 包；镜像不再含 `/cgi-bin/luci`（实测 `opkg list-installed | grep -ci luci` = 0）
- 管理台「高级设置」改为原生页面（`advanced.js` + `sysops.sh` + admin 新 op）

## 原生高级设置功能

| 页面 | 后端 op | 说明 |
|---|---|---|
| 防火墙与端口转发 | `fw.get` / `fw.redirect.add` / `fw.redirect.del` | 显示默认策略、zones；端口转发列表/新增/删除（DNAT） |
| DHCP 与 DNS | `dhcp.get` / `dhcp.set` / `dhcp.host.add` / `dhcp.host.del` | 地址池/租期/本地域名；静态租约（MAC→IP） |
| 接口与路由 | `net.get` / `net.lan.set` | LAN IP/掩码、WAN 协议、地址、路由表 |
| 软件包 | `pkg.list` / `pkg.install` / `pkg.remove` / `pkg.update` | 已安装列表、搜索、安装/卸载、更新源 |
| 服务 | `svc.list` / `svc.set` | init.d 服务启停（开机启动） |
| 系统信息 | `system.get` / `system.set` | 主机名、时区、NTP 服务器 |
| 网络诊断 | `diag.ping` | 1/3/5 次 Ping |

所有写操作做参数校验，非法输入返回 400（`invalid_ip`/`invalid_mac`/`invalid_host` 等）；UCI 修改后重载对应服务。

## 答题页 UI 重做（上一轮已完成，保留）

- 新视觉：渐变+光晕背景、玻璃卡片、圆角 24px、蓝色主色、移动端适配
- 开始页 / 答题页（进度条、A–D 选项卡片、上/下一题）/ 结果页（图标动画、分数、倒计时）
- 仅改 `index.html` / `style.css`，保留原元素 ID/class；`app.js` 判题逻辑、textContent 渲染与安全约束未动

## VM 实测（镜像 sha256 `ff0c828f…`）

```
fw.get / add / listed / bad-ip rejected / del                  PASS
dhcp.get / set / host.add / listed / bad-mac rejected / del   PASS
net.get / bad-ip rejected                                      PASS
pkg.list / bad-package rejected                                PASS
svc.list / svc.set toggle                                      PASS
system.get / set / updated / restored                          PASS
diag.ping / bad-host rejected                                  PASS
RESULT pass=24 fail=0
```

截图：`build/out/showcase/console-advanced.png`、`portal-start.png`、`portal-quiz.png`

## 未纳入原生页（因此随 LuCI 一起移除）

- 固件刷写/备份恢复、挂载点、计划任务(cron)、多 WAN/复杂 VLAN、DDNS、UPnP 等长尾页面
- 若后续需要，可按同一模式追加原生 op + 页面；当前产品的网络/Wi-Fi/防火墙/DHCP/软件包/服务/系统/诊断已覆盖
