# 04 · bind-api 服务设计（实现说明）

> 对应契约：`docs/02-contracts.md` **v1.5**（2026-12-12）。本文是实现说明，不改变契约；
> 与契约冲突以契约为准。代码：`bind-api/`（Node 22+ ESM + Fastify 5）。
> 状态：M0 骨架完成；**T8 已完成依赖注入重构 + PGlite 真 SQL 集成测试**（见 §0/§6）。

## 0. T8 变更摘要（2026-12-12）

- **依赖注入重构（不改对外契约）**：新增 `src/app.js` 导出 `buildApp({ config, db, emqxClient, logger })`——
  只创建 Fastify 实例、注册路由与错误处理、`onClose` 关闭注入的 DB，**不监听端口、不创建真实外部连接**。
  `src/index.js` 收敛为组合根：`loadConfig → pino logger → createDb(pg Pool) → createEmqxClient → buildApp → listen → 优雅关闭`。
- **`src/db.js` 拆分**：`createDb(config, logger)` 返回真实 pg 适配器 `{ query, connect, close }`；
  `createDbService(rawDb)` 门面补齐路由所需的 `{ query, withTransaction, ping, close }`；
  测试注入 `test/helpers/pglite.js`（PGlite 适配器），**运行时零引用 PGlite**（devDependency only）。
- **新增 `pino` 直接依赖**：组合根需要在 Fastify 之外创建同一个 logger（pg Pool 空闲连接错误、EMQX 客户端也用它），
  此前 logger 由 Fastify 内部创建；版本锁定 `pino@10.4.0`（与 Fastify 5 传递依赖一致）。
- **新增 3 个集成测试文件**（PGlite 真 Postgres + 真 argon2 + 真 JWT + `fastify.inject`）：
  `test/schema.test.js`（8）、`test/mqtt-contract.test.js`（25）、`test/bind-api.test.js`（25），合计 58；
  原 85 个纯函数单测保持全绿，`npm test` 合计 **143 用例，0 失败**（§6）。
- **未发现对外契约行为缺陷**：本阶段未修改任何响应形状/状态码/判定语义；重构仅拆分装配边界。
  唯一“契约外发现”是 PGlite（PostgreSQL 19 WASM）对 `inet::text` 的规范输出差异，记录于 §6.3，不影响业务代码。

## 1. 范围与模块图

职责：家长 HTTP API（P1–P7）、设备/家长双模式 MQTT 认证回调、ACL 回调、运维内部接口（I1–I6）、
EMQX 会话踢除与授权缓存清理。**不负责**：nginx/EMQX/compose（03）、威胁模型与加固（05）、端侧（06）。

