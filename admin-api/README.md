# admin-api · 商家后台后端（kids-cloud，V1.5）

商家/运营后台 API：登录会话（HttpOnly Cookie JWT + CSRF）、RBAC、仪表盘、设备、家庭/续费、订单、激活码、
到期服务、告警、审计、操作员。与 **bind-api 同库**（复用 `parents`/`devices`，新增 `admin_*` 表），
并同源静态托管 `admin-web/`（纯静态 SPA）。

契约：`docs/14-商家后台接口与页面契约.md`（基础）+ `docs/15-商家后台V1.5扩展契约.md`（增量：固件/OTA、内容中心、工单、2FA、心跳/告警）。
前端 `admin-web/` 与本文均以契约为准。

```
浏览器 ──HTTPS──> nginx(admin.域名) ──> admin-api:3001
                                      ├─ /api/admin/*   JSON API
                                      └─ /             admin-web 静态文件（同源，hash 路由）
admin-api ──> Postgres（生产 PG；本地 dev 可用 PGlite 内存库，无需 postgres）
          ──> EMQX REST（可选：发布设备指令/踢会话；未配置为 stub 记录，不伪造设备执行）
```

## 快速开始

```bash
cd admin-api
npm ci

# ① 本地一键启动（无需 postgres）：PGlite 内存库 + 自动建表 + 种子 + 静态托管 admin-web
npm run dev
#   → http://127.0.0.1:3001/  登录 admin / 123456（仅本地默认，启动会打印警告）

# ② 本地持久化 PGlite（重启保留数据）
ADMIN_PGLITE_DATA_DIR=./.pglite npm run dev

# ③ 测试（PGlite 真 schema + app.inject，无网络/无 EMQX）
npm test                                # 114 tests
node ../tests/admin/contract-check.mjs  # 前后端静态契约检查（admin-web 存在时全量校验）

# ④ 生产（真实 postgres；先执行 002 再 001）
export ADMIN_JWT_SECRET="$(openssl rand -hex 32)"     # 必填 ≥32 字节
export DB_APP_PASSWORD=...                            # 或 ADMIN_DB_URL
node src/index.js
```

生产环境变量（`docs/14 §8`）：

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `ADMIN_JWT_SECRET` | ✅ | — | JWT HS256 签名密钥，≥32 字节 |
| `ADMIN_DB_URL` 或 `PG_*`/`DB_*` | ✅（pg 模式） | — | 与 bind-api 同库连接 |
| `ADMIN_PORT` / `ADMIN_HOST` | — | `3001` / `127.0.0.1` | 生产容器内建议 `0.0.0.0` |
| `ADMIN_COOKIE_SECURE` | — | `false` | 生产 `true`（HTTPS） |
| `ADMIN_ALLOWED_ORIGIN` | — | 空 | 生产填 admin 域名（写请求 Origin 校验） |
| `ADMIN_SESSION_TTL_HOURS` | — | `12` | Cookie Max-Age |
| `ADMIN_LOGIN_MAX_FAILS` / `ADMIN_LOGIN_LOCK_MINUTES` | — | `5` / `15` | 登录锁定（username+ip） |
| `ADMIN_STATIC_DIR` | — | 仓库根 `admin-web/` | 静态目录 |
| `ADMIN_EMQX_API_URL/KEY/SECRET` | — | 空 | 可选：发布 MQTT/踢会话（未配置=stub） |
| `ADMIN_DB_DRIVER` | — | `pg` | 本地 dev 可 `pglite`（`NODE_ENV=production` 拒绝） |
| `ADMIN_PGLITE_DATA_DIR` | — | 内存 | PGlite 持久化目录 |
| `ADMIN_SEED` / `ADMIN_SEED_PASSWORD` | — | `false` / 本地 `123456` | 启动写种子（仅 dev；密码只存 argon2 hash） |

## 启动方式一览

