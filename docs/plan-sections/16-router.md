# 16 · OpenWrt 定制固件 / 认证门户 / 自动试卷 / 采集阻断 / OTA 端侧方案

> 范围：**端侧（路由器）**从 v1.2.5 演进到"整机成品"形态的落地方案；云端/商家后台/APP 只给接口建议。
> 依据：docs/02 v1.7、docs/06、docs/13、docs/14、docs/15、router-agent/README v1.2.5（96 用例 / ipk 102 / simulate 71）与现有代码。
> 约束：不改代码；不写真实密钥；所有域名/ID/sha256 为占位。

## 0. 结论摘要

- **不推翻现有实现**：v1.2.5 已有答题状态机、quiz portal、P1-1 题库门禁、net.block 权威、年级同步、本地 API、题库银行/镜像脚本，本方案是在其上加"成品化"三层：**镜像产线 → 认证门户 v2 → 云卷/采集/阻断/OTA**。
- **现有基线（v1.2.5）**：8 个受控动作（enable/disable/unlock/extend/grade.set/block/allow/whitelist）、locked/answering/unlocked 状态机 + nft 原子策略、quiz portal（独立 uhttpd/HMAC 会话/限速锁定/P1-1 门禁）、年级同步（grades.map + banks）、本地 APP API（pair/status/cmd，Bearer/限速/4KB）、题库银行与编译校验、ImageBuilder 脚本；本地测试 96、ipk 校验 102、生命周期模拟 71、broker e2e 36。
- **P0（先做才可卖成品）**：镜像签名/可复现/产线烧录贴码；CNA + walled garden 门户；云端按配置出卷 + 离线回退 + 评分/冷却；OTA 签名校验/保配置/回滚预案。
- **P1**：按应用/域名/类别阻断、流量与内容口径上报、夜间/门户/答题事件告警；**P2**：A/B 升级、灰度与更细统计。
- **最大缺口**：端侧目前只有"本地题库 + 单机策略"，没有"云端配置拉卷/内容目录/事件上报/OTA"，也没有镜像签名与产线；云端 docs/15 的 firmware/ota_jobs 已就绪但"不下发"，需端侧 OTA 协议补齐。
- **风险底线**：不做 TLS 中间人；答案不下发客户端；儿童数据本地判定、云端仅聚合；离线时答题/管控不依赖云。

## 1. 定制镜像产线

### 1.1 目标硬件

| 档位 | 建议平台 | 典型 | 适用 | 注意 |
|---|---|---|---|---|
| 家用量产 | MediaTek filogic（MT7981/MT7986） | GL-MT3000、BPi-R3、RAX3000M | Wi-Fi6、2.5G 口、功耗低 | OpenWrt 24.10 支持好；需确认 flash ≥128MB、RAM ≥256MB |
| 软路由/高端 | x86/64（N100/J4125） | 自攒/工控 | 大户型、高并发、可跑 nlbwmon/DPI | 成本高、需外置 AP 或自带无线网卡 |
| 低端存量 | ramips mt7621 | 老款 AC 路由 | 价格敏感 | 性能弱：限制并发、采样降频、关闭 DPI |

建议：**首款量产选 MT7981（filogic）**，x86 作为测试/高端 SKU；两档共用同一 `profiles/` 机制。

### 1.2 构建流水线（在现有 build-image.sh 上扩展）

```mermaid
flowchart LR
  A[固定版本 OpenWrt ImageBuilder] --> B[packages-common + profiles]
  C[router-agent ipk] --> D[files/ 文件层]
  E[内容包: 题库/应用库/规则模板] --> D
  F[image-files: network/首启] --> D
  B --> G[组装镜像]
  D --> G
  G --> H[生成 manifest: 机型/版本/sha256/兼容范围]
  H --> I[离线私钥签名 Ed25519]
  I --> J[产物库 + 灰度清单]
  J --> K[产线烧录/贴码/工装自检]
```