```
nginx(/api/*) ─┐
EMQX(/mqtt/*) ─┼─▶ bind-api:3000 (Fastify) ──▶ postgres(kids_app 最小权限)
provision(/internal/*) ┘
                 ├─ app.js        buildApp({config, db, emqxClient, logger})：依赖注入 + 路由注册 + 统一错误处理（无监听，可注入测试替身）
                 ├─ index.js      组合根：pino logger、pg Pool、EMQX REST 客户端、listen、SIGTERM/SIGINT 优雅关闭（唯一创建真实外部连接的地方）
                 ├─ routes/{health,auth,devices,bind,internal,mqtt}.js  路径/字段/状态码逐项对应 §6
                 ├─ policy.js     纯函数：username 双模式、认证判定、ACL 矩阵、CIDR、响应序列化（零依赖，可单测）
                 ├─ lockout.js    失败计数/锁定：纯逻辑 + 注入式 DB 封装（auth_failures）
                 ├─ security/{hash,jwt,random}.js  argon2id / HS256 / CSPRNG
                 ├─ authn.js      Bearer JWT 守卫、internal op token 常数时间比较
                 ├─ audit.js      audit_log 写入（事务内/尽力而为两种）
                 ├─ db.js         组合根 pg Pool 适配器（query/connect/close）+ 事务/探活门面（可注入 PGlite）
                 ├─ config.js     环境变量解析+校验（启动快速失败）
                 └─ clients/emqx.js  REST 踢会话 + 授权缓存清理（可降级）
辅助文件：`unit-test-entry.js` + `test/package.json` 使 `node --test test/`（目录参数）在 Node 21+ 可用。
测试代码：`test/{policy,lockout}.test.js` 纯函数单测；`test/{schema,mqtt-contract,bind-api}.test.js` 集成测试（PGlite，devDependency）；`test/helpers/*` 装配/种子数据（非测试文件）。
```

### 1.1 组合根与测试注入边界（T8）

| 关注点 | 生产路径（`src/index.js`） | 测试路径（`test/helpers/harness.js`） |
|---|---|---|
| Fastify 应用 | `buildApp({ config, db, emqxClient, logger })` | 同左，`fastify.inject` 不监听端口 |
| 配置 | `loadConfig(process.env)`（真校验） | `loadConfig(测试常量 env)`（同一套校验） |
| logger | `createLogger(config)`（pino JSON + redact） | pino `silent` 实例 |
| DB | `createDb(config, logger)` = pg Pool（kids_app） | `createPgliteDb()` = 进程内真 Postgres（WASM） |
| EMQX | `createEmqxClient()`（未配置则降级告警） | `createStubEmqx()` 记录 `kickUsername` 调用 |
| 生命周期 | `listen` → 信号 → `app.close()`（onClose 关闭连接池） | `app.close()`（onClose 关闭 PGlite） |

`buildApp` 强制要求 `config/db/emqxClient`（缺失立即 `TypeError`），避免“误用默认真实依赖”导致测试连库；
`db` 只需实现 `query(text, params)`，事务由 `createDbService` 用 `connect()` 组合（PGlite 同样适用）。

## 2. 关键请求生命周期

### 2.1 P1 登录 `POST /api/auth/login`
1. zod 校验；格式非法也返回 401 `invalid_credentials`（不泄露字段细节）。
2. 读 `auth_failures(scope='login', subject=user_id)`；锁定 → **429 + Retry-After**。
3. 查 parents；**用户不存在也执行一次 dummy argon2**（耗时对齐，防枚举）。
4. `decideAuth`（policy）：`status=active` 且 verify 通过才 allow；否则同码拒绝。
5. 失败：原子 UPSERT 计数（窗口过期自动重置，达阈值写 `locked_until`）+ 结构化日志；
   成功：清零 + 签发 JWT（`sub/ver/iat/exp/jti`）+ audit `auth.login`。

### 2.2 P5 绑定 `POST /api/bind`
1. zod + `device_id` 正则 + `bind_code=^\d{6}$`；非法 → 400。
2. 双 key 锁定检查：`bind:{device_id}`（10min/5 次/30min）与 `bind:{user_id}`（60min/10 次/60min），
   任一锁定 → 429（Retry-After 取较大者）。
3. 查设备 + **等耗时 argon2 校验**；不存在/禁用/码错统一 **400 `invalid_bind_code`**（防枚举），
   两个 key 各记一次失败。
4. 已绑定：本人 → 409 `already_bound`；他人 → **403 `forbidden`**（§10 A12 要求）。
5. 事务：条件 UPDATE `... WHERE owner_user IS NULL AND status='active'` + 同事务 audit `device.bind`；
   0 行 → 复查 owner 决定 409/403（并发仅一人成功）。MVP **不写 device_members**（§7 约定）。
6. 成功：双 key 清零 → `200 {ok, device_id, bound_at, request_id}`。

### 2.3 解绑/改密/轮换后的踢会话链路（§6.3/§6.4 v1.1）
`写库提交 → GET /api/v5/clients?username=... → DELETE clients/{cid} → DELETE clients/{cid}/authorization/cache`
（per-client 端点 404 → 降级 `DELETE /api/v5/authorization/cache` 清全局）。单请求超时 2s、
整体限时 2s，失败仅 warn 不阻塞主流程。触发点：P2 改密、P6 解绑（设备+该家长）、I2 轮换 secret、I5 重置密码。
**风险**：EMQX 未配置或调用失败时旧缓存最长约 1 分钟内仍可能 allow，需人工确认（05 标注）。

### 2.4 MQTT 认证 `POST /mqtt/auth`（§4 + v1.1 peerhost）
1. 来源校验：`request.socket.remoteAddress ∈ MQTT_CALLBACK_ALLOW_CIDR`（**不信 X-Forwarded-For**）；否则 403 fail-closed。
2. `resolveUsername` 双模式；缺 username/空 password → 200 `{"result":"deny"}`。
3. **v1.1 MQTT 撞库锁定**：`scope='mqtt'`，subject=`username|peerhost`（peerhost 合法 IP 时；
   缺失/非法降级为仅 username，不报错）；锁定 → deny（200）。
4. 查行（裸 ID 用一条 UNION ALL 同时查两表，同名 → deny+audit）；不存在 → dummy verify → deny。
5. argon2id verify + `decideAuth`；失败原子计数，触发锁定写 audit `mqtt.auth.lockout`。
6. 设备 clientid 约定：`dev:{id}` 标准、`{id}` 旧端 audit 放行；不一致 audit，
   `STRICT_DEVICE_CLIENTID=true` 时 deny。家长 clientid 不合约约定仅告警不拒绝。
7. 成功：清 `mqtt` 失败计数 → 200 `{"result":"allow","is_superuser":false}`。DB 异常 → **503**（fail-closed）。

### 2.5 ACL `POST /mqtt/acl`（§5.1，按序命中即返回）
1. 来源 CIDR → 不在 → **403**；2. action 非 publish/subscribe → deny；3. 含 `+ # $` 或 `$share/` → deny；
4. 精确主题正则 `^kids/([A-Za-z0-9_-]{3,64})/(cmd|cmd/result|status)$` 不匹配 → deny（以上均纯函数，不查库）；
5. principal 解析（双模式；两表同名 audit+deny；status≠active deny）；parent 再查 owner/device_members；
6. 判定矩阵 + retain 约束（parent publish retain=true deny；device publish cmd/result retain=true deny）。
**v1.1 强制**：正常/拒绝一律 **HTTP 200 且响应体必带 `result`**（`serializeAclResponse` 保证；未知判定收敛 deny，
永不 204/空响应）；DB 异常才 503。每次 deny 结构化日志（每秒最多 20 条采样）。

## 3. 安全参数表

| 项 | 值 | 说明 |
|---|---|---|
| argon2id | m=19456 KiB, t=2, p=1, v0x13 | 显式传参（不依赖库默认）；设备 secret/家长密码/bind_code 共用 |
| 设备 secret | 32 字节 CSPRNG → 64 hex，仅存 argon2 | 明文只在 I1/I2 响应出现一次 |
| bind_code | 6 位十进制 CSPRNG，仅存 argon2，版本号递增 | 响应一次性明文，禁止入库/日志 |
| JWT | HS256，`API_TOKEN_SECRET`≥32 字符，TTL 168h（`TOKEN_TTL_HOURS`） | claims `sub/ver/iat/exp/jti`；仅接受 HS256；每次请求校验用户存在+active+`ver` 一致 |
| 密码策略 | ≥10 位且含字母+数字；实现上界 128（防 argon2 滥用） | P2/I4/I5 共用 |
| 登录锁定 | 15min 窗口 5 次 → 锁 15min；成功清零 | key=`login:{user_id}`；429 带 Retry-After |
| 绑定锁定 | device 10min/5 次/30min；user 60min/10 次/60min | 双 key 同时检查/计数；成功清零 |
| MQTT 撞库锁定 | 5min 窗口 10 次 → 锁 15min（**契约未给阈值，实现默认，可 env 调**） | scope=`mqtt`，subject=`username|peerhost` |
| 来源白名单 | `MQTT_CALLBACK_ALLOW_CIDR` 默认 `172.29.0.0/24` | 用 socket 地址（非代理头）；`net.BlockList` 支持 IPv4/IPv6 |
| op token | `INTERNAL_TOKEN`≥32 字符；`timingSafeStringEqual` 常数时间比较；拒绝 401 | 仅在容器网络可达（不发布端口） |
| body 上限 | 16384 字节（固定） | 超限 413 `payload_too_large` |
| 防枚举 | 不存在用户/设备走等耗时 argon2；登录/绑定错误码不区分原因 | 启动预热 dummy hash |
| trustProxy | 默认仅信任 `172.28.0.0/24`（nginx edge）；`TRUST_PROXY=false` 关闭 | /mqtt/* 永不使用代理头 |
| **时钟（运维前提）** | 服务器/容器宿主机必须 NTP 校时 | JWT exp/iat 与端侧指令 `ts` 依赖正确时钟；偏差>120s 指令被丢弃、TLS/JWT 校验失败 |

## 4. 错误码表（响应统一 `{error,message?,request_id}`）

| HTTP | error | 出现处 |
|---|---|---|
| 400 | `invalid_request` | 请求体/参数非法（P2/P5/P6/I*） |
| 400 | `invalid_credentials`（P1 复用） | P1 格式非法（不泄露细节） |
| 400 | `weak_password` | P2/I4/I5（message 含 `password_too_short` 等） |
| 400 | `invalid_bind_code` | P5 码错/设备不存在/禁用（防枚举） |
| 401 | `invalid_token` | Bearer 缺失/签名/exp/用户不存在/disabled/ver 不一致 |
| 401 | `invalid_credentials` | P1 登录失败；P2 旧密码错误 |
| 401 | `unauthorized` | /internal/* op token 缺失/错误 |
| 403 | `forbidden` | P6 非 owner；P5 他人设备；/mqtt/* 来源 CIDR 外 |
| 404 | `not_found` / `device_not_found` / `parent_not_found` | 路由不存在；I2/I3；I5 |
| 409 | `already_bound` / `conflict` | P5 重复绑定；I1/I4 ID 冲突 |
| 413 | `payload_too_large` | 超过 16 KiB |
| 429 | `locked` | P1/P2/P5 锁定（带 `Retry-After`） |
| 503 | `service_unavailable` | DB 不可用/超时；/mqtt/* fail-closed |

## 5. 观测性

- 结构化日志（pino JSON）：`event` 字段索引；关键事件：
  `auth.login`、`auth.password_change`、`device.bind`、`device.unbind`、`http.request`（仅 /api/*，含 method/route/status/duration/request_id）、
  `mqtt.auth`（result/reason/principal_type/principal_id/clientid/remote_address/peerhost/duration_ms/fail_count/locked）、
  `mqtt.acl`（result/reason/username/action/topic/peerhost/principal_*/sampled）、`emqx.kick`（kicked/cache_cleared）、
  `emqx_api_disabled`、`pg_pool_error`、`http.error`、`audit_write_failed`、`shutdown`。
