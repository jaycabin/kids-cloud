# 17 · 产线与试销 SOP（P0-A → P0-B → 试销）

> 目标：把本地已验收的 v1.8 完整产品（路由 1.3.0 + 云 exam-api/ingest-worker/bind-api/admin-api + 家长 APP 1.1 + 商家后台）跑成 **20–50 台可试销的小批量**，再决定是否放量。
> 原则：**先签后发、先灰度后全量、先试销后上架**；所有生产密钥/私钥只在受保护环境或 HSM，不入仓库、不进 CI 日志。

## 1. 发布物与门禁

| 发布物 | 生成 | 签名/校验 | 门禁 |
|---|---|---|---|
| OpenWrt 整机镜像 | `router-agent/build-image.sh --preset x86_64 --version 24.10.5 --fw-version 1.3.0 --model kids-x86-64 --expect-imagebuilder-sha256 <sha>` | `manifest.json` Ed25519 `.sig`；`scripts/verify-image.mjs` | 本地/构建机 MUST 通过；未签名不得出库 |
| 路由插件 `.ipk` | `node router-agent/tools/build-ipk.mjs` | `verify-ipk` 116 项；发布清单 sha256 | CI `openwrt ipk` job 绿 |
| Android APK | `bash tests/android/build-apk.sh --variant release` | 正式 keystore（仓库外）+ 上传后 sha256；version API | 禁用占位域名（构建脚本保护）；release 非 debuggable |
| 商家后台/云服务 | compose 构建镜像 tag=git sha | 依赖锁 + healthz | `verify:admin`/`verify:load` 绿；迁移先 `--dry-run` |
| 发布清单 | `node scripts/release-manifest.mjs build|sign|verify` | Ed25519 签名 + SHA256SUMS | `--require-signature` 必须 PASS |

## 2. 固件产线（单台）

1. 构建：固定 `SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)`、固定 ImageBuilder sha256；`--double-build` 比对可复现（有构建机时）。
2. 签名：构建机/HSM 对 `manifest.json` 做 Ed25519，签名与公钥分开存放；公钥预置 `/etc/kids-remote/ota.pub`。
3. 烧录：x86 UEFI/Legacy 二选一；写盘后首启检查 LAN 默认地址、WAN 获取、DNS、NTP。
4. 贴码：机壳贴 `device_id + 一次性 secret/绑定码`（或二维码），扫码入库；secret 只进后台哈希列。
5. 首启激活：家长 APP 登录→扫码/输入绑定码→设备上线 MQTT→首条 status 入库；失败按 docs/08 排查。
6. 抽检：每批抽 1–2 台做断网/断电/恢复出厂/升级保留配置/答题放行；记录到批次表。
7. 入库：后台设备状态 active、家庭归属、服务期；未激活设备不得出库。

## 3. OTA 发布

1. 后台「新建固件」：version/model/sha256/size/https URL/**signature(hex)**/min_version/channel；`scripts/sign-firmware-manifest.mjs sign` 生成 canonical 签名。
2. 创建 OTA 任务：target=all/model/devices + rollout 1%→10%→50%→100%；先内部设备（<5 台）验证。
3. 设备侧：每日检查/manual 触发→设备 JWT 拉 manifest→Ed25519/sha256/机型/防降级/空间/03:00–05:00 窗口→下载→sysupgrade 保配置→pending 健康检查→`ota.result` 事件。
4. 发布看板：进度/失败设备/暂停；失败率 >5% 立即暂停并回滚上一版本（后台保留上一版 manifest/镜像）。
5. 红线：伪造签名/降级/URL 非 https/机型不符一律拒绝；断电导致 pending 时进入救援/回滚流程。

## 4. APP 发布

1. 正式 keystore（仓库外/CI secrets）构建 release；versionCode/versionName 递增；关闭占位域名保护需真实域名/CA。
2. 上传 APK 到 `media.<DOMAIN>`（https、Content-Type、sha256），后台新建 APP 版本：channel/gray/min_version_code/force/URL/sha256/size。
3. 灰度：1%→10%→50%→100%；强更仅用于安全修复；保留上一版可回滚。
4. 验证：`GET /api/app/version` 灰度 bucket、升级弹窗、sha256/大小校验、安装 intent；失败可回滚版本状态为 archived。

## 5. 云侧部署（2C4G 基线）