- 可复现：容器固定 ImageBuilder/包版本、`SOURCE_DATE_EPOCH`、产物 manifest 记录全部输入（Git commit + 内容包版本）；两次构建 sha256 必须一致。
- 预置：CA 链、device_id 占位、`pair_key`（逐台注入，写 0600 + 二维码）、题库/应用库版本、`uci-defaults` 首启（96 扩展激活流程）。
- 分区/升级保留：squashfs+overlay；`sysupgrade.conf` 保留 `/etc/kids-remote`、`/etc/config/kids-remote`、题库/成绩/事件 spool；镜像 **必须** 带 `-k` 语义保配置测试。
- 签名：镜像与 manifest 双签（Ed25519 离线私钥，公钥固化在 bootloader 可验位置或首启分区只读）；设备侧升级前验 manifest + 镜像 sha256 + 机型/版本单调（防降级）。
- 产线：批量烧录（USB/网络 PXE）→ 注入 MAC/序列号/pair_key/激活码 → 自动贴标（device_id/激活码/pair_key 三码）→ 工装自检（启动/联网/MQTT 注册/门户自测/OTA mock）→ 生成出厂报告入库。
- **与现有 build-image.sh 差距**：已有 ImageBuilder、profiles、包清单、banks/bank-mode、image-files 隔离（不会污染 .ipk）；缺签名/manifest/可复现/产线注入/工装/多机型矩阵/回滚策略/CI。估 **5 人日**。

## 2. 认证门户（CNA + walled garden，核心）

### 2.1 网络探测与 CNA

| 系统 | 探测行为 | 端侧做法 |
|---|---|---|
| iOS/macOS | 请求 `captive.apple.com/hotspot-detect.html`，期待 `Success` | 未认证时 DNS 劫持该域名到门户/返回 302；门户页 HTTP |
| Android | `connectivitycheck.gstatic.com/generate_204` 期待 204 | 同上，返回 302 到门户 |
| Windows | `www.msftconnecttest.com/connecttest.txt` + NCSI | 同上 |
| 微信/浏览器 | 用户主动访问任意 HTTP | locked 态 DNAT tcp/80 → 门户 |

- HTTPS：**不能** MITM；门户只走 HTTP 80；对 CNA 的 443 探测返回连接失败/放行门户域名 443，让系统回退 HTTP（iOS 需 captive 提示）。
- 端口：CNA/UAM 均期待 80，成品建议门户直接监听 80 或 nft DNAT 80→16808（现有 captive redirect 已对 tcp/80 做受控 redirect，复用即可；管理页/HTTPS 不受影响）。
- captive 守卫沿用现有 `quiz_captive_redirect` 语义：`captive=1 且 portal=0` 不渲染 redirect；默认关闭，成品默认开启。
- 可选 RFC 8908 captive portal API（`/captive-portal-api`）提升 iOS 体验（P2）。

### 2.2 walled garden（未认证/未通过时只放行的目的地）

- 门户自身（IP/端口）、云端 API/MQTT（8883）、题库/试卷/OTA CDN、NTP、系统升级源、激活/授权接口。
- 用 **域名→IP 集合 + 版本号**下发（`walled_garden_version`），端侧 nft set 原子替换；CDN/多 IP 需定时刷新，域名解析失败时保留上一版（fail-closed 仅放行旧集合）。
- 禁止把整个网段/大厂 IP 段整段放行；放行列表审计可回滚。

### 2.3 门户生命周期与策略

```mermaid
stateDiagram-v2
  [*] --> locked
  locked --> portal: 新设备/租约/到期
  portal --> exam: 开始答题
  exam --> passed: 得分≥60
  exam --> cooldown: 得分<60
  cooldown --> portal: 冷却结束(默认30min)
  passed --> unlocked: 放行30min(可调)
  unlocked --> locked: 到期/家长断网/夜间策略
  portal --> exempt: 家长/访客白名单
```

