# T50b 接口字段清单（遥测 / 事件 / 命令 / OTA 执行 / APP 版本）— 供 T51b（admin-web 页面）T52b（Android/家长 APP）使用

> 契约：`docs/02 v1.8 §6.5/§7.4`、`docs/16 §4.3/4.4/4.6/4.7`。迁移：`scripts/admin-migrate.sh`（001→005，全部幂等）。
> admin-api：cookie admin JWT + 写请求 `x-admin-csrf`；`{ok:true,...}` / 错误 `{ok:false,error:{code,message?},request_id}`；分页 `{items,total,page,page_size}`；写操作写 `admin_audit`。
> bind-api：家长 `Authorization: Bearer <parent JWT>`；错误 `{error,request_id}`。

## 1. 表（004_telemetry.sql / 005_ota_appver.sql）

| 表 | 用途 | 关键字段 |
|---|---|---|
| `telemetry_raw` | 遥测/事件原始（幂等；保留 7d） | `id, device_id, family_id, kind('telemetry'\|'event'), seq, event_id, ts, event_type, payload jsonb, acked_at, acked_by`；唯一：telemetry(device_id,seq)、event(device_id,event_id) |
| `telemetry_hourly` / `telemetry_daily` | 聚合（worker 写入） | 流量 rx/tx、online_clients/online_minutes、event_count、top_apps、top_categories（T58，apps/categories 均按 key 累加保留 Top10） |
| `event_acks` | 家长端事件已读（T58） | event_id, device_id, user_id, acked_at；PK(event_id,user_id) 幂等 |
| `telemetry_dlq` | 坏消息/处理失败 | device_id, topic, payload, error |
| `event_rules` | 事件规则 | type, enabled, level(info/warning/critical), dedupe_window_seconds, notify_mqtt |
| `command_jobs` | 云→设备命令队列 | `id(hex), caller_type, caller_id, device_id, action, params, status(pending/sent/done/failed/expired/cancelled/offline), attempts/max_attempts, next_retry_at, expires_at, result` |
| `ota_devices` | OTA job×device 进度 | job_id, device_id, status, progress 0-100, error |
| `app_versions` | Android APK 版本 | platform, channel(release/internal/staging), version_code/name, min_version_code, url(https), sha256, size_bytes, changelog, status(gray/published/archived), gray_percent, force |
| `devices.secret_version` | 设备 JWT sec_ver 来源 | rotate-secret 递增 → 旧 token 失效（A30） |
| `firmware` 增量 | `signature`, `min_version`, `channel` | OTA 签名/通道 |
| `ota_jobs` 增量 | `executor_state(idle/running/paused/done)`, `started_at`, `finished_at` | 执行器状态 |
| `alerts` 增量 | `dedupe_key` + 新 type（night_connect/quiz_pass/quiz_fail/fw_failed/device_online） | 事件规则去重 |

## 2. admin-api（页面数据源）

权限：`telemetry:read`、`events:read`、`events:manage`、`remote:execute`、`appver:read`、`appver:write`（`ota:read/write` 沿用 V1.5）。
角色：superadmin=全部；operator=telemetry/events(含确认)/remote:execute/appver:write；support=telemetry/events(含确认)/appver:read；tech=telemetry/events:read/remote:execute/appver:read；viewer=telemetry/events/appver 只读。

### 遥测
- `GET /api/admin/telemetry/overview?days=7` → `{range_days, totals{traffic_rx_bytes,traffic_tx_bytes,online_minutes,event_count}, daily[{day,traffic_rx_bytes,traffic_tx_bytes,online_minutes,event_count,active_devices}], top_devices[{device_id,traffic_rx_bytes,traffic_tx_bytes,online_minutes,event_count}], unacked_events_7d}`（days 1–30，越界 400）。
- `GET /api/admin/telemetry/devices/{device_id}?days=7` → `{device{device_id,model,fw_version,status,owner_user}, daily[...top_apps], latest{seq,ts,payload}|null}`；404 `device_not_found`。

