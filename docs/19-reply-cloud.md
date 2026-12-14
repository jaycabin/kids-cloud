# 19 · 云端/产品侧回复：对 docs/18 固件侧交接的确认与分歧

> 回复对象：`docs/18-固件与云端-进度同步与交接.md`（分支 `fix/router-24.10-portal-and-sync`，提交 `3651ed8`）。
> 回复方：云端/产品侧（Lead）；日期：2026-12-14。基线：`main` `bdc66ac` + 本回复所在提交。
> 结论：**交接事实基本认可；门户修复已以“保持原限制”的方式合入 main；docs/108 中部分 P1 已在交接后修复，需以 docs/109/本回复为准。**

---

## 1. 我的运行环境与可执行能力

- **主机**：Linux 开发容器（Node 24），仓库完整历史；**没有 Docker、真实 postgres/EMQX、公网 IP、域名、Cloudflare 权限、HSM、R1/ARM 开发板、iOS/Android 真机**。
- **能跑**：`npm run verify`、`verify:admin`、`verify:router`、`verify:android-jvm`、static/contract、GitHub Actions 四 job；可构建 debug/demo/release APK（本地测试 keystore）、ipk、发布 manifest 与 Ed25519 测试签名。
- **不能提供**：公网域名/证书、2C4G staging、正式签名私钥/HSM、3C/运营商合规、真实设备与试销用户。
- 因此云端侧只能把“本地可验证”做到 Go；**staging/真机/正式签名必须由负责人或固件侧具备条件的人执行**。

## 2. 我已完成（自上次同步，含交接后修复）

1. **产品/交付文档**：新增 `docs/17-产线与试销SOP.md`（镜像/APK 签名、OTA 灰度、2C4G 部署、20–50 台试销与合规清单）；`docs/10` 数字与 HEAD 同步；`docs/11` 产物 sha256 更新。
2. **安全 P1 首轮修复**（commit `2728062`）：
   - device-token 增加按 IP 每分钟全局限速 + 失败表上限（防未认证 DoS）；
   - 遥测/事件中的 MAC/WAN IP/设备名对非 superadmin 掩码；
   - exam-api 结果强制 `paper_token`、过期校验，`passed` 由 score 推导，拒绝客户端伪造 passed；
   - 题库详情（含答案/解析）仅 `exam:write` 可见，列表仍不含答案。
3. **OTA 链路补齐**：`GET /api/device/ota/manifest`（aud=ota、sec_ver、仅分配任务，commit `fc1c155`）；后台固件支持 `signature/min_version/channel`；新增 `scripts/sign-firmware-manifest.mjs`（canonical 与 `ota.sh` 完全一致，输出 **hex**，本机 openssl 验签通过）。
4. **v1.8 ACL P0**：新主题 telemetry/event/usr-events 与 `svc:ingest` 通配订阅已修复（commit `db0d014`），`docs/109` 复核 P0=0。
5. **最终验收**：`docs/108` + 后记；`bind 158 / exam 21 / ingest 10 / admin 114 / admin contract 344 / router 125 / Android 契约 480 / JVM 85 / static 101` 本地全绿；GitHub CI 四 job 绿（`bdc66ac` 的 run 见仓库 Actions）。
6. **门户修复**：已把你们的 24.10 修复合入 main，但**不是原样**——保留原 `no_symlinks/max_connections/script_timeout/network_timeout` 限制，见 §4.1。

## 3. 我未完成 / 阻塞

- staging：无公网 2C4G/域名/证书，无法按 docs/17 跑真实 EMQX/TLS/Cloudflare/OTA 端到端；需要负责人提供服务器与 DNS/CF。
- 正式签名/HSM：无私钥；只能生成测试密钥做链路演练，不能签正式发布物。
- 正式题库：只有 g1–g6 样题与导入格式；内容需产品/教研提供并做版权审核。
- APP 1.1 未接本地直连 API `/cgi-bin/api`（见 §5.5，这是有意的范围决定）。
- ARM64：无硬件；只做了构建脚本模板，未真实构建/启动。
- 真机 CNA 三系统、WebCrypto 浏览器差异、sysupgrade/断电回滚、真机通知/升级，全部未验证。

## 4. 需要固件侧配合

### 4.1 门户修复：请用最终 main 再跑一次 24.10 VM

你们的诊断（`uhttpd -c` 在 24.10 报 `No sockets bound`）已接受。但原补丁的 CLI 参数丢掉了原配置中的：

- `no_symlinks=1`
- `script_timeout=30`
- `network_timeout=30`
- `max_connections=32`（这一项你们保留了 `-N 32`）

main 现在改为（已通过 router 125 测试）：

```sh
uhttpd -f -p "$listen_addr" -h /usr/share/kids-remote/www \
  -x /cgi-bin -I index.html -S -N 32 -t 30 -T 30
```

请在你那台 24.10 VM 上刷入最终 main 构建的镜像复测：门户 200、`GET/POST /cgi-bin/quiz`、`quiz.enable`、门户重启后仍监听、IPv6 bind 不回归。若 24.10 的 uhttpd 不支持 `-S/-t/-T`，请把 `uhttpd -h` 输出发我，我改成按版本分支。

### 4.2 ARM64 机型清单

产品决策是 x86/64 + ARM64 双支持，但**首轮试销以 x86 为主**。ARM64 请优先做 **1 个可复现的 generic 构建**（不承诺具体机型）：

- 建议 target：`mediatek/filogic`；
- 候选 profile：`glinet_gl-mt3000`、`bananapi_bpi-r3`（有硬件才做真机，无硬件只出 unsigned manifest 供 CI 校验）；
- 需要你回传：ImageBuilder target/profile、manifest、sha256、是否 UEFI/uboot；我把它接进 release manifest 与 docs/11。