- audit_log 写入点：`auth.login`(成功)、`auth.password_change`、`device.bind`/`device.unbind`（与业务 UPDATE 同事务）、
  `device.provision`/`device.rotate_secret`/`device.rotate_bind_code`、`parent.provision`/`parent.reset_password`（admin/op-token）、
  `identity.ambiguous`（§2.1 同名拒绝）、`mqtt.auth.legacy_clientid`/`mqtt.auth.clientid_mismatch`、`mqtt.auth.lockout`。
- **禁止记录项**：任何 password、新/旧密码、device secret、bind_code 明文、JWT、op token、x-internal-token；
  不记录请求体整体。错误响应不含堆栈与数据库细节。logger `redact` 做第二道防线；
  MQTT/ACL deny 日志按每秒 20 条采样，避免日志放大。

## 6. 测试策略（T8：PGlite 真 SQL 集成测试）

### 6.1 运行方式（不依赖 docker / 真实 postgres / 网络）

```bash
cd bind-api
npm install        # devDependency：@electric-sql/pglite（进程内真 PostgreSQL WASM，仅测试）
npm test           # = node --test test/*.test.js：5 个测试文件 / 143 用例（85 单测 + 58 集成）
# 分层执行：
node --test test/policy.test.js test/lockout.test.js   # 纯函数单测 85
node --test test/schema.test.js                        # 真 DDL/约束 8
node --test test/mqtt-contract.test.js                 # 契约 §4/§5 回调 25
node --test test/bind-api.test.js                      # P1–P7 / I1 / 事务 25
node --test test/                         # 目录兼容写法（unit-test-entry.js 聚合全部测试）
```

