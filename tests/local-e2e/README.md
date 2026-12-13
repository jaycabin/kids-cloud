# tests/local-e2e · 本地 MQTT 端到端联调台（无 docker / 无 EMQX）

在**没有 docker / 没有真实 EMQX / 没有真实 postgres** 的机器上，用真实组件在本机进程内跑通
「MQTT 客户端 ↔ MQTT broker ↔ bind-api HTTP 回调 ↔ PostgreSQL」的完整调用链，验证
`docs/02-contracts.md` §2.1 / §4 / §5.1 / §6.2 / §6.3 与 §10 验收矩阵中 A1–A14 的**服务端可测部分**；
T21 起增加 **TLS 模式**（openssl 临时自签 CA/服务器证书 + `tls.createServer`），**近似**验证 A15
（TLS1.2/1.3、旧协议拒绝、证书/主机名校验）与 A4（明文连 TLS 端口失败）。

```
 mqtt 客户端（设备 dev: / 家长 usr:）        mqtts 客户端（测试 CA + 严格校验）
      │  MQTT 3.1.1 (127.0.0.1:随机端口)           │  同上，TLS1.2/1.3
      ▼                                             ▼
 aedes 1.0.2 明文 TCP server ──┐       tls.createServer（自签 CA；minVersion=TLSv1.2）──┐
                               └───────────────► 同一 aedes broker ◄─────────────────────┘
      │  authenticate / authorizeSubscribe / authorizePublish 三个钩子内 fetch POST
      ▼
 bind-api（真 buildApp + 真 config；127.0.0.1:随机端口）
      │  pg 查询
      ▼
 PGlite 0.6.3（真 PostgreSQL WASM，执行 postgres/init/002_schema.sql 全文）
```

- **真**：MQTT 协议层（mqtt.js ↔ aedes TCP）、bind-api 路由/判定/锁定/审计、SQL/约束、argon2id 凭据、
  JWT 登录与 bind/unbind 写库；TLS 模式的证书生成/握手/协议版本/主机名校验由 Node TLS 栈与 openssl 真实执行（非 mock）。
- **替身**：EMQX REST 管理接口（`emqxClient` stub：记录 `kickUsername` 调用并**真实关闭**对应 MQTT 会话，
  模拟「踢会话」）；PGlite 代替真实 postgres（同源引擎，见 docs/04 §6.3）。
- **不改 bind-api**：通过 `import { buildApp } from '../../bind-api/src/app.js'` 使用 T8 依赖注入版；
  本目录外零修改（发现 bind-api bug 只报告，不在此修）。

## 运行方式

```bash
cd tests/local-e2e
npm install     # 首次安装依赖（需网络）：aedes@1.0.2 / mqtt@5.14.1 / @electric-sql/pglite@0.6.3
npm test        # = node run.mjs；全部用例通过则退出码 0，任一失败退出码 1
```

- 环境要求：Node ≥ 22（本机 Node 24 验证）+ **本机 openssl 3.x**（TLS 用例运行时生成测试证书；无 openssl 会明确
  报错退出，不会静默跳过）；**运行阶段不需要网络/docker/真实 DB**（PGlite 进程内、broker 与 API 均绑 127.0.0.1）。
- 依赖独立：本目录自带 `node_modules`（root `.gitignore` 已忽略 `node_modules/`），与 bind-api 的依赖互不影响。
- 输出：每条用例 `PASS/FAIL + 标题 + 耗时`，末尾 `SUMMARY: PASS n / FAIL m / TOTAL k`；失败时打印断言堆栈并以非零码退出。
- 用例数：**23** = 明文 MQTT 16（A1–A14 服务端可测项 + 端到端消息 + fail-closed）+ TLS 7（T21 近似 A15/A4）。
  全量参考耗时：本机（2C，负载较高）约 20–45s，其中大部分是 PGlite 首次 WASM 初始化，用例本身约 3–7s。
