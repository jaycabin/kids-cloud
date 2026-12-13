# 16 · 家长端 Android APP 方案（状态/时长/内容展示 · 远程管控 · 告警推送 · 升级弹窗）

> 状态：**方案稿（待 T45 云方案/契约 v2 对齐）**。实现基线：`android-app/` v2 正式版（5 Tab + 管控中心 + 真实登录/设备/指令），
> 产品依据：`docs/12` v1.3（§9/§14/§15/§17）、`docs/14`/`docs/15`（云端接口风格、动作边界、固件/OTA 边界）。
> 本文只写方案，不改代码；不含密钥/真实域名；工作量人日为粗估（1 人日≈6h）。

## 1. 需求 → 模块映射（验收锚点）

| 用户需求 | APP 模块 | 依赖 |
|---|---|---|
| 看孩子上网状态/时长/内容 | 首页 + 统计 + 设备详情（在线/会话/剩余/答题/应用/类别/时段） | 云 API + 路由器采集（T45/固件） |
| 针对性阻断（外网远程） | 管控中心 + 设备详情 + 应用详情（整机/应用/类别/时段/访客） | MQTT 新动作 + 云规则接口 |
| 深夜连 WiFi / 进入认证门户提醒 | 告警中心 + 系统通知（前台/后台/被杀） | 路由器事件 + MQTT 事件主题/厂商推送 |
| APP 升级弹窗 | 启动版本检查 + 下载安装（强更/可选） | 版本 API + 托管 APK + 签名/校验 |
| 登录/服务器设置稳定可用 | v2 登录页/服务器设置/Token 失效 | 已有（复用） |

## 2. 现状盘点：v2 已有什么 / 缺什么

| 能力 | 现有实现（v2，已构建 release） | 缺口 |
|---|---|---|
| 登录/绑定/设备列表 | 新 UI 登录页 + 服务器设置（API/MQTT host/port 持久化）+ 真实 `GET /api/devices` | 绑定流程无新 UI（仅旧页兜底）；无多家长/邀请 |
| 设备状态 | MQTT retained `kids/{id}/status` → 在线/离线 | 无当前会话/剩余时长/答题状态字段（status payload 仅 online/fw/ts） |
| 指令 | `net.block/net.allow/quiz.enable/disable/unlock/extend/whitelist.set`，8s 回执/超时/离线提示 | **无按应用/类别阻断动作**；无批量/规则下发 |
| 5 Tab | 首页/管控/统计/计划/我的；管控中心设备行 3 动作 + 宫格；详情底部常驻条 | 统计/计划/应用/访客/答题数据为真实空态+示例 |
| 统计/内容 | 页面/图表/口径文案已就绪（Canvas 折线/进度条） | **无 usage/app/category 云接口**；路由器未采集域名/应用分类 |
| 计划/时段 | 计划页 UI + 时间轴（示例） | 无 schedule 接口、无本地执行/下发 |
| 访客/陌生人 | 访客页 UI（示例） | 无 clients/guest API；路由器无客户端发现/访客 SSID |
| 告警/推送 | 仅前台服务常驻通知（`IMPORTANCE_LOW`）；旧页请求过 `POST_NOTIFICATIONS` | **无告警中心/事件源/高优先级通知/去重**；v2 主界面未请求通知权限 |
| 升级 | 版本号 0.1.0/versionCode 1；release 测试签名；build-apk 输出 sha256 | **无版本 API/升级弹窗/下载安装**；无 `REQUEST_INSTALL_PACKAGES` |
| 离线/缓存 | 无 | 无本地缓存（设备列表/统计/告警），离线仅错误重试 |
| 深色/无障碍 | 浅色主题，系统字体缩放 | 深色模式未实现（docs/12 D-APP3 要求跟随系统） |

## 3. 信息展示口径（页面标注口径，不混用）