> 实现选择：**PGlite（`@electric-sql/pglite`，devDependency）替代 testcontainers**。本环境无 docker/psql，
> PGlite 是真实 PostgreSQL 引擎（WASM，连接协议/类型/约束与 postgres:16/19 同源），能直接执行
> `postgres/init/002_schema.sql` 全文和真实 SQL 语义；测试进程内启动、无外部端口/网络。**运行时零引用**：
> `Dockerfile` 的 `npm ci --omit=dev` 不会安装 devDependencies。

### 6.2 用例分层与覆盖

- `test/policy.test.js` + `test/lockout.test.js`（85，零依赖纯函数）：双模式解析/双表同名、认证判定
  （disabled/错密码/缺凭据）、ACL 矩阵（设备/家长 owner/member/越权、跨设备、未绑定设备、通配/`$share`/`$SYS`、
  非法 action/主题、retain 投毒与缺失降级、`result` 序列化永不缺失）、CIDR（IPv4/IPv6/mapped/非法）、密码策略、
  常数时间比较；锁定窗口/边界/双档 bind/永不锁 MQTT 策略/SQL 调用参数。
- `test/schema.test.js`（8）：PGlite 逐字执行 `002_schema.sql`（纯 SQL，无 psql 元命令）并断言真 DB 行为——
  5 张表；索引齐全（`devices_owner_idx`、部分唯一 `device_members_one_owner`、`auth_failures_locked_idx`、
  `audit_log_{ts,actor}_idx` + 主键）；CHECK（`user_id`/`device_id` 正则、`display_name<=64`、`status`/
  `scope`/`actor_type` 枚举）被真实拒绝；`owner_user` FK 与 `ON DELETE SET NULL`；`device_members` 复合 PK +
  单 owner 部分唯一索引；`auth_failures` 复合 PK 与 UPSERT 计数；`audit_log` bigserial/inet/jsonb 可插入。