- 依赖版本：`aedes@1.0.2`、`mqtt@5.14.1`、`@electric-sql/pglite@0.6.3`（`package-lock.json` 已锁定）。

## 种子数据（harness.mjs `SEED`）

| 实体 | 数据 | 说明 |
|---|---|---|
| 家长 U1 | `u10001` / `ParentPass123` | 设备 D1、D2 的 owner |
| 家长 U2 | `u20002` / `ParentPass456` | 设备 D4 的 owner（A7 越权对照） |
| 设备 D1 | `KIDS-D1`，owner U1 | A1/A5–A9/A14 主设备 |
| 设备 D2 | `KIDS-D2`，owner U1 | A5 跨设备对照（同家长的两台设备） |
| 设备 D3 | `KIDS-D3`，**未绑定** | A10 未绑定设备；P5 bind 200 用例 |
| 设备 D4 | `KIDS-D4`，owner U2 | A5/A7 他人设备对照 |
| 设备 D5 | `KIDS-D5`，未绑定 | A11 bind_code 锁定用例 |

家长密码 / 设备 secret / bind_code 均用 `bind-api/src/security/hash.js` 生成**真 argon2id hash** 入库；
MQTT 认证与 HTTP 登录因此走与生产完全相同的校验路径。

## 覆盖矩阵

| 用例 | 契约/验收 | 断言要点 |
|---|---|---|
| A1 | §4、A1 | `dev:KIDS-D1` 正确 secret 连接成功；订阅自己 `cmd` allow、发布自己 `cmd/result` allow；/mqtt/auth 响应 `result=allow, is_superuser=false` |
| A2 | §4、A2 | 设备错误 secret → CONNACK 拒绝；bind-api 回调仍为 HTTP 200 + `result=deny`（不区分原因） |
| A3 | §4、A3 | 家长 `usr:u10001` 正确密码连接成功并订阅自己设备 `status` allow；错误密码连接被拒 |
| A5 | §5.1、A5 | 设备 D1 订阅 D2 的 `cmd`（跨设备）→ bind-api deny + 连接断开 |
| A6 | §5.1、A6 | 订阅 `kids/+/cmd`、`kids/#`、`$SYS/#`、`$share/team/kids/KIDS-D1/cmd` → 全部 deny + 断开 |
| A7 | §5.1、A7 | 家长 U1 订阅/发布 U2 设备 D4 的主题 → deny + 断开 |
| A8 | §5.1、A8 | 家长发布自己设备 `cmd` allow 且设备真实收到；家长订阅 `cmd` deny + 断开 |
| A9 | §5.1、A9 | 设备发布自己 `cmd`（伪造家长指令）→ deny + 断开 |
| A10 | §5.1、§2.1、A10 | 未绑定 D3 认证通过；自己 `cmd` 订阅 / 自己 `cmd/result` 发布 allow；跨设备发布 deny |
| MSG cmd/result | §3.2 | 家长 publish `cmd` → 设备收到；设备 publish `cmd/result` → 家长按 `payload.id` 配对收到且 `code=0` |
| STATUS retained | §3.2 | 设备 publish retained `status(online:true)`；家长**后**订阅 `status` 收到 retained 消息（`retain=true`） |
| P1/P4/A13 | §6.1/§6.2、A13 | P1 错误密码/不存在用户 401 `invalid_credentials`；未带 JWT 调 `GET /api/devices` → 401 `invalid_token`（非 502）；带 JWT 200 且只返回本人设备 |
| P5/A12 bind | §6.2、A12 | 非法 bind_code/设备不存在 400 `invalid_bind_code`；他人设备（正确码）403 `forbidden`；已绑定本人 409 `already_bound`；未绑定设备正确码 200 且 `owner_user/bound_at` 真实落库；解绑 204 且 owner 置空 |
| A11 lockout | §6.2、A11 | bind_code 连续 5 次错误 → 第 6 次（即使码正确）429 `locked` + `Retry-After≥1`；`auth_failures` 计数/锁定落库 |
| FAIL-CLOSED | §4.6/§5.1 | 模拟 bind-api 回调 5xx/超时：MQTT 认证拒绝、ACL deny+断开（**绝不放行**，与 EMQX fail-closed 语义一致） |
| A14 unbind | §6.3/§6.4、A14 | 真 `/api/auth/login` 拿 JWT → `/api/unbind` 204；EMQX stub 记录 `dev:KIDS-D1`+`usr:u10001` 两次 kick 且对应 MQTT 会话真实断开；家长重连后订阅原设备主题 deny+断开；设备重连（未绑定）仍允许；最后重新绑定恢复数据 |

