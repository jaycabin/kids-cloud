# 16 · 交付 / 构建 / 发布 / 产线方案（infra）

> 状态：方案稿（2026-12-13），供整机成品交付评审；本文只写方案与差距，不写实现代码、不含真实密钥。
> 输入：`docs/03`（编排）、`docs/09`（上线门禁）、`docs/11`（交付物）、`docs/13/15`（后台 V1.5 固件/OTA/心跳）、
> `router-agent/build-image.sh`、`admin-api/Dockerfile`、`docker-compose.yml`、`tests/android/build-apk.sh`、`.github/workflows/ci.yml`。
> 规模假设：首年 100–1000 台；首批 x86/64 软路由，ARM 家用路由机型待定；销售渠道为闲鱼/私域，无应用商店。

**总体链路（目标态）**：
`git tag → CI 构建(APK/ipk/固件矩阵) → 产物+SBOM+sha256 → 离线签名 → OSS/CDN → manifest(stable/beta/canary)`
`→ ① 商家后台登记 firmware/创建 OTA job ② 路由器 Pull manifest→验签→sysupgrade→回执 ③ APP 检查版本 API→下载页→安装`

## 0. 现状盘点（已有什么 / 缺什么）

| 面 | 已有 | 缺口 |
|---|---|---|
| 固件构建 | `router-agent/build-image.sh`（ImageBuilder 流程已交付：x86/64 支持、ARM 仅 profile 模板；支持包清单/文件层/题库/UCI 身份）；产物 `*.img.gz`+`sha256sum`；`docs/11` 交付的是官方 23.05.5 镜像（非本脚本产物） | **本机/CI 均未实跑**；无 CI/矩阵/签名/manifest；首启仅生成 device_id/pair_key，无贴码入库；脚本默认 24.10.5 与 docs/11 的 23.05.5 需统一 |
| 发布托管 | `docs/11` 手工 `deliverables/` + sha256；仓库外分发 | 无对象存储/CDN/下载域名/版本清单；无灰度/回滚指针 |
| 后台 OTA | admin-api V1.5 已有 `firmware` 台账、`ota_jobs`（queued，**不真下发**）、`heartbeat` API、内容中心、工单；admin-web 有固件/OTA 页面 | `firmware` 表无 `signature/min_version/channel`；OTA 下发/回执/统计为 stub；心跳需设备侧接入（现在只有本地 watchdog 心跳） |
| 设备端 | router-agent 有 `uclient-fetch`、sysupgrade 工具链、LWT/状态上报 | 无 OTA 客户端（检查/下载/验签/升级/回滚/上报）；无云端心跳定时上报 |
| APP | debug/demo/release 三变体；R8+mapping；release 用**测试 keystore**（gitignore） | 无正式签名/version API/下载页/升级弹窗；无商店资质与资料 |
| 云 | compose 5 服务（nginx/emqx/bind-api/admin/postgres）、5 个宿主端口、内存限额合计 ~1.34G；api/mqtt/admin 子域已定 | 无 firmware/media 域名、无 CDN/对象存储、无 2C4G 压测；OTA 包存储与下载链路未建 |
| CI | `ci.yml` 4 jobs（verify/android/admin/ipk），artifact 14 天，`permissions: read` | 无固件构建/发布 tag/签名/发布 job；无正式 keystore/镜像签名密钥注入方案 |
| 安全/合规 | docs/05 隐私、docs/09 备案勾选；仓库无明文密钥 | 无 SBOM/依赖扫描；GPL 对应源码提供、3C/SRRC、正式签名密钥托管未落地 |

## 1. OpenWrt 定制镜像产线

**硬件策略（先一后多）**：首批只做 **x86/64 通用软路由**（ImageBuilder `x86/64 generic`，UEFI/Legacy 两种镜像，
无无线、无 SRRC、可虚拟机验证）；ARM（`mediatek/filogic` MT7981/MT7986，如 GL-MT3000/RAX3000M）作为 P1 机型，
必须"先定型号再定产线"：无线驱动/镜像尺寸/复位键/双分区回滚需逐个验证，避免机型碎片。