- `test/mqtt-contract.test.js`（25）：PGlite 真数据 + `fastify.inject`（`remoteAddress` 注入 socket 来源）覆盖
  **契约 §4/§5.1**：设备/家长正确凭据 allow、错密码/不存在/缺凭据 deny、`dev:`/`usr:` 前缀与裸 ID 双模式、
  disabled、裸 ID 两表同名 deny+audit、clientid legacy/mismatch/`STRICT_DEVICE_CLIENTID=true`、
  MQTT 撞库锁定（10 次→锁、正确密码仍 deny、peerhost 缺失降级）、ACL 全矩阵（含 member 预留模型、未绑定设备）、
  反通配符（`+ # $ $share`）、retain 投毒与缺失降级、非法 action/topic、**ACL 恒 HTTP 200 且 JSON 带 `result`（绝不 204/空）**、
  来源 CIDR 403（伪造 X-Forwarded-For 无效）、DB 异常 503（auth/acl/healthz/login 均 fail-closed）。
- `test/bind-api.test.js`（25）：PGlite 真数据 + 真 argon2id + 真 JWT 覆盖 HTTP 契约：P1 成功/失败/防枚举/
  5 次→429+Retry-After；JWT 篡改/家长禁用/缺 token→401；P2 改密 204→旧 token（token_version）失效、弱密码 400；
  P5 400 非法码/不存在/禁用、403 他人设备、409 已绑定本人、200 成功（写库+audit+失败计数清零）、
  设备级与 user 级双档 429、失败窗口过期的 SQL 重置语义；P6 204（owner 清空+audit+stub EMQX 断言
  `dev:`/`usr:` 踢会话调用）/403；I1 201 一次性明文凭据（库中仅 argon2id hash，明文不入库）/缺 op token 401/409 冲突；
  P7 /healthz；事务原子性（事务内 audit 写入失败 → 回滚业务 UPDATE → 503，不产生半成品状态）。