不覆盖/跳过：**A4** 用 TLS-PLAINTEXT 近似（明文连 TLS 端口失败；真实 1883 明文端口不存在属部署结论，由 03 验收）；
**A15** 用 TLS 用例近似（TLS1.2/1.3、旧协议拒绝、证书校验），但真 EMQX 8883/证书链/Cloudflare 仍属 staging；
A16–A21（重启/备份/端侧/线上）不在本地台范围。

### TLS 用例（T21，近似 A15/A4）

| 用例 | 目标 | 断言要点 |
|---|---|---|
| TLS-1.2 | TLSv1.2 全链路 | `mqtts://` + 测试 CA + `rejectUnauthorized:true`、`min/max=TLSv1.2` 连接成功（`getProtocol()=TLSv1.2`、`authorized=true`）；完成家长 cmd → 设备 → cmd/result → 家长；bind-api 收到 2 次 auth allow + 4 次 ACL allow（peerhost=127.0.0.1） |
| TLS-1.3 | TLSv1.3 全链路 | 同上，协商 `TLSv1.3` |
| TLS-OLD | 服务端拒绝旧协议（minVersion 是唯一闸门） | 客户端显式 `-cipher DEFAULT@SECLEVEL=0` 后：`openssl s_client -tls1_2` 成功（协商 TLSv1.2）；`-tls1_1`/`-tls1` 仍失败且服务端返回 **protocol version alert（alert 70）**——真实 ClientHello，失败只能来自 server minVersion；用例内还断言 `ctx.tls.minVersion/ciphers` 配置 |
| TLS-CLIENT-MIN | 客户端版本限制 | mqtt 客户端/原始 `tls.connect` 设 `maxVersion=TLSv1.1` 时在 **TLS 层即失败**（Node/OpenSSL 3 `ERR_TLS_INVALID_PROTOCOL_VERSION`），不产生 `/mqtt/auth` 回调 |
| TLS-CA | 证书校验有效性 | 错误 CA、不信任测试 CA（系统信任库）均校验失败（`UNABLE_TO_VERIFY_LEAF_SIGNATURE` 等）且不触达 bind-api；对照 `rejectUnauthorized:false` 可完成 TLS 但 `authorized=false`，证明失败源于证书校验而非网络 |
| TLS-SAN | SAN/主机名 | 解析服务器证书确认 SAN 含 `IP:127.0.0.1` 与 `DNS:localhost`；IP 连接成功、`servername=localhost` 命中 DNS SAN 成功；`servername=wrong.example` → `ERR_TLS_CERT_ALTNAME_INVALID` 且不触达 bind-api |
| TLS-PLAINTEXT | 近似 A4 | 明文 TCP 向 TLS 端口写 MQTT CONNECT 字节 → 连接被关闭、无 MQTT CONNACK（首字节非 0x20）、TLS 栈记录非法握手错误 |

### TLS 配置细节

- 证书生成：harness 启动时调用本机 `openssl`（OpenSSL 3.x）在 `os.tmpdir()/kids-e2e-tls-*` 临时目录生成
  自签测试 CA、另一张无关 CA（错误 CA 对照）、服务器证书（RSA2048/SHA256，CN=localhost，
  **SAN=IP:127.0.0.1,DNS:localhost**，extendedKeyUsage=serverAuth，有效期 2 天）；teardown 递归删除，**不入库**。