| 场景 | 命令 | DB | 种子 | 监听 |
|---|---|---|---|---|
| 本地 dev（推荐） | `npm run dev` | PGlite 内存（自动 002+001） | 自动（`ADMIN_SEED=1`） | 127.0.0.1:3001 |
| 本地持久化 | `ADMIN_PGLITE_DATA_DIR=.pglite npm run dev` | PGlite 文件（自动 schema，重复建表容错） | 自动 | 同上 |
| 本地 seed 验证 | `npm run seed:local` | PGlite 内存（自动 002+001） | 执行后退出 | — |
| 生产 pg | `node src/index.js` | 真实 postgres（需先跑 002 + 001） | 关闭 | env 指定 |
| 生产 seed | `ADMIN_SEED_PASSWORD='***' ADMIN_DB_URL=... npm run seed` | postgres（自动跑 001） | 执行后退出 | — |

> ⚠️ 默认密码 `admin/123456` 只允许本地开发；生产必须 `ADMIN_SEED_PASSWORD` 强密码。
> `ADMIN_DB_DRIVER=pglite` 是本地验收驱动，`NODE_ENV=production` 会被配置校验直接拒绝。
> PGlite 为 **devDependency**，生产 `npm ci --omit=dev` 后 pg 模式不加载 WASM。

## API（前缀 `/api/admin`，契约 §5）

| 模块 | 方法 + 路径 | 权限 |
|---|---|---|
| 登录 | `POST /auth/login` `{username,password,totp?}` → `{ok,csrf,profile}` + cookie | 公开（锁定 5 次/15min） |
| 退出 | `POST /auth/logout` → 204 清 cookie | 登录 + CSRF |
| 当前用户 | `GET /auth/me` → `{ok,profile,csrf}` | 登录 |
| 仪表盘 | `GET /dashboard` | dashboard:read（所有可登录角色） |
| 设备 | `GET /devices?q&status&online&page&page_size`、`GET /devices/{id}` | devices:read |
| 设备动作 | `POST /devices/{id}/actions` `{action,params?,reason?}` | devices:action（support 限 3 个） |
| 家庭 | `GET /families`、`GET /families/{user_id}` | families:read |
| 续费 | `POST /families/{user_id}/renew` `{years,order_no?,amount_cents?,note?}` | families:renew |
| 到期服务 | `GET /service/expiring?days=30` | service:read |
| 订单 | `GET /orders`、`POST /orders`、`PATCH /orders/{id}` | orders:read / orders:write |
| 激活码 | `GET /activation-codes`、`POST /activation-codes/batch`、`POST /activation-codes/{code}/revoke`、`GET /activation-codes/export?batch=` | codes:read / codes:write |
| 告警 | `GET /alerts?status&type`、`POST /alerts/{id}/ack` | alerts:read / alerts:ack |
| 审计 | `GET /audit?action&operator&from&to` | audit:read |
| 固件 | `GET /firmware`、`POST /firmware`、`PATCH /firmware/{id}` | firmware:read / firmware:write（operator/tech/superadmin） |
| OTA | `GET /ota-jobs`、`POST /ota-jobs`、`GET /ota-jobs/{id}`、`POST /ota-jobs/{id}/cancel` | ota:read / ota:write（operator/tech/superadmin） |
| 内容中心 | `GET /content`、`GET /content/{id}`、`POST /content`、`PATCH /content/{id}` | content:read（所有登录）/ content:write（operator/superadmin） |
| 工单 | `GET /tickets`、`POST /tickets`、`GET /tickets/{id}`、`POST /tickets/{id}/replies`、`PATCH /tickets/{id}` | tickets:read / tickets:write（operator/support/superadmin） |
| 2FA | `POST /auth/2fa/setup`、`/enable`、`/disable` | 登录用户（写请求需 CSRF；disable 校验密码） |
| 心跳 | `POST /internal/heartbeat`（完整路径 `/api/admin/internal/heartbeat`） | header `x-heartbeat-token`（ADMIN_HEARTBEAT_TOKEN；未配置 404） |
| 告警生成 | `POST /alerts/refresh` | alerts:refresh（operator/support/tech/superadmin） |
| 操作员 | `GET /operators`、`POST /operators`、`PATCH /operators/{id}` | superadmin only |
| 健康 | `GET /health`（另有 `GET /healthz`） | 公开 |