### 6.3 PGlite 兼容性与限制（如实记录；无跳过、无弱化断言）

- `002_schema.sql` 全文在 PGlite 0.6.3 / PostgreSQL 19.0(WASM) 可完整执行：`inet`、部分索引、`bigserial`、
  正则 CHECK、`ON CONFLICT`、数据修改 CTE 均可用；**未跳过任何 DDL 语句**，测试失败即显式报错。
- 差异 1（仅文本表示）：`inet::text` 在 PGlite 构建中带主机掩码（如 `172.29.0.10/32`），真 postgres:16 通常
  输出 `172.29.0.10`；schema 测试对两种规范输出都接受。业务代码只写入 inet，不读取其文本，因此无影响。
- 差异 2（单连接）：PGlite 是单连接嵌入式实例，查询串行执行。A12「并发绑定」的竞争路径无法用 PGlite 真实复现
  （条件 UPDATE `WHERE owner_user IS NULL` 语义由 schema/代码保证），**保留为真实 postgres 的可选 CI 补充**；
  测试中同一 PGlite 共享给多个配置的 app 工厂时，`close()` 做了幂等处理。
- 仍建议（非门禁）在 CI 用真实 postgres 补充：并发绑定/A12、连接池/语句超时、EMQX REST 调用顺序与 404 降级
  （mock fetch）；本阶段环境无 docker，不作为验收前置。

## 7. 与契约 §10 验收矩阵映射

| ID | bind-api 侧实现/证据 | 说明 |
|---|---|---|
| A1–A3、A10 | `/mqtt/auth` 实现 + `mqtt-contract.test.js`：设备/家长正确凭据 allow、错误凭据 deny、disabled、未绑定设备 allow | 真机 TLS/EMQX 联调由 06 负责 |
| A5–A9 | `/mqtt/acl` 矩阵 + `mqtt-contract.test.js`（跨设备/越权/通配/`$share`/`$SYS`/非法 topic 全 deny，owner/member 矩阵 allow） | deny_action=disconnect 表现由 03 配置 |
| A11 | `bind-api.test.js`：P1 登录 5 次失败→第 6 次 429；P5 bind 设备级 5 次/`user` 级 10 次→429 + Retry-After | 30 分钟锁定窗口由 SQL 写入验证 |
| A12 | `bind-api.test.js`：正确 bind 200、重复 bind 409、他人设备 403；并发条件 UPDATE 见 §6.3（PGlite 单连接未复现） | 真实 postgres 并发为可选 CI |
| A13 | authn 401 + `bind-api.test.js`（未带 JWT 返回 401 非 502；篡改/禁用/换密后 token 均 401） | — |
| A14 | P6 解绑→kick device+parent（stub EMQX 断言调用 `dev:`/`usr:`）+审计；授权缓存清理为客户端内行为 | 真 EMQX 联调确认 404 降级（03/06） |
| A16/A17 | 无状态服务 + 外部 postgres；`/healthz` 探活（PGlite 200 / DB 异常 503 均有用例） | compose/备份由 03 |
| A18 | 密钥仅 env；日志禁止项+redact；.dockerignore 排除 .env；镜像无密钥 | 扫描脚本由 05 |
| A19/A20/A21 | 端侧与网络层，由 06/03 负责；本服务已保证 ACL 精确主题判定 | — |

