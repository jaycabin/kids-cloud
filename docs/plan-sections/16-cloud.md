# 16 · 云端 + 商家后台方案（自动组卷/评分、遥测、事件告警、远程管控、OTA/APP 版本）

> 依据：docs/02 v1.7、docs/03、docs/09、docs/13、docs/14、docs/15 及 bind-api / admin-api（V1.5 已上线）现状。
> 定位：**方案与契约增量建议**，不改代码、不含真实密钥；实施时以本文为输入，由 Lead 冻结 docs/02 v1.8 后拆分任务。
> 需求代号：R1 自动出卷/评分（100 分、≥60 过）；R2 联网条件（≥60 分、默认 30min、未过冷却/限次）；R3 路由上报网络状态给商家；R4 商家管控用户 WiFi（按应用/类别阻断等）；R5 固件 OTA + APP 升级弹窗；R6 家长 APP 外网查看/控制。

## 0. 一页结论：复用 vs 新增

```mermaid
flowchart LR
  subgraph 现有[现有 2C2G 栈（复用）]
    N[nginx api/mqtt/admin] --> B[bind-api]
    N --> A[admin-api + admin-web]
    E[EMQX 5.8.9] -->|auth/acl 回调| B
    A -->|EMQX REST 发布/踢会话| E
    A --> DB[(Postgres 同库)]
    B --> DB
  end
  subgraph 新增[新增服务]
    X[exam-api 组卷/评分/试卷下发]
    W[ingest-worker MQTT 遥测/回执消费者]
    S[OTA/APK 存储卷或对象存储+CDN]
  end
  X --> DB
  W -->|MQTT 订阅| E
  W --> DB
  A -->|REST 内网| X
  X -->|命令发布| E
  S --- N
  R[路由器 Agent] -->|MQTT telemetry/result| E
  R -->|HTTPS 取卷/交卷| X
  P[家长 APP] -->|MQTT events + HTTPS API| B
```

| 能力 | 复用 | 新增/改动 |
|---|---|---|
| 账号/绑定/MQTT 认证 ACL | bind-api、EMQX、nginx | EMQX 主题/ACL 扩展（docs/02 v1.8）；新增设备 HTTP 设备令牌 |
| 后台 CRUD/RBAC/审计/告警/工单/固件台账/心跳 | admin-api V1.5（**已有** firmware、ota_jobs、alerts、heartbeat、content_banks、tickets） | 题库/试卷配置、遥测看板、真实命令下发（替换 stub）、真实 OTA 执行、APP 版本管理 |
| 自动组卷/评分/试卷下发 | — | **exam-api**（新，128–192M）+ exam 表 |
| 网络遥测采集 | EMQX | **ingest-worker**（新，96–128M）+ telemetry 表/日聚合 |
| 固件/APK 分发 | nginx / 存储卷（P0）→ 对象存储+CDN（P1） | 签名 URL、断点/限速、灰度与回滚 |
| 家长外网看/控 | bind-api 现有 API + MQTT cmd/status/result | 新增 `usr/{uid}/events` 推送主题（v1.8） |

**结论**：不新增 broker/数据库/第二个 2C2G；P0 建议规格升到 **2C4G**（新增 2 个 Node 进程约 +256–320M，2C2G 仅能靠 2G swap 勉强跑 P0 子集）。全部新表落同一 Postgres，按迁移 003/004 增量、只做加法。

## 1. 现状、契约边界与冲突（先读）