- 多设备：按 MAC 独立会话；家长设备/访客策略可豁免或走简化门户；一家庭多孩子按 `grades.map` 年级。
- 断网/超时/重连：会话状态持久化（0600），重连续期或重新出卷（可配）；NTP 未同步时用单调时间并告警；锁定期 GET/POST 也拒绝。
- 建议 UCI（增量，向后兼容）：`portal_mode 'cna|http302|both'`、`walled_garden_version`、`exam_total_score '100'`、`exam_pass_score '60'`、`exam_unlock_minutes '30'`、`exam_cooldown_minutes '30'`、`exam_max_attempts_per_hour`、`exempt_macs`、`guest_policy 'portal|allow'`。
- 接口：`GET /portal/api/state`（无答案）、`POST /portal/api/start`、`POST /portal/api/submit`（会话令牌+nonce）；CNA 探测走同一 uhttpd 的固定路径。

## 3. 云端自动出卷 + 离线回退

### 3.1 出卷与判分

- 后台设置：年级/难度/学科分布/题数/**总分 100**/通过线 60/时长/冷却；云端生成 `paper_id`（含配置快照 + 版本）。
- 端侧优先 **HTTPS 拉卷**（论文可能 >4KB，MQTT 4096 上限不适合传全文）：`GET /api/router/exam/paper?device_id&grade&subject&difficulty&count`，设备 mTLS/JWT；MQTT 只发 `exam.assign` 通知（paper_id/摘要）。
- **答案不下发客户端**：paper 下发 `questions`（无 answer）；答案以 `answer_blob` 加密（设备公钥/派生密钥）随卷下发仅供路由器本地判分，或交卷后云端回判（离线时不可用）。推荐前者 + 本地判分，兼顾离线与防作弊。
- 离线回退：缓存最近 N 份卷（0600，含校验）→ 无网用缓存 → 缓存空用本地题库（现有 `quiz_bank_customized` 门禁）→ 本地按年级/难度抽题组卷；回退事件上报。
- 评分/时长/冷却/重考：端侧计时以 NTP 为准；≥60 过 → 放行默认 30min（可调）；未过冷却默认 30min 后可重考；每 IP/MAC 每小时次数上限；重考换卷/乱序。
- 防刷：一卷一 nonce、HMAC 会话、TTL、一次提交、答案不落客户端、限速/锁定（沿用 v1.2.5 分桶）、成绩与 paper_id 绑定、云端审计异常。

### 3.2 建议 JSON / 主题

```json
// paper（下发给路由器；示例值均为占位）
{"v":1,"paper_id":"p_xxx","device_id":"ow-...","grade":"g5","difficulty":2,
 "total_score":100,"pass_score":60,"duration_sec":900,
 "questions":[{"id":"q1","score":10,"type":"single","text":"…","options":["A","B","C","D"]}],
 "answer_blob":{"alg":"x25519-aesgcm","ciphertext":"…"}}
// result（上行回执/事件）
{"v":1,"paper_id":"p_xxx","score":70,"pass":true,"answers_hash":"…","ts":1765600000}
```

- MQTT 建议：新增 `kids/{id}/exam`（通知/回执，QoS1 非 retain）与 `kids/{id}/events`（见 §6）；**不改** 现有 `cmd/result/status` 语义。
- 与现有兼容：年级来自 `grades.map`（quiz.grade.set），本地题库作为最终回退；仍受 P1-1 门禁与 `bank_customized` 约束；`questions` 沿用题库 `version:1` 结构；`quiz_questions_required` 语义由"全对"升级为"总分阈值"（UCI 可切回旧模式，避免破坏 v1.2.5 行为）。

## 4. 网络状态与内容识别口径

| 采集源 | 数据 | 用途 | 开销 |
|---|---|---|---|
| nft/conntrack counters | 每 MAC/设备上/下行字节、连接数 | 流量/在线/异常 | 低 |
| nlbwmon 或 ubus 统计 | 按内网 IP 聚合 | 设备流量排行 | 低-中 |
| dnsmasq 查询日志 | 域名查询（可关） | 域名/类别口径 | 中（需限长/滚动） |
| 可选 SNI 提取 | TLS ClientHello SNI | 域名识别（无 MITM） | 中（需加速） |
| 可选 nDPI | 应用协议识别 | 应用分类（P2） | 高（低端机不建议） |

