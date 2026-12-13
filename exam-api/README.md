# exam-api · 云端组卷/下发服务（V1.8）

内网服务（默认 `127.0.0.1:3002`，仅 bind-api/admin-api 可达；不直接暴露公网）。契约：`docs/02 v1.8 §6.5/§7.4`、`docs/16 §4.2`。

## 职责

- `GET /api/exam/papers/current?grade&subject`（设备 JWT）：按已发布模板组卷 10 题×10 分/总分 100/通过 60/30min；
  知识点覆盖 ≥模板 `knowledge_coverage`；同一设备 24h **已交卷**题目去重；返回 `questions`（题干+选项，无答案）+
  `answers_cipher`（AES-256-GCM，`{alg,iv,data}`）+ `answers_key`（每卷随机 key）——两者只在本设备 JWT 的 HTTPS 响应中交给路由器，
  **浏览器永远拿不到答案**；`paper_token` 绑定 device+nonce+TTL（DB 只存 sha256）。
- `POST /api/exam/results`（设备 JWT）：记录路由器本地重算后的结果；幂等（`paper_id` 唯一，重复同分返回 200 `idempotent:true`，
  不同分 409）；**云端不判分、不参与解锁**（解锁由路由器本地完成；本服务无任何 MQTT/命令发布能力）。
- `GET /api/exam/health`：DB ping 200/503。

## 设备 JWT（由 bind-api `POST /api/device/token` 签发，T50b）

HS256；共享 `DEVICE_JWT_SECRET`（或 `API_TOKEN_SECRET`，≥32B）。claims：
`{sub: device_id, aud: 'exam-api', scope: 'device', sec_ver, iat, exp(30–120min)}`。
本服务校验顺序：签名 → `aud` → `scope` → TTL → `sec_ver === devices.bind_code_version` → 设备 active 且未解绑
（`owner_user` 非空）→ 每设备每分钟限速（429 `rate_limited`）。轮换/停用/解绑后旧 token 立即失效（401 `token_revoked` / 403 `device_forbidden`）。
> T50b 若新增 `devices.secret_version` 列，请同步修改 `src/auth.js` 的 `sec_ver` 比对列。

## 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `DEVICE_JWT_SECRET` / `API_TOKEN_SECRET` | ✅（任一） | — | 设备 JWT 验签密钥（≥32B） |
| `EXAM_PORT` / `EXAM_HOST` | — | `3002` / `127.0.0.1` | 内网监听 |
| `EXAM_DB_URL` 或 `PG_*`/`DB_*` | pg 模式 ✅ | — | 与 bind-api/admin-api 同库（迁移 003） |
| `EXAM_DB_DRIVER` | — | `pg` | 本地 dev 可 `pglite`（`NODE_ENV=production` 拒绝） |
| `EXAM_PGLITE_DATA_DIR` | — | 内存 | PGlite 持久化目录 |
| `EXAM_RATE_LIMIT_PER_MINUTE` | — | `60` | 每设备每分钟上限 |
| `EXAM_SEED` | — | `false` | dev 启动时写演示题库/模板/设备 |
| `EXAM_PAPER_TTL_EXTRA_SECONDS` | — | `300` | paper_token 超过答题时长的额外 TTL |

## 本地开发 / 测试（无需 postgres）

```bash
cd exam-api && npm ci
npm test                 # PGlite 真 schema + app.inject：21 用例（A29/A30/A34 等）
npm run dev              # 3002 + PGlite + 演示题库/模板/设备；打印本地设备 JWT（2h）
npm run seed:local       # 只建库+种子后退出
```

生产：DB 先执行 `scripts/admin-migrate.sh`（含 003_exam）；配置同库连接与共享 DEVICE_JWT_SECRET 后 `node src/index.js`。
**内存**：建议 128–192M 上限（单进程 Fastify+pg 池 5）；与 bind-api/admin-api 同机时按 docs/03 §10 升 2C4G 规划。

## 本地实测（2026-12-13）

```text
GET /api/exam/health                               -> 200 {"ok":true,"db":"ok"}
GET /api/exam/papers/current（无 token）            -> 401 invalid_token
GET /api/exam/papers/current（设备 JWT）            -> 200 paper 10 题/100 分/60 通过/1800s，coverage {distinct:12,target:8}
                                                     questions 无 answer；answers_cipher{AES-GCM,iv,data}；answers_key 44B；无 cipher.key
路由器本地解密 answers_cipher+answers_key           -> 10 题，全对 100 分 → passed
POST /api/exam/results {score:100,passed:true}     -> 201；重复提交 -> 200 idempotent:true；响应无 unlock/action 字段
```

## 未实现/待接项（T50b 及后续）

- `POST /api/device/token`（bind-api，T50b）：签发上述设备 JWT、限速/锁定、rotate-secret/disable/unbind 后旧 token 失效（A30 的端到端）。
- 路由器端本地判分/解锁/缓存 0600/交卷即删（router-agent）；浏览器侧“答案不下发”由路由器 CGI 隔离（A29 的端到端）。
- `aud` 细分（telemetry/ota）由各服务各自校验；本服务只接受 `exam-api`。