统一响应：成功 `{ok:true,...}`；错误 `{ok:false,error:{code,message?},request_id}`；分页 `{items,total,page,page_size}`。
关键错误码：`invalid_credentials`、`locked`(429+Retry-After)、`unauthorized`(401)、`csrf_invalid`(403)、
`forbidden`(403)、`invalid_request`(400)、`invalid_action`、`invalid_params`、`invalid_order`、`cannot_revoke`、
`cannot_ack`、`last_superadmin`、`conflict`(409)、`not_found`(404)、`service_unavailable`(503 fail-closed)。

## 认证 / 权限 / 安全

- **会话**：`Set-Cookie: admin_session=<JWT>; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`（生产加 `Secure`）。
  JWT claims `{sub,uname,role,ver,csrf,iat,exp}`，HS256；每请求查库校验 `admins.status='active'` 且
  `token_version===ver`（停用/改密/改角色即时失效）。
- **CSRF**：登录返回 32 hex，存 JWT claim（不落库）；所有 POST/PATCH/DELETE 必须带 `x-admin-csrf`（double-submit，constant-time）。
- **登录锁定**：同库 `auth_failures`（`scope='login'`，subject=`admin:{username}|{ip}`，原子 UPSERT，不改 002_schema）；
  15 分钟窗口 5 次失败 → 锁 15 分钟（429 + Retry-After）；不存在用户也跑一次等耗时 argon2 防枚举。
- **RBAC**（`src/policy.js` 纯函数）：
  | 角色 | 权限 |
  |---|---|
  | superadmin | 全部 + 操作员管理 |
  | operator | 设备读/动作、家庭读、续费、订单读写、激活码读写、告警、审计只读 |
  | support | 设备读 + 有限动作（net.block/net.allow/quiz.unlock）、家庭读、续费、订单读、告警、审计只读 |
  | tech | 设备读/动作、告警、审计只读 |
  | viewer | 仪表盘/设备/家庭/订单/服务/告警/审计 只读 |
- **设备动作边界**：MQTT 白名单 `net.block`/`net.allow`/`quiz.enable`/`quiz.disable`/`quiz.unlock`/`quiz.extend`/
  `net.whitelist.set`（`minutes` 1–240、`cidr` IPv4 CIDR 校验）；管理动作 `device.disable`/`device.enable`（DB status + EMQX kick）。
  **不支持**远程重启/重发配置/OTA（页面显示"待插件支持"，不伪造成功）。
- **审计**：所有写操作写 `admin_audit`（多表写操作与业务同事务）；detail 不含密码/密钥；登录成功/失败也记审计。
- **敏感字段**：操作员接口永不返回 `password_hash`/`totp_secret`；密码只存 argon2id hash。

## 数据库

执行顺序（同一库，先核心后后台）：

```bash
psql ... -f postgres/init/002_schema.sql   # 现有 parents/devices/auth_failures/audit_log（bind-api）
psql ... -f admin-api/sql/001_admin.sql    # 幂等：admins/orders/activation_codes/families_service/renewals/devices_admin_meta/alerts/admin_audit
psql ... -f admin-api/sql/002_v15.sql      # V1.5 幂等：firmware/ota_jobs/content_banks/tickets/ticket_replies + admins.totp_enabled
psql ... -f admin-api/sql/003_exam.sql     # V1.8 幂等：question_bank/exam_templates/exam_papers/exam_attempts/exam_events
```

