# 02 · 接口契约（Cloud ↔ 路由器 Agent ↔ APP）

> **契约地位**：本文件是云侧实现、端侧对接、测试脚本、容器配置的**唯一事实源**。
> 任何实现与本文件冲突以本文件为准；需要变更时由 Lead 更新本文件并同步受影响 owner。
> 版本：`v1.8`（2026-12-13）｜状态：**已冻结**；D1–D20 默认值已按用户确认（docs/16 v1.2）更新。

## 0. 范围、术语与前提

- 范围：云侧（nginx / EMQX / bind-api / postgres）的部署、MQTT 接入、账号与绑定、MQTT 认证与 ACL、端侧对接参数。**不含**路由器上的 nftables/答题逻辑实现，也不含 APP UI 实现，只约定二者与云端的接口。
- **端侧现状（2026-12-12 用户确认）**：路由器 Agent 与 APP **均未开发**。路由器为 OpenWrt，需交付 OpenWrt 插件（agent）；APP 为 Android 原生。本契约先行冻结云端接口，端侧按本契约从零开发，云端与端侧并行推进。
- 术语：

| 术语 | 含义 |
|---|---|
| principal | MQTT 连接主体，只有两类：`device`（路由器）与 `parent`（家长账号） |
| device_id | 设备出厂唯一编号，如 `KIDS-TEST01`，正则 `^[A-Za-z0-9_-]{3,64}$` |
| user_id | 家长账号，正则同上；**不得与任何 device_id 相同**（provision 时校验） |
| bind_code | 设备绑定码，6 位十进制，出厂烧录/贴标，服务端只存 hash |
| op token | 运维内部令牌，仅 `/internal/*` 使用 |
| cid | MQTT clientid |

---

## 1. 拓扑、端口与网络（compose 必须实现）

```
Internet
  │ 443/tcp   ──▶ nginx(宿主机发布) ──▶ bind-api:3000  /api/*, /healthz
  │ 8883/tcp  ──▶ emqx(宿主机发布，TLS 终端) ──HTTP──▶ bind-api:3000 /mqtt/auth, /mqtt/acl
  │ 80/tcp    ──▶ nginx（ACME webroot + 301）
  │ 22/tcp    ──▶ sshd（仅运维，建议限制源 IP）
  └ 127.0.0.1:18083 ──▶ emqx dashboard（SSH 隧道访问，禁止公网）
  └ 127.0.0.1:3000  ──▶ bind-api（仅 loopback，供 provision/排障）
```

| 服务 | 镜像 | 网络 | 容器端口 | 宿主发布 |
|---|---|---|---|---|
| nginx | `nginx:1.30.9-alpine` | edge | 80/443 | `80:80`, `443:443` |
| emqx | `emqx/emqx:5.8.9` | mqtt_cb | 8883, 18083 | `8883:8883`, `127.0.0.1:18083:18083` |
| bind-api | 本地 build | edge + mqtt_cb + data | 3000 | `127.0.0.1:3000:3000`（仅排障） |
| postgres | `postgres:16.16-alpine` | data | 5432 | **无** |

三条 bridge 网络（固定子网，避免/便于 CIDR 白名单）：

| 网络 | 子网 | 成员 | 用途 |
|---|---|---|---|
| `edge` | 172.28.0.0/24 | nginx, bind-api | 公网入口 → API |
| `mqtt_cb` | 172.29.0.0/24 | emqx, bind-api | EMQX HTTP 认证/ACL 回调，仅此链路 |
| `data` | 172.30.0.0/24 | bind-api, postgres | 数据库 |

> 镜像必须锁定精确 patch tag（建议同时固定 `@sha256:` digest），且以 `docs/03`/`docker-compose.yml` 实际值为准；EMQX 限速优先 `max_connections` + 宿主机 `hashlimit` 兜底，不要默认依赖任何未在 OSS 发行版验证过的可选功能（`flapping_detect` 实际为 OSS 可用，但默认注释、按需启用，见 docs/03/docs/05）。

安全推论：nginx **不在** `mqtt_cb`，因此从 nginx 容器发起的请求源 IP 不在 `172.29.0.0/24`，bind-api 的 `/mqtt/*` 只接受该 CIDR 的请求；`/internal/*` 只接受 op token。这是第三层防护，第一层是「不发布端口」。

**防火墙**：云安全组/ufw 仅放行 80/443/8883（及受限 22）。注意 docker 端口发布绕过 ufw，需用安全组或 `DOCKER-USER` 链兜底。

**Cloudflare + 2C2G 场景（2026-12-12 用户确认）**：

- HTTP(S) 走 `api.{DOMAIN}`（Cloudflare 橙云代理）；**MQTT 必须走独立 DNS-only 子域 `mqtt.{DOMAIN}`（灰云直连 8883）**——Cloudflare 免费版不代理 8883，橙云会让设备连到 CF 边缘直接失败。
- nginx 需启用 `set_real_ip_from`（Cloudflare 官方网段）+ `real_ip_header CF-Connecting-IP`，限流/日志才按真实终端 IP；CF SSL 模式设 Full (strict)。
- 证书：首选 Cloudflare DNS-01 通配符证书（`*.{DOMAIN}` + 根域），nginx 与 EMQX 共用同一张 `fullchain.pem/privkey.pem`，SAN 必须包含 `api` 与 `mqtt` 两个名字；HTTP-01 webroot 作为备选并验证 CF 代理不拦 `/.well-known/acme-challenge/`。
- 单机 2C2G：EMQX 内存限制 ≤512M、postgres ≤384M、bind-api ≤192M、nginx ≤64M，并配 2G swap；监控磁盘与 OOM。
- 8883 灰云会暴露源站 IP：仅暴露该端口，配合 EMQX 连接速率限制与安全组；必要时后续加 MQTT over WSS(443) 作为受限网络回退。

---

## 2. 身份模型与凭据

### 2.1 username 双模式（平滑兼容旧端）

新端推荐带命名空间前缀，服务端同时兼容旧的裸 ID（迁移期）：

```
dev:{device_id}   例如 dev:KIDS-TEST01   → 设备
usr:{user_id}     例如 usr:13800000000   → 家长
{裸ID}            先查 devices，再查 parents；若两表都存在同名则拒绝（安全优先），并记 audit
```

- 设备 password = 出厂随机 secret（32 字节 hex，服务端只存 argon2id hash）。
- 家长 MQTT password = 家长账号登录密码（服务端存 argon2id）。改密后 MQTT 需重连。
- clientid 约定：设备 `dev:{device_id}`（旧端 `{device_id}` 也接受，记 audit）；家长 `app:{user_id}:{8-32位随机}`，避免同一账号两台手机 clientid 冲突互相踢线。
- MQTT 协议 3.1.1；keepalive 30–60s；`clean_session = true`（不做离线指令堆积，避免过期指令重放；可靠性由 APP 端超时+重试保证）。
- 设备未绑定（`owner_user IS NULL`）时**允许**认证连接（出厂自检），但其 ACL 只允许自己的 `cmd/result`、`status` 与订阅 `cmd`，没有家长可通信。

### 2.2 哈希与校验

- 算法：argon2id（`@node-rs/argon2` 默认参数，OWASP 基线：m=19456 KiB, t=2, p=1）。
- 校验失败一律返回 deny，**不得**区分"用户不存在/密码错"。校验耗时 >30ms 本身即防枚举。
- 设备 secret 与家长密码**都不得明文落盘**；bind_code 只存 hash。

