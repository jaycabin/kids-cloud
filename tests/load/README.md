# tests/load · bind-api 并发 / 锁定竞态 / fail-closed 演练

在无 docker / 无真实 postgres / 无 EMQX 的机器上，用 **PGlite（真 PostgreSQL WASM）+ 真 HTTP listen**
对 bind-api 做并发与故障演练，补上 `bind-api/test/`（143 个串行集成用例）覆盖不到的并发/竞态/降级路径。

```
node:http keep-alive Agent（N 并发 socket）
        │  真实 TCP HTTP → 127.0.0.1:随机端口
        ▼
bind-api（bind-api/src 的 buildApp：真 Fastify/路由/判定/argon2/JWT）
        │  pg 查询
        ▼
PGlite 0.6.3（执行 postgres/init/002_schema.sql 全文；单连接，适配器内置互斥串行事务）
```

- **不改 bind-api 源码**：只通过相对路径 import `bind-api/src/{app,config,hash,lockout}.js`（与 T8 依赖注入版一致）；
  本目录外零修改。
- **真**：HTTP 协议/并发 socket、Fastify 路由与错误处理、argon2id 凭据校验、JWT 签发与 `token_version` 校验、
  SQL/约束/事务、锁定时段（auth_failures）逻辑。**替身**：EMQX REST（`kickUsername` stub，仅记录调用）；
  PGlite 代替真实 postgres 进程（同源引擎，单连接 → DB 查询串行）。
- **无新增重型依赖**：仅 `devDependency @electric-sql/pglite@0.6.3`（bind-api 测试同款）；HTTP/指标全部 Node 内置。

## 运行方式

```bash
cd tests/load
npm install     # 首次安装（需网络）：仅 @electric-sql/pglite（devDependency）
npm test        # = node run.mjs；通过 exit 0，任一用例失败 exit 1
```

- 环境：Node ≥ 22（本机 Node 24 验证）；运行阶段**不需要网络/docker/真实 DB**（127.0.0.1 进程内）。
- 输出：逐用例 `PASS/FAIL + 标题 + 耗时`，含 `metrics[...] p50/p95/p99/mean/QPS`；末尾 `SUMMARY: PASS n / FAIL m / TOTAL 7`。
- 参考耗时：本机 2 vCPU（与其他任务共享、负载波动）约 30–40s，其中 PGlite WASM 首次初始化占大部分。
- 并发度默认 50，可用 `LOAD_CONCURRENCY` 环境变量调整（矩阵/断言按 50 设计，改动时用例数随之适配）。

## 用例（7）

| # | 用例 | 内容与断言 |
|---|---|---|
| 1 | **AUTH-LOAD** | 50 并发 `POST /mqtt/auth`：20 台设备正确 secret → 全 `allow`（携带 `is_superuser:false`）；5 台错误密码 + 10 台不存在设备 + 15 个非法 username → 全 `deny`；**逐请求断言期望结果**（无 fail-open）、全部 HTTP 200（无 5xx）；记录 p50/p95/p99/QPS |
| 2 | **ACL-LOAD** | 50 并发 `POST /mqtt/acl`：22 类矩阵（设备自主题 sub/pub、owner 家长 cmd/result/status、越权家长、跨设备、通配符 `+`/`#`、`$share`、`$SYS`、非法 action/topic、未绑定设备、retain 投毒）判定全部正确；**恒 200 且带 `result`、绝不 204**；记录指标 |
| 3 | **LOCKOUT-RACE** | 同一 `username|ip` 并发 20 次错误密码：锁定生效（`fail_count>=10`、`locked_until` 为未来）；锁定期内**正确密码仍 `deny`** 且计数不再增长；另用 bind-api `lockout.recordFailure` 并发 20 次原子 UPSERT 校验 `fail_count` 精确 =20（**无 lost update 漏计**） |
| 4 | **LOGIN-TOKEN-RACE** | 20 并发登录全 200 且 token 可用；并发 15 登录 + 1 次 P2 改密（`token_version 0→1`）：轮换期间签发的旧版本 token 一律 401（**已撤销 token 不得通过**），新版本 token 200；改密后新密码登录签发 ver=1 且可用 |
| 5 | **UNBIND-RACE** | 20 并发解绑同一设备：恰好 **1×204 / 19×403**（条件 UPDATE 互斥）；`owner_user` 置空；`device.unbind` audit 仅 1 条；EMQX kick 恰好 `dev:*` + `usr:*` 各 1 次；解绑后原 owner 家长 ACL 订阅该设备 → deny（权限实时撤销；JWT 本身按设计仍有效，撤销靠 MQTT kick + ACL） |
| 6 | **DB-FAIL-THROW** | DB 查询抛错注入（独立 app）：`/mqtt/auth` → **503 且 `result:"deny"`**（fail-closed，绝不 allow）、`/mqtt/acl` → 503+deny、`/healthz` → 503 |
| 7 | **DB-FAIL-CLOSED** | 真 PGlite `close()` 后（主库，最后执行）：`/mqtt/auth`、`/mqtt/acl` 均 503+`result:"deny"`，`/healthz` 503+`db:"error"` |

## 本机参考指标（非断言门限；仅病态退化门限 p95 < 3000ms）

