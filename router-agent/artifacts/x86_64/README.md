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
- LuCI 系统后台（中文）：`http://<LAN IP>/`，root 首次为空密码，登录后提示设置
- kids-remote：agent（MQTT）、答题门户（uhttpd 8080）、nftables 放行/阻断、watchdog
- 本地直连 API：`/cgi-bin/api`（配对、状态、指令）
- 分年级题库：`/etc/kids-remote/banks/questions.gN.json`
- 依赖：`mosquitto-client-ssl`、`coreutils-od`、`openssl-util`、`dnsmasq-full`、`uhttpd`

## 默认网络

- LAN：`br-lan`（eth0），`10.10.10.1/24`，DHCP 开
- WAN：`eth1`，DHCP
- 门户：`http://10.10.10.1:8080/`
- 本地 API：`http://10.10.10.1:8080/cgi-bin/api`

## 刷写 / 运行

- 物理机：解压后 `dd` 到硬盘或 U 盘启动。
- Hyper-V：Gen2、关闭 Secure Boot，第一块盘指向转换后的 VHDX（见下）。
- VMware：直接新建虚拟机挂载转换后的 VMDK。

转换示例（在 Linux 上）：

```bash
gunzip -c openwrt-...-combined-efi.img.gz > ow.img
qemu-img convert -f raw -O vhdx ow.img ow.vhdx   # Hyper-V
qemu-img convert -f raw -O vmdk ow.img ow.vmdk   # VMware
```

## 登录

镜像默认**没有** root 密码（和 OpenWrt 官方 x86 镜像一致），SSH 无法直接登录。
需要登录调试时，构建时加测试密码：

```bash
ROOT_PASSWORD=你的密码 ./build-image.sh
```

该密码只写进当次镜像的 `/etc/uci-defaults/97-root-password`，首次启动设置后删除。

## 校验

```bash
sha256sum -c SHA256SUMS
```