---

## 3. MQTT 主题与消息契约

### 3.1 主题表

| 主题 | 发布者 | 订阅者 | QoS | retain | 说明 |
|---|---|---|---|---|---|
| `kids/{device_id}/cmd` | parent/admin | device | 1 | false | 控制指令 |
| `kids/{device_id}/cmd/result` | device | parent/admin/worker | 1 | false | 指令执行结果 |
| `kids/{device_id}/status` | device | parent/admin/worker | 1 | **true** | 在线状态（retained 在线 + LWT 离线）+ capabilities |
| `kids/{device_id}/telemetry` | device | worker | 1 | false | 遥测聚合帧（**v1.8 新增**，≤4096B/条） |
| `kids/{device_id}/event` | device | worker | 1 | false | 离散事件（**v1.8 新增**，event_id 幂等） |
| `usr/{user_id}/events` | worker/admin | parent | 1 | false | 云→APP 事件/告警推送（**v1.8 新增**，仅本人） |

- **禁止**任何通配符订阅（`+`/`#`）、`$share/*`、`$SYS/*`；订阅必须是上表**精确主题**（6 条）。
- **v1.8 破坏性增量**：新增 3 个主题 + 动作白名单扩展；旧端（v1.2.5）只使用前 3 条主题/8 个动作仍可工作。v1.8 冻结后按 capabilities 协商，见 §3.2.4 与 §13。
- 主题版本号：`v1` 不放进主题，payload 内 `v` 字段演进；破坏性变更才升 `kids/v2/...` 并双跑。
- 单条 payload ≤ 4096 字节（客户端与 EMQX `mqtt.max_packet_size` 双侧限制）。

### 3.2 payload

命令 `kids/{id}/cmd`：

```json
{ "v": 1, "id": "8f3c2a1b9d4e4c0f", "ts": 1765500000,
  "action": "net.block", "params": { "domain": "example.com" }, "ttl": 30 }
```

| 字段 | 类型 | 必填 | 约束 |
|---|---|---|---|
| v | int | 是 | 当前 1 |
| id | string | 是 | 8–64 位 `[a-f0-9]`/uuid，APP 生成，用于去重与配对 result |
| ts | int | 是 | Unix 秒；路由器拒绝偏差 >120s 的指令 |
| action | string | 是 | ≤32 字符 `[a-z][a-z0-9._-]*`；语义由路由器定义，云端只做透传与归属校验 |
| params | object | 否 | ≤2048 字节 |
| ttl | int | 否 | 秒，默认 30；超时路由器不执行 |

**动作白名单（v1.8：现有 8 个 + 新增 8 个 = 16 个）**：

| action | params | 语义 | 引入 |
|---|---|---|---|
| `net.block` | `{minutes?}` | 家长断网（最高优先，清 `quiz_enabled`） | v1.0 |
| `net.allow` | `{minutes?}` | 临时放行 | v1.0 |
| `net.whitelist.set` | `{cidr}` | 白名单（IPv4 CIDR） | v1.0 |
| `quiz.enable` / `quiz.disable` | — | 答题模式开/关 | v1.0 |
| `quiz.unlock` | `{minutes:1..240, source?:'app'\|'portal'}` | 解锁；`source=portal` 时路由器原子校验 `quiz_enabled=1 && state∈{answering}` | v1.0/v1.8 |
| `quiz.extend` | `{minutes}` | 延长 | v1.0 |
| `quiz.grade.set` | `{grade}` | 设置年级（g1–g9） | v1.2.5 |
| **`app.block` / `app.allow`** | `{apps:[key…],minutes?}` | 按应用库域名/IP 集合阻断/放行（≤20 个 app） | **v1.8** |
| **`category.block` / `category.allow`** | `{categories:[…],minutes?}` | 按类别（game/video/social/study/other） | **v1.8** |
| **`net.domain.block` / `net.domain.allow`** | `{domain}` | 单域名阻断/放行（dnsmasq 黑洞 + nft 目的地址双保险） | **v1.8** |
| **`exam.begin`** | `{paper_id,duration_sec,paper_token}` | 通知路由器进入考试模式（题库/计时切换） | **v1.8** |
| **`ota.update`** | `{manifest_id,version}` | 触发拉取签名 manifest 并升级；**不得携带任意 URL** | **v1.8** |

> 可选（P1，不在 P0 白名单）：`apps.set`（原子批量）、`net.rules.set`、`schedule.set`、`client.*`。未知动作返回 `1002 unsupported_action`。

结果 `kids/{id}/cmd/result`：

```json
{ "v": 1, "id": "8f3c2a1b9d4e4c0f", "device_id": "KIDS-TEST01",
  "code": 0, "msg": "ok", "ts": 1765500002, "data": {} }
```

| code | 含义 |
|---|---|
| 0 | 成功 |
| 1001 | invalid_payload |
| 1002 | unsupported_action |
| 1003 | expired |
| 1004 | busy |
| 1005 | internal_error |
| 1006 | permission_denied（路由器本地策略） |

状态 `kids/{id}/status`：

> **时钟要求**：端侧必须启用 NTP 校时（OpenWrt `chrony`/`ntpd`、Android 自动时间）。`ts` 偏差 >120s 的合法指令会被路由器丢弃；时间错乱还会导致 TLS 证书校验与 JWT 校验失败。

```json
{ "v": 1, "device_id": "KIDS-TEST01", "online": true, "fw": "1.3.0",
  "model": "x86-64", "ts": 1765500000,
  "capabilities": ["exam.v1","telemetry.v1","event.v1","app.block.v1","category.block.v1","domain.block.v1","ota.v1"] }
```

- 连接成功后发布 `online:true`（retain）；LWT 为 `{"v":1,"device_id":"...","online":false,"ts":...}`（retain）；可选每 60s QoS0 心跳（不 retain）。
- APP 以 retained 状态判断在线；收到 `online:false` 立即置离线。
- **LWT 的 `ts` 是连接建立时的静态值**，不随断线时刻更新；APP/测试不要用 LWT.ts 判断新鲜度，以 `online` 字段与最后心跳时间戳为准。
- **capabilities（v1.8）**：新固件必须上报支持的 feature 列表；云端按交集下发，旧端不含新能力时仅用旧动作并可提示升级。

**遥测 `kids/{id}/telemetry`（v1.8）**：

```json
{ "v": 1, "device_id": "KIDS-TEST01", "seq": 123, "ts": 1765500000, "uptime": 3600,
  "wan": { "state": "up", "ip": "203.0.113.5" },
  "clients": { "total": 3, "online": ["aa:bb:cc:dd:ee:01","aa:bb:cc:dd:ee:02"] },
  "traffic": { "rx_bytes": 123456, "tx_bytes": 234567 },
  "apps": { "com.tencent.mm": 1200, "game.xxx": 900 },
  "categories": { "game": 900, "video": 600 },
  "fw": "1.3.0", "queue": { "pending": 0 } }
```

- 单条 ≤4096B；超量分批；`seq` 单调递增，云端按 `(device_id,seq)` 幂等去重；5 分钟/10 分钟聚合上报；断网 spool 后补传。
- 隐私：默认只报类别 + 应用 key + Top 域名（可关/可哈希）；**不含 URL/聊天/页面内容**；字段最小化见 §9。