- **不做 TLS 中间人**；无法看到 URL/内容，只能看域名/SNI/IP/端口/字节/时间。HTTP 明文域名可补，但成品应统一按"域名/类别/应用"口径展示。
- 上报：5 分钟聚合 + 事件实时；字段最小化：`bytes_up/down、sessions、top_domains(≤20)、categories、apps(≤10)、last_seen`；域名可哈希/只报类别（隐私配置，默认类别 + top 域名）。
- 商家侧：复用 docs/15 已实现的 `POST /api/admin/internal/heartbeat`（`x-heartbeat-token`）上报在线/固件版本；详细统计另走新增 `POST /api/router/telemetry`（批量、带设备鉴权）。
- 家长 APP 口径：**"用了什么（应用/类别）+ 多久 + 多少流量"**，并注明"DNS/SNI 推断，可能有误差；不记录聊天/页面内容"。UCI：`telemetry_enabled、sample_sec、report_sec、domain_log_ttl、catalog_version`。
- JSON 上报建议：`POST /api/router/telemetry`（批量，≤64KB/次），失败本地 spool 限 1MB、24h、脱敏后重传。

## 5. 精准阻断（应用/域名/类别）

- 新增动作（仍走现有 validate 白名单 + 固定 argv + nft 原子事务）：

| action | params（示例） | 语义 |
|---|---|---|
| `net.app.block` / `unblock` | `{"app":"games","mac":"aa:..","minutes":?:1..1440}` | 按应用分类阻断（默认全设备，带时间窗） |
| `net.domain.block` / `unblock` | `{"domain":"example.com"}` | dnsmasq 黑洞 + nft 目的地址集合（双保险） |
| `net.category.block` / `unblock` | `{"category":"video","schedule":"21:00-07:00"}` | 类别 + 时段模板 |
| `net.policy.set` | `{"template_id":"...","version":"..."}` | 云端规则模板整包下发（原子替换+审计） |

- 实现：域名→`nft set`（v4/v6）+ dnsmasq `address=/domain/`；应用→内容中心应用库（域名/端口/IP）编译成 set；类别→应用集合。生效于 forward 链 dst 集合，**家长 allow > 应用/类别 block > 默认策略**；白名单例外优先。
- 与现有 nft 兼容：沿用"候选文件→nft -f→失败回滚/apply_failed→watchdog 补偿"；规则版本化、可回滚；`net.block`（家长断网）最高优先，仍置 `quiz_enabled=0`。
- 残余风险：DoH/DoT/VPN/热点绕过（建议阻断常见 DoH 或强制本地 DNS）、IP 漂移、CDN 共享 IP 误杀、TLS1.3 ECH 隐藏 SNI；需在 APP 标注"尽力而为"。

## 6. 事件与告警

- 设备识别：DHCP 租约（MAC/主机名）+ 家长标记（家长/孩子/访客）+ 静态绑定；未知设备按"访客"策略；MAC 可伪造，重要策略以家长标记为准。
- 事件统一信封：`{v:1,event_id,device_id,ts,type,severity,data}`；`event_id` 去重（端侧 24h 缓存），本地 spool 断网缓存、批量上报、指数退避。
- 类型：`wifi.connect`、`portal.enter`、`exam.start/pass/fail`、`unlock.expire`、`night.connect`（默认 22:00–06:00，IANA 时区可配；仅孩子设备，免打扰/冷却去重）、`net.block/allow/app_block`、`online/offline`、`ota.*`。
- 上报：建议 `kids/{id}/events`（QoS1 批量 ≤4KB）或 `POST /api/router/events`（HTTPS 批量）；保留现有 `status` retained 在线心跳（扩展 `fw/model/ip` 可选）。
- 商家管控：复用 docs/14 `POST /api/admin/devices/{id}/actions`（commandPublisher→MQTT）作为后台下发入口；端侧仍按本地 `cmd_whitelist` 二次校验，越权/未知动作回 1002/1006。