- broker：`tls.createServer({ key, cert, ca: <测试 CA>, minVersion:'TLSv1.2', maxVersion:'TLSv1.3', ciphers:'DEFAULT@SECLEVEL=0' }, aedes.handle)`
  监听 127.0.0.1 随机端口，与明文 server 共享**同一个** aedes broker 与三个 HTTP 回调钩子（因此 TLS 连接的认证/ACL
  判定与明文完全同链路）；`ca` 仅作为服务器配置传入，未启用 `requestCert`（不做 mTLS）。
- **为什么显式 ciphers（T24，QA P1-1）**：宿主 OpenSSL 3 默认 `SECLEVEL=1` 会**自行拒绝** <TLS1.2 的握手。若服务端
  不显式放开 ciphers，把 `minVersion` 降为 `TLSv1` 后 TLS-OLD 仍会 PASS（拒绝其实来自 OpenSSL 默认安全级别，
  测试没约束到 minVersion）。因此 server 显式 `ciphers='DEFAULT@SECLEVEL=0'`，并在启动时做两道自检：
  1. **配置自检**（`assertTlsServerConfig`）：`minVersion=TLSv1.2`、`maxVersion=TLSv1.3`、
     `ciphers=DEFAULT@SECLEVEL=0` 必须显式设置，否则联调台启动即失败（不静默跳过 TLS 用例）；
  2. **行为自检**（`verifyTlsMinVersionGate`）：用 `openssl s_client -tls1_1 -cipher DEFAULT@SECLEVEL=0` 对自身
     发起真实握手，必须被 protocol version alert 拒绝；`-tls1_2` 对照必须成功。
  `SECLEVEL=0` **仅用于本地测试台使 minVersion 可证伪，不是生产建议**；生产 cipher/安全级别由 03 的 EMQX 配置决定。
- 客户端：`mqtt.connectAsync('mqtts://127.0.0.1:{port}', { ca: <测试 CA>, rejectUnauthorized: true,
  minVersion, maxVersion, servername?, ... })`；协议协商结果用 `client.stream.getProtocol()` / `authorized` 断言。

### 负向验证：TLS 用例确实约束 minVersion（T24 / QA P1-1 回归防护）

在**仓库外副本**（不污染工作区；通过软链复用 bind-api/postgres/node_modules）把 server minVersion 降级，
`npm test` 必须非零退出，否则说明用例没约束到版本闸门。可复现步骤（在仓库根目录执行）：

```bash
REAL=$(pwd)
NEG=/tmp/tls-negative-repo
rm -rf "$NEG" && mkdir -p "$NEG/tests/local-e2e"
cp "$REAL/tests/local-e2e"/{harness,certs,cases,tls-cases,run}.mjs "$REAL/tests/local-e2e/package.json" "$NEG/tests/local-e2e/"
ln -s "$REAL/tests/local-e2e/node_modules" "$NEG/tests/local-e2e/node_modules"
ln -s "$REAL/bind-api" "$NEG/bind-api" && ln -s "$REAL/postgres" "$NEG/postgres"

# 负向 A：只把 minVersion 常量降为 TLSv1 → 配置自检应在 PGlite 初始化前立刻 FAIL
sed -i "s/TLS_SERVER_MIN_VERSION = 'TLSv1.2'/TLS_SERVER_MIN_VERSION = 'TLSv1'/" "$NEG/tests/local-e2e/harness.mjs"
(cd "$NEG/tests/local-e2e" && npm test); echo "exit=$?"    # 期望 exit=1

# 负向 B（最坏情况）：降级 minVersion + 同步改掉自检预期 + 跳过启动期行为自检
# → TLS-OLD 行为断言必须 FAIL（证明不只是靠配置自检）
cp "$REAL/tests/local-e2e/harness.mjs" "$NEG/tests/local-e2e/harness.mjs"
sed -i "s/TLS_SERVER_MIN_VERSION = 'TLSv1.2'/TLS_SERVER_MIN_VERSION = 'TLSv1'/" "$NEG/tests/local-e2e/harness.mjs"
sed -i "s/options.minVersion !== 'TLSv1.2'/options.minVersion !== 'TLSv1'/" "$NEG/tests/local-e2e/harness.mjs"
sed -i 's/^  await verifyTlsMinVersionGate();/  \/\/ await verifyTlsMinVersionGate();/' "$NEG/tests/local-e2e/harness.mjs"
(cd "$NEG/tests/local-e2e" && npm test); echo "exit=$?"    # 期望 exit=1 且 FAIL TLS-OLD
```