**事件 `kids/{id}/event`（v1.8）**：

```json
{ "v": 1, "event_id": "b1f2…", "device_id": "KIDS-TEST01", "ts": 1765500000,
  "type": "night.connect", "severity": "high",
  "data": { "mac": "aa:bb:cc:dd:ee:01", "name": "小明手机" } }
```

事件类型（P0）：`wifi.connect`、`portal.enter`、`exam.start`、`exam.pass`、`exam.fail`、`unlock.expire`、`night.connect`（本地 22:00–06:00）、`device.offline/online`、`net.block/app_block`、`ota.progress/ota.result`。`event_id` 端侧 24h 去重；云端按 `(device_id,event_id)` 幂等。

**APP 事件推送 `usr/{uid}/events`（v1.8）**：payload 与 event 同构（云端生成 `event_id`），仅该用户可订阅；APP 离线时走 `GET /api/events?since=` 补齐。

---

## 4. EMQX 认证回调契约（`POST /mqtt/auth`）

EMQX 配置（由 `emqx/emqx.conf` 实现，详见 03）：

```hocon
authentication = [{
  mechanism = password_based
  backend = http
  method = post
  url = "http://bind-api:3000/mqtt/auth"
  body { clientid = "${clientid}", username = "${username}", password = "${password}", peerhost = "${peerhost}" }
  headers { "content-type" = "application/json" }
  request_timeout = "5s"
  enable = true
}]
```

请求：`{"clientid":"...","username":"...","password":"...","peerhost":"1.2.3.4"}`（客户端未提供 password 时字段可能缺失/为空串；peerhost 用于 MQTT 撞库锁定与审计，缺失时 bind-api 降级为仅按 username 计数）。

响应（HTTP 必须 200）：

```json
{"result":"allow","is_superuser":false}
{"result":"deny"}
```

判定流程（bind-api 实现）：

1. 缺 username/password → deny。
2. username 以 `dev:` 开头 → 按 device 校验；以 `usr:` 开头 → 按 parent 校验；裸 ID → 先 devices 后 parents，两表同名 → deny + audit。
3. 查对应行，`status='active'` 且 argon2id verify 通过 → allow；否则 deny。
4. 设备 clientid 与 username 不一致：记录 audit，按配置 `STRICT_DEVICE_CLIENTID`（默认 false，迁移期放行）。
5. 记日志（结构化）：principal 类型、id、结果、clientid、耗时；**禁止**记录 password。
6. DB 异常/超时 → 返回 503 → EMQX 按认证失败处理（fail-closed）。宁可断连，不可放行。
7. MQTT 撞库限速：失败计数 scope=`mqtt`，subject=`username|peerhost`（peerhost 缺失时仅 username）；**5 分钟窗口内 10 次失败 → 锁 15 分钟**（环境变量可调）。成功登录清零。阈值高于设备正常重连频率，避免密码轮换期误锁。

---

## 5. EMQX ACL 回调契约（`POST /mqtt/acl`）

EMQX 配置：

```hocon
authorization {
  no_match = deny
  deny_action = disconnect
  sources = [{
    type = http
    method = post
    url = "http://bind-api:3000/mqtt/acl"
    body {
      username = "${username}", topic = "${topic}", action = "${action}"
      clientid = "${clientid}", qos = "${qos}", retain = "${retain}", peerhost = "${peerhost}"
    }
    headers { "content-type" = "application/json" }
    request_timeout = "5s"
  }]
}
```

> 若 EMQX 5.8 不支持 `${qos}`/`${retain}`/`${peerhost}` 占位符，按官方文档降级为前三个字段，并在 03 中记录核对结论。

请求：`{"username":"usr:u1","topic":"kids/KIDS-TEST01/cmd","action":"publish","clientid":"...","qos":1,"retain":"false","peerhost":"1.2.3.4"}`

响应：`{"result":"allow"}` 或 `{"result":"deny"}`（HTTP 200）。**禁止返回 204/空响应**——EMQX 对 ACL 回调的 204 视为 allow（fail-open）。DB 异常 → 503（EMQX 按拒绝处理，fail-closed）。

> `deny_action = disconnect`：被拒的 publish/subscribe 会断开连接。斜杠客户端（APP/路由器）只应订阅精确允许主题，正常情况不会触发；若触发断连，按"非法订阅/发布"告警排查。

### 5.1 判定规则（按顺序，命中即返回）

1. 源地址不在 `MQTT_CALLBACK_ALLOW_CIDR`（默认 `172.29.0.0/24`）→ 403/deny，记告警日志。
2. `action` 不属于 `publish|subscribe` → deny。
3. topic 含 `+`、`#`、`$`，或形如 `$share/...` → deny（**反通配符订阅**）。
4. 精确匹配 `^kids/([A-Za-z0-9_-]{3,64})/(cmd|cmd/result|status|telemetry|event)$` 或 `^usr/([A-Za-z0-9_-]{3,64})/events$`；不匹配 → deny。
5. 解析 principal（同 §4 的双模式；解析失败 deny）。
6. 按矩阵判定：

| principal | 目标主题 | publish | subscribe |
|---|---|---|---|
| device = 该 device_id | `cmd` | deny | **allow** |
| device = 该 device_id | `cmd/result` | **allow** | deny |
| device = 该 device_id | `status` | **allow**（retain=true 推荐） | deny |
| device = 该 device_id | `telemetry` | **allow**（retain=false） | deny |
| device = 该 device_id | `event` | **allow**（retain=false） | deny |
| device ≠ 该 device_id | 任意 | deny | deny |
| parent 是 owner 或 member | `cmd` | **allow**（retain 必须 false） | deny |
| parent 是 owner 或 member | `cmd/result` | deny | **allow** |
| parent 是 owner 或 member | `status` | deny | **allow** |
| parent = 该 user_id | `usr/{uid}/events` | deny | **allow**（仅本人） |
| parent ≠ 该 user_id | `usr/{uid}/events` | deny | deny |
| worker/admin（EMQX API key 内部 principal） | `usr/{uid}/events`、`kids/{id}/cmd` | **allow**（不经过 ACL 回调，见 §5.2） | — |
| `svc:ingest`（内部 MQTT） | `kids/{id}/telemetry`、`event`、`status`、`cmd/result` | deny | **allow**（仅这些；通配仅限 `kids/+` 这一层） |
| `svc:ingest` | 其他任意主题 | deny | deny |
| parent 非 owner/member | 任意 | deny | deny |
| 其他/未知 | 任意 | deny | deny |

7. retain 约束：parent publish 带 retain=true → deny（防 retained 指令投毒）；device publish `cmd/result`/`telemetry`/`event` 带 retain=true → deny；device 的 `status` **推荐** retain=true，但 retain=false 仅告警不拒绝（兼容端侧实现差异，LWT 必须 retain）。
8. 每次 deny 记结构化日志（username、topic、action、peerhost），高频时采样，避免日志放大。

> **为什么 ACL 只能靠 HTTP 回调**：绑定关系随时变化（扫码绑定/解绑/换家长），内置 ACL 无法按数据库实时判断；bind-api 是唯一事实源。