| 指标 | 定义 | 数据源 | 展示 |
|---|---|---|---|
| 在线状态 | retained status `online`；超过 2×心跳（建议 150s）无更新降级“未知” | MQTT status | 首页设备卡/详情徽标（在线/离线/未知） |
| 当前会话 | 本次接入 WiFi 的起止时间（路由器 client 表） | 云 `/clients`/事件 | 首页设备卡“已上网 X 分钟” |
| 剩余时长 | 计划/额度剩余 + 本次放行剩余（取最小值）；答题解锁为临时额度 | 云 usage + 本地倒计时 | 详情进度条 + 首页“剩 X 分钟” |
| 答题状态 | quiz 模式开关/本轮进度/最近通关/剩余解锁分钟 | 路由器 quiz + 云 sessions | 设备卡“答题中/已通关”，入口答题看板 |
| 今日/本周时长 | **网络在线时长**（路由器统计，非屏幕时间）；按设备归集到孩子，跨设备去重口径：同一孩子多设备**取并集分钟** | `usage_samples/hourly` 聚合 | 统计页日/周/月 + 折线（标注“网络时长口径”） |
| 应用/类别时长 | 域名/SNI 分类 → app_catalog；未识别归“其他/未知”；按天聚合，保留 90 天 | `usage_app_daily` | 统计页分应用 TOP + 类别占比；应用详情趋势 |
| 上网内容 | 只到“应用/类别 + 域名级识别”，**不展示 URL/搜索词/聊天内容** | app_catalog/domain 聚合 | 应用详情显示“域名级识别，可能同域名多应用” |
| 夜间连接 | 本地 22:00–06:00（可配）新 client 接入 | 路由器事件 `client.connect` | 告警卡片“23:41 小明手机连接 WiFi” |
| 门户进入 | captive portal 打开/提交答题 | 路由器事件 `portal.enter`/`quiz.result` | 告警 + 设备详情时间线 |
| 多孩子切换 | children 档案 + devices.owner_child_id；首页顶部切换，“全部”聚合 | 云 `/children` | 首页/统计/计划按孩子过滤；设备卡显示归属 |

## 4. 远程管控（外网）

```mermaid
sequenceDiagram
  participant P as 家长APP(外网)
  participant C as bind-api/云
  participant M as EMQX(8883/TLS)
  participant R as 路由器
  P->>C: 登录/设备列表(HTTPS)
  P->>M: 订阅 kids/{id}/status、cmd/result（登录后前台服务）
  P->>M: publish cmd{action,params,id,ts,ttl}（QoS1）
  M->>R: cmd 投递
  R-->>M: cmd/result{id,code}
  M-->>P: result 配对(8s)→成功/失败提示
  R-->>M: status retained（在线/离线）
```

| 动作（现有→新增） | 参数 | 路由器执行 | APP 前置 |
|---|---|---|---|
| `net.block` / `net.allow` / `quiz.*`（已有 7 个） | 现有契约 | nft/quiz | 二次确认；离线禁发 |
| **`net.app.block` / `.allow`（新增）** | `{app_key, minutes?}` | dnsmasq/nft set 按 app_catalog 域名/IP 集合 | 应用详情开关；提示域名级精度 |
| **`net.category.block`（新增）** | `{category, minutes?}` | 类别→域名集合 | 类别行/批量；确认影响面 |
| **`net.rules.set`（可选聚合）** | `{rules:[{scope,app_key,allow,window}]}` | 本地规则引擎（断网仍生效） | 规则编辑页保存/下发 |
| 计划/时段 | `schedule.set`（新） | 本地 schedule，优先级：手动>临时>计划 | 计划页保存；冲突提示 |
| 访客/陌生设备 | `client.allow/block/quiz`（新） | 客户端表 + 访客门禁 | 访客页；拉黑确认 |

- **契约约束**：docs/14 §3.3 明确后台只支持 router-agent 已支持动作；新增动作须同步 docs/02 §3.2、router validate.sh/KIDS_KNOWN_ACTIONS、admin 动作白名单，否则 APP 发 `1002 unsupported_action`。
- **弱网/离线 UX**：指令发出即显示“发送中…（最多 8s）”；`offline`/`1003 expired`/超时分别提示并可重试（**重试用同 id**，路由器去重）；连续失败 3 次建议检查网络/服务器设置；页面顶部保留 MQTT 连接状态（当前实现已有 `realMqttLabel`）。
- **权限/确认**：断网/一键全断/拉黑/改计划 → 二次确认；批量动作显示影响设备数；孩子端无 APP，家长单账号操作留审计日志（云端 audit）。

## 5. 告警与推送（Android 13+，无 GMS）

| 事件 | 来源 | 级别 | 文案示例 | 去重 |
|---|---|---|---|---|
| 夜间连 WiFi | 路由器 `client.connect`（本地时间 22–06） | 高 | “23:41 小明手机连接了 WiFi” | 同 mac 10 分钟 |
| 进入认证门户 | 路由器 `portal.enter` | 中 | “小明打开了上网认证页” | 同设备 5 分钟 |
| 答题通过/失败 | `quiz.result` | 中/低 | “小明答题通过，解锁 30 分钟” | 同 session |
| 设备离线/上线 | status retained 变化 | 低/中 | “小明手机离线 20 分钟” | 同设备状态边沿 |
| 陌生设备尝试 | `client.connect`(unknown) | 高 | “发现陌生设备 Xiaomi-13” | 同 mac 30 分钟 |