本机实测（OpenSSL 3.0.22 / Node 24，均在仓库外副本）：
- 负向 A：`exit=1`，启动即失败（未进入用例）：
  `Error: TLS 配置自检失败：server.minVersion 必须为 TLSv1.2（实际 TLSv1），否则 TLS-OLD 无法约束版本闸门`。
- 负向 B：`exit=1`，`FAIL TLS-OLD ... AssertionError: TLS1.1 客户端握手应失败（服务端 minVersion=TLSv1.2）`，
  `SUMMARY: PASS 22 / FAIL 1 / TOTAL 23` —— 降级 minVersion 被**行为用例**捕获。
- 仓库内正常配置：`SUMMARY: PASS 23 / FAIL 0 / TOTAL 23`，`exit=0`。

## 与真实 EMQX 5.8 + postgres 部署的差异（显式标注，勿把本地 PASS 当作线上验收）

1. **broker 不是 EMQX**：aedes 1.0.2 是 Node 实现的 MQTT 3.1.1 broker，非生产级；只用于驱动三个 HTTP 回调。
   无 EMQX 的认证缓存/授权缓存（TTL≈1m）、无 flapping 检测、无限流、无集群。
2. **TLS 是本地近似**：T21 起 aedes 另开一个 `tls.createServer`（随机端口）提供 TLS1.2/1.3，服务器证书是
   **openssl 运行时生成的自签 CA**（非 Let's Encrypt、非 `*.{DOMAIN}`、不含中间链），端口不是 8883；
   无 Cloudflare/nginx 终止、无客户端证书（mTLS）、无 OCSP/CRL、无 EMQX 的 TLS 监听/cipher 策略/SNI 多证书、
   无会话恢复/0-RTT/ALPN。本地 server 显式 `ciphers='DEFAULT@SECLEVEL=0'` 只为让 minVersion 闸门可被负向验证，
   **生产不应照搬**（EMQX 的 TLS 版本/cipher/安全级别以 03 配置为准）。A15 的正式判据仍需 staging 真实 EMQX + 域名证书验证。
   本地没有 1883 明文监听端口；A4 仅以「明文连 TLS 端口失败」近似。
3. **回调来源 IP 不同**：真实部署里 `/mqtt/*` 的网络来源是 EMQX 容器（如 `172.29.0.0/24`）；本地台由联调进程直接
   fetch，来源是 `127.0.0.1`，因此 config 使用 `MQTT_CALLBACK_ALLOW_CIDR=127.0.0.1/32`。
   这只能证明 CIDR 校验函数本身可放行/拒绝，**不能验证** compose 网络隔离（由 03 验收）。
4. **peerhost**：aedes 客户端 TCP 对端是 `127.0.0.1`（真实部署是终端/EMQX 网段地址）。MQTT 撞库锁定的
   `username|peerhost` subject 结构被真实驱动，但多来源 IP 的锁定隔离未覆盖。
5. **EMQX REST 踢会话是替身**：stub 只记录 `kickUsername(username)` 并关闭同 username 的本地会话；
   真实 `GET /api/v5/clients → DELETE clients/{cid} → DELETE .../authorization/cache（404 降级全局）`
   调用序列、Basic 认证、2s 超时与失败降级均未验证（需真 EMQX 联调，见 docs/04 §11）。