**已知边界（必须在 05 中标注）**：EMQX 在 subscribe 时校验、不做每消息投递复核；因此**解绑后必须踢掉该家长的 MQTT 会话**（见 §6.3 kick 接口），否则旧订阅仍会收到保留期内的消息。

### 5.2 内部 principal（worker / 云端服务）

- **ingest-worker 订阅遥测**：使用专用内部 MQTT 身份 `svc:ingest`（随机长密码，来自环境变量 `INGEST_MQTT_PASSWORD`，不入库/不入日志；bind-api `/mqtt/auth` 常数时间校验），ACL **仅允许 subscribe** `kids/+/telemetry`、`kids/+/event`、`kids/+/status`、`kids/+/cmd/result`，**禁止 publish**（除下方 REST 推送），禁止 `cmd` 订阅。该身份泄露影响面限于遥测读取，可独立轮换。
- **云端发布命令/事件**：admin-api/exam-api 使用 **EMQX REST API key**（HTTP Basic）调用 `/api/v5/publish` 发布 `kids/{id}/cmd` 与 `usr/{uid}/events`，不经过 MQTT ACL 回调；业务层必须校验设备/家庭归属，禁止用户输入直接拼 topic。
- 内部 principal 不得复用 `dev:`/`usr:` 用户名；生产 `INGEST_MQTT_PASSWORD` 与 `EMQX_API_*` 分离保管、独立轮换。

---

## 6. HTTP API 契约

### 6.1 通用约定

- Base URL：`https://{DOMAIN}`；内容类型 `application/json; charset=utf-8`；body 上限 16 KiB。
- 认证：`Authorization: Bearer <JWT>`（HS256，`API_TOKEN_SECRET` ≥32 字节，TTL 默认 168h，claims：`sub`=user_id、`ver`=token_version、`iat`、`exp`、`jti`）。
- 每次请求校验签名/exp/用户存在/`status=active`/`token_version` 一致；失败 401。
- 错误响应统一：`{"error":"snake_case_code","message":"可选人话","request_id":"..."}`；`x-request-id` 回显。
- 限流双保险：nginx 层（§03）与应用层锁定（下）。
- 成功响应都带 `request_id` 便于排障；日志禁止出现密码/token 明文。

### 6.2 公开接口

| # | 方法/路径 | 认证 | 请求 | 成功响应 | 错误 |
|---|---|---|---|---|---|
| P0 | `POST /api/auth/register` | 无 | `{email,code,password,nickname?}` | `201 {token, token_expires_at, user_id, email}`（与登录同形） | 400 `invalid_request` / `weak_password` / `invalid_code`；409 `email_exists`；429 `too_many_requests`（含 Retry-After） |
| P1 | `POST /api/auth/login` | 无 | `{user_id,password}` | `200 {token, token_expires_at, user_id}` | 401 `invalid_credentials`；429 `locked`（含 Retry-After） |
| P2 | `POST /api/auth/password` | Bearer | `{old_password,new_password}` | `204` | 401；400 `weak_password`；429 |
| P3 | `GET /api/me` | Bearer | — | `200 {user_id, created_at, device_count}` | 401 |
| P4 | `GET /api/devices` | Bearer | — | `200 {devices:[{device_id, display_name, bound_at, role}]}` | 401 |
| P5 | `POST /api/bind` | Bearer | `{device_id, bind_code}` | `200 {ok:true, device_id, bound_at}` | 400 `invalid_bind_code`（含设备不存在，防枚举）；403 `forbidden`（设备已绑定到其他家长）；409 `already_bound`（已绑定到本人）；429 `locked`；401 |
| P6 | `POST /api/unbind` | Bearer | `{device_id}` | `204` | 401；403 `forbidden`（非 owner） |
| P7 | `GET /healthz` | 无 | — | `200 {status:"ok", db:"ok", version}`｜`503` | — |

- P0（邮箱认证，2026-12-15 起按 **docs/31-邮箱认证与SMTP.md** 执行；原 user_id 自助注册已废弃）：先调 `POST /api/auth/email-code {email,purpose:'register'|'reset'}`（6 位码 10min/5 次/一次消费；同邮箱 60s 一次+10 次/小时、同 IP 30 次/小时；SMTP 未配置 503 `email_not_configured`；register 已存在 409 `email_exists`；reset 始终 202），再调 `POST /api/auth/register {email,code,password,nickname?}`（`user_id` 由服务端生成 `u_+12hex`，`email_verified_at=now`，`token_version=1`；密码策略复用 P2；每 IP 10 分钟 20 次注册限流）。`POST /api/auth/login` 接受 `{email|user_id,password}`，响应含 `email`（老账号无 email 仍可用 user_id）；`POST /api/auth/password/reset {email,code,new_password}` 重置后 `token_version+1` 使旧 token 全部失效。昵称存 `parents.nickname`（迁移 007）；邮件验证码/SMTP 配置见 docs/31 与迁移 010。
- P1：失败计数 key=`login:{user_id}`；15 分钟窗口内 5 次失败 → 锁 15 分钟；成功清零。nginx 再叠加 IP 级限制。
- P2：改密成功后 `token_version += 1`（所有旧 JWT 失效），并踢该家长 MQTT 会话；新密码 ≥10 位且含字母+数字。
- P5：失败计数 key=`bind:{device_id}`；10 分钟窗口内 5 次失败 → 锁 30 分钟（**bind_code 仅 6 位，必须限次**）；同时 key=`bind:{user_id}` 1 小时 10 次失败 → 锁 1 小时。绑定成功清零并写 audit。并发绑定同一设备：条件 UPDATE，仅一人成功，其余 409。
- P6：解绑后 `owner_user=NULL`；写 audit；尽力踢该设备与相关家长会话（§6.3）。
- P7：DB ping 失败返回 503，供 compose healthcheck 与外部探针使用。

### 6.3 内部接口（仅容器网络；`x-internal-token` 必须匹配 `INTERNAL_TOKEN`，常数时间比较）

| # | 方法/路径 | 请求 | 成功响应 |
|---|---|---|---|
| I1 | `POST /internal/devices` | `{device_id, model?, display_name?}` | `201 {device_id, mqtt_username:"dev:...", mqtt_password:<一次性明文>, bind_code:<一次性明文>, bind_code_version}` |
| I2 | `POST /internal/devices/{device_id}/rotate-secret` | — | `200 {mqtt_password}`（旧 secret 立即失效，踢设备会话） |
| I3 | `POST /internal/devices/{device_id}/rotate-bind-code` | — | `200 {bind_code}`（用于设备转售/补货复位） |
| I4 | `POST /internal/parents` | `{user_id, password}` | `201 {user_id}` |
| I5 | `POST /internal/parents/{user_id}/reset-password` | `{new_password}` | `204`（bump token_version + 踢会话） |
| I6 | `GET /internal/stats` | — | `200 {devices, bound_devices, parents, active_devices_5m?}`（可空实现） |

- I1 参数校验：device_id 不与既有 user_id 冲突；生成 6 位安全随机 bind_code 与 64 hex secret；**明文只在本次响应返回一次**。
- I1/I3 的 bind_code 明文只写进设备贴标/配置，不入库、不进日志。
- 若配置了 EMQX REST（`EMQX_API_URL/KEY/SECRET`），I2/I5/P2/P6 触发会话踢除；未配置则降级为仅日志告警（生产必须配置，见 05）。