| 构建矩阵 | target/profile | 用途 | 优先级 | 备注 |
|---|---|---|---|---|
| `x86-64-generic`（efi/legacy） | `x86/64 generic` | 软路由、PC、VM | P0 | 现有脚本已支持；两条引导镜像 |
| `mediatek-filogic-<model>` | `mediatek/filogic <profile>` | 家用一体路由 | P1 | 型号/内存 ≥256MB/无线芯片待定 |
| `ramips-mt7621` 等旧平台 | — | 存量低端 | P2 | 不纳入首年 |

- **构建矩阵**：`OpenWrt 版本（统一 24.10.x LTS） × target/profile × variant（production/demo）`；包层 = `packages-common.txt`
  + `kids-remote.ipk` + CA 链 + 题库（production 分年级库以 600 权限落盘；demo/缺失时安全默认拒绝默认题库，`bank-mode` 已实现）
  + `files/image-files` 覆盖层。

- **预装与首启配对**：量产用**同一通用镜像**，构建期只写 `mqtt_host/port、portal 默认、CA`；不按台写 `DEVICE_ID/PAIR_KEY`
  （构建期写死仅适合小批定制）。首启已有能力：`device_id` 按 MAC 生成、`pair_key` 随机 16 字节写 UCI 且落 `/etc/kids-remote/pair_key`（0600）。
  **缺口**：无产线读码/二维码/贴码入库、无设备身份与云端预登记对账（云端只存 hash），需在产线 SOP 中补齐。
- **命名/版本/签名**：`kidscloud-<model>-<openwrt>-b<buildNo>-<variant>-<sha12>.<ext>`；镜像内 `/etc/kids/version.json`
  （build_id、git sha、OpenWrt 版本、包清单 hash、SBOM hash）；发布同时出 `SHA256SUMS` + 离线 **Ed25519/minisign 分离签名**，
  公钥固化进固件/APP/云端；私钥永不上构建机（见 §6）。
- **可复现构建**：固定 ImageBuilder 文件名+sha256、包 feed 快照、`SOURCE_DATE_EPOCH`、构建容器 digest、脚本 commit；
  产物附 buildinfo/SBOM；CI 双构建比对 sha256（不一致需白名单说明非确定性项）。
- **CI 与归档**：tag 触发 matrix 构建 → artifact + checksum + manifest 草稿 → 离线签名 job → 长期冷存；固件 job 与 APK/ipk 共用 tag。
- **烧录/测试/贴码 SOP**：母盘 dd / 批量复制机 / PXE 任选；每台固定流程：写盘→读回校验 sha256→首启→管理页可达→
  CA/时钟/NTP→MQTT 受控连接→插件与题库版本→LED/复位键→贴 SN/device_id/配对码/二维码并入库（绑定关系以云端为准）。
  良率表记录批次/失败原因；失败重刷复测，二次失败隔离返修；抽检做断电重启与恢复出厂。
- **产线一致性**：同一批次镜像 sha256 唯一；烧录工装与固件版本绑定记录，便于售后追溯与 OTA 起始版本统计。
- **占位命令示例**（工具可替换，不含真实密钥）：构建 `build-image.sh` 传入 `TARGET/PROFILE/VERSION/OUT`；
  离线签名 `minisign -S -s <离线私钥文件> -m <镜像文件>`（或 OpenWrt usign）；下发前校验
  `minisign -V -P <内置公钥> -m <镜像文件>` 且 `sha256sum -c SHA256SUMS`。


## 2. 发布物托管与版本清单

- **托管**：国内对象存储（阿里 OSS/腾讯 COS/七牛）+ CDN，`firmware.<DOMAIN>`、`media.<DOMAIN>`（CF 橙云/或 CDN 自有证书，需 ICP 备案）；
  桶"写私有、读经 CDN"；包 immutable 长缓存，**manifest 短 TTL（60s）** 作为唯一切换点。