| 场景 | 并发 | p50 | p95 | p99 | QPS | 说明 |
|---|---|---|---|---|---|---|
| AUTH-LOAD | 50 | 257–451ms | 590–777ms | 609–794ms | 62–81 | 含 35 次 argon2id 校验（m=19MiB,t=2）；2 vCPU + PGlite 单连接 |
| ACL-LOAD | 50 | 68–379ms | 68–388ms | 68–389ms | 123–703 | 纯 DB 判定（无 argon2），随宿主负载波动很大 |
| LOCKOUT-RACE | 20 | 197–251ms | 301–342ms | 307–346ms | 58–65 | 20 次错误密码校验 + 原子计数 |

> ⚠️ 这些数字只反映**本机逻辑链路**（共享 2 vCPU、PGlite WASM 单连接、Node 单进程），**不代表 2C2G 生产容量**；
> 真 postgres + 网络 RTT + EMQX 并发回调下的指标需 staging 压测（见「未验证项」）。

## 实现要点

- 真实 HTTP：`await app.listen({host:'127.0.0.1', port:0})`；压测用 `node:http.Agent({keepAlive:true, maxSockets:50+})`
  建立真实并发 socket（不用 `fastify.inject` 串行化，也不用 fetch 以免连接池限制）；指标为端到端耗时（含 HTTP 解析）。
- PGlite 适配器内置**异步互斥**：事务（BEGIN..COMMIT）持有连接直到 release，期间其他 `db.query` 排队——
  这样单连接上的并发事务不会交错，语义接近真 postgres 的 Pool 租借；非事务查询同样串行（PGlite 本身即串行）。
- 种子：3 家长 + 23 设备，密码/设备 secret/bind_code 均为**真 argon2id hash**；ACL/JWT 与生产同一套代码路径。
- 每个用例使用独立的设备/家长/peerhost，避免锁定计数互相污染；DB-FAIL-CLOSED 固定为最后一个用例（关闭主库）。

## 与真 postgres / EMQX 部署的差异（不要把本地 PASS 当作线上容量验收）

1. **DB 单连接**：PGlite 只有一条连接，事务/查询由适配器互斥串行；真 postgres 是连接池（`DB_POOL_MAX=10`）
   并发执行、有 MVCC 行锁语义。本演练验证的是**逻辑/竞态/原子 SQL**，不是 postgres 并发吞吐。
2. **无网络 RTT**：127.0.0.1 环回；生产是 bind-api↔postgres 容器网络（~0.3–1ms/查询）+ EMQX→bind-api HTTP 回调。
3. **EMQX 是 stub**：`kickUsername` 只记录调用，不验证真实 `GET clients → DELETE client → 清授权缓存` 链路与 2s 超时降级。
4. **argon2 线程池/CPU**：本机共享 2 vCPU，校验吞吐受宿主负载影响；2C2G 生产需另测。
5. **无 TLS/nginx**：/mqtt/* 为明文 HTTP 直连；TLS 路径负载未覆盖（TLS 功能用例见 `tests/local-e2e`）。
6. **单进程**：多实例/多副本下的 auth_failures 共享一致性未覆盖（契约设计天然一致，但未实测）。

## 未验证项

- 真实 postgres 下的并发吞吐/延迟分布（p95/p99）、连接池耗尽与 `DB_STATEMENT_TIMEOUT_MS` 超时行为。
- 2C2G 单机真实容量（EMQX > bind-api 回调 QPS、argon2 并发内存：每次校验峰值 ~19 MiB）。
- 真实 EMQX 回调超时（5s）与重试、`deny_action=disconnect` 真实断连、授权缓存清理链路。
- 持续压测/浸泡（内存泄漏、fd 泄漏、长稳）、TLS/nginx 路径、多实例、auth_failures 7 天清理在并发下的行为。
- 真实网络抖动/丢包下的 fail-closed 演练（本地为进程内 DB 抛错/关闭注入）。

## 本轮发现

- **未发现 bind-api 功能缺陷**：并发认证/ACL 判定正确、无 fail-open；锁定计数在 PGlite 单连接下精确（20/20，
  原子 UPSERT 无漏计）；token_version 轮换旧 token 全部 401；并发解绑互斥（1×204/19×403）且 audit/kick 不重复；
  DB 抛错/关闭均 fail-closed（503+deny）。
- 设计边界（非 bug）：HTTP JWT 在解绑/踢会话后**不会**失效（bind-api 仅在 P2/I5 改密时 bump `token_version`）；
  解绑后的权限撤销依赖 MQTT kick + ACL 实时查库。若后续要求"解绑即撤销 APP token"，需契约变更。
- 并发锁定语义：突发 20 个并发错误密码时，锁生效后仍在途请求可能已完成校验并计数（`fail_count` 最终
  `>=10` 且 `<=20`），锁定判定本身不受影响；本演练对"计数精确性"用 SQL 原子累加单独校验（=20）。

## 建议（未改，超出本任务 write scope）

- 可在根 `package.json` scripts 增加：`"verify:load": "cd tests/load && npm test"`，并视需要纳入 `verify`（是否需要
  视 CI 时长而定；本演练约 30–40s）。