### 事件
- `GET /api/admin/events?type&device_id&acked=true|false&page&page_size` → `{items[{id,device_id,model,event_type,ts,severity,data,acked,acked_at}],total,page,page_size}`。
- `POST /api/admin/events/{id}/ack` → `{ok,id,audit_id}`；已确认/不存在 404；写 `event.ack` 审计。

### 命令
- `GET /api/admin/commands?status&device_id&page&page_size` → `{items[{id,caller_type,caller_id,device_id,action,params,status,attempts,max_attempts,result,created_at,sent_at,expires_at}],total,...}`。
- `POST /api/admin/commands/{id}/retry` → 仅 failed/expired；立即调用 publisher 重发，成功 `status=sent`；非可重试 409 `command_not_retryable`；写 `command.retry`。

### OTA 执行器
- `POST /api/admin/ota-jobs/{id}/execute` → 按 `target_json`（all/model/devices）+ `rollout_percent` 选择 active 设备；生成 `ota_devices` + `command_jobs(action='ota.update', params={manifest_id,version})`；job→running；响应 `{job_id,targeted,commands_created,devices[{device_id,command_id}],audit_id}`；无目标 409 `no_target_devices`。
- `POST /api/admin/ota-jobs/{id}/pause` → `executor_state=paused`（仅 running）。
- `GET /api/admin/ota-jobs/{id}/progress` → `{job{id,firmware_version,status,executor_state}, stats{total,installed,failed,in_progress,pending,percent}, devices[{device_id,status,progress,error,updated_at}]}`（status: pending/sent/downloading/verifying/installing/reboot/installed/failed/rollback）。

### APP 版本
- `GET /api/admin/app-versions?platform&channel&status&page&page_size` → `{items[app_version],total,...}`。
- `POST /api/admin/app-versions` body：`{platform:'android', channel, version_code>0, version_name 1-32, min_version_code>=0, url https, sha256 64hex, size_bytes?, changelog?, status:'gray'|'published', gray_percent 0-100, force}`；201；唯一冲突 409 `app_version_exists`。
- `PATCH /api/admin/app-versions/{id}`：`{status?,gray_percent?,changelog?,force?,min_version_code?}`。
- `POST /api/admin/app-versions/{id}/publish` `{gray_percent?,force?}`；`POST /api/admin/app-versions/{id}/archive`。
- 公开查询（bind-api，无鉴权）：`GET /api/app/version?platform=android&channel=release&code=当前versionCode` → `{platform,channel,current_code,latest{version_code,version_name,min_version_code,url,sha256,size_bytes,changelog,force,published_at}|null}`；`force=force || current<min_version_code`，灰度 bucket=code%100。

## 3. bind-api（家长 APP 数据源）

### 设备 token（A30）
`POST /api/device/token`（无鉴权，body `{device_id, secret, aud?:'exam-api'|'telemetry'|'ota'（默认 exam-api）, ttl_minutes?30-120}`）→
`{token, token_type:'Bearer', token_expires_at, device_id, aud, scope:'device', sec_ver, request_id}`；错误 401 `invalid_credentials`、400、429 `locked`(+Retry-After)。
claims：`{sub:device_id, aud, scope:'device', sec_ver:devices.secret_version, iat, exp}`；失败 5 次/15min → 锁 15min（环境变量可调）。
rotate-secret（bind-api I2 `POST /internal/devices/{id}/rotate-secret`）会把 `devices.secret_version+1` 并返回新 `sec_ver` → 旧设备 JWT 立即被 exam-api 拒绝（A30）。
> Android 端：IoT 凭证换短时 JWT 后访问 exam-api/遥测上报；exam-api 校验 `sec_ver===devices.secret_version`。