## 7. OTA 端侧

```mermaid
sequenceDiagram
  participant M as 商家后台(ota_jobs)
  participant C as 云端
  participant R as 路由器
  participant A as 家长APP
  M->>C: 创建 ota_job(固件/目标/灰度%)
  C->>R: MQTT ota.notify(version,url,sha256,size,model,manifest)
  R->>R: 校验机型/版本单调/签名/sha256/空间/网络/时段
  R->>C: 下载进度/结果事件
  R->>A: (可选) APP 弹窗提示"固件可升级"
  R->>R: sysupgrade(保配置) → 健康检查 → 成功标记/失败回滚
```

- 校验：manifest Ed25519 签名 + 镜像 sha256 + 机型兼容 + 版本 **单调防降级**（license/设备状态）；默认维护窗口 03:00–05:00（可配，错过则顺延/OTA 任务过期）；下载走 HTTPS，URL 只来自签名 manifest（禁止任意 URL）；空间 ≥2×镜像、电量/电源条件（成品无电池则要求稳定供电）、维护窗口。
- 保留与回滚：`sysupgrade` 保 `/etc/config` 与 `/etc/kids-remote`；备份旧版本镜像/配置；启动后健康检查（agent 上线、portal、nft），失败置回滚标志、下次重启回旧分区（若硬件支持 A/B）；无 A/B 的 SKU 提供"工厂救援"（恢复模式/串口/HTTP recovery），明确不承诺零变砖。
- 灰度：云端 `rollout_percent` + 批次；端侧上报成功/失败/回滚，后台汇总；APP 弹窗只提示不强制自动装（可配"自动维护窗口安装"）。
- 接口：MQTT `kids/{id}/cmd` 增加 `ota.notify`/`ota.install`（params 含 manifest_id/version/window）；回执复用 `cmd/result`；进度事件 `ota.progress`。UCI：`ota_enabled、channel 'stable|beta'、check_interval、maintenance_start/end`。
- 与 docs/15 对齐：后台 `firmware/ota_jobs` 表与 API 已存在，端侧补"设备接收/校验/回执"即可；商家"一键升级"=创建 ota_job，不做设备直连。
- APP 弹窗：云端 `GET /api/app/devices/{id}/ota` 返回可用版本/是否强制/维护窗口；MQTT `ota.available` 事件触发弹窗；安装结果回写 `ota_jobs.stats_json`（docs/15），失败原因分类（签名/空间/网络/机型/回滚）。

## 8. 安全 / 合规 / 隐私

- 门户/答题：会话 HMAC + 一次性 nonce + 试卷绑定 + 计时/次数限制 + 答案不下发；防重放/防改分；改分只信端侧签名结果（云端可复核异常）。
- 固件/升级：镜像+manifest 双签、防降级、HTTPS、CA 链固化；禁 root 弱口令/无密码 shell；默认关闭 WAN 管理。
- 数据最小化：答题判定/成绩/流量明细尽量留在本地；云端仅收聚合与事件；不采集聊天/页面内容；域名可哈希；日志脱敏（无答案/token/密码）；家长同意与隐私政策；儿童个人信息按本地处理、最小必要、可删除。
- 现有加固沿用：P1-1 默认题库门禁、`net.block` 权威、并发锁、原子写、API `pair_key`/限速/Bearer/4KB；新增：OTA 签名、门户会话、事件签名/去重。
- 残余风险（需在合同/APP 提示）：LAN HTTP、token 长期有效、DoH/VPN 绕过、MAC 伪造、CNA 系统差异、root CGI、`/proc` HMAC key 窗口、采集精度误差、无 A/B 的 OTA 回滚限制。

## 9. 测试与验收