| 现有事实 | 对方案的影响 |
|---|---|
| docs/02 v1.7 MQTT 仅 3 个主题（`cmd`/`cmd/result`/`status`），ACL 精确匹配、禁通配、payload ≤4096B、clean_session=true 不堆积 | 遥测/事件推送/OTA 进度**必须**升 v1.8 新增主题；离线命令不能依赖 MQTT 会话队列 → 云侧 `command_jobs` 持久化重试 |
| 云端只做透传与归属校验，动作语义由路由器定义（docs/02 §3.2）；router-agent 1.2.5 仅支持 7 个动作 | 新动作（exam.*/app.*/ota.*）**需 router-agent 同步升级**并做能力协商，否则返回 code=1002 |
| bind-api 只处理父母账号 JWT；设备密码只存 argon2 hash | 设备 HTTPS 取卷/交卷需新增**设备令牌**端点（或由 bind-api 签发短时 device JWT） |
| admin-api V1.5 已实现 firmware/ota_jobs（创建即 queued，**无真实下发**）、commandPublisher **stub**、alerts/refresh、heartbeat | 本方案把 stub 接真实 EMQX publish，并将 ota_jobs 扩为真实状态机；无需重建模块 |
| docs/13 §15：2C2G 保守 ≤300 台/≤500 MQTT 连接；docs/03 §10 内存上限合计 1.34GB+swap | 遥测/考试流量必须**边缘聚合+保留期分层**；新增进程需要 2C4G 或裁剪 |
| 路由器本地答题页仍是“题库随包”，答案在端侧（docs/06 A22） | 云端试卷服务是**新模式**（答案仅服务端），与本地 portal 并存：由后台配置开关选择，避免破坏 A22 验收 |
| APP 无 GMS、侧载内测 | 升级弹窗走“打开 APP 时拉版本 API + 可选 MQTT 事件”；厂商推送列 P1 |

## 2. 题库/试卷服务（R1/R2）

**数据表（exam schema，字段摘要）**

| 表 | 关键字段（唯一/索引） |
|---|---|
| `question_bank` | id、grade(1–12)、subject、difficulty(1–5)、knowledge_points[]、type(single/multi/judge/fill)、stem、options jsonb、answer jsonb（**仅服务端**）、explain、status、content_hash、created_by/at；索引(grade,subject,difficulty,status) |
| `exam_templates` | id、name、grade、subject、config jsonb（题型/难度配比/总分/时长/通过分/冷却/每日限次/知识点覆盖）、version、status(draft/published/archived)、gray_percent、created_by/at；唯一(name,version) |
| `exam_papers` | id、template_id、template_version、family_id、device_id、seed、paper_json（题干+选项，**无 answer**）、total_score=100、duration_sec、pass_score=60、status(issued/submitted/expired/void)、issued_at/expires_at；唯一(device_id,issued_at 桶)防并发重发 |
| `exam_attempts` | id=attempt_id(uuid)、paper_id、device_id、family_id、answers jsonb、score、passed、started_at/submitted_at、submit_ip、status；唯一(attempt_id)（幂等） |
| `exam_events` | id、attempt_id、device_id、type(issued/started/submitted/passed/failed/timeout)、detail、ts（审计与遥测共用） |

**自动组卷算法（服务端，exam-api）**：按模板过滤 grade/subject/status=active；按难度配额和题型配额抽取；题 id 去重 + `content_hash` 近似去重；知识点覆盖 ≥80%（贪心补齐）；不足时降级同知识点/相邻难度并记 `degraded`；校验分值合计严格 100（最后 1 题兜底调整）；同一设备 24h 内不重复同一题（paper 历史查重）；随机性用服务端 CSPRNG + 试卷 `seed` 存档可复现；试卷版本=模板 version+题池快照时间，模板发布走 draft→published，灰度 `gray_percent` 按 family_id hash 选中，未选中回落上一 version。

**下发/评分/冷却**：后台“考试配置”开启 cloud_exam 后，路由器锁定页展示“开始考试”→ `GET /api/exam/papers/current`（设备 JWT）→ exam-api 生成/返回 paper_json（含 paper_token，TTL=时长+5min）→ 路由器本地采集答案、倒计时结束或提前交卷 → `POST /api/exam/attempts`（幂等 attempt_id）→ 服务端评分（答案从不下发；客观题自动判、主观题 P1）→ `passed = score>=60` → 通过则 exam-api 调 admin-api 内部接口/直接 EMQX publish `quiz.unlock`（minutes=配置，默认 15）并推 events；未过则按模板冷却（默认 10min）与每日限次（默认 3 次）拒绝并返回 `cooldown_until`；时长默认 30min 可调（10–120），超时按已答提交并记 timeout。路由端只缓存**题干**（不含答案），离线时可答题但**只有服务端确认通过才解锁**（P0 强制在线交卷；离线缓存/补交列 P2）。