### 6.4 EMQX 管理接口调用（bind-api → EMQX，用于踢会话）

- `GET /api/v5/clients?username=usr:{user_id}` 列出该用户会话 → `DELETE /api/v5/clients/{clientid}` 逐个踢除；设备同理按 `dev:{device_id}`。
- 踢除后**必须清授权缓存**：`DELETE /api/v5/clients/{clientid}/authorization/cache`（若该版本无该端点，则 `DELETE /api/v5/authorization/cache` 清全局），否则旧缓存（默认 TTL 约 1m）内仍可能 allow。绑定/解绑/改密/轮换 secret 均走"写库 → 踢会话 → 清缓存"同一流程。
- 认证：EMQX API key（HTTP Basic）。引导方式见 03（`POST /api/v5/login` → `POST /api/v5/api_key`，或 Dashboard 手工创建后写入 `.env`）。
- 超时 2s，失败仅告警，不影响解绑主流程（但必须在 05 列为"需人工确认"的风险场景）。

### 6.5 v1.8 新增 HTTP API（摘要；详细字段见 docs/16 §5.3）

| 端 | 方法/路径 | 鉴权 | 说明 |
|---|---|---|---|
| 设备 | `POST /api/device/token` | 设备凭据 `device_id,secret` | 签发短时设备 JWT（scope=device，30–120min），用于 HTTPS 拉卷/上报 |
| 设备 | `GET /api/exam/papers/current` | 设备 JWT | 拉当前试卷：`questions` 给浏览器；`answers_cipher`+`answers_key` **仅路由器响应**（浏览器永远拿不到）；返回 `paper_id/paper_token/expires_at` |
| 设备 | `POST /api/exam/results` | 设备 JWT | 上报**浏览器判分结果**（`paper_id,score,pass,answers_hash`），幂等；云端只记录/统计，不重新判分 |
| 设备 | `GET /api/device/ota/manifest` | 设备 JWT | 拉签名 manifest（version/sha256/url/signature/model/min_version） |
| 设备 | `POST /api/telemetry` | 设备 JWT（可选 P1） | HTTP 兜底批量遥测（MQTT 为主） |
| 家长 | `GET /api/telemetry/summary` | 家长 JWT | 自家设备日/周聚合（时长/应用/类别） |
| 家长 | `GET /api/events?since=` | 家长 JWT | 事件/告警补齐（APP 离线恢复） |
| 家长 | `POST /api/device/actions` | 家长 JWT | 云→MQTT 命令封装（动作白名单见 §3.2；限速/审计） |
| 公开 | `GET /api/app/version?platform=android&channel=&code=` | 无 | APP 版本/强更/下载 URL/sha256 |
| 内部 | `POST /internal/commands` | INTERNAL_TOKEN | 云端服务发布受控命令（含 `quiz.unlock source=portal`） |

- 所有设备 JWT 接口必须限速；设备凭据失败计数/锁定复用 bind-api 现有策略。
- **设备 JWT（v1.8 修订）**：claims 必须含 `sub=device_id`、`aud`（`exam-api`/`telemetry`/`ota` 之一，服务端逐个校验）、`scope=device`、`sec_ver`（设备 secret_version/rotation 计数）、`iat/exp`（30–120min）；轮换 secret、disable、解绑后 `sec_ver`/状态变化即使旧 token 失效；设备 JWT 不得用于家长 API/管理 API。
- **本地交卷（权威判分）**：浏览器把 `{paper_id,paper_token,answers[]}` POST 到路由器本地接口 `POST /cgi-bin/exam/submit`；路由器用 `answers_cipher`+`answers_key` **本地重算分数**并裁决时长/次数/冷却/幂等，**绝不接受客户端传来的 score/pass**；浏览器只负责答题与展示路由器返回的成绩。`paper_token` 绑定 device+nonce+TTL 且单次使用；`answers_cipher` 为每卷 AES-256-GCM，`answers_key` 随同一 HTTPS 响应只下发给设备 JWT 的路由器（**不进入浏览器**）；路由器缓存 0600、交卷后删除，服务端日志/遥测禁止记录答案。
- `POST /api/exam/results` **不参与解锁判定**：路由器本地重算并解锁后上报结果，云端只记录/统计（仍不经云端判分）。

---

## 7. 数据模型（`postgres/init/002_schema.sql` 必须逐字一致）

```sql
CREATE TABLE parents (
  user_id        text PRIMARY KEY CHECK (user_id ~ '^[A-Za-z0-9_-]{3,64}$'),
  password_hash  text NOT NULL,
  token_version  integer NOT NULL DEFAULT 0,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE devices (
  device_id         text PRIMARY KEY CHECK (device_id ~ '^[A-Za-z0-9_-]{3,64}$'),
  secret_hash       text NOT NULL,
  bind_code_hash    text NOT NULL,
  bind_code_version integer NOT NULL DEFAULT 1,
  owner_user        text REFERENCES parents(user_id) ON DELETE SET NULL,
  display_name      text CHECK (display_name IS NULL OR char_length(display_name) <= 64),
  model             text,
  fw_version        text,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  bound_at          timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX devices_owner_idx ON devices (owner_user);

-- MVP 不启用家庭共享；预留给"一台设备多家长"的迁移路径
CREATE TABLE device_members (
  user_id    text NOT NULL REFERENCES parents(user_id) ON DELETE CASCADE,
  device_id  text NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  role       text NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_id)
);
CREATE UNIQUE INDEX device_members_one_owner ON device_members (device_id) WHERE role = 'owner';

CREATE TABLE auth_failures (
  scope           text NOT NULL CHECK (scope IN ('login','bind','mqtt')),
  subject         text NOT NULL,
  fail_count      integer NOT NULL DEFAULT 0,
  first_failed_at timestamptz NOT NULL DEFAULT now(),
  locked_until    timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, subject)
);
CREATE INDEX auth_failures_locked_idx ON auth_failures (locked_until) WHERE locked_until IS NOT NULL;

CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  ts         timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('parent','device','admin','system')),
  actor_id   text,
  action     text NOT NULL,
  device_id  text,
  result     text NOT NULL,
  ip         inet,
  detail     jsonb
);
CREATE INDEX audit_log_ts_idx ON audit_log (ts DESC);
CREATE INDEX audit_log_actor_idx ON audit_log (actor_type, actor_id, ts DESC);
```

- 授权模型：MVP 以 `devices.owner_user` 为准；ACL 判定 = owner 或 `device_members` 中存在记录。`device_members` 暂不写入，为「一台设备多家长」预留。
- 关系：一个家长可拥有**多台**设备；一台设备 MVP 只有一个 owner（原方案 `UNIQUE(owner_user)` 会错误地限制家长只能有一台设备，已修正）。
- 迁移策略：MVP 用 `docker-entrypoint-initdb.d` 仅对空卷生效；上线后 schema 变更必须走版本化迁移（后续 `postgres/migrations/` + 手动 `psql -f`，禁止改 init 文件后重建数据卷）。
- 最小权限：建库超级用户 `kids` 只用于初始化；bind-api 使用 `kids_app` 角色（仅 SELECT/INSERT/UPDATE/DELETE + sequence USAGE，无 DDL/CREATE）。
- 数据保留：`auth_failures` 写入时顺带清理 7 天前记录；`audit_log` 保留 90 天（`scripts/cleanup-retention.sh`，建议 cron 每日执行）；备份保留 14 天。