| 通道（无 GMS） | 优点 | 缺点 | 建议 |
|---|---|---|---|
| MQTT + 前台服务（现状可复用） | 零第三方、数据自控、可实时 | 需常驻通知；进程被杀/厂商省电策略后收不到；Android 14 前台服务类型需合规 | **V1 主通道**：登录后启动 `dataSync` 前台服务；开启通知渠道；引导电池优化白名单 |
| 厂商推送（小米/华为/OPPO/vivo） | 系统级送达、省电 | 各厂商 SDK/资质/商店上架；非 GMS 也无法统一 | **V1.5 增强**：至少接 1–2 家主流；事件服务端双写 |
| WebSocket/长连接 | 复用 MQTT 思路 | 同样受后台限制 | 不单独做，MQTT 已覆盖 |
| 短信/微信服务号 | 离线可达 | 成本/依赖外部平台 | **P2** 仅“夜间警报”兜底 |

- **前台/后台/被杀**：前台 → 应用内弹 toast/红点；后台（服务活着）→ 高优先级通知渠道（`IMPORTANCE_HIGH`，独立 channel，可免打扰设置）；被杀 → 依赖厂商推送（V1.5），V1 明示“极端省电设置可能收不到”；重连后拉取未读告警补齐。
- **权限/系统设置**：Android 13 `POST_NOTIFICATIONS` 运行时申请（放在首次进 MainActivity，解释用途，拒绝则 APP 内告警中心仍可用）；通知渠道分组：`alerts`（高）、`service`（低）；免打扰时段（家长设置，22:00–07:00 高优先级仍可穿透或静默，默认静默+红点）；`REQUEST_INSTALL_PACKAGES` 仅升级用；不需要精确闹钟。
- **已读/去重**：服务端 `alerts` 表 + 客户端本地 last-seen；同一 eventId 幂等；APP 启动/回前台拉 `GET /alerts?unread=1`。

## 6. APP 升级弹窗

| 项 | 方案 |
|---|---|
| 版本 API | `GET /api/app/version?package=com.kidscloud.app&channel=release&code=<versionCode>` → `{latest:{versionName,versionCode,minSupported,url,sha256,size,changelog,force}, publishedAt}` |
| 检查时机 | MainActivity 启动 + 每 24h（前台）；失败静默，不阻塞使用 |
| 弹窗策略 | `versionCode < minSupported`→**强更**（不可关闭，仅退出）；否则可“稍后/本次忽略/立即更新” |
| 下载/校验 | 系统 DownloadManager 或 OkHttp 到应用私有目录；进度/断点续传；校验 `sha256` + `size`；签名一致性（release 包名同签名才允许覆盖安装） |
| 安装 | `FileProvider` + `Intent.ACTION_VIEW`（`application/vnd.android.package-archive`，`FLAG_GRANT_READ_URI_PERMISSION`）；需 `REQUEST_INSTALL_PACKAGES`，未授权引导“设置→安装未知应用”；非 GMS 侧载天然可用 |
| 变体策略 | 仅 `release` 做升级检查；`.debug/.staging/.demo` 不弹（BuildConfig 守卫）；包名/签名不一致时禁止“覆盖安装”提示 |
| 回滚 | 服务端可撤回版本（published=false）；强更前保留小灰度；安装失败展示错误码与重试 |
| 与云 OTA 边界 | docs/15 的固件/OTA 是**路由器固件**，不是 APP APK；APP 用独立版本 API（admin/运营可复用同一托管存储） |

## 7. 登录 / 服务器设置 / 外网

- 复用 v2 已实现：登录页（账号密码）+ 服务器设置（API 基址/MQTT host/port，SharedPreferences 持久化，默认 BuildConfig）+ TLS 说明；`ApiClient` 运行时 baseUrl、`MqttManager` 运行时 broker。
- 外网要求：MQTT 8883 TLS（证书域名匹配、NTP 时间准确）；切换网络/WiFi↔4G 由 OkHttp/Paho 重连；连接状态在首页/管控中心可见。
- Token：当前 JWT 过期即失效回登录页；**缺 refresh/静默续期**（P1，云侧需 `/auth/refresh`）；401 时跳登录并保留服务器设置。
- 多家长/邀请：V2 可选（docs/12 D-APP6 先单主账号）；家庭角色表 + 邀请码/扫码，APP 端预留“家庭成员”入口。