- `admin-api/sql/001_admin.sql` 全部 `CREATE TABLE/INDEX IF NOT EXISTS`，可重复执行。
- 家庭 = `parents.user_id`；设备 = `devices.device_id`（不复制）；服务期/续费/激活码/订单/告警/审计独立表。
- 本地 dev（PGlite）自动执行上述两个文件（`002` 非幂等，持久化 dataDir 二次启动对"已存在"错误容错）。

## 种子数据（`npm run seed` / `npm run seed:local` / `ADMIN_SEED=1`）

- 超管 `admin`（密码 = `ADMIN_SEED_PASSWORD`；未设置时本地默认 `123456` 并打印警告）
- 2 家庭：`u10001`（服务期 300 天）、`u10002`（10 天，将到期）
- 4 设备：`KIDS-SEED01/02`（u10001）、`KIDS-SEED03`（u10002）、`KIDS-SEED04`（未激活）
- 2 订单（硬件/服务费）、4 激活码（2 unused / 1 bound / 1 revoked）、1 条未确认离线告警、1 条续费记录、审计样例
- V1.5 演示：1 固件（1.0.0/KIDS-R1 published，sha256 由固定字符串计算）、1 题库内容包（draft）、
  1 工单 `TK202612130001`（含首条回复）
- 幂等（`ON CONFLICT`），可重复执行；不写入任何真实密钥。

## 本机验收记录（2026-12-13，无 postgres 环境）

```text
$ npm run dev                     # PGlite + seed + static
GET  /                             -> 200 text/html（admin-web 静态）
POST /api/admin/auth/login         -> 200 + admin_session HttpOnly; SameSite=Strict; Max-Age=43200，csrf 32hex
GET  /api/admin/dashboard          -> 200 stats{devices_total:4,devices_online:2,families_total:2,unactivated:1,expiring_30d:1,open_alerts:1}
GET  /api/admin/devices            -> 200 total=4，parent_nick/online/service_expires_at 正常
POST /api/admin/orders             -> 201 order_no=XY... status=pending audit_id=3
POST /api/admin/activation-codes/batch -> 201 codes=WTVD2A788RIDLTNF,...（16 位 [A-Z2-9]）
POST /api/admin/families/u10001/renew  -> 200 renewal_id=2 renewal_count=2 expires=+1y status=active
GET  /api/admin/audit?action=order.create -> 200 total=1（operator=admin, result=ok）
负向：无 cookie → 401；缺/错 CSRF → 403
$ ADMIN_DB_DRIVER=pg <unreachable-db> node src/index.js
GET /api/admin/health -> 503 {"ok":false,"status":"degraded","db":"error"}（进程存活，静态页 200，登录 503 fail-closed）
```

## 测试（100 个，`node --test` + PGlite + `app.inject`，无网络）

覆盖：登录成功/失败/不存在用户同文案/锁定 429/停用/伪造/过期会话、HttpOnly+SameSite cookie、me 恢复 csrf、
token_version 失效、退出、TOTP（可选）、CSRF 缺/错/通过、RBAC 五角色允许与越权 403、设备列表筛选/分页/详情、
动作白名单/参数（minutes/cidr）/support 子集/disable+enable kick/未知设备 404、订单创建校验/重复 409/列表筛选/修改/审计、
激活码批量（绑定设备/非法设备/重复/长度）/列表/作废/CSV 导出、家庭列表/详情/续费（+1 年、过期→active、订单关联、
重复订单 400、边界 400/404）、service/expiring、告警列表/ack/重复 400/404、审计过滤/非法时间 400、操作员 CRUD
（仅超管、无敏感字段、角色/密码/停用使旧会话失效、最后一个超管保护）、仪表盘统计口径、健康检查（正常 200、
DB 挂 503 degraded、登录 fail-closed 503）、404/x-request-id。

静态检查：`node ../tests/admin/contract-check.mjs`（后端路由/表/索引、admin-web 端点一致性与页面路由/文案、
安全基线、无硬编码密钥）。