- **本地可模拟**（沿用 aedes/mocks，新增）：CNA 探测请求（3 系统）、walled garden 下发/版本化、云端拉卷（mock HTTPS）/断网回退、评分/冷却/限速、事件批量/去重、OTA manifest 签名/机型拒绝/进度；纳入 `run-tests`/`tool-tests`。
- **真机**：iOS/Android/Windows CNA 弹门户、walled garden 只放行必要域、断网答题/回退、10 台设备并发、应用/域名阻断生效与误杀、夜间连接告警、OTA 灰度/断电/回滚、低端机吞吐/内存。
- 需求映射验收：
  - R1 整机镜像：烧录→首启→激活→上线（产线工装）。
  - R2 认证+100 分卷：连 Wi-Fi 弹门户→按年级出卷→≥60 联网（默认 30min）。
  - R3 状态/时长/内容+精准阻断：APP 看到设备/应用/时长/类别；阻断命中。
  - R4 深夜连接/门户事件提醒：事件到达 APP/后台且去重。
  - R5 外网可控：云端/APP 远程指令闭环（A19/A20）。
  - R6 上报商家+OTA：心跳/统计到商家后台；一键升级→设备升级/APP 弹窗。
- 退出标准：P0 用例全绿 + 真机冒烟；失败回滚演练通过。

## 10. 差距与工作量（现状 = router-agent v1.2.5）

| 能力 | 已有什么 | 缺什么 | 优先级 | 估人日 | 依赖 |
|---|---|---|---|---|---|
| 镜像产线 | build-image.sh/profiles/packages/image-files/bank-mode；.ipk 102 校验 | 签名/manifest/可复现/产线注入/工装/多机型/回滚 | P0 | 5 | 硬件选型、私钥保管 |
| 认证门户 | quiz portal、captive tcp/80 redirect、状态机、限速、net.block 权威 | CNA 全系统、walled garden v2、多设备/访客/家长策略、HTTPS 受限处理 | P0 | 4 | 云端域名/IP 列表 |
| 自动出卷 | 本地题库、年级同步、HMAC 令牌、评分（全对） | 云端拉卷/缓存/离线回退、总分 100/60 分阈值、冷却/重考、答案加密下发、防刷 | P0 | 5（端）+3（云） | 内容中心/API |
| 采集与内容 | status/心跳（online/fw）、无流量统计 | nft/conntrack/nlbwmon 聚合、域名/类别口径、上报限流/隐私 | P1 | 6 | 应用库/类别目录 |
| 精准阻断 | net.block/allow/whitelist、nft 原子事务 | 应用/域名/类别动作、set 同步、时段模板、白名单例外 | P1 | 7 | 内容中心应用库 |
| 事件告警 | MQTT status/cmd/result、日志 | 事件模型/spool/去重、夜间/门户/答题事件、批量上报 | P1 | 3 | 云端事件入库 |
| OTA 端侧 | 无（后台 docs/15 firmware/ota_jobs 已实现） | 通知/下载/签名校验/保配置/健康检查/回滚/灰度进度 | P0 | 6 | 镜像签名、更新服务器 |
| 安全隐私 | P1-1/锁/原子写/本地 API 加固 | 固件签名、防降级、隐私脱敏、儿童数据策略 | P0 | 3 | 法务/隐私文本 |
| 测试 CI | 本地 96 用例/ipk 102/sim 71/e2e 36 | 新功能模拟、真机矩阵、产线工装测试 | P1 | 4 | 硬件实验室 |
| **合计** | — | — | — | **P0 ≈ 23；P1 ≈ 20；P2 ≈ 8** | — |

- 里程碑建议：M6A 镜像+门户（1 周）→ M6B 云卷+离线（1 周）→ M6C 采集/阻断/事件（1.5 周，可与 6D 并行）→ M6D OTA（1 周）→ 真机/产线验收（1 周）。
- 开放决策：CNA 用 DNS 劫持还是 302（推荐 both）、门户是否上 HTTPS（需证书/客户端体验权衡）、OTA 是否做 A/B（按硬件成本）、采集是否默认开启域名日志（建议默认类别、域名可关）、家长/访客识别口径（MAC 标记 vs 云端绑定）。