### 7.4 v1.8 增量表（由 `admin-api/sql/003_exam.sql`、`004_telemetry.sql`、`005_ota_appver.sql` 管理；**不复制进 002_schema.sql**）

| 迁移 | 表/变更 |
|---|---|
| 003_exam | `question_bank`、`exam_templates`、`exam_papers`、`exam_attempts`、`exam_events` |
| 004_telemetry | `telemetry_raw`（按天分区，保留 7d）、`telemetry_hourly`（30d）、`telemetry_daily`（400d）、`telemetry_dlq`、`event_rules` |
| 005_ota_appver | `command_jobs`、`ota_devices`、`app_versions`；`firmware` 增 `signature/min_version/channel`；`ota_jobs` 增 `executor_state/started_at/finished_at`；`alerts.type` CHECK 扩展；`devices_admin_meta` 增 `wan_state/category_summary` |
| 006_telemetry_categories | `telemetry_daily.top_categories`（分类 Top10）、`event_acks`（家长事件已读，`(event_id,user_id)` 唯一） |
| 007_parents_nickname | `parents.nickname`（可选 ≤32；自助注册昵称，仅展示用；`002_schema.sql` 不复制该列） |

- 迁移**只加不删**、幂等；进入 `scripts/admin-migrate.sh`（当前 001→002；新增 003→005）；生产先备份。
- 答案字段（`question_bank.answer`、`exam_papers.answers_cipher`）不得出现在日志/遥测/导出试卷；管理端导出必须剔除答案。

---

## 8. 内部安全与密钥清单

- bind-api 三组路由的信任边界：`/api/*` = 公网经 nginx；`/mqtt/*` = 仅 `172.29.0.0/24`；`/internal/*` = op token。
- 密钥清单（全部在 `.env`，`chmod 600`，不入库不进日志不提交 git）：

| 变量 | 用途 | 生成 |
|---|---|---|
| `PG_PASSWORD` | postgres 超级用户 | `openssl rand -hex 24` |
| `DB_APP_PASSWORD` | kids_app 角色 | `openssl rand -hex 24` |
| `API_TOKEN_SECRET` | JWT HS256 | `openssl rand -hex 32` |
| `INTERNAL_TOKEN` | `/internal/*` | `openssl rand -hex 32` |
| `MQTT_CALLBACK_ALLOW_CIDR` | 认证/ACL 来源白名单 | 固定 `172.29.0.0/24` |
| `EMQX_DASHBOARD_PASSWORD` | Dashboard admin | 强密码 |
| `EMQX_NODE_COOKIE` | 节点 cookie | `openssl rand -hex 32` |
| `EMQX_API_KEY` / `EMQX_API_SECRET` | bind-api 调 EMQX REST | Dashboard 创建后写入 |
| `API_HOST` | API 域名（CF 橙云），如 `api.example.com` | 用户提供 |
| `MQTT_HOST` | MQTT 域名（DNS-only），如 `mqtt.example.com` | 用户提供 |
| `ACME_EMAIL` | 证书通知邮箱 | 用户提供 |
| `ACME_METHOD` | `dns-cloudflare`（推荐）/ `webroot` | 默认 `dns-cloudflare` |
| `CF_DNS_API_TOKEN` | Cloudflare DNS-01（仅 DNS 编辑权限，限定 zone） | Dashboard 创建 |

---

## 9. 端侧对接参数（摘要，细节见 06）

| 端 | 参数 | 值 |
|---|---|---|
| 路由器 | broker host/port | `{MQTT_HOST}` / `8883` |
| 路由器 | TLS CA | **CA 链**（根+中间证书），不是服务器叶子证书。用 06 的脚本导出 |
| 路由器 | username/password | `dev:{device_id}` / 出厂 secret |
| 路由器 | clientid | `dev:{device_id}` |
| 路由器 | 订阅/发布 | sub `kids/{id}/cmd`；pub `kids/{id}/cmd/result`、`kids/{id}/status`（retain 在线，LWT 离线）；v1.8 增 pub `kids/{id}/telemetry`、`kids/{id}/event` |
| APP | broker | `ssl://{MQTT_HOST}:8883` |
| APP | TLS | Android `network_security_config` 内置 CA（PEM）或 BKS 信任库 |
| APP | username/password | `usr:{user_id}` / 登录密码（或换发独立 MQTT 凭据） |
| APP | 订阅/发布 | sub `kids/{id}/cmd/result`、`kids/{id}/status`、`usr/{uid}/events`；pub `kids/{id}/cmd`（v1.8 增事件推送） |
| APP | 绑定 API | `https://{API_HOST}/api/bind`，Bearer JWT |

---

### 9.1 v1.8 答题/遥测/OTA 默认值（新出厂镜像；UCI 可调）

| 项 | 默认 | 说明 |
|---|---|---|
| `exam_mode` | `paper` | 新镜像默认云端组卷/浏览器判分；存量 v1.2.5 保持 `bank`（旧 5 题全对/15min），升级不强制改 |
| `exam_question_count` / `exam_total_score` / `exam_pass_score` | 10 题 / 100 / 60 | 每题 10 分；后台模板可调，总分必须 100，通过线默认 60 |
| `exam_duration_sec` | 1800 | 答题时长 30min（后台可调） |
| `exam_unlock_minutes` | 30 | 通过后放行 30min（**新默认；存量设备保持 15 直到显式迁移**） |
| `exam_cooldown_minutes` | 10 | 未通过冷却；可调 0–60 |
| `exam_max_attempts_per_day` | 3 | 每日重考限次；可调 |
| `quiz_portal_enabled` / `quiz_captive_redirect` | **1 / 1（仅新镜像）** | 存量设备默认仍为 0/0；A22/A23 legacy 语义不变 |
| 答案下发 | `answers_cipher` + `answers_key` | 每卷 AES-256-GCM；两者仅随设备 JWT 的 HTTPS 响应交给路由器，**浏览器不下发答案**；路由器本地重算；缓存 0600、交卷即删；**云端不判分** |
| 遥测间隔 | 300s 聚合 / 事件实时 | `telemetry` ≤4096B/条，seq 幂等；raw 7d/hourly 30d/daily 400d |
| OTA 检查 | 每日 1 次（可配） | 仅拉签名 manifest；`cmd` 只传 `manifest_id/version`；安装窗口默认 03:00–05:00 |
| APP 升级检查 | 启动 + 每 24h | 版本 API `GET /api/app/version`；强更仅 release 变体 |

---

## 10. 验收测试矩阵（必须全部有自动化或可复制命令）