**答案防泄露**：paper_json 不含 answer/explain；响应加 `Cache-Control: no-store`；答案表列级权限（exam-api 专用 DB 角色可读，admin-api 只读题库管理不读 answer 之外字段？管理端可读 answer 但审计）；日志/遥测禁止落答案；错题回显仅“答案已记录”直到交卷；防重放：paper_token 绑定 paper_id+device_id+nonce，一次使用；提交幂等且只能提交一次（重复 = 原结果）。

**API（新增，前缀 `/api/exam`，设备 JWT）**：`GET /papers/current`（参数 device_id；409 `exam_not_enabled`/`cooldown`）、`POST /attempts`（幂等，201/200）、`GET /attempts/{id}`（本人）、`POST /attempts/{id}/heartbeat`（防掉线，可选）。**admin 侧**（admin-api）：`GET/POST/PATCH /api/admin/question-bank`、`/exam-templates`（发布/灰度/归档）、`GET /exam-papers`、`GET /exam-attempts`（筛选家庭/设备/结果）、`POST /exam-templates/{id}/publish`。**定时任务**：每日 02:00 清理过期 paper/token；每小时软删除 30 天前 attempts 的 answers（保留分数）；可用 pg_cron 或 ingest-worker 定时器。

## 3. 网络遥测采集（R3）

**传输**：新增 MQTT 上行主题（v1.8）：

| 主题 | 发布→订阅 | QoS/retain | 说明 |
|---|---|---|---|
| `kids/{id}/telemetry` | device → ingest-worker | 0/1，false | 批量遥测帧；≤4096B/条，超量分批 |
| `kids/{id}/event` | device → ingest-worker | 1，false | 离散事件（portal.enter/night.connect/quiz.pass/fw.fail 等），`event_id` 幂等 |
| `kids/{id}/cmd/result` | device → worker（现有主题，新增订阅方） | 1 | 命令回执/OTA 进度，写 command_jobs |
| `usr/{user_id}/events` | worker/admin-api → APP | 1，false | 事件/告警推送（新，ACL 仅本人） |

**帧 JSON**（单条 ≤4KB）：`{"v":1,"device_id":"KIDS-…","seq":123,"ts":1765…,"uptime":3600,"wan":{"state":"up|down","ip":"","rssi":-50},"clients":{"total":3,"online":["aa:bb:…"]},"traffic":{"rx_bytes":123,"tx_bytes":456},"apps":{"com.tencent.mm":120},"categories":{"game":30,"video":60},"fw":"1.2.5","queue":{"pending":0}}`。事件帧：`{"v":1,"event_id":"uuid","type":"portal.enter","ts":…,"data":{}}`。
**鉴权/签名**：MQTT 复用 dev 凭据（bind-api 已校验）；HTTPS 兜底（可选 P1）`POST /api/telemetry`（bind-api 新增 device JWT）。设备令牌：bind-api 新增 `POST /api/device/token {device_id,secret}`（限速+锁定，30–120min JWT，claims scope=device），复用 argon2 校验。
**Worker 处理**：订阅 QoS1 → 本地内存缓冲按 device 5–10s 批量 → `INSERT … ON CONFLICT (device_id,event_id/seq) DO NOTHING`；乱序以 `seq` 单调+`ts` 容差 5min，旧 seq 丢弃计数；at-least-once 由 EMQX 重投 + 幂等唯一索引保证；写失败重试 3 次后落 `telemetry_dlq` 并告警。心跳帧同时更新 `devices_admin_meta.online/last_seen/fw_version`（复用 admin V1.5 心跳语义，MQTT 与 HTTP 心跳二选一，避免双源）。
**存储/保留**：`telemetry_raw`（按天分区，device_id,ts,seq,payload jsonb，唯一 device+seq/event_id）保留 **7 天**；`telemetry_hourly`/`telemetry_daily`（设备/家庭维度：在线时长、流量、应用 TopN、事件计数）保留 **400 天**；小时聚合由 worker 每 5min 滚动计算。隐私最小化：不落 URL/域名全量、不落孩子姓名；MAC 可截断/哈希（`aa:bb:cc:00:00:00`+hash 后 4 位）；家长 APP 仅见自家设备聚合与事件，商家后台看脱敏家庭 ID。
**查询口径**：admin-api 新增 `GET /api/admin/telemetry/overview?range=24h|7d`（在网/离线趋势、Top 应用类别、流量、事件数）、`GET /api/admin/telemetry/devices/{id}?range=`；APP 走 bind-api 新增 `GET /api/telemetry/summary`（仅自己设备）。所有查询走 hourly/daily 聚合表，禁止扫 raw 大表。