### 家长查询/动作
- `GET /api/events?since=ISO&limit=1-200` → `{events[{event_id,device_id,type,ts,severity,data,acked}], next_since, has_more, limit}`（仅自己家庭设备；since 默认 24h；分页用 next_since 回填 since，T58）。
- `POST /api/events/{event_id}/ack`（家长 JWT；本人家庭设备；幂等）→ `{ok,event_id,device_id,acked_at,idempotent,request_id}`；越权/不存在 404；写 `audit_log(action='events.ack')`（T58，`event_acks` 表）。
- `GET /api/telemetry/summary?days=1-30` → `{range_days, totals{...}, apps{Top10}, categories{Top10}, daily[...], devices[...]}`（apps/categories 为本人家庭设备在窗口内按 key 累加后 Top10，T58）。
- `POST /api/device/actions`（家长 JWT；归属校验；60/min；写 `command_jobs` + 立即发布）body `{device_id, action, params?, reason?}`；家长动作白名单 12 个（net.block/net.allow/quiz.enable/quiz.disable/quiz.unlock/quiz.extend/net.whitelist.set/app.block/app.allow/category.block/category.allow/apps.set）。
  响应 200 `{ok,command_id,device_id,action,status:'sent',published:true}` / 202（未发布，worker 重试）；403 非本人设备；400 非法动作/参数；409 设备禁用。
> 新增设备 JWT 让 Android 直连 exam-api；`POST /api/device/actions` 与 IoT 上报使用同一设备凭据，不需要家长 token 上报遥测。

## 4. ingest-worker（运维/数据面；无对外 HTTP 业务接口）

- 内部 MQTT 身份 `svc:ingest`（`INGEST_MQTT_PASSWORD`；bind-api `/mqtt/auth` 常量时间校验；ACL 仅 sub 4 类主题、禁止 pub，A31）；健康检查 `GET /healthz`（3003 内网）。
- 订阅 `kids/{id}/telemetry|event|status|cmd/result`：
  - telemetry：`ON CONFLICT(device_id,seq) DO NOTHING` 幂等；`seq <= max(seq)` 旧包丢弃（乱序）；小时/日聚合同步 upsert。
  - event：`event_id` 幂等；`event_rules` 命中 → `alerts`（open+dedupe_key 去重）→ `usr/{owner}/events`（EMQX REST，A31 发布走 REST）。
  - cmd/result：更新 `command_jobs` done/failed；`ota.update` 更新 `ota_devices` + `ota_jobs.stats_json/executor_state`。
  - 命令泵：pending/offline → 发布 `kids/{id}/cmd`；失败 attempts+1/指数退避；超 max_attempts→failed；超 expires_at→expired；设备上线时 offline→pending。
- 环境：`INGEST_DB_URL`/`PG_*`、`INGEST_MQTT_URL/USERNAME/PASSWORD`、`EMQX_API_URL/KEY/SECRET`、`INGEST_PUMP_INTERVAL_MS`。

## 4.1 T58 补漏（APP 统计页/告警已读）

- 迁移 `006_telemetry_categories.sql`（幂等）：`telemetry_daily.top_categories` + `event_acks`；admin-migrate 001→006。
- ingest-worker：telemetry.categories 按 key 累加并保留 Top10（apps 同样累加，top_apps 语义不变）；分类/应用均取每帧 Top10 后合并。
- bind-api：summary 增 `apps/categories`；events 增 `has_more` 分页；新增家长事件确认端点（幂等+审计）。

## 5. T51b 页面建议（admin-web）

| 路由 | 页面 | API |
|---|---|---|
| `#/telemetry` | 遥测看板（totals/趋势/top 设备/未确认事件） | telemetry/overview |
| `#/devices/:id`（子区块） | 单设备遥测 | telemetry/devices/:id |
| `#/events` | 事件列表/筛选/确认 | admin/events + ack |
| `#/commands` | 命令队列/重试 | admin/commands + retry |
| `#/ota` | OTA 执行器：执行/暂停/进度 | ota-jobs execute/pause/progress |
| `#/app-versions` | APP 版本 CRUD/发布/灰度/强更 | app-versions |

## 6. 未验证/待接

- 真实 EMQX（A31 ACL/内部身份/REST 推送）、真实 postgres 迁移 004/005、真实 MQTT 设备/路由器联调（本地用 PGlite + aedes 验证）。
- 遥测 raw 分区（P0 普通表 + ts 索引，P1 定时分区）、保留策略清理任务（预留 docs/03）。
- OTA 结果回滚/签名校验端到端（worker 仅记录进度/状态；签名由路由器/APP 校验）。