## 8. 性能与容量假设

- argon2id（m=19 MiB, t=2, p=1）本机实测 ~22ms/次；**仅连接时校验**（每连接一次），单实例约 20–45 conn/s/核；
  2C2G 下 MQTT+HTTP 连接建立不是瓶颈。每次校验占 19 MiB 峰值内存，并发验证注意与 2G 内存匹配（EMQX/nginx/postgres 共存）。
- ACL 回调：每次 publish/subscribe 一次 HTTP + **1 次 DB 查询**（parent 另一次）；局域网 DB 单查询 ~0.3–1ms，
  pg Pool 默认 10；保守估算单实例 **300–1000 ACL QPS**（Node 单进程）；若 EMQX 开启授权缓存（TTL ≤10s）可提升 5–10 倍，
  但解绑/改密/轮换需按 §2.3 清缓存，缓存 TTL 应 ≤ 会话踢除验收窗口。
- 登录/绑定接口受 argon2 与锁定限制，非高 QPS 场景；nginx 层再叠加 IP 限流（03）。
- 1 article 无状态可水平扩容；多实例时 `auth_failures`/`audit_log` 共享 postgres，无进程内缓存，天然一致。

## 9. 环境变量（与 infra-ops 对接，详见 `bind-api/.env.example`）

必填：`API_TOKEN_SECRET`(≥32)、`INTERNAL_TOKEN`(≥32)、`DB_APP_PASSWORD`（或用 `DATABASE_URL`）。
常用：`PG_HOST/PG_PORT/PG_DATABASE/PG_APP_USER`、`DB_POOL_MAX=10`、`DB_STATEMENT_TIMEOUT_MS=3000`、`TOKEN_TTL_HOURS=168`、
`MQTT_CALLBACK_ALLOW_CIDR=172.29.0.0/24`、`STRICT_DEVICE_CLIENTID=false`、`TRUST_PROXY=172.28.0.0/24`、`LOG_LEVEL=info`、
`EMQX_API_URL/KEY/SECRET`（生产必填，三者必须同时配置）、`EMQX_TIMEOUT_MS=2000`、`PORT=3000`、`HOST=0.0.0.0`。
锁定阈值可调：`LOGIN_*`、`BIND_DEVICE_*`、`BIND_USER_*`、`MQTT_AUTH_*`（默认值即契约/实现默认，见 §3）。
**compose 命名兼容**：`docker-compose.yml` 实际注入 `PG_HOST/PG_PORT/PG_DATABASE/PG_APP_USER/DB_APP_PASSWORD/DB_POOL_MAX/DB_STATEMENT_TIMEOUT_MS`、
`TOKEN_TTL_HOURS`、`API_TOKEN_SECRET`、`INTERNAL_TOKEN`、`TRUST_PROXY`、`MQTT_CALLBACK_ALLOW_CIDR`、`EMQX_*` 等（见 compose）；
服务端同时兼容 `DATABASE_URL`（优先于分项）与 `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD` 别名；**不存在 `JWT_TTL_HOURS`**，有效期变量是 `TOKEN_TTL_HOURS`。
`EMQX_API_KEY/SECRET` 为空串视为“未配置”→ 踢会话降级为告警**而非启动失败**；只配置一半才快速失败（部署错误）。

## 10. 契约解释与差异记录（字段/路径/状态码/错误码偏差：**0**）

- **P5 403**：§6.2 P5 错误列未列 403，但 §10 A12 要求“他人设备 403”。实现按 A12 返回 403（`forbidden`），视为契约内一致。
- **device status retain**：§5.1 矩阵“（必须 retain）”按协议预期解释，不作为 deny 条件（第 7 条为保留的 retain 拒绝规则）；
  retain=false 的 status publish 放行并告警，避免端侧配置遗漏导致断连。