## 4. 事件与告警（R3 延伸）

| 事件 | 触发源 | 规则/去重 | 推送 |
|---|---|---|---|
| `night.connect` | telemetry event | 22:00–06:00 首次上线/连接，按 device 每日 1 条 | MQTT → APP + 告警 |
| `portal.enter` | telemetry event | 每 device 每小时 ≤1 条 | APP 通知 |
| `quiz.pass`/`quiz.fail` | exam_events | 按 attempt 1 条 | APP（含分数） |
| `device.offline/online` | LWT/心跳 | 现有 offline 告警复用，5min 抖动抑制 | 商家告警；家长 APP 状态 |
| `fw.update_failed` | cmd/result 或 telemetry | 按 job+device 1 条，连续 2 次升 critical | 商家告警 + 工单候选 |
| `app.blocked`/`boundary` | telemetry | 采样，不进告警（防日志放大） | — |

**云侧链路**：ingest-worker 规则匹配（规则表 `event_rules(type,condition_json,level,notify_channels,enabled)`，P0 硬编码 6 条，P1 后台可配）→ 写 `alerts`（复用 admin V1.5 表：type 扩为 `night_connect/quiz_fail/fw_failed/...`，需 ALTER CHECK）→ admin-api 生成 `usr/{uid}/events` payload 经 EMQX REST 推送 → APP；推送失败/APP 离线降级为 APP 下次拉 `GET /api/events?since=`；可选邮件/企微 webhook（配置项，P1）。**去重**：唯一键 (type,target,dedupe_key)，dedupe_key=日期/attempt/job；同一告警 5min 内不重复推送。**工单联动**：critical 告警可一键“转工单”（admin-api 现有 tickets API 已可用），P1 自动建单。

## 5. 远程管控命令链路（R4/R6）

```mermaid
sequenceDiagram
  participant APP as 家长APP/商家后台
  participant API as bind-api/admin-api
  participant W as ingest-worker
  participant MQ as EMQX
  participant R as 路由器Agent
  APP->>API: HTTPS 动作请求（JWT+CSRF/RBAC+审计）
  API->>API: 事务写 command_jobs(pending)+admin_audit
  API->>MQ: publish kids/{id}/cmd（QoS1，ts/ttl）
  MQ->>R: 指令（离线则留存 command_jobs 等待上线事件）
  R->>MQ: kids/{id}/cmd/result（code/msg/data）
  MQ->>W: result
  W->>API: 更新 command_jobs=done/failed（幂等 id）
  API-->>APP: 推送 usr/{uid}/events / APP 轮询查询
```

**新增动作（router-agent 需实现，云端白名单扩展，沿用 `kids/{id}/cmd` 单一下行主题，无需新下行主题）**：

