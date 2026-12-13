# ingest-worker · 云端遥测/事件/命令执行器（T50b）

内网 Node 服务：MQTT 消费 `kids/{device_id}/(telemetry|event|status|cmd/result)`，写入聚合库、触发事件规则/推送、执行命令重试与 OTA 进度更新。契约 `docs/02 v1.8 §6.5/§7.4`、`docs/16 §4.3/4.4`。

## 安全模型（A31）

- MQTT 身份固定 **`svc:ingest`**：密码 `INGEST_MQTT_PASSWORD`（bind-api `/mqtt/auth` 常数时间校验；未配置即 deny）。
- ACL 只允许 **subscribe** `kids/*/(telemetry|event|status|cmd/result)`，**禁止 publish**（bind-api `/mqtt/acl` 硬编码）；因此向 `usr/{uid}/events` 推送走 **EMQX REST API**（`EMQX_API_URL/KEY/SECRET`），不直连 MQTT 发布。
- 命令下发由 admin/bind-api 的 publisher 完成；worker 仅按 `command_jobs` 重试（publisher 注入，生产可接 EMQX REST）。

## 数据语义

- telemetry：`(device_id,seq)` 唯一 → QoS1 重复幂等；`seq <= max(seq)` 旧包按乱序丢弃；小时/日聚合 upsert（流量、在线客户端、事件数、top_apps、top_categories —— apps/categories 均按 key 累加并保留 Top10，T58）。
- event：`(device_id,event_id)` 唯一；`event_rules` 命中 → `alerts`（open + dedupe_key 去重）→ `usr/{owner}/events` 推送。
- cmd/result：更新 `command_jobs` done/failed；`ota.update` 同时更新 `ota_devices.progress/status` 与 `ota_jobs.stats_json/executor_state`（全部完成→done）。
- 命令泵（默认 5s）：pending/offline → `kids/{id}/cmd`；失败指数退避（5s·2^n≤300s）；超 max_attempts→failed、超 TTL→expired；设备上线把 offline→pending。坏消息进 `telemetry_dlq`。

## 环境变量

```bash
INGEST_DB_URL=postgres://...        # 或 PG_HOST/PG_PORT/PG_DATABASE/PG_USER/PG_PASSWORD
INGEST_DB_DRIVER=pg                 # 本地测试可用 pglite（生产禁止）
INGEST_MQTT_URL=mqtt://mqtt:1883
INGEST_MQTT_USERNAME=svc:ingest
INGEST_MQTT_PASSWORD=<≥16 字节，与 bind-api 一致>
EMQX_API_URL=https://emqx:18083
EMQX_API_KEY=... EMQX_API_SECRET=...
INGEST_PUMP_INTERVAL_MS=5000 INGEST_HEALTH_PORT=3003 INGEST_HEALTH_HOST=127.0.0.1
```

## 运行 / 测试 / 证据

```bash
cd ingest-worker && npm ci
npm test     # 8 用例：幂等/乱序/小时日聚合/事件规则+推送/命令结果/OTA 进度/命令泵重试/过期/上线补发 + aedes 端到端
npm start    # 生产（需 pg + EMQX + 迁移 001→005）
```

本地测试用 PGlite + aedes，无 docker/postgres/网络依赖；验证了 QoS1 重复、旧 seq 丢弃、事件去重（同 event_id 不重复告警/推送）、命令失败退避与 max_attempts、OTA 进度到 done、aedes 真实 MQTT 投递入库。