## V1.8 exam 扩展（docs/02 §6.5 / docs/16 §4.2）

- `sql/003_exam.sql`（幂等）：`question_bank` / `exam_templates` / `exam_papers` / `exam_attempts` / `exam_events`；`exam_papers.answers_cipher`+`answers_key` 分离存储。
- admin API：题库 CRUD/JSON+CSV 导入、模板 CRUD/发布/灰度/归档、试卷/记录查询、CSV 导出（剔除答案/密钥）；权限 `exam:read/exam:write`；写操作全审计。字段清单见 [`README-exam-api.md`](README-exam-api.md)。
- 独立组卷/下发服务：`exam-api/`（3002 内网，设备 JWT，`answers_cipher`+`answers_key` 仅下发路由器；云端不判分/不解锁）。

## T50b 扩展（docs/02 v1.8 §6.5 / docs/16 §4.3-4.7）

- \`sql/004_telemetry.sql\`（telemetry_raw/hourly/daily/dlq、event_rules）与 \`sql/005_ota_appver.sql\`（command_jobs、ota_devices、app_versions、devices.secret_version、firmware/ota_jobs/alerts 增量），均幂等；admin-migrate 已扩 001→005。
- admin API：遥测看板、事件列表/确认、命令列表/重试、OTA 执行器（执行/暂停/进度）、APP 版本 CRUD/发布/灰度/归档；权限 telemetry:read、events:read/manage、remote:execute、appver:read/write；写操作全审计。字段清单见 [\`README-t50b-api.md\`](README-t50b-api.md)。
- ingest-worker/（MQTT svc:ingest 订阅、幂等/乱序/聚合、事件规则→alerts+推送、命令重试、OTA 进度）；bind-api 新增设备 token、家长事件/遥测/动作、APP 版本公开查询。详见 [\`README-t50b-api.md\`](README-t50b-api.md) 与 \`ingest-worker/README.md\`。

## V1.5 扩展（docs/15）

- **固件/OTA**：`firmware`（version+model 唯一、sha256 64hex、draft/published/archived）与 `ota_jobs`
  （target `all|model|devices`，devices 校验存在性，rollout 1–100，queued→cancel；**真实 OTA 下发未实现（stub）**，
  路由器 OTA 属 P1，任务创建仅登记 + 审计）。
- **内容中心**：`content_banks`（type=quiz/app_catalog/template；payload JSON ≤65536 字符；列表只给 `payload_size`，
  详情含 payload；发布互斥——同 type 仅一个 published，发布自动归档其他并写 `published_at`）。
- **工单**：`tickets` + `ticket_replies`；编号 `TK{yyyymmdd}{4 位大写字母数字}`；创建时 content 写为首条回复；
  详情 replies 最新在前；回复/状态/处理人变更更新 `updated_at`；空/纯空白内容 400。
- **2FA（TOTP）**：setup 生成 160bit base32 secret + `otpauth_url`（SHA1/6 位/30s），enable 校验动态码后
  `totp_enabled=true`；disable 需密码；登录时 `totp_enabled=true` 强制 code（缺 400 `totp_required`、
  错 401 `invalid_totp`）；login/me 的 profile 均返回 `totp_enabled`。
- **心跳/告警生成**：`POST /api/admin/internal/heartbeat`（`x-heartbeat-token` 常数时间比对；未配置 404；
  online=true 更新 last_seen/online + devices.fw_version；online=false 只置离线）；`POST /alerts/refresh`
  生成 `service_expiring`(30 天内)/`service_expired`/`offline`(last_seen>24h)，幂等返回 `{created,skipped}`；
  dashboard `devices_online` 按 5 分钟心跳窗口计算，并新增 `ota_jobs_queued`/`open_tickets`（additive）。
- **迁移顺序**：`postgres/init/002_schema.sql` → `admin-api/sql/001_admin.sql` → `admin-api/sql/002_v15.sql`；
  dev/PGlite 与 `npm run seed`（pglite/pg）自动按序执行；生产 `scripts/admin-migrate.sh` 已追加执行 002_v15.sql。

### V1.5 扩展联调（同一 `npm run dev`，PGlite + seed）

```text
登录 profile: ok, role=superadmin, totp_enabled=false
固件: POST /firmware {1.0.5,KIDS-R1,sha256} -> 201；PATCH published -> 200；POST /ota-jobs {target:all,50%} -> 201 queued（stub）
内容: 发布 e2e-2026.12 后再发布 e2e-2026.12b → 列表 published 仅剩 b（旧的自动 archived，列表不含 payload，仅 payload_size）
工单: POST /tickets -> TK20261213NKNC open（首条回复入库）；回复 201；纯空白回复 -> 400；详情 replies=2 最新在前
2FA: setup -> 32 字符 secret + otpauth_url；enable（本地 computeTotp 生成 code）-> totp_enabled=true；
     重新登录无 code -> 400 totp_required；带 code -> 200；disable（密码）-> 200