| action | params | 说明/边界 |
|---|---|---|
| `app.block` / `app.allow` | `{apps:["com.tencent.mm",…],minutes?}` | 按应用阻断/放行；应用识别依赖**应用库**（content_banks type=app_catalog）下发的域名/IP 集合→nftables set；真 DPI 列 P2 |
| `category.block` / `category.allow` | `{categories:["game","video"],minutes?}` | 按类别（同应用库分类）批量；与 `net.block` 区别：不整体断网 |
| `apps.set` | `{mode:"block"|"allow",apps:[],categories:[],minutes?}` | 原子替换语义（幂等，可整体撤销） |
| `exam.begin` | `{paper_token,exam_id,duration_sec}` | 通知路由器进入考试模式（可选；也可纯 HTTPS 取卷） |
| `quiz.unlock`（现有） | `{minutes:1..240}` | 交卷通过后由 exam-api 代理发布 |
| `ota.update` | `{url,sha256,version,size,model}` | 触发插件下载安装（签名校验）；进度走 telemetry/cmd/result |
| `net.block/net.allow/quiz.*/net.whitelist.set`（现有） | 不变 | 兼容现有 7 动作 |

**可靠性**：`command_jobs(id,caller_type,caller_id,device_id,action,params,status(pending/sent/done/failed/expired/cancelled/offline),mqtt_msg_id,created_at,sent_at,result_at,ttl,attempt)`；`id`=16 hex 由调用方生成，路由器去重；重试指数退避（5s/15s/60s，最多 3 次）；设备 offline（LWT/心跳）→ status=offline，上线事件后由 worker 重新发送；TTL 过期置 expired 并审计；命令幂等键=id，result 只接收首次。**权限**：parents 只能对自有设备（bind-api 现有 owner 校验）；admin 走 RBAC 新权限 `remote:execute`（operator/tech/superadmin，support 限 net.*/quiz.unlock）；**所有发送/结果/失败写 admin_audit**，家长侧写 audit_log。**与现有 ACL**：下行仍 `kids/{id}/cmd`（ACL 不变），但云端 cmd 白名单需从 7 扩至 11（admin-api policy/DEVICE_ACTIONS + docs/02 v1.8 action 语义表）；上行遥测/事件/`usr/{uid}/events` 需 ACL 正则扩展，**这是 docs/02 的破坏性增量，必须 v1.8 冻结并双跑**。

## 6. 固件/OTA 服务（R5）

**复用**：admin-api V1.5 `firmware`/`ota_jobs` 表与页面（已支持登记/发布/取消、target all|model|devices、rollout 1–100，创建即 queued）。**补全**：OTA 执行器（admin-api 或 ingest-worker 的定时任务）：按 ota_jobs 计算目标设备集合（all=model 匹配已激活设备；devices 校验已做），按 rollout 百分比 hash 选中，逐台 `command_jobs` 发布 `ota.update`（限速每批 ≤10/min，可暂停）；device 回执/进度（`cmd/result` data.progress/status 或 telemetry type=ota_progress）更新 `ota_jobs.stats_json`（total/selected/downloading/installed/failed）与 status（queued→running→done/failed，百分比 100 或失败率>20% 置 failed）。**状态机**：draft firmware→published→archived；job queued→running→done/failed/cancelled；设备级 pending→sent→downloading→verifying→installing→reboot→installed/failed→rollback。**失败回滚**：路由器保留上一版本分区（A/B 或双分区，OpenWrt 用 sysupgrade 备份）；启动失败自动回退并上报 `fw.rollback`；云端记录并停止该批次。**分发**：P0 本地卷 `/srv/kids/ota` + nginx `ota.{DOMAIN}` 静态（可 CF 橙云/缓存），URL 带 **短时签名（HMAC+exp，5–10min）**；P1 对象存储+CDN（R2/OSS），支持 Range 断点与路由端限速（500KB/s–2MB/s 可配）。**签名**：固件生产端离线签名（ed25519），云端存公钥/校验 sha256，路由器验签后才刷；admin-api 仅存元信息（现有 sha256 字段复用）。**商家一键升级**：后台设备详情/OTA 页“创建任务→发布”，审计；**APP 弹窗**：路由器发现新固件后经 `usr/{uid}/events` 推 `fw.available`，APP 弹窗→用户确认→API 创建命令；同时设备端可自动下载（后台开关），静默安装默认关。

