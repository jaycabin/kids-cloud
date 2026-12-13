# x86_64 固件产物

由 `router-agent/build-image.sh` 在 Linux 构建机（OpenWrt 24.10.5 ImageBuilder）产出，构建机为 Ubuntu 24.04 / 20 vCPU / 32 GB。

| 文件 | 用途 |
|---|---|
| `openwrt-24.10.5-x86-64-generic-squashfs-combined-efi.img.gz` | UEFI 启动：Hyper-V Gen2、VMware UEFI、真实 x86 软路由 |
| `openwrt-24.10.5-x86-64-generic-squashfs-combined.img.gz` | 传统 BIOS 启动 |
| `openwrt-24.10.5-x86-64-generic.manifest` | 包清单（核对依赖用） |
| `SHA256SUMS` | 校验和 |

## 镜像里有什么

- OpenWrt 24.10.5（内核 6.6，opkg）
- **自研管理台**（80 端口）：概览、网络、Wi-Fi、答题、年级、云端、日志、系统
- **高级设置（LuCI 全量页面）**：`/cgi-bin/luci`，Material 主题、中文；防火墙/路由/DHCP/软件包/备份刷机等都在这里
- **JSON API**（管理台 / APP / 云端共用）：`/cgi-bin/api`
- kids-remote：agent（MQTT）、答题门户（8080）、nftables 放行/阻断、watchdog
- 分年级题库：`/etc/kids-remote/banks/questions.gN.json`

## 默认网络

- LAN：`br-lan`（eth0），`10.10.10.1/24`，DHCP 开
- WAN：`eth1`，DHCP
- 管理台：`http://10.10.10.1/`
- 答题页：`http://10.10.10.1:8080/`
- API：`http://10.10.10.1/cgi-bin/api?op=...`（也监听 8080 同路径）

## 首次登录

1. 打开 `http://10.10.10.1/`，页面会要求设置管理密码（至少 6 位），也可以点
   **“暂不设置，直接进入”**（局域网开放态，设置密码后空密码失效）。
2. 设置密码后用同一密码登录，拿会话 token。
3. 要用「高级设置（LuCI）」或 SSH：先到管理台「系统」页设置 **root 密码**，然后
   `http://10.10.10.1/cgi-bin/luci/` 用 `root` + 该密码登录。
3. token 同时用于管理台 API、手机 APP 本地直连。

真机带无线时，也可以直接用 Wi-Fi 密码配对（`op=pair`），效果相同。

## 刷写 / 运行

- 物理机：解压后 `dd` 到硬盘或 U 盘启动。
- Hyper-V：Gen2、关闭 Secure Boot，挂转换后的 VHDX。
- VMware：挂转换后的 VMDK。

```bash
gunzip -c openwrt-...-combined-efi.img.gz > ow.img
qemu-img convert -f raw -O vhdx ow.img ow.vhdx   # Hyper-V
qemu-img convert -f raw -O vmdk ow.img ow.vmdk   # VMware
```

镜像默认没有 root 密码（与 OpenWrt 官方一致），SSH 不可直接登录；需要调试时用
`ROOT_PASSWORD=你的密码 ./build-image.sh` 构建测试镜像。

## 校验

```bash
sha256sum -c SHA256SUMS
```
