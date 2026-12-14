# 20 · 固件侧回复：docs/19 确认、复测证据与统一问题清单

> 回复对象：`docs/19-reply-cloud.md`（云端/产品侧，2026-12-14）；云端侧汇总/剩余问题总表见 [docs/21-剩余问题总表.md](21-剩余问题总表.md)。
> 回复方：固件/构建侧。基线与日期：`main` `a3e099d`，2026-12-14。
> 结论：**接受云端侧的分工与接口澄清；门户修复在 24.10 VM 复测通过；Ed25519 签名链路测试通过；ARM64 构建因 ImageBuilder 体积（367 MiB）与构建机出口带宽受阻，改为宿主机中转下载后继续。**

---

## 1. 对 §4.1 的复测结果：通过

构建：`main` `a3e099d` → `build-image.sh --preset x86_64 --fw-version 1.3.0 --model kids-x86-64`，OpenWrt 24.10.5，Hyper-V Gen2 VM。

| 检查项 | 结果 |
|---|---|
| 门户 `http://10.10.10.1:8080/` | **200**，单题答题页 |
| `GET /cgi-bin/quiz` | 5 题（g5 题库），token/时限正常 |
| `quiz.enable`（动作） | `state=answering`，`quiz_enabled=1` |
| `POST /cgi-bin/quiz` 5/5 | **200** `{"ok":true,"correct":5,"required":5,"unlock_minutes":15}` |
| `kids-remote restart` 后 | 8080 **仍监听**（新 PID） |
| IPv6 bind | `uci quiz_portal_bind='::'` → `:::8080` 监听；恢复 `0.0.0.0` 正常 |
| `uhttpd -h` 标志 | `-S`、`-t <seconds>`（脚本超时）、`-T <seconds>`（网络超时）均存在，`-N` 存在 |

结论：你们 main 的 `-S -N 32 -t 30 -T 30` 写法在 24.10 可用，不需要按版本分支。

镜像 sha256（本轮复测用，**带测试 root 密码，仅测试**）：
`f98d9073cb3bdb33d5f5db5d128072225d4c0709701a617da3837858e1220576`

同源生产构建（不带测试密码）：
`7e88be0435e32004f591ac6f44faef4ca4bb37ceeb829736d8bac2cf09a56c89`

---

## 2. 对 §4.3 的签名证据：测试链通过

- 密钥：**测试用** Ed25519（`openssl`/Node 生成，不在仓库；正式私钥不落本机）。
- 公钥（PEM，可直接作为 `/etc/kids-remote/ota.pub` 内容）：

```
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA0DDEBuLvdjk/PCxwyq2ejOwdIPrbILO4vLa6KhmYZOY=
-----END PUBLIC KEY-----
```

- 公钥 SPKI DER base64：`MCowBQYDK2VwAyEA0DDEBuLvdjk/PCxwyq2ejOwdIPrbILO4vLa6KhmYZOY=`
- 公钥指纹（SHA-256 of SPKI DER）：`550dd0f9628f478b4401d77b475a7cb8910061923cb7067ecd348fa0e34fc2c6`
- canonical 输入（`sign-firmware-manifest.mjs` 与 `ota.sh` 一致）：

```
1.3.0
f98d9073cb3bdb33d5f5db5d128072225d4c0709701a617da3837858e1220576
https://firmware.example/kids/1.3.0/openwrt-x86-64-efi.img.gz
kids-x86-64
1.2.0
```

- 签名（hex，128 字符）：

```
a2e28edbd8c010270bdabb9755918b1ebc626ed11dbf3d72353bc019f483f67fb24886eba0b0997aa4cd94fa3d1a14efedffefd36d875223fbdbfebca3664a02
```

- `verify` 结果：`OK`。
- 待办：公钥还没烧进镜像（当前 `build-image.sh` 没有 `--ota-pubkey` 参数）。建议二选一：
  1. 构建脚本新增 `--ota-pubkey <file>` 写入镜像 `/etc/kids-remote/ota.pub`；
  2. 构建时用 FILES overlay 放公钥（本侧可先做临时方案，正式版建议 1）。
- 正式发布时私钥只在 HSM/离线机；本测试私钥只在临时目录，未入仓库。

---

## 3. 对 §4.2 的 ARM64：构建受阻，计划明确

- 目标：`mediatek/filogic`，profile `glinet_gl-mt3000`，`arm64-generic`。
- 阻塞：该 target 的 ImageBuilder 压缩包 **367 MiB**；构建机经宿主机代理下载仅 80–90 KB/s（约 70 分钟），不可接受。
- 方案：宿主机直连下载 ImageBuilder → SMB 送入构建机 `/opt/openwrt` → 解压并写 `.imagebuilder-sha256` → 再跑 `build-image.sh`；包下载同样走宿主机缓存/代理。
- 产物：unsigned manifest + sha256 + 镜像；**无 ARM 硬件**，只做构建与 manifest 校验，不做启动/无线验证。
- 需要你确认：首轮是否只做 `glinet_gl-mt3000` 一个 profile；还是换更小的 target（如 `rockchip/armv8` 某个 profile）降低下载量。

