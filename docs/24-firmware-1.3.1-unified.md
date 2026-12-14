# 24 · 1.3.1「console」统一版：合并与修复交付

> 日期：2026-12-14。基线：`main` `bb245d7`（router 1.3.1 + console UI + 全中文 LuCI）。
> 本分支：`release/1.3.1-console-unified`；在 1.3.1 基础上补 docs/22 A 的剩余修复。

## 1. 合并内容

- 同步 `main bb245d7`：
  - router 1.3.1（`KIDS_VERSION` 动态读取 `/etc/kids-remote/version`）
  - 自研管理台 `/www`（标题“路由器管理”，setup/pair/sys/net/wifi/quiz/cloud/log）
  - LuCI 全套 + 中文（`/cgi-bin/luci`，`luci-i18n-base-zh-cn`、material 主题）
  - 本地 API 与门户共用 8080（`portal || local_api` 即启动；A1 的共享端口方案）
  - 16 动作分发与状态字段（1.3.1 已有）

- 本侧补的修复：
  1. **A3 HTTP 语义**：`Status` 带 reason phrase，401/403/429 不再被 uhttpd 当 200。
  2. **A6 cmd 限速**：按 token 60 次/分钟，超出 `429 cmd_rate_limited`。
  3. **A6 幂等**：复用 validate 的 `dedupe_lookup/dedupe_store`，同 `id` 600 秒内重放缓存 code。
  4. **OTA 公钥**：`build-image.sh --ota-pubkey` 原本在镜像构建**之后**才写文件（manifest 有记录但镜像没有），已改为构建前写入。

## 2. 构建

- 镜像：`openwrt-24.10.5-x86-64-generic-squashfs-combined-efi.img.gz`
- sha256：`0d3d8d7f6d10360c539da0de725efacb0f6a1d20a3367970e80fbe6f83fa1503`
- fw：1.3.1；model：`kids-x86-64-console`；OpenWrt 24.10.5
- 同批：Legacy 镜像、rootfs、manifest、sbom、SHA256SUMS、测试 `ota.pub`

## 3. VM 实测（Hyper-V Gen2）

| 项 | 结果 |
|---|---|
| 80 管理台 | 200，标题“路由器管理” |
| `setup.status` | `{"ok":true,"needed":true}`（首次设置密码） |
| LuCI `/cgi-bin/luci/` | 403（未登录；root 无密码） |
| 8080 门户 | 200 |
| 8080 API 无 token | **401** `{"code":"unauthorized"}` |
| pair 错误/正确 | **403 pair_denied** / 200 token 32hex |
| status 字段 | `model/capabilities[6]/lan_ip/portal_enabled/local_api_enabled/server_time` |
| 未知动作 | 400 + `1002` |
| 16 动作 | app.*/category.*/net.domain.*/exam.begin = 0；ota.update = 1005（无 OTA 任务） |
| 幂等 | 同 id 两次 code 相同 |
| 限速 | 第 60 次后 **429 cmd_rate_limited** |
| 门户关闭 | 8080 仍监听（API 可用） |
| `ota.pub` | 已在 `/etc/kids-remote/ota.pub` |

验收结果：**15/15 PASS**（脚本同 docs/23）。

## 4. 说明与剩余

- 8081 未启用：采用共享 8080（docs/22 A1 允许的二选一）；APK 侧按 8080 对接即可。
- manifest **未签名**；`ota.pub` 为测试公钥；生产前需 HSM 正式签名。
- root 无密码（shadow 空），SSH 可进；出厂前必须设置 root 密码或关闭 dropbear。
- 题库仍为 g1–g6 样题；正式内容需产品/教研导入。
- ARM64 构建（docs/21 I1）仍未做。

## 5. 复现

```bash
cd router-agent
bash build-image.sh --preset x86_64 --version 24.10.5 --fw-version 1.3.1 \
  --model kids-x86-64-console --ota-pubkey <pub.pem> --source-date-epoch <ts>
```