- **目录**：`firmware/<model>/<version>/…`、`app/<channel>/…`、`content/<type>/<version>/…`、各目录 `manifest-*.json` + `.sig`。
- **manifest 字段**（固件）：model/version/min_version/size/sha256/url/signature/release_notes/channel/rollout_percent/published_at；
  **APP**：versionCode/versionName/minSdk/url/sha256/signature/sha256(签名证书)/changelog；内容包同样带版本+签名。
- **发布链路**：商家后台登记 firmware（V1.5 已有台账）→ 发布 job 上传 OSS/CDN → 生成并签名 manifest → 指针切 stable；
  路由器/APP 只认 manifest，不硬编码包 URL。下载页（`media.`）给 APP/客服/售后用。
- **灰度/回滚**：channel=`stable/beta/canary` + `rollout_percent`（与 `ota_jobs` 对应）；回滚=manifest 指针回旧版本，
  旧包保留 ≥5 个版本；只 purge manifest，不删旧包。

## 3. OTA 分发安全与回滚

- **协议选择**：V1 用 **Pull 模式**（设备定时/收到 MQTT `ota.available` 通知后拉 manifest 并下载），MQTT 只传任务 id/版本，
  不推二进制；优点：可断点、可控带宽、失败可重试。
- **安全链（缺一不可）**：HTTPS 强制 → manifest 签名校验 → 包 sha256 校验 → 机型/版本匹配 → 防降级
  （拒绝低于 `min_version`/已安装版本；设备侧单调计数）→ 仅 `published` 固件可下发；密钥/URL 不进日志。
- **设备流程**：检查 manifest → 下载到独立分区/内存并 fsync（**原子落盘/断点续传，断电后重跑不半写**）→ 双校验 →
  备份当前配置（`/etc/config/kids-remote` 等）→ `sysupgrade` 保留配置 → 重启 → 新版本自检（管理页/插件/CA/MQTT）→
  上报成功；任一失败 → 回滚上一镜像/结束并上报失败原因；重启前掉电最多回到旧版本，不进入半升级状态。

- **回滚能力**：x86 方案 A（推荐落 P1）：双分区/GRUB 双启动项 + 失败自动回切；方案 B：保留上一版镜像与救援 U 盘流程
  （首年可接受，需写进售后 SOP）。ARM 需逐机型确认 sysupgrade 回滚/救援方式；**不承诺"任意机型断电可回滚"除非实测**。
- **灰度**：1%→10%→50%→100%，失败率 >5% 自动暂停并回退指针；夜间窗口/限速；OTA 期间设备离线属预期（APP 标明）。
- **带宽/成本**：单包 x86 ~50–120MB、ARM ~16–32MB；1000 台全量单版本 50–120GB，走 CDN 错峰；包按版本长期保留。
- **云端缺口**：`ota_jobs` 真下发（status/stats 更新）、设备 OTA 回执接口、`firmware` 增加 `signature/min_version/channel`
  （需 migration 003，现 `admin-migrate.sh` 已执行 001+002_v15）；心跳上报（`ADMIN_HEARTBEAT_TOKEN`）需加进 compose env 并由设备侧调用。

## 4. APP 分发与签名

- **分发**：无应用商店，走下载页（`media.<DOMAIN>`）+ `manifest-app.json`/version API（可 admin-api 或静态 CDN）；
  页面展示 versionCode/大小/sha256/签名证书指纹/更新说明/二维码；APP 启动与每周检查更新，弹窗跳浏览器下载。
- **签名**：正式 keystore **离线保管**（HSM/离线机 + 密码分片），CI 不持有；包名与签名证书指纹固定；`versionCode` 单调；
  R8 `mapping.txt` 与符号长期保存（崩溃符号化）；仅 debug/demo 可公开，release 由产线签名。
- **风险**：侧载被 Android 厂商"未知来源/风险应用"拦截、无商店信任背书、用户不会安装；国产商店上架需软著/资质/审核，
  Play 不适用国内。缓解：下载页引导图/校验指纹/客服远程协助；**不做静默安装**。
- **升级失败**：下载校验失败重试/换 CDN；安装失败保留旧版并提示手动；服务端可回退 manifest 指针；强制最低版本策略需谨慎（避免砖 APP）。