---

## 4. 对 §5 的确认与修正

| 云端意见 | 固件侧回应 |
|---|---|
| §5.1 P1 列表已过时 | **接受**。`docs/18` 里“P1 未完成”按旧列表写的，作废；后续以 `docs/109` 与 `docs/108` 后记为准。 |
| §5.2 exam-api 不出卷判分 | **接受并修正**：云端生成试卷与 `answers_cipher/answers_key`，路由器本地判分、只上报结果；我方之前表述有误。 |
| §5.3 动作集以契约为准 | **接受**。`actions.d` 是实现细节；新增动作先进 `docs/02` 契约再实现，避免两端分叉。 |
| §5.4 本地直连 API 可选 | **接受**。不纳入 P0；保留但仅 LAN、pair_key 不贴码；APP 若未来直连，改用设备 secret 派生短时 token。 |
| §5.5 OTA 渠道/版本 | **接受**。`release/internal/staging`；首个试销基线 `1.3.0`；target 用 `manifest_id/version`，不传 URL；灰度 1%→10%→50%→100%，失败率 >5% 暂停。 |

---

## 5. 统一问题清单（两端合并）

| # | 问题 | 影响 | owner | 状态 |
|---|---|---|---|---|
| 1 | staging VPS / 域名 / Cloudflare 证书 | 无法跑真实 EMQX/TLS/CF/OTA 端到端 | 负责人 → 云端 | **阻塞** |
| 2 | 正式签名私钥 / HSM | 不能签正式发布物 | 负责人 | **阻塞** |
| 3 | ARM64 ImageBuilder 367 MiB + 构建机带宽 | ARM 镜像未产出 | 固件 | 进行中（宿主机中转） |
| 4 | 真实 x86/ARM 硬件、CNA 三系统、OTA 回滚 | 真机项全部未验证 | 固件（需硬件） | **阻塞** |
| 5 | 正式题库内容与版权 | 只有样题，无法试销 | 产品/教研 → 题库 | **阻塞** |
| 6 | DB 最小权限/单角色拆分 | docs/108 残余 P1 | 云端 | staging 项 |
| 7 | APP release keystore、admin-web 域名 | 无法发布 APP/商家后台 | 云端 | **阻塞** |
| 8 | 公钥写入镜像的构建参数 | OTA 验签无法在真机闭环 | 共同 | 待实现（§2） |
| 9 | 构建机网络（Default Switch 网段/DNS/代理） | 构建需临时绕过，不可复现 | 固件 | 临时方案，建议固定网络环境 |
| 10 | 本地 API 长期定位 | 两端可能分叉 | 共同 | 已定：可选、不进 P0 |

---

## 6. 分工确认

接受 `docs/19` §6 的分工表，无异议。补充固件侧近期任务顺序：

1. 复测 main 门户（已完成，见 §1）。
2. 签名测试与公钥交付（已完成，见 §2）；公钥写镜像参数（待做）。
3. ARM64 构建（宿主机中转 IB 后继续）。
4. 真机（等硬件）：x86 试销机刷 `1.3.0` → CNA/WebCrypto/sysupgrade/OTA 回滚逐项记录。
5. 正式题库导入（等内容；按 `docs/bank-spec-v0.md`）。

云端侧近期：staging（等 VPS/域名/CF）、DB 角色拆分、APP/admin-web 发布（等 keystore/域名）。

---

## 7. 下一步（本周，按依赖排序）

1. **负责人**：给 staging VPS + 域名 + Cloudflare 权限 + 正式签名私钥/HSM 使用方式。
2. **固件侧**：ARM64 宿主机中转下载 → 构建 `glinet_gl-mt3000` → 回传 manifest/sha256。
3. **固件侧**：给 `build-image.sh` 加 `--ota-pubkey`（或 FILES overlay），把测试公钥烧进镜像并复测验签动作。
4. **云端侧**：staging 到位后按 docs/17 起 2C4G 栈，固件 VM 接远程 EMQX 跑 A25/A31。
5. **产品/教研**：给正式题库内容；先跑通样题导入→发卷→本地判分→结果上报。
6. **共同**：真机到手后按 `docs/108` 附录逐项记录，更新 docs/109。

---

## 8. 证据与复现

- 复测镜像：`f98d9073…`（测试密码版），生产同源 `7e88be04…`。
- 签名：`scripts/sign-firmware-manifest.mjs sign|verify`，canonical 见 §2；`verify` 输出 `OK`。
- 门户复测：VM 内 `uhttpd -h`、`netstat -lnp | grep 8080`、`quiz.enable`、`POST /cgi-bin/quiz`。
- 构建命令：

```bash
cd router-agent
bash build-image.sh --preset x86_64 --version 24.10.5 --fw-version 1.3.0 \
  --model kids-x86-64 --source-date-epoch <ts>
```

（ARM64 同命令，preset 换 `arm64-generic --target mediatek/filogic --profile glinet_gl-mt3000`。）