6. **deny_action=disconnect 的模拟**：aedes 在 `authorizePublish/authorizeSubscribe` 回调 Error 时会关闭连接，
   与 03 配置 `deny_action=disconnect` 的**表现**一致；但真实的断连帧/错误码、EMQX 侧日志与 `no_match=deny` 细节不可复现。
7. **retained 时序**：aedes 在 PUBACK 之后才异步存储 retained 消息，用例等待 200ms 再订阅；真实 EMQX 的存储/投递时序
   未被契约约束，不可据此推断线上时延。
8. **$SYS 内部发布**：aedes 自身的心跳/出生消息走 broker 内部发布，不经客户端 ACL 回调（联调台对 `client=null` 直接放行）；
   客户端发布/订阅 `$SYS` 主题仍会走 bind-api 并被 deny。
9. **无 MQTT 5 / QoS2**：契约固定 MQTT 3.1.1 + QoS1 主链路；QoS2 流程、MQTT5 属性、shared subscription 服务端实现未验证
   （`$share/...` 在 aedes 中按普通主题进入 ACL 回调并被 bind-api deny，与线上「共享订阅本来就被禁止」结论一致）。
10. **PGlite 非真实 postgres 进程**：真 SQL 语义（schema/约束/UPSERT/事务）已验证（docs/04 §6.3），但连接池、
    语句超时、并发竞争、重启持久化未覆盖。

## 未验证项（需真实环境/其他任务）

- 真实 EMQX 5.8：三个占位符（`${clientid}/${username}/${password}/${peerhost}/${retain}/${qos}`）注入、
  CONNACK 返回码、LWT 行为、`deny_action=disconnect` 实际断连、`no_match=deny`、授权缓存清理链路。
- 真实 postgres：连接池耗尽、`DB_STATEMENT_TIMEOUT_MS` 超时 → `/mqtt/*` 503、并发绑定（A12 竞争路径）。
- nginx → bind-api 的 `/api/*` 链路、`trustProxy`/真实终端 IP、Cloudflare（A21）。
- **真实 EMQX 8883 TLS**：`fullchain.pem/privkey.pem` 证书链（含中间证书）与私钥、`mqtt.{DOMAIN}` 主机名/SAN、
  TLS1.2/1.3 仅开启、cipher 套件/安全级别配置、证书续期与过期告警、客户端证书（mTLS）、SNI 多证书、会话恢复；
  Cloudflare 灰云/橙云与真实终端 IP（A21/A15 官方判据仍在 staging）。
- EMQX 静态 ACL/监听端口（A4 正式判据）、compose 网络隔离、重启数据保留（A16/A17 部分）。
- 端侧（OpenWrt 插件 / Android APP）与真机收发（A19/A20，由 06 负责）。

## 故障排查

- `PRELOAD`/启动慢：PGlite 首次 WASM 初始化约 10–40s（取决于机器负载），属正常；用例总耗时集中在启动阶段。
- 若出现 `connection to ... refused`：bind-api/aedes 都绑 127.0.0.1 随机端口，通常不会冲突；
  检查是否有残留进程占用（`npm test` 强制退出兜底为 5s）。
- 修改 bind-api 的 `src/app.js`/`src/config.js`/`src/security/hash.js` 路径或导出签名时需同步更新 `harness.mjs` 的 import。
- TLS 证书：每次运行在 `os.tmpdir()/kids-e2e-tls-*` 临时生成（CA/服务器证书/私钥），`teardown()` 递归删除；
  仓库内不落任何证书/私钥。若报 `TLS 用例需要本机 openssl`，安装 openssl 3.x 后重试。
- TLS 用例依赖 Node/OpenSSL 版本行为（TLS1.0/1.1 客户端默认被拒、`ERR_TLS_INVALID_PROTOCOL_VERSION`）；
  Node 大版本升级后若错误码/文案变化，按 `tls-cases.mjs` 中的错误码集合/正则调整（不影响 bind-api）。