| ID | 场景 | 期望 |
|---|---|---|
| A1 | 设备正确凭据连接 8883 | 连接成功，可收/发 |
| A2 | 设备错误密码 | `Connection Refused: not authorised` |
| A3 | 家长正确/错误密码 | 成功 / 拒绝 |
| A4 | 明文 1883 | 连接被拒（未监听） |
| A5 | 设备订阅 `kids/OTHER-DEVICE/cmd` | ACL deny |
| A6 | 设备订阅通配 `kids/+/cmd`、`#`、`$share/...` | ACL deny |
| A7 | 家长访问别人家设备主题 | ACL deny |
| A8 | 家长发布自己设备的 cmd | allow；订阅 cmd 则 deny |
| A9 | 设备发布自己 cmd（伪造家长） | deny |
| A10 | 未绑定设备 | 认证通过、仅能操作自己主题 |
| A11 | bind_code 错误 5 次 | 第 6 次 429 locked，30 分钟内持续锁定 |
| A12 | 正确 bind | 200，重复 bind 409，他人设备 403 |
| A13 | 未带 JWT 调 `/api/devices` | 401（不是 502） |
| A14 | 解绑后旧订阅 | 会话被踢，重连后订阅被拒 |
| A15 | TLS | 仅 TLS1.2/1.3；1.0/1.1 失败 |
| A16 | 重启 compose | 数据保留、认证/ACL 恢复 |
| A17 | 备份恢复 | 恢复后数据一致、服务可用 |
| A18 | 密钥泄露扫描 | git/日志/镜像中无明文密钥 |
| A19 | OpenWrt 插件冷启动/断网重连 | 重连成功、retained online 恢复、LWT offline 正确 |
| A20 | APP 新装→登录→绑定→收状态 | 全链路通，仅订阅精确主题、无通配符 |
| A21 | Cloudflare 场景 | `api` 域经 CF 可访问；`mqtt` 域灰云 8883 直连可连；限流按真实 IP 生效 |
| A22 | 本地答题页（M4b **legacy**，存量 v1.2.5） | GET 出题响应/静态资源**不含答案**；**随包默认题库未替换时 portal 必须 503 `bank_not_customized`（只改开关不换题库仍拒绝）**；自定义题库下默认 5 题全对才调用受控 unlock（放行 `quiz_unlock_minutes`）；错误答案不解锁；连续失败/全局失败/GET 刷题触发 429/锁定；HMAC 篡改/重放/过期被拒；portal 默认关闭且关闭时 CGI 403；**`net.block` 后答题通过不得放行（`quiz_enabled=0`，需 `quiz.enable` 恢复）** |
| A23 | captive redirect（可选） | 默认无 redirect 规则；开启且 portal 开启时 locked 态仅对 LAN→WAN tcp/80 重定向到 portal 端口；`captive=1 但 portal=0` 时不得渲染 redirect；HTTPS/管理页不受影响 |

| A24 | 100 分卷/本地权威判分（v1.8） | 后台按年级/学科/难度组卷，总分 100；浏览器只提交 `paper_token+answers[]`，**路由器用 `answers_cipher` 本地重算**（客户端 score/pass 一律忽略）；≥60 放行 30min（可调）；<60 冷却 10min/日 3 次；离线可答题/判分/放行；**云端不判分**；答案包客户端可提取的安全边界已标注但改分不能直接解锁；`net.block` 后不得放行（`quiz_enabled=0`） |
| A25 | 遥测/事件（v1.8） | `kids/{id}/telemetry`/`event` ACL 仅允许本设备 pub；`usr/{uid}/events` 仅本人 sub；≤4096B、seq/event_id 幂等、乱序丢弃、断网 spool 补传；云端 raw 7d/聚合 400d；无 URL/聊天字段 |
| A26 | 按应用/类别/域名阻断（v1.8） | `app.block/category.block/net.domain.block` 参数校验；应用库更新后 nft set/dnsmasq 原子替换；家长 allow 优先；`net.block` 仍最高；未知动作/超限返回 1002/1001；DoH/VPN 绕过列为已知边界 |
| A27 | OTA/APP 升级（v1.8） | 云端创建 ota_job → 设备仅拉签名 manifest（URL 来自 manifest）→ 校验 sha256/机型/防降级 → sysupgrade 保配置 → 健康检查/失败回滚；APP 版本 API 强更/可选、sha256 校验、安装 intent；伪造签名/manifest/URL 均拒绝 |
| A28 | 兼容/迁移（v1.8） | 旧端 v1.2.5 仅用 3 主题/8 动作/legacy portal 仍可工作；新端上报 `capabilities`；云端按能力下发，旧端新动作返回 1002；新镜像默认 30min/portal 开，存量保 15min/关（迁移脚本显式开启）；`scripts/admin-migrate.sh` 幂等执行 003→005 |
| A29 | 本地交卷权威性（安全） | 直接 POST `score=100`/伪造 `pass`/无 `answers[]`/复用 `paper_token`/超时/跨设备 token 均不得解锁；路由器用 `answers_cipher` 重算，59 不放行、60 放行、100 正常；重复提交幂等 |
| A30 | 设备 JWT（安全） | 仅 `aud/scope` 匹配可用；过期/篡改/错 aud/错 device 拒绝；rotate-secret/disable/unbind 后旧 token 失效；端点限速/锁定生效 |
| A31 | 新 MQTT 主题 ACL（安全） | 设备只能 pub 自己 telemetry/event、sub 自己 cmd；家长只能 sub 自己 `usr/{uid}/events`；`svc:ingest` 只能 sub 4 类主题、不能 pub；跨设备/跨用户/通配全部 deny |
| A32 | OTA 供应链（安全） | 伪造 manifest/签名/sha256/机型/低于 min_version 均拒绝；URL 非 manifest 来源拒绝；重放旧 manifest 拒绝；下载中断/空间不足不刷机；失败可回滚/救援 |
| A33 | 遥测隐私（安全） | 默认不含 URL/聊天；域名/ MAC 可哈希/截断；商家后台只见脱敏数据；家长跨家庭不可见；保留期 raw7d/hourly30d/daily400d；删除/导出受审计 |
| A34 | 迁移双跑（安全） | v1.7 旧端不因 003–005 迁移失败；答案/密钥列权限隔离；`admin-migrate --check` 幂等 exit 0；旧 admin 会话/旧 APP 登录不受影响 |


> 注：`deny_action=disconnect` 下，被拒的 publish/subscribe 通常表现为**连接被断开**（而非静默丢弃）；测试判据 = 断开/收不到消息/重连后仍被拒。

> 测试数据前置：A5/A7/A10 需要 3 台测试设备——D1、D2 **绑定同一家长**（做正/反对照），U1 **未绑定**；缺数据时用例必须显式 FAIL，不得静默跳过。

---

## 11. 开放决策（D1–D20，默认值已写入本契约，用户确认后更新）