## 7. APP 版本服务（R5）

表 `app_versions(id,platform(android),version_code,version_name,min_code,url,sha256,size,changelog,status(gray/published/archived),gray_percent,force bool,published_at)`。
**API（公网，无需登录）**：`GET /api/app/version?platform=android&channel=internal&current=…` → `{latest:{version_name,version_code,url,sha256,size,changelog,force},min_version_code}`；灰度按 device/family hash 或 channel 返回稳定结果；强制升级=force 或 current<min。**托管**：APK 与固件同存储链路（P0 本地卷+nginx 签名 URL；P1 CDN），发布后台登记、sha256 校验、下载统计（nginx 日志）。**侧载配合**：无 GMS，不做静默安装；APP 启动/每 6h 拉版本 API，`force` 时阻塞功能并给下载链接；MQTT `usr/{uid}/events type=app.update` 作为即时提示。**安全**：APK 验签（查询 `PackageManager` 签名）由 APP 做；后台发布需 `appver:write` 权限+审计；禁止存真实签名私钥（APK 签名在构建机）。

## 8. 商家后台增量（admin-api/admin-web）

| 页面/模块 | 内容 | 新增权限（policy.js） |
|---|---|---|
| 题库管理 | 题目 CRUD/导入（CSV/JSON）、按年级/学科/难度/知识点筛选、审核发布 | `exam:read` / `exam:write`（operator/superadmin） |
| 试卷配置 | 模板 CRUD、难度/题型配比、总分 100 校验、时长/通过分/冷却/限次、发布与灰度、试卷预览（无答案导出） | `exam:write` |
| 考试记录 | paper/attempt 列表、分数/通过率/错题统计、导出 CSV | `exam:read` |
| 遥测看板 | 在线/离线趋势、Top 应用/类别、流量、事件；设备详情时间线 | `telemetry:read`（operator/support/tech/viewer） |
| 事件中心 | 规则列表、事件流、告警确认（复用 alerts）、转工单 | `events:read` / `events:manage`（operator） |
| 远程管控 | 真实 MQTT 下发（替换 stub）、命令列表/状态/重试、按应用/类别阻断入口 | `remote:execute`（operator/tech/superadmin）；support 限白名单动作 |
| OTA 执行 | 发布固件、创建/暂停/重试任务、进度看板、失败清单/回滚 | `ota:write`（operator/tech/superadmin，V1.5 已有） |
| APP 版本 | 版本登记/灰度/强制开关/下载统计 | `appver:write`（superadmin） |
| 家庭/设备/订单 | 增加“考试记录/遥测摘要/命令历史”子页签 | 复用现有权限 |

所有写操作复用 admin_audit；危险动作二次确认 + reason 入库；viewer 全只读；2FA 已具备。admin-web 页面路由建议：`#/exam/bank`、`#/exam/templates`、`#/exam/records`、`#/telemetry`、`#/events`、`#/remote`、`#/app-version`。

## 9. 数据模型/API/MQTT 契约增量（相对 docs/02 v1.7、docs/14/15）

**新增表（迁移 003_exam.sql / 004_telemetry.sql，均幂等）**：`question_bank`、`exam_templates`、`exam_papers`、`exam_attempts`、`exam_events`、`telemetry_raw`（分区）、`telemetry_hourly`、`telemetry_daily`、`telemetry_dlq`、`event_rules`、`command_jobs`、`app_versions`、`ota_devices`（job×device 进度）、`device_tokens`（可选，若 JWT 无状态则省略）。**ALTER**：`alerts.type` CHECK 增加 `night_connect/quiz_fail/fw_failed`；`ota_jobs` 增 `executor_state/started_at/finished_at`；`devices_admin_meta` 增 `wan_state/category_summary jsonb`（可选）。