- **retain 字段缺失**：EMQX 未下发 `${retain}`（§5 注的降级路径）时按 false 处理并 warn（否则 ACL 会全量拒绝）；
  非空非法值仍 fail-closed deny。
- **MQTT 撞库阈值**：v1.1 只要求 peerhost 参与锁定/审计，未给阈值；实现默认 5min/10 次/锁 15min（env 可调），建议 Lead 确认。
- **追加字段**：成功响应按 §6.1 附 `request_id`；`/mqtt/*` 响应严格保持 §4/§5 形状（无 request_id，header 仍有 x-request-id）。
- **/internal/* 密码强度**：I4/I5 复用 P2 的 ≥10 位字母+数字规则（契约未规定），避免弱口令进 MQTT 凭据。
- **锁定 scope 映射**：`auth_failures.scope` 仅 login/bind/mqtt；`bind:{device_id}` 与 `bind:{user_id}` 都以 scope='bind'
  + subject=ID 表示（user_id 与 device_id 域不重叠，§0/§6.3 I1 保证）；MQTT 用 scope='mqtt'。
- **P2 的 429**：复用 `login:{user_id}` 失败计数（旧密码连续错误计入），契约仅约定“429”，实现约定见 §3。
- **/internal/stats**：`active_devices_5m` 无数据源（EMQX 统计未接入），返回 `null`（契约允许“可空实现”）。
- **T8 依赖注入重构（不改契约）**：`buildApp` 签名改为对象参数 `buildApp({ config, db, emqxClient, logger })`，仅 `src/index.js`
  创建真实 pg Pool/EMQX 客户端；路由/响应形状/状态码/判定语义零变化（143 用例回归）。新增 `pino` 直接依赖仅为组合根
  在 Fastify 外复用同一 logger，不改变日志字段与脱敏配置。
- **T8 集成测试发现**：未发现对外契约行为缺陷（0 个功能 bug 需修复）；PGlite 兼容性差异仅 `inet::text` 文本表示（§6.3），不涉及业务。

## 11. 已知 TODO / 风险

1. **PGlite 集成测试已入库**（`test/{schema,mqtt-contract,bind-api}.test.js`，58 用例，见 §6）；仍未覆盖：真实 postgres 的
   并发绑定（A12 竞争路径）/连接池与语句超时/动态 DB 故障注入，以及 EMQX REST 真实调用顺序与 404 降级（需 mock fetch/真 EMQX）。
   这些作为可选 CI 补充，非本阶段验收前置（环境无 docker）。
2. Docker 镜像未在本机构建验证（环境无 docker）；`npm ci --omit=dev --dry-run` 通过，node:22-alpine 需确认 `@node-rs/argon2` musl 产物。
3. EMQX 5.8 对 `${peerhost}/${retain}/${qos}` 占位符支持由 03 核对；retain 缺失时指令投毒防护降级（§10）。
4. EMQX API 路径/响应结构随版本可能变化（clients/authz cache），需与 03 联调确认；踢会话失败为契约承认的风险场景。
5. auth_failures 并发计数在极端竞争下可能少计（单条原子 UPSERT，非严格串行）；可接受，必要时改 `SELECT ... FOR UPDATE`。
6. 可观测性未接 Prometheus/OpenTelemetry；audit_log 90 天清理与备份由 infra cron 负责（03/05）。
7. argon2 参数升级时无自动 rehash（`parseOptions` 已可用）；设备 secret/bind_code 轮换需运维流程（I2/I3）。
8. `device_members`（多家长共享）MVP 不写入；ACL/查询代码已按 owner 或 member 兼容，启用时仅需增加写入路径。
9. `pino` 现为直接依赖（版本与 Fastify 传递依赖一致）；升级 Fastify 时需同步核对 pino 主版本，避免 app.log 与组合根 logger 行为漂移。