告警: POST /alerts/refresh -> created=3 skipped=0；再次 -> created=0 skipped=3（幂等）
心跳: POST /api/admin/internal/heartbeat（x-heartbeat-token）-> 200 fw=1.0.9；dashboard devices_online 2→3；
     无 token -> 401
审计: device.heartbeat / alert.refresh / auth.2fa_disable / auth.login 均落 admin_audit
```

## 与契约的解释/差异（均已实测）

1. `dashboard:read` 对所有可登录角色开放（契约 §3.2 未单列 dashboard；只读总览，登录后首屏需要）。
2. 家庭/设备 `parent_nick`：`parents` 表无昵称列，取该家庭最近订单 `buyer_nick`，缺失回退 `user_id`。
3. `GET /auth/me` 额外返回 `csrf`（契约只列 profile）：前端刷新后内存 csrf 丢失，需要已认证的 cookie 会话换回，安全等价。
4. 登录锁定复用同库 `auth_failures`（scope='login'）而非新表；不改 `postgres/init/002_schema.sql`。
5. `device.disable/enable` 为管理动作（DB status + EMQX kick），不属于 MQTT 动作白名单。
6. TOTP（`admins.totp_secret` 非空时登录校验）已实现后端校验；V1.5 已有 setup/enable/disable 接口与 admin-web 安全设置 UI。

## 待接项（P1/P2，不在本任务范围）

- **真实 OTA 下发**：V1.5 仅登记 `ota_jobs`（queued，stub 审计），路由器 OTA 未实现；后续接入 MQTT `ota.*` 指令与回执后更新 status/stats。
- **设备心跳接入**：接口已就绪（`x-heartbeat-token`），需路由器/固件侧定时上报（建议 ≤5 分钟）以驱动 dashboard 在线判定与 offline 告警。
- **EMQX 真实发布/踢会话**：配置 `ADMIN_EMQX_API_*` 后启用（当前 stub 记录"已提交"，V1 不等设备回执）。
- OTA/内容中心/工单/代理多租户/在线支付后续按 docs/13 排期。
- **部署接入**：docker compose 新增 `admin` 服务、nginx `admin.{DOMAIN}` 反代 + TLS + IP 白名单（infra）；
  `scripts/admin-migrate.sh` 已追加执行 `sql/002_v15.sql`。
- **根脚本**：`package.json` 的 `admin:dev` / `admin:seed` / `verify:admin` 由 Lead 添加（本任务 write scope 仅 `admin-api/`、`tests/admin/`）。
- 生产建议：`ADMIN_COOKIE_SECURE=true`、`ADMIN_ALLOWED_ORIGIN=https://admin.<域名>`、非默认 `ADMIN_SEED_PASSWORD`（或直接不 seed）。