**REST 增量（需同步 docs/02 §6/§9、docs/14/15 页面契约）**：
| 端 | 方法/路径 | 权限/鉴权 |
|---|---|---|
| 设备 | `POST /api/device/token`；`GET /api/exam/papers/current`；`POST /api/exam/attempts`；`POST /api/device/ota/manifest` | 设备凭据/设备 JWT |
| 家长 APP | `GET /api/app/version`；`GET /api/telemetry/summary`；`GET /api/events?since=`；`POST /api/device/actions`（现有 cmd 封装，新增动作白名单+限速） | 家长 JWT |
| 商家后台 | 第 8 节页面所需 `/api/admin/{question-bank,exam-templates,exam-papers,exam-attempts,telemetry,events,commands,app-versions}` | admin RBAC + CSRF + 审计 |
| 内部 | `POST /internal/commands`（exam-api→admin-api 发布）、`GET /internal/devices/{id}/entitlement`（服务期校验） | INTERNAL_TOKEN |

**MQTT 契约 v1.8 增量**：下行仍 `kids/{id}/cmd`（action 白名单 7→11，新增 `app.block/app.allow/category.block/category.allow/apps.set/exam.begin/ota.update`，payload ≤4096B；`params` 中 apps ≤50、cidr 兼容 IPv4/IPv6）；上行新增 `kids/{id}/telemetry`、`kids/{id}/event`（device publish，ACL allow）；新增 `usr/{uid}/events`（parent subscribe 仅本人，ACL allow；publisher=worker/admin-api 使用 EMQX API key，不走 ACL 回调或为内部 principal）。**兼容/冲突**：①ACL 正则/主题表扩展=docs/02 破坏性增量，须 v1.8 双跑（v1.7 端仍只发 3 主题可用）；②payload 上限 4096 对遥测帧足够（分批），试卷不走 MQTT（走 HTTPS）；③clean_session=true 与离线队列不冲突（云侧 command_jobs 重试）；④docs/14/15 仅“加法”（新页面/新 API/权限），不修改既有字段与语义；⑤router-agent ≥1.3.0 才支持新动作，需在 status/capabilities 上报 `features[]`，云端按能力降级返回 1002 并提示升级。

## 10. 容量/成本/可靠性（2C2G vs 2C4G）

| 项 | 估算（保守，≤300 台/≤500 连接） | 结论 |
|---|---|---|
| 遥测消息 | 每设备 ~770 条/天（心跳 5min、流量/应用/客户端 10–15min、事件数十）≈ 23 万条/天≈ 2.7 条/s 均值、峰值 ~30/s | worker 批量写 PG 足够 |
| 遥测存储 | 边缘聚合后 raw ≈ 0.2–0.4KB/条 → 50–90MB/天；**raw 保留 7 天 ≤0.8GB**；小时/日聚合 ≤50MB/年 | 分区+保留期可控 |
| 考试 | 300 台×每日 1 次×~15KB（试卷+作答+事件）≈ 4.5MB/天；answers 30 天清理 | 可忽略 |
| 固件/APK | 30–50MB/版本×版本数；保留最近 3 版+上一版回滚 ≈ 150–300MB | 15GB 磁盘可承受；P1 CDN |
| 内存 | 现有栈上限 1.34GB + exam-api 160M + worker 128M + 余量 → **2C2G 会 swap 抖动** | **P0 建议 2C4G**（或 2C2G 下 exam-api/worker 各 96M+严格限流，仅内测<100 台） |
| SLO | API p95<300ms（本机）、MQTT 认证 P99<200ms（现有）、遥测入库新鲜度<60s、告警推送<2min、命令端到端<5s（在线）/上线后<60s（离线补发）、OTA 任务创建→首台下载<5min | 监控按 docs/09 §H |
| 可靠性 | EMQX QoS1 + 幂等唯一键 at-least-once；command_jobs 重试/TTL；worker 单实例（P0）→ 2C4G 可加副本（需 EMQX shared 订阅）；备份/恢复沿用 docs/03 §11（14 天）；新增表纳入同库 pg_dump | 无状态服务可重启；考试提交幂等防重 |
| 迁移/升级 | 迁移文件只加不删，走 `scripts/admin-migrate.sh` 追加 003/004（当前脚本只跑 001→002，需 infra 扩展）；回滚=恢复备份，不删表 | 与 docs/09 §V1.5 迁移说明一致 |
| 监控 | 新增指标：telemetry 消费延迟/积压、exam 交卷成功率、command_jobs pending 数、OTA 失败率、worker 内存；告警阈值见 docs/09 §H | P0 加 3 条 |