## 8. 5 Tab 页面增量与线框

| Tab/页面 | 增量 | 数据 |
|---|---|---|
| 首页 | 设备卡加“当前会话/剩余/答题状态”；顶部红点告警入口；孩子切换接真实 children | status/usage/clients/quiz |
| **管控（新增已有）** | 设备行 3 动作 + 应用管控/时段/访客/答题宫格；新增“按类别阻断”入口与批量确认 | 已有）+ app/category 动作 |
| 统计 | 日/周/月 + 趋势 + 分应用 + 类别占比 + 答题卡；空态“查看示例”保留 | usage/app/category/quiz |
| 计划 | 模板/周时间轴/规则 → 编辑、保存下发、冲突提示 | schedules |
| 我的 | 账号/服务器/退出；新增通知设置、家庭成员、隐私、关于、检查更新 | 本地 + /me |
| **告警中心（新增二级）** | 未读列表、按类型筛选、标记已读、设置免打扰 | /alerts |
| **应用内容详情（扩展 P4b）** | 应用/类别多维度时长、域名识别说明、阻断/放行、限额 | /usage/apps + app_rules |
| **通知设置（新增）** | 渠道开关、夜间免打扰、告警类型订阅、权限引导 | 本地 |
| **升级弹窗（新增）** | 强更/可选弹窗 + 下载进度/安装引导 + 失败重试 | /app/version |
| 答题记录 | 已具备（真实空态+示例）；接 quiz sessions 后启用 | quiz API |

```text
┌ 管控中心 ────────────────────────────┐   ┌ 告警中心 ────────────────────────┐
│ 设备快捷操作                   刷新 │   │ [全部][夜间][门户][离线][答题]   │
│ 小明手机  在线 · 剩25分 · 答题中     │   │ ● 23:41 小明手机连接 WiFi  未读 │
│   [断网] [放行30分] [答题]           │   │ ● 23:42 发现陌生设备 Xiaomi-13  │
│ 应用管控   时段计划   网络与访客     │   │ ○ 18:02 小明答题通过解锁30分    │
│ 答题设置   [按类别阻断（新）]        │   │ 免打扰 22:00–07:00  [设置]      │
└────────────────────────────────────┘   └─────────────────────────────────┘
```

## 9. 云端 API / MQTT 依赖（与 T45 对齐）

| 类型 | 接口/主题 | 用途 |
|---|---|---|
| API | `GET /children`、`/devices`、`/devices/{id}/usage?range`、`/usage/apps`、`/usage/hourly` | 孩子/设备/时长/应用 |
| API | `GET/PUT /devices/{id}/schedules`、`/app-rules` | 计划/应用规则 |
| API | `GET /clients`、`POST /clients/{mac}/trust`、`/guest/*` | 访客/陌生设备 |
| API | `GET /alerts?unread=1`、`POST /alerts/{id}/read`、`GET/PUT /alert-settings` | 告警/通知设置 |
| API | `GET /children/{id}/quiz/summary|sessions`、`GET /quiz/sessions/{id}` | 答题看板/记录 |
| API | `GET /api/app/version` | APP 升级 |
| MQTT | `kids/{id}/status`（现有） | 在线/固件/心跳（字段 v2 增 `quiz`/`session` 可选） |
| MQTT | `kids/{id}/cmd`、`cmd/result`（现有） | 管控动作 |
| MQTT | **`kids/{id}/event`（新增）** | 夜间连接/门户/quiz/陌生设备事件（QoS1、≤4096B、带 event_id/type/ts/payload） |

- **契约影响**：docs/02 主题表/ACL 需加 `event`（APP 只 sub 自己设备，路由器 pub）；payload 版本 `v` 演进；路由器事件缓存/重发 + 云 alerts 入库双写。
- **本地缓存**：设备列表/统计/告警最近一次成功响应缓存到 Room/DataStore（P1），断网展示“离线缓存 + 时间戳”；指令不缓存、不重放。
- **埋点/日志**：只记录操作类型/错误码/耗时，脱敏设备名/账号；不采集域名明细到 APP 日志。

## 10. 权限 / 隐私 / 合规