## 5. 云部署拓扑（现状 + 扩展）

- 现状：单机 compose 5 服务；宿主仅 80/443/8883/127.0.0.1:18083/3000；内存限额 nginx64+bind192+postgres384+EMQX512+admin192≈1.34G。
- **V1 不新增常驻容器**：固件台账/OTA job/心跳/内容/工单已在 admin-api；OTA 包、APK、题库包放对象存储+CDN；
  仅当量级上来再拆 `telemetry`（心跳聚合/统计）与下载服务。
- 新增域名/端口：`firmware.`、`media.`（CDN/对象存储，不进 compose）；若新增容器一律内网（edge/data），不发布宿主端口，经 nginx 子域。
- **2C2G→2C4G 时机**：设备常连 >300 或 EMQX RSS 长期 >420MB、后台/OTA 管理并发上升、磁盘 >80%、API P99 劣化；
  建议卖到 ~500 台前升 2C4G（EMQX 1G、postgres 768m、bind/admin 各 384m/256m），>1000 台再拆 4C8G/托管 DB/CDN。
- 数据库：新增 migration 003（firmware 签名/最低版本/OTA 回执表/内容索引）纳入 `admin-migrate.sh` 并演练；
  备份沿用同库 `pg_dump`（自动覆盖新表），上线/回滚按 docs/03 §7.1、docs/09 §3.5。
- 证书/域名：api/mqtt/admin 沿用通配符；`firmware/media` 用 CDN 证书或同一通配符；监控新增心跳成功率、OTA 成功率/失败原因、
  CDN 下载量与 404、证书剩余天数、磁盘与 2C2G 水位；日志沿用 json-file 轮转+审计。

## 6. CI/CD 与签名密钥

- 现状：GitHub Actions 仅 `ci.yml` 4 jobs（verify/android/admin/ipk），artifact 14 天，无 release/签名/发布。
- 目标流水线：PR→全量 verify；`v*` tag→构建矩阵（APK/ipk/固件）→产物 sha256+manifest 草稿→**离线签名 job**
  （自托管 runner/受保护 Environment + 人工审批）→ 发布 OSS/CDN→切 manifest 指针→后台登记 firmware；生产部署仍人工按 docs/09。
- **密钥安全**：镜像签名私钥、正式 Android keystore 离线/HSM；CI 只在受保护 tag/Environment 临时注入，绝不落仓库/日志/artifact；
  fork PR 禁止触达签名；临时文件 600 即用即删；优先云 KMS/HSM 或 OIDC 短期凭据；密钥使用留审计（谁/何时/签了哪个 sha256）。
- 归档与可追溯：artifact 90 天 + OSS 冷存；每次发布保留 buildinfo/SBOM/checksum/manifest 历史；失败不发 stable 指针。
- 部署边界：CI 自动到 staging/产物发布为止；生产升配/迁移/回滚必须人工执行并留变更记录（与 docs/09 一致）。

## 7. 供应链与合规

- **供应链**：ImageBuilder 固定版本+sha256、OpenWrt 包 feed 快照与 pin、ipk 构建可复现、CA 链来源可查；
  SBOM（SPDX/CycloneDX）+ 依赖漏洞扫描（npm audit/Trivy/Dependabot）+ OpenWrt 安全公告跟踪（23.05 已进入维护末期，
  建议统一升 24.10.x 后冻结基线）；**售卖 OpenWrt 整机含 GPL 组件，需随附/书面提供对应源代码**。
- **硬件合规**：整机 3C（电源适配器/EMC）、含无线机型 SRRC 型号核准、说明书/警示/保修与三包；售后与召回流程。
- **隐私合规**：ICP 备案（docs/09）、儿童个人信息（docs/05）、APP 隐私政策与最小权限、日志/审计保留期限、数据删除通道；
  固件/OTA 包不含用户数据。

## 8. 成本估算（人民币，粗略；不含硬件 BOM/物流/售后备件）