**成本**：2C4G 约 ¥100–200/月（2C2G ¥60–100/月）；对象存储/CDN P1 按量（OTA/APK 下载 <10GB/月 ≈ ¥1–10）；无新增数据库/中间件成本。

## 11. 测试与验收（R1–R6 映射）

| 层 | 用例（可自动化） | 覆盖 |
|---|---|---|
| 本地 PGlite+inject（admin-api 已有模式） | 题库 CRUD/难度配比/总分 100/知识点覆盖；模板发布灰度；试卷不含 answer；重复签发唯一；交卷幂等/重复提交返回原结果；评分边界 0/59/60/100；超时判分；冷却/限次；命令白名单/新动作参数/权限/审计；command_jobs 离线→上线补发/重试/TTL；OTA 目标计算/rollout/进度状态机；APP 版本灰度/强制；事件规则/去重/alert 生成；遥测 API 聚合口径 | R1/R2/R4/R5 |
| 本地 aedes+MQTT（tests/local-e2e 已有 harness） | telemetry/event 主题 ACL allow/deny；乱序/重复/超 4KB 分批；命令行 ACL 不变；`usr/{uid}/events` 只本人；worker 消费→PG 断言；LWT→offline 事件 | R3/R4/R6 |
| staging（真实 EMQX/PG/nginx） | 300 设备模拟（mqtt bench）→ 遥测 10 分钟积压/延迟；试卷 100 并发交卷 P95；命令在线端到端；OTA 真机 1 台升级/回滚；APP 升级弹窗；断网 30min 后命令补发；告警推送 APP | R1–R6 |
| 安全 | 答案不可从任何响应/日志/OSS 获取；设备令牌越权；家长跨设备命令 403；管理越权 403；重放/幂等；签名 URL 过期；审计完整 | 全部 |

**差距与工期（人日，不含路由器/APP 端）**：P0（云侧最小闭环）：exam-api 题库/试卷/评分/交卷+冷却 6d，admin 题库/配置/记录页 4d，遥测 worker+主题+聚合+看板 6d，真实命令下发+command_jobs+新动作云端 3d，OTA 执行器+分发 3d，APP 版本服务 1.5d，事件规则+推送+工单联动 3d，契约 v1.8/文档/迁移 2d，测试与 staging 5d，监控运维 2d → **约 35.5 人日**（P0 云侧；2 人并行约 3–4 周）。P1：真机能力协商/离线补交/APP 推送/VIP 回执/对象存储+CDN/自动工单 ≈ 12 人日；P2：真 DPI 应用识别、支付/代理、报表与多租户 ≈ 20+ 人日。**前置依赖**：router-agent ≥1.3.0（新动作+capabilities+OTA 下载器）、APP 1.1（考试页/升级弹窗/事件推送/外网查询）、2C4G 或容量豁免、docs/02 v1.8 冻结。

## 12. 风险与待确认

- **应用识别**：nftables 只能按 IP/CIDR/域名集，无法真 DPI；按应用/类别阻断需接受“域名/IP 集合近似”并维护 app_catalog（P1 数据运营成本）。
- **试卷答案**：管理端可见答案（必要），需 DB 列权限+审计；导出试卷必须剔除答案。
- **2C2G**：新增进程内存不足，P0 必须 2C4G 或仅内测规模；swap 只是保险。
- **契约变更**：v1.8 涉及 ACL 主题扩展与动作白名单，需双跑与端侧版本门槛；否则 Android/OpenWrt 旧版会在新功能上失败（以 capabilities 降级）。
- **合规**：遥测涉及未成年人网络数据，遵循最小化/保留期/家长授权；不采集内容与通信内容；隐私政策需更新（docs/05）。