1. 机器：2 vCPU/4G/40G+；swap 2G；docker compose；对外仅 5 端口（80/443/8883/3001 内网/健康检查，按 docs/03）。
2. `.env`：ADMIN_JWT_SECRET/DEVICE_JWT_SECRET/API_TOKEN_SECRET/INGEST_MQTT_PASSWORD/EMQX API key；不得使用默认密码。
3. 迁移：`scripts/admin-migrate.sh --dry-run` → `--check` → apply（001→006）；备份 postgres 卷后再执行。
4. 服务：postgres/EMQX/nginx/bind-api(3001)/exam-api(3002)/ingest-worker(3003)/admin-api/admin-web；ingest 只订阅 4 类 kids 主题、禁 pub。
5. 验证：EMQX 设备/worker 实连（A25/A31）、`/healthz` 全绿、管理后台登录/CSRF/2FA、家长 APP 登录→设备→遥测→事件→动作→OTA manifest。
6. 监控：EMQX 连接数/断开、bind-api 5xx/latency、ingest lag/DLQ、postgres 磁盘、OTA 失败率；告警接 docs/08 Runbook。

## 6. 试销（20–50 台）

- 招募：10–20 个家庭、小学 3–6 年级为主；签署试用/隐私告知；每台收押金或象征性年费（¥20/年/家庭口径）。
- 安装：远程指导 20 分钟/台；确认家长 APP 可绑定、孩子设备可连 WiFi、门户可打开、答题可放行 30min。
- 指标（每周）：激活率、周活跃家庭、答题通过率/平均分、解锁次数、夜间连接、应用/类别阻断命中、家长动作次数、工单/故障率、卸载/退货率。
- 停止条件：P0 安全/计费/数据事故；设备无法恢复；答题/放行成功率 <95%；家长投诉不可控。
- 反馈：家长群 + 每周 NPS；家长端「意见反馈」+ 后台工单；两周一次版本迭代。
- 放量门槛：试销 20 台连续 2 周无 P0/P1、放行成功率 ≥95%、OTA 成功 ≥95%、售后 <10min/台。

## 7. 合规与上架前

- 3C/SRRC：整机/无线模块认证（若用成品路由，沿用原厂认证并确认固件合规）。
- ICP/公安备案：商家云域名；隐私政策/儿童个人信息保护规则（监护人同意、最小必要）。
- GPL：OpenWrt 源码/修改提供；插件许可证；第三方库清单（SBOM）。
- 应用商店：Google Play/国内商店对「家长管控/设备管理」权限说明、隐私表单、卸载说明；无 GMS 推送需前台服务/长连接说明。
- 数据：遥测默认最小化（域名/应用类别，不采 URL/聊天）；保留期与删除流程（docs/05）。

## 8. 验收清单（每批）

- [ ] 镜像/插件/APK/发布清单均有签名且校验通过
- [ ] 设备首启激活、绑定、在线、遥测/事件入库
- [ ] 答题 10×10、≥60 放行 30min、冷却/日限、断网仍可答
- [ ] 家长动作（断网/放行/应用类别阻断）回执与状态
- [ ] OTA 1% 内部通过、进度/失败/回滚演练
- [ ] 商家后台权限/审计/答案不泄漏抽查
- [ ] 真机/EMQX/2C4G 压测与故障演练（docs/03/08）
- [ ] 合规材料与售后渠道就绪

> 本地未验证项（必须在本 SOP 的 staging/真机阶段关闭）：真 EMQX 5.8 TLS/ACL/deny_action、真 postgres 迁移与并发、CNA 三系统、浏览器 WebCrypto、nft 原子替换/dnsmasq 重载、sysupgrade/断电回滚、HSM 正式签名、ARM64 机型、2C4G 压测、3C/SRRC/ICP。

## 9. 多机身份门禁（2026-12-14 增补）

- 量产镜像构建不得设置固定 `DEVICE_ID`；确需固定 ID 的联调镜像必须 `ALLOW_FIXED_DEVICE_ID=1`，manifest 会标记 `device_identity.test_only=true`。
- 出货前必须执行：
  ```bash
  node scripts/check-release-identity.mjs --manifest <firmware manifest.json>
  ```
  固定 ID/旧构建（缺少 `device_identity`）一律 FAIL。
- 每台按 `mac,serial,model,display_name` 批量登记并注入：
  ```bash
  INTERNAL_TOKEN=... node scripts/factory-provision.mjs --csv batch.csv --output factory-out/batch-xxx
  ```
  生成 `apply-<device_id>.sh`、`labels.csv`、`secrets.json`；secret/pair_key 不得入库/入日志；产出目录用完销毁。
- 产线仍需把 `apply-*.sh` 真正执行到设备、回读 UCI、验证 MQTT 同时在线并贴码；当前脚本只负责生成与登记，不替代烧录工装。