| 项目 | 100 台 | 500 台 | 1000 台 | 说明 |
|---|---|---|---|---|
| 云主机 | 2C4G ¥150–250/月 | 2C4G–4C8G ¥250–500/月 | 4C8G 或拆分 ¥600–1200/月 | 含备份盘；EMQX/DB/后台 |
| 对象存储 | ¥5–15/月 | ¥20–40/月 | ¥40–80/月 | 固件/APK/题库历史版本 |
| CDN 下载流量 | 首年 ~10–25GB，¥5–15/年 | ~60–150GB，¥30–80/年 | ~120–300GB，¥60–160/年 | 按每台 1–3 次×30–120MB 估 |
| 域名/证书/备案 | ¥100–200/年 | 同左 | 同左 | CF 免费证书可用 |
| 监控/短信/推送 | ¥10–30/月 | ¥30–80/月 | ¥60–150/月 | 到期/激活提醒可选 |
| 云侧合计 | ~¥200–450/月 | ~¥350–750/月 | ~¥800–1500/月 | 不含人力 |
| 人力 | 运维 0.2 FTE + 产线测试 0.2 FTE | 同左 | 运维 0.3 + 产线 0.3 + 客服 0.5–1 FTE | 产线/客服随量增 |

一次性投入：烧录工装/测试架/样机约 ¥3–10k；正式签名密钥仪式/HSM 视选型；商店上架与软著按渠道另计。

## 9. 验收标准与差距（人日为粗估，不含硬件采购/备案等待）

| 交付项 | 现状 | 缺口/验收 | 优先级 | 人日 | 依赖 |
|---|---|---|---|---|---|
| 机型与 ImageBuilder 矩阵 | x86/64 已可；ARM 模板空 | x86 两镜像+校验；ARM 选定机型后至少 1 机型联网/无线/回滚验证 | P0 | 3–5 | 样机、OpenWrt 版本统一 |
| 固件 CI job | 无 | matrix 构建 + artifact + checksum + 双构建比对 | P0 | 2–3 | 构建机/缓存 |
| 镜像签名链 | 仅 sha256 | 离线 Ed25519 签名、公钥固化、验签脚本、密钥仪式 | P0 | 2–3 | HSM/离线机 |
| manifest/发布托管 | 手工 deliverables | OSS/CDN + `manifest-firmware-app` 规范/生成/签名/指针切换 | P0 | 3–4 | 域名/备案/CDN 账号 |
| 烧录/首启/贴码 SOP | 脚本支持构建期身份 | 通用镜像+首启配对+烧录测试贴码+良率/返修表 | P0 | 3 | 工装、产线 |
| 设备端 OTA 客户端 | 无 | 拉 manifest/验签/下载/sysupgrade/回滚/上报（含心跳） | P0 | 6–10 | 真机、签名公钥 |
| 云端 OTA 真下发 | stub queued | migration 003（签名/最低版本/回执）、下发与统计、失败自动暂停 | P1 | 3–5 | P0 设备侧协议 |
| APP 正式分发 | 测试 keystore | 正式 keystore + version API/下载页 + 更新弹窗 + 指纹校验 | P1 | 3–5 | 域名、签名仪式 |
| 2C4G/监控/备份演练 | 2C2G 未压测 | 升配基准、监控告警、迁移/恢复演练 | P1 | 2–3 | 监控账号 |
| SBOM/合规材料 | 无 | SBOM+漏洞扫描+3C/SRRC/GPL 源码提供+隐私政策 | P2 | 3–5 | 法务/认证机构 |

**合计**：P0 约 19–28 人日（含联调），P1 约 8–13 人日；关键路径=硬件定型 → 签名/托管 → 设备端 OTA → 灰度演练。
**不可本地验证**：ImageBuilder 下载与真机构建、真机 sysupgrade/断电回滚、签名 HSM/CI runner、OSS/CDN 端到端、
无线 SRRC/3C、商店上架——必须在 staging/产线实测后勾选，不得以静态检查替代。
**需先拍板的 3 件事**：①首年机型（先 x86 还是加 ARM）；②正式签名密钥托管方式（离线机/HSM/云 KMS）；
③固件分发域名与 CDN 供应商（含备案主体）。