| 权限 | 用途 | 触发 |
|---|---|---|
| INTERNET / ACCESS_NETWORK_STATE（已有） | HTTPS/MQTT/网络状态 | — |
| FOREGROUND_SERVICE(_DATA_SYNC) / POST_NOTIFICATIONS（已有声明） | MQTT 常驻 + 告警 | Android 13 运行时申请 |
| **REQUEST_INSTALL_PACKAGES（新增）** | APP 升级安装 | 仅 release 升级时 |
| **WAKE_LOCK（可选）** | MQTT 重连/通知及时性（谨慎） | — |
| 不申请：定位/存储/通讯录/短信/无障碍 | — | — |

- 儿童数据：只展示网络时长/应用类别/答题统计（不含 URL、聊天、截图）；家长首启告知同意；退出登录清凭据；“删除数据/注销账号”走云 API（P1）；保留期遵循 docs/12 §9.6（明细 30d/聚合 90d）。

## 11. 测试与验收

| 层级 | 内容 |
|---|---|
| JVM 单测（现有 41 条可扩展） | 版本比较/强更策略、sha256 校验、告警去重、事件解析、错误码映射（1002/1003/offline）、Token 失效处理 |
| 契约静态检查 | 新动作/主题/事件字段、权限、通知 channel、升级 API 字段、无明文密钥（contract-check 扩展，现 401 条） |
| 真机矩阵 | Android 8/10/12/13/14；小米/OPPO/vivo 各 1（无 GMS）；WiFi↔4G 切换；锁屏/后台/被杀；弱网 3G/高丢包 |
| 需求对应验收 | ① 夜间连 WiFi/门户进入：10 秒内通知（前台/后台）+ 告警中心可见；② 外网断网/放行/应用阻断：8s 回执或超时提示，离线禁发；③ 升级：旧 versionCode 弹窗→下载→sha256 校验→安装成功；强更不可跳过 |
| 无 GMS 推送验证 | V1：前台服务常驻 + 电池白名单，锁屏 30 分钟仍能收到事件；杀进程后明确“收不到”的降级提示；V1.5 厂商推送对比测试并记录送达率 |
| 回归 | `bash tests/android/build-apk.sh`（四变体）、`contract-check`、`run-jvm-tests.sh`、真机 A20 全链路 |

## 12. 差距与工作量（人日，粗估）

| 优先级 | 工作项 | 人日 | 依赖 |
|---|---|---|---|
| **P0** | 版本 API + 升级弹窗/下载/校验/安装 + `REQUEST_INSTALL_PACKAGES` | 3 | 云版本 API + APK 托管 |
| **P0** | 告警事件链路：主题/契约 + 路由器事件 + APP 告警中心/通知渠道/权限/去重 | 6 | 固件事件、docs/02 v2、bind-api alerts |
| **P0** | 首页/统计/设备详情接 usage/app/category/children（替换示例空态） | 8 | 固件采集 + 云 usage API |
| **P0** | 按应用/类别阻断动作（命令/云规则/UI/确认/回执） | 5 | 路由器新动作 + 云规则接口 |
| **P0** | 夜间/门户/答题告警 UX（列表/设置/免打扰） | 3 | 同告警链路 |
| **P0** | 真机回归与验收（含无 GMS 推送、被杀场景） | 5 | 设备/测试环境 |
| **P1** | 计划/时段真实下发、访客/陌生设备页接线、离线缓存、Token 刷新 | 8 | 云 schedule/clients、refresh |
| **P1** | 深色模式/无障碍/大字号、通知设置入口完善 | 3 | — |
| **P1** | 多家长/家庭邀请（V2 可选） | 5 | 云 family API |
| **P2** | 厂商推送（小米/华为/OPPO/vivo）、周报推送、错题本/知识点 | 10 | 厂商资质/服务端 |
| 合计 | P0≈30 人日；P0+P1≈46；含 P2≈56 | | 关键路径：固件采集/事件 → 契约 v2 → APP 接线 |

**风险/待决**：① 域名词表识别精度（同域名多应用/CDN/QUIC 漏判）需在 UI 与验收中统一标注“域名级”；② 无 GMS 后台推送依赖厂商/系统省电策略，V1 需明确“被杀可能收不到”的产品预期；③ 新 MQTT 主题/动作是破坏性契约增量，须 T45 同步 docs/02 与 ACL 后再并行开发；④ release 升级签名必须与已安装包一致，测试签名阶段仅内测侧载，不可对用户强更。