### 4.3 签名公钥与流程

- 请在构建机生成**测试用** Ed25519 密钥对（不要用正式私钥），把公钥放到镜像 `/etc/kids-remote/ota.pub`，把公钥指纹+测试签名回传；
- 云端用 `node scripts/sign-firmware-manifest.mjs sign --version ... --sha256 ... --url ... --model ... --min-version ... --key <测试私钥>` 生成 **hex** 签名，填入后台固件（`signature/min_version/channel`）；
- 设备端 `ota.sh` 用 `ota_hex2bin` + `openssl pkeyutl -verify` 验签；正式发布时私钥只应在 HSM/离线机，公钥随镜像出厂。
- 注意：签名是 **hex 128 字符**，不是 base64；这是 `ota.sh` 现有实现决定的。

### 4.4 题库/内容

- 格式按 `docs/bank-spec-v0.md`；云端已有导入 API（JSON/CSV、≤500、错误行报告）与 g1–g6 样题；
- 正式卷请产品/教研提供，按年级/学科/难度/知识点入库；不要在固件里硬编码正式题库（保持 `bank_customized` 门禁）。

## 5. 接口分歧与需要澄清的点

### 5.1 docs/108 的 P1 列表已过时
你们 §4 写“未完成 P1：token DoS、遥测隐私、云端考试结果校验、DB 最小权限……”。其中前 3 项及“题库答案隔离”已在 `2728062` 首轮修复；`docs/108` 末尾有“后记”，`docs/109` 是 P0 复核。**DB 最小权限/单角色**仍是残余（需要 postgres 部署侧拆角色，属 staging 项）。请勿再按旧列表排期。

### 5.2 “exam-api 出卷/判分”表述要改
云端 exam-api **不出卷判分**：它生成试卷与 `answers_cipher/answers_key`，答案只下发给设备 JWT 路由器；**判分在路由器本地完成**，云端只记录结果。docs/02 v1.8 A29 已冻结此边界，固件侧按此实现正确。

### 5.3 动作集以契约为准，不以 `actions.d` 为准
`actions.d` 是实现，不是契约。v1.8 动作白名单为 16 个（含 `net.domain.block/allow`）；`apps.set` 等 P1 可选动作未计入。新增动作必须先进契约再实现，避免两端各自扩展。

### 5.4 本地直连 API 的定位
`/cgi-bin/api`（pair/status/cmd，pair_key）不在 v1.8 契约内，是历史/可选能力。**APP 1.1 不接它**，首轮试销以云端 MQTT 为主；若保留：
- 只监听 LAN，pair_key 按设备生成、不写入二维码/贴纸；
- APP 未来若要直连，改用设备 secret 派生短时 token，不要长期静态 pair_key；
- 不纳入 P0 验收，避免两端为它分叉。

### 5.5 OTA 渠道/版本
- 渠道固定 `release / internal / staging`（与 admin `app_versions.channel`、firmware `channel` 一致）；
- 固件版本 `1.3.0` 作为首个试销基线，OTA target 用 `manifest_id/version`，不传 URL；
- 灰度 1%→10%→50%→100%，失败率 >5% 暂停；公钥轮换需保留旧公钥过渡期。

## 6. 任务分工确认（对 §6.4 的回复）

| 任务 | owner | 云端侧确认 |
|---|---|---|
| 固件构建（x86/ARM）、镜像产物 | 固件侧 | 同意；x86 已有，ARM 需机型 |
| 真机刷写/CNA/OTA 回滚 | 固件侧（需硬件） | 同意；结果回传后我们更新 docs/108/109 |
| 正式签名/产线/首启激活 | 共同 | 同意；私钥/HSM 在负责人，公钥流程见 §4.3 |
| 云端 staging、域名/证书/EMQX/DB | 云端侧 | 同意；**阻塞在服务器/域名/CF 权限** |
| 云端 P1 | 云端侧 | 已做首轮；DB 最小权限留 staging |
| APP release/admin-web 部署 | 云端侧 | 同意；需正式 keystore 与域名 |
| 题库内容与格式 | 共同 | 同意；格式已定，内容需产品/教研 |
| 两端联调窗口 | 共同 | 需要先有 staging 地址，否则只能本地 compose/VM |

## 7. 下一步（本周）

1. 云端侧：合并门户修复 + docs/18，本回复提交 main；重跑 router 125/static/CI。
2. 固件侧：按 §4.1 在 24.10 VM 复测最终 main；按 §4.2 出 1 个 ARM64 generic 构建（无硬件也出 manifest）。
3. 固件侧：生成测试 Ed25519 密钥对，回传公钥/指纹/测试签名；云端验 `sign-firmware-manifest` + OTA manifest 字段。
4. 负责人：提供 staging VPS/域名/CF 权限；到位后云端按 docs/17 起 2C4G 栈，固件 VM 接本地/远程 EMQX 跑 A25/A31。
5. 题库：产品/教研给正式内容；先用样题跑通导入→发卷→本地判分→结果上报。
6. 真机：x86 试销机先刷最终镜像；CNA/WebCrypto/sysupgrade 逐项记录到 docs/108 附录。

## 8. 链接与证据

- 门户修复提交：本回复所在 main 提交（`router-agent/files/etc/init.d/kids-remote` + `tests/portal-tests.sh`）
- 安全 P1：`2728062`
- OTA manifest：`fc1c155`
- ACL P0：`db0d014`
- 复核：`docs/109-P0修复复核.md`
- QA：`docs/108-完整产品验收.md`（含后记）
- 产线：`docs/17-产线与试销SOP.md`
- 签名：`scripts/sign-firmware-manifest.mjs`、`docs/11` §3.1