| ID | 决策点 | 默认（未确认时执行） |
|---|---|---|
| D1 | 交付形态 | 方案 + 可运行骨架（compose/服务/脚本），完整业务 MVP 另开阶段 |
| D2 | 绑定模型 | 一家长多设备；一设备一 owner；预留 `device_members` 支持多家长共享 |
| D3 | MQTT 用户名 | 新端用 `dev:`/`usr:` 前缀；服务端兼容裸 ID |
| D4 | bind_code 形态 | 出厂固定 6 位、贴标；服务端只存 hash；转售走 I3 轮换 |
| D5 | 端侧现状（已确认） | 两端从零开发：**OpenWrt 插件（agent）+ Android 原生 APP**；云端接口先行冻结，端侧并行开发 |
| D7 | 服务器规格（已确认） | **2C2G 单机**；资源限制按小规格档，建议 2G swap；容量不足再升配 |
| D8 | CDN（已确认） | **Cloudflare 代理**：API 走 `api` 橙云域名，MQTT 走 `mqtt` DNS-only 子域 |
| D9 | 证书（默认） | Cloudflare DNS-01 通配符（`*.{DOMAIN}`），nginx 与 EMQX 共用；HTTP-01 备选 |
| D10 | OpenWrt（已确认） | **多型号**；插件按 OpenWrt 23.05 通用包（procd/UCI + `mosquitto-client-ssl`）设计，M4 做型号矩阵验证 |
| D11 | Android（已确认） | **minSdk 24 + 内测分发**；Paho `MqttAndroidClient`；凭据存 Keystore |
| D12 | 路由器插件业务目标（2026-12-12 用户提供参考） | **「答题上网」插件**：答题通过才放行上网；判定与放行在路由器本地，云端只做远程控制/状态。动作清单与状态机在 M4 拆解（见 docs/06 §2.1） |
| D13 | 家长账号开通（2026-12-14 变更，用户反馈新增） | 支持**家长自助注册**（P0 `POST /api/auth/register`，注册即登录；昵称可选）；内部开通 I4 保留（运营/批量场景） |
| D14 | M4b 本地答题页默认值（已实现，UCI 可配） | portal **默认关闭**；captive redirect **默认关闭**；`quiz_questions_required=5`（8 题随机抽 5，全对才放行）；unlock 默认 15min；每桶失败 10 次/10min→锁 30min；全局失败 30 次/10min；GET 软限速 60 次/60s；IPv6 按 /64 聚合；**默认题库必须替换（`quiz_bank_customized=1` 且与随包示例不同，否则 503）**；`net.block` 清 `quiz_enabled`（家长断网权威） |
| D6 | 服务器/证书 | 单机 Docker + Let's Encrypt（webroot 或 DNS-01）；若有 CDN，MQTT 必须用独立直连域名 |
| D15 | 答题模式/默认值（v1.8 用户确认） | 新出厂镜像默认 `exam_mode=paper`：10 题×10 分=100，通过 60，答题 30min，放行 **30min**，冷却 **10min**，日限 **3 次**（UCI/后台可调）；存量 v1.2.5 保持 legacy（5 题全对/15min），升级不强制改，迁移脚本显式开启 |
| D16 | 判分边界（v1.8 用户确认 + 安全修订） | **不经过云端判分**：浏览器只提交 `answers[]`，**路由器本地用 `answers_cipher`+`answers_key` 重算并解锁**（客户端 score/pass 一律不采信，答案下发给路由器而不进入浏览器）；浏览器展示成绩；云端仅记录结果。每卷 AES-256-GCM、缓存 0600、交卷即删；设备被完全控制仍可提取答案（设备侧风险），但无法 curl 改分 |
| D17 | 遥测/内容口径（v1.8 用户确认） | 只采域名/SNI/IP/流量与类别，不采 URL/聊天/页面；默认类别 + 可关 Top 域名；raw 7d、hourly 30d、daily 400d；APP 默认展示 90d；DoH/VPN/蜂窝列为已知边界 |
| D18 | OTA 协议（v1.8 用户确认） | **唯一入口 manifest-pull**：`cmd` 只传 `manifest_id/version`，设备从签名 manifest 取 URL；验签→sha256→机型→防降级→sysupgrade 保配置→健康检查/回滚；灰度 1/10/50/100%，失败率>5% 暂停 |
| D19 | 硬件/发布（v1.8 用户确认） | **x86/64 与 ARM64 双兼容**；ARM 先选 1 款支持 aarch64 的 OpenWrt 机型；镜像/APK 签名密钥离线/HSM，CI 不持有；固件/APP 分发域名 CDN 后定 |
| D20 | 兼容/迁移（v1.8） | v1.8 仅加法；旧端 3 主题/8 动作/legacy portal 继续工作；新端 `status.capabilities` 协商；新动作对旧端返回 1002；迁移 003→005 幂等，先备份 |

## 12. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.0-draft | 2026-12-12 | 首版：收敛用户方案，修正 owner 唯一索引、补充双模式身份/回调 CIDR/踢会话/绑定限次/多网络隔离 |
| v1.1 | 2026-12-12 | 采纳安全评审：认证回调加 peerhost、ACL 禁 204、deny_action=disconnect、踢会话后清授权缓存、端侧 NTP 校时要求；补充 CF/2C2G/端侧从零决策 |
| v1.2 | 2026-12-12 | 镜像版本与 compose 实际固定值同步（nginx 1.30.9 / emqx 5.8.9 / postgres 16.16）；要求精确 tag（建议 digest）；EMQX 企业版功能（flapping_detect 等）不得作为 OSS 默认依赖 |
| v1.3 | 2026-12-12 | 澄清实现约定：P5 增加 403 forbidden；MQTT 撞库锁定阈值 5min/10 次→15min；device status retain=false 仅告警不拒绝 |
| v1.4 | 2026-12-12 | 澄清 LWT ts 为静态值（APP 以 online/心跳判断）；补充 §10 测试数据前置（D1/D2 同家长 + U1 未绑定） |
| v1.5 | 2026-12-12 | 冻结版：头信息/版本号同步；修正 flapping_detect 表述（OSS 可用、默认注释）；补 `scripts/cleanup-retention.sh` 数据保留实现 |
| v1.6 | 2026-12-12 | 增加 M4b 答题页验收 A22/A23 与默认参数决策 D14；答题页默认关、captive 默认关、5 题全对、限速/锁定口径 |
| v1.7 | 2026-12-12 | 安全审计（docs/104）加固：默认题库必须替换（503）、`net.block` 清 `quiz_enabled`（断网权威）、限速加锁、答案不再经 jsonfilter argv 泄露 |
| v1.8 | 2026-12-13 | 完整产品落地契约：新增 `telemetry`/`event`/`usr/{uid}/events` 3 主题与动作 8→14（app/category/exam/ota）；status 增 capabilities；新增设备 JWT/exam/OTA/APP 版本 HTTP；100 分卷+浏览器判分（云端不判分）、新镜像 30min/冷却 10min/日 3 次、portal 默认开；遥测 retention；OTA manifest-pull；迁移 003–005；A24–A28；D15–D20；旧端兼容 |

---

## 13. 兼容性与双跑（v1.8）

- **旧端（v1.2.5 APP/固件）**：继续使用 `cmd`/`cmd/result`/`status` 3 主题、8 个动作、legacy 本地题库 portal（5 题全对/15min/默认关）；不因 v1.8 下发而强制变更。
- **新端**：`status.capabilities` 上报 `exam.v1/telemetry.v1/event.v1/app.block.v1/category.block.v1/ota.v1`；云端取交集下发；缺失 capabilities 的新动作返回 `1002` 并提示升级。
- **双跑窗口**：v1.8 冻结后至少 1 个版本周期内云端同时支持 v1.7/v1.8 语义；禁止删除旧主题/旧动作；删除需 v2.0 + 双跑。
- **迁移**：新镜像默认值仅在出厂/显式 `uci-defaults` 时写入；存量设备保 conffiles，提供 `kids-remote migrate-v18`（可选）更新 portal/30min；数据库迁移 003→005 幂等，`scripts/admin-migrate.sh` 先备份后执行。
- **回滚**：云端先回旧镜像/manifest；固件回滚按机型 A/B/救援 SOP；APP 回滚靠版本 API 撤回 published（不静默降级）。
