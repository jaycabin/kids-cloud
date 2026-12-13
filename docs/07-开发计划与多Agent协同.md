# 07 · 开发计划与多 Agent 协同方案

> 本文回答两个问题：**这套系统怎么分阶段做出来**、**多个 Agent 怎么并行而不打架**。
> 配套：`docs/02-contracts.md`（契约=并行前提）、`docs/01-架构与数据流.md`（设计理由）。

## 1. 完成定义（DoD）

任何任务只有同时满足以下 5 条才算完成，缺一不可：

1. **契约一致**：路径/字段/状态码/主题/环境变量与 `docs/02-contracts.md` 逐项一致（QA 抽检）。
2. **可运行/可复制**：命令写进文档，别人照抄能跑；不能跑的写清依赖与限制。
3. **有证据**：验证命令 + 输出摘要（测试通过、语法检查、官方文档来源），不接受"应该可以"。
4. **安全默认**：无明文密钥、fail-closed、最小权限、日志脱敏。
5. **可运维**：备份/恢复/升级/回滚/排障路径至少有一条写清。

## 2. 里程碑（M0–M6）

| 里程碑 | 内容 | 退出标准（Gate） | 估算 |
|---|---|---|---|
| **M0 契约冻结** | 本方案 + 契约 + 脚手架评审 | 用户确认 D1–D11；QA 无 P0 冲突 | 0.5 天（本轮） |
| **M1 云端底座** | compose/网络/postgres/schema/备份；bind-api 骨架 | compose 起 postgres+bind-api；`/healthz` 200；备份恢复演练通过 | 2 天 |
| **M2 MQTT 认证/ACL** | EMQX TLS/HTTP 认证/ACL；bind-api `/mqtt/*`；锁定 | A1–A10、A15 通过（含错误密码/越权/通配符） | 2 天 |
| **M3 公网入口与账号** | nginx/CF 真 IP/证书/DNS-01；登录/绑定/解绑 API | A11–A14、A21 通过；证书续期演练成功 | 2 天 |
| **M4 端侧-路由器** | OpenWrt 插件（procd/UCI/agent/MQTT 客户端） | 真机上线、断网重连、LWT、指令执行 result 闭环 | 4 天 |
| **M5 端侧-APP** | Android 原生（登录/绑定/设备列表/控制/状态） | 真机新装全链路 A20 通过；弱网/重连可用 | 5 天 |
| **M6 端到端与加固** | E2E 脚本全绿、安全审计、监控/告警、运行手册 | A16–A19 通过；安全 checklist 无 P0；Runbook 可用 | 2 天 |

关键路径：M1 → M2 → M3 →（M4、M5 可并行）→ M6。端侧从零是最大不确定性，M4/M5 可提前启动（契约已冻结连接参数与主题即可）。

> **本地口径状态（2026-12-12）**：M0–M6 均已完成本地可验证部分，逐里程碑证据与待线上项见 [`docs/10-交付与验收总结.md`](10-交付与验收总结.md)。

## 3. 工作分解与并行轨道

### 3.1 本轮（方案与骨架阶段）— 已分配

| 任务 | Agent | 写作用域（互斥） | 交付 |
|---|---|---|---|
| task-1（Lead） | lead | `docs/01* 02* 07*`、`README.md`、`.gitignore`、`docs/08*` | 架构/契约/计划/总览 |
| task-2 | infra-ops | `docker-compose.yml`、`.env.example`、`emqx/`、`nginx/`、`postgres/`、`scripts/backup*`、`scripts/restore*`、`docs/03*` | 编排与配置 |
| task-3 | bind-api-dev | `bind-api/`、`docs/04*` | 服务骨架与测试 |
| task-4 | security-hardening | `docs/05*`、`scripts/security-audit.sh` | 威胁模型/加固/审计脚本 |
| task-5 | client-integration | `docs/06*`、`scripts/export-ca-chain.sh`、`e2e-mqtt-test.sh`、`provision-device.sh` | 端侧设计与联调脚本 |
| task-6 | qa-reviewer | `docs/99*`（只评审不修改） | 一致性/安全/可运行性评审报告 |

### 3.2 下一轮（实现阶段）— 角色模板

| 角色 | 负责 | 主要写作用域 |
|---|---|---|
| integrator（Lead） | 契约变更、合并、集成验证、发布清单 | 全仓库审阅、`docs/` |
| infra-ops | 部署、证书、备份、监控、升级 | `docker-compose.yml`、`emqx/`、`nginx/`、`postgres/`、`scripts/ops-*` |
| backend-dev | 登录/绑定/认证/ACL/内部 API/审计 | `bind-api/` |
| router-dev | OpenWrt 插件（package、procd、UCI、agent 循环、nftables 调用白名单） | `router-agent/` |
| android-dev | Android 原生 APP（UI 无关的 MQTT/绑定/凭据层先行） | `android-app/` |
| qa-dev | E2E、负向测试、攻击矩阵执行、回归 | `tests/`、`scripts/e2e-*` |

## 4. 多 Agent 协同规则（本方案的核心）

### 4.1 五条铁律

1. **契约先行**：任何跨角色接口先改 `docs/02-contracts.md` 并由 Lead 批准；代码/配置/文档以契约为准，**不许静默偏离**。契约变更必须同步：受影响 owner + QA + 变更记录。
2. **写作用域互斥**：任务创建时登记 `write_scopes`；只写自己作用域内的文件。跨域改动通过"提出 → owner 改"完成，禁止直接编辑别人文件。共享文件（compose、契约）只有一个 owner。
3. **任务板即事实**：`team_task_list → get → claim(带 revision) → 做 → complete`；状态与产物必须同步到任务板，口头汇报不算完成。
4. **证据主义**：完成汇报必须含"命令 + 输出摘要 + 未验证项"；不能验证的明确写"未验证/依赖线上环境"，禁止把推测写成结论。
5. **单一集成点**：跨 Agent 的合并、冲突修复、最终集成验证由 Lead 做；QA 只评审不修改（报告精确到文件:行 + 建议补丁），修复回给对应 owner。

### 4.2 两种协同模式（按任务形状选）

**模式 A：Team + 共享任务板（本方案采用）**
- 适用：7 个以内角色、任务边界清晰、需要多轮评审与返工。
- 做法：Lead 拆任务 → spawn 4–5 个 teammate（`fresh`）→ 各自认领 → Lead 集成 → QA 评审 → owner 修复 → Lead 终验。
- 优点：上下文隔离、可追责、可中途纠偏（`send_message` 在步边界生效）。

**模式 B：workflow 脚本扇出**
- 适用：同一类工作的大批量并行，如"18 条攻击用例逐条生成/执行/核对"、"每个容器的加固项逐项核验"、"契约 vs 实现逐字段对比"。
- 做法：`workflow` 中 `pipeline(items, stage1, stage2)`，每个 item 一个 agent；结构化 schema 回收结果；Lead 汇总 P0。
- 不适合：需要频繁跨角色决策的架构设计（用模式 A）。

### 4.3 质量门（每条里程碑都过）

| 门 | 检查 | 责任人 |
|---|---|---|
| G0 契约门 | 接口/字段/错误码无歧义、与端侧对齐、决策记录完整 | Lead + QA |
| G1 静态门 | YAML/SQL/JS/bash 语法、`node --test`、脚本 `bash -n`、无明文密钥 | 各 owner |
| G2 功能门 | 验收矩阵对应用例全绿（正向+负向+越权） | QA + owner |
| G3 运维门 | 备份恢复演练、证书续期演练、升级回滚、告警可用 | infra + Lead |

### 4.4 冲突处理

- 文件版本冲突（`FS_STALE_VERSION`）：重读 → 手工 rebase → 重试，禁止覆盖他人内容。
- 契约冲突：冻结变更，Lead 裁决并更新契约版本；实现侧按新契约返工。
- 证据冲突：以可复现命令为准；无法复现的降级为"待验证"。
- Agent 失败/超时：Lead 接盘该任务（scope 不变），并在任务板记录原因。

## 5. 本轮协同执行记录

| 步骤 | 状态 | 产物 |
|---|---|---|
| 侦察 | ✅ | 工作区空、无 docker；Node 24 + npm 网络可用 |
| 契约 v1.0-draft → v1.5 | ✅ | `docs/02-contracts.md`（owner 唯一索引修正、三网络、CIDR、踢会话+清缓存、双维度锁、CF/2C2G/端侧从零；v1.1–v1.5 采纳安全/QA 评审修正，头信息已冻结） |
| 任务板 | ✅ | task-1..task-6 创建、认领、依赖（QA blocked_by 前序） |
| 并行产出 | ✅ | 4 个 teammate 全部完成（见 §5.1） |
| 用户决策 | ✅ | D1 方案+骨架；D2 一家长多设备；D3 dev:/usr:；D4 出厂固定 bind_code；D5 端侧从零；D7 2C2G；D8 Cloudflare |
| 评审（QA） | ✅ | `docs/99`：静态 Go，**0 P0**、3 P1（已修复：docs/05 flapping 描述、audit 保留脚本、docs/08 cron 声明） |
| 终验 | ✅ | Lead 逐文件检查 + 关键 P2 修复（锁阈值透传/文档变量名/升级命令/README 目录） |

### 5.1 本轮交付物与验证证据

| 交付 | 文件 | 验证证据 |
|---|---|---|
| 架构/契约/计划/总览 | `docs/01`、`docs/02`（v1.4）、`docs/07`、`README.md` | 无断链；契约变更记录完整 |
| 编排与配置 | `docker-compose.yml`、`.env.example`、`emqx/emqx.conf`、`nginx/conf.d/kids.conf`、`postgres/init/*`、`scripts/issue-cert.sh`、`scripts/{backup,restore}-postgres.sh`、`docs/03` | YAML 解析 + compose-spec schema、HOCON 解析、nginx 结构解析、DDL 与契约逐字 diff（2427 bytes 一致）、`bash -n` |
| bind-api | `bind-api/`（28 文件）、`docs/04` | `node --test test/` → 85/85 pass；`node --check` 全通过；policy 纯函数覆盖认证/ACL 矩阵 |
| 安全 | `docs/05`、`scripts/security-audit.sh` | 35 组官方来源；`--repo-only` 27 PASS/2 WARN/0 FAIL |
| 端侧与联调 | `docs/06`、`scripts/{export-ca-chain,e2e-mqtt-test,provision-device}.sh` | `bash -n` 全通过；CA 脚本用 openssl s_server 实测 4 种链场景；e2e 用 fake-docker 冒烟 13 用例框架 |
| 运维 | `docs/08` | 与 `docs/03`/脚本参数对齐（备份命名、restore 确认、证书自动重载、恢复演练） |

**关键结论**：本机无 docker，`docker compose up`、`nginx -t`、真实 EMQX/postgres 均未实跑——这是环境限制，不是实现失败；**首次上线必须按 `docs/03` 在 staging 跑 A1–A21**（docs/05/06 提供了逐条命令）。

### 5.2 轮次边界（建议下一轮从这里开始）

1. **先修 QA 报告的 P0/P1**（docs/99），再进入实现阶段。
2. 实现顺序：M1（staging 起 compose + 认证/ACL A1–A10）→ M3（证书/CF/API）→ M4/M5（端侧并行）→ M6。
3. 每完成一个里程碑，更新 `docs/02` 契约（若有变更）+ `docs/03` 部署步骤 + 跑一次 e2e 回归。

### 5.3 实现阶段第 1 轮（2026-12-12，已完成）

| 任务 | 状态 | 产物与验证证据 |
|---|---|---|
| T7 静态契约（Lead） | ✅ | `tests/static/check.mjs`：**84 PASS / 2 WARN / 0 FAIL**（compose/EMQX/nginx/DDL/变量/链接/密钥基线） |
| T8 后端（backend-dev） | ✅ | bind-api DI 重构（`buildApp({config,db,emqxClient})`）+ PGlite 集成测试：**143/143** 用例（真 schema、§4/§5 认证/ACL 矩阵、P1/P4/P5/P6、锁定、解绑踢会话、fail-closed） |
| T9 路由器（router-dev） | ✅ | `router-agent/` 31 文件（Makefile/procd/UCI/agent/validate/state/actions.d 7 个/watchdog），**49/49** bash 用例（注入、ts/ttl/去重、退避、状态机、nft 白名单、result 映射） |
| T10 Android（android-dev） | ✅ | `android-app/` 41 文件（Gradle/Kotlin/Paho MqttAsyncClient/前台服务/Keystore/network_security_config），**239 项**静态契约断言 + **41 个** JVM 纯逻辑单测已本地跑绿（T16 便携 JDK）；APK 构建/真机仍待验 |
| T11 本地 E2E（backend-dev 接力） | ✅ | `tests/local-e2e/`：aedes + 真 mqtt 客户端 + PGlite，**16/16**（A1–A14、cmd→result、retained status、fail-closed） |
| T12 实现评审（qa-reviewer） | ✅ | `docs/100`：本地可验证项 Go；发现 1 P0（clientid 接管）+3 P1+10 P2 |
| T13 路由器热修（router-dev） | ✅ | P0 独立发布 clientid（含 aedes 真 broker 冒烟 5/5）、nft 原子事务回滚、quiz.disable 放行语义、respawn/LWT；router **54/54** |

**一条命令全量回归**：`npm run verify` → static 100 / backend 143 / router 96 / router-e2e 36 / router-pack 102 / android 287 / android-jvm 41 / e2e 23，全部 PASS（exit 0）。APK 构建单独 `npm run verify:android-apk`（debug）与 `npm run verify:android-apk-staging`（R8），缓存 1.8G。

**本轮明确未验证（需 staging / 真机）**：真实 EMQX 5.8 TLS/占位符注入/REST kick+清缓存、nginx+Cloudflare 真 IP/TLS、真实 postgres 并发/连接池/语句超时、OpenWrt `.ipk` SDK 构建与真机 nft/LWT、Android APK 构建与真机 A20。已在 `docs/04/06/100` 与各 README 的"未验证项"列明，不得对外声称"已验收"。

### 5.4 实现阶段第 2 轮（2026-12-12，已完成）

| 任务 | 状态 | 产物与证据 |
|---|---|---|
| T14 路由器真 broker 联调 + 打包（router-dev） | ✅ | `tests/router-e2e/`：aedes + mqtt 参数 shim，**真实运行 agent.sh**，36 断言（指令闭环、P0 clientid 回归、kill -9→LWT、重启恢复、SIGTERM 优雅 offline）；`router-agent/tools/`：无 SDK 生成**可复现 .ipk**（sha256 两次一致）+ **51 项**结构/权限/无密钥校验 |
| T15 staging 上线支撑（infra-ops） | ✅ | `scripts/staging-preflight.sh`（40+ 检查项，FAIL 非零退出、--json）、`scripts/staging-deploy.sh`（预检→证书→compose→healthy→seed→冒烟→A1–A21/回滚；作者本机 mock 编排测试 exit 0，mock 不在仓库、非可复现证据）、`docs/09-上线检查单.md`（357 行） |
| T16 Android JVM 单测（android-dev） | ✅ | 便携 JDK17+Kotlin 跑纯逻辑单测 **41/41 PASS**；**发现并修复真 bug**：ResultMatcher 回执早到竞态导致误报 8s 超时；contract-check 提升到 239 项 |
| T17 第 2 轮 QA（qa-reviewer） | ✅ | `docs/101`：本地 Go、P0=0、1 P1（部署调试开关泄密）+9 P2；4 项负向测试全部有效 |
| T18 修复第 2 轮 P1（infra-ops） | ✅ | 部署日志去 `set -x`+600+流式脱敏、check-only 门禁不可绕过、seed 凭据改 600 curl 配置文件（argv 不可见）、preflight 零 /tmp 落盘、docs/09 同步；静态新增"禁 set -x"断言（static 88 PASS） |

**本轮新增未验证（需真机/线上）**：真机 `opkg install` 与 procd/nft/LWT、真 TLS/EMQX ACL、Android APK 构建与真机 A20、staging 真实网络探测与 ACME。

### 5.5 实现阶段第 3 轮（2026-12-12，已完成）

| 任务 | 状态 | 产物与证据 |
|---|---|---|
| T19 M4b 本地答题页（router-dev） | ✅ | `router-agent` v1.2.0：uhttpd CGI + 中文移动端答题页 + 8 题默认题库 + HMAC 会话令牌（绑定本轮题号/TTL/一次性 nonce 防重放）+ 每 IP 滑动窗口限速 + 答案绝不下发 + 可选 captive redirect；**69/69** 单测（+15 portal）、IPK **79/79**（quiz.key 不入包/题库 0600）、真 broker 36/36 不回归 |
| T20 Android debug APK（android-dev） | ✅ | 便携 JDK17+Gradle8.7+SDK34 真实 `assembleDebug` → `android-app/dist/app-debug.apk`（7,617,889 B，sha256 `91958c77…f6f0`），aapt2 badging 校验 package/minSdk24/targetSdk34/权限最小集；修 4 个真实 Kotlin 编译错误；contract-check 268 项 |
| T21 本地 MQTT TLS（backend-dev） | ✅ | `tests/local-e2e` 23/23（+7 TLS）：TLS1.2/1.3 全链路、服务端 minVersion 拒绝 1.0/1.1（openssl s_client 实测 alert 70）、错误 CA/主机名/明文连 TLS 端口均按预期失败（近似 A15/A4） |
| T22 第 3 轮 QA（qa-reviewer） | ✅ | `docs/102`：本地 Go、P0=0、2 P1（TLS minVersion 未被约束、答题限速可绕/猜中率高）+9 P2；负向测试 2/3 有效、1 项暴露夹具缺陷 |
| T23 答题页加固（router-dev） | ✅ | router v1.2.1：IPv6 /64 聚合 + 全局失败桶 + GET 限速 + 10 次/10min 锁 30min；`quiz_questions_required` 默认 5（猜中率 1/1024）；captive 守卫；nonce `mkdir` 原子化 + urandom 抽题；**78/78** 单测、IPK **83/83** |
| T24 TLS 用例修正（backend-dev） | ✅ | TLS server 显式 `ciphers:'DEFAULT@SECLEVEL=0'` + 配置/行为双自检，minVersion 成唯一闸门；仓库外降级自证：绕过自检仍 FAIL TLS-OLD（22/23）；e2e 23/23 |

**本轮新增未验证（需真机/线上）**：真机 uhttpd CGI/浏览器兼容、真 nft `fib/redirect`、opkg 安装、真 EMQX TLS/CF、APK 真机 A20 与 release 签名。

### 5.6 实现阶段第 4 轮（2026-12-12，已完成）

| 任务 | 状态 | 产物与证据 |
|---|---|---|
| T25 第 3 轮 P1 复核（qa-reviewer） | ✅ | `docs/103`：独立复跑 verify + 仓库外负向复现（T24 降级 FAIL、T23 三类篡改均 FAIL）；本地 P1=0，仅 P2 测试盲区 |
| T26 Android R8 构建（android-dev） | ✅ | staging 变体 `assembleStaging`：R8+shrinkResources 成功，APK **2,190,274 B（-71.2%）**、debug 7.3MiB 不变；Paho/Tink/EncryptedSharedPreferences 未破坏、CA/网络配置保留；contract-check **287** 项 |
| T27 IPK 生命周期 + 题库导入（router-dev） | ✅ | `tools/simulate-install.mjs` **62/62**（安装/幂等/升级保留/prerm/postrm/IPKG_INSTROOT 守卫；修复 postrm 残留文件）、`tools/quiz-bank-import.mjs`（CSV→题库严格校验，11 fixtures）；IPK **89/89** |
| T28 答题页安全专项（security-hardening） | ✅ | `docs/104`：P0=0、P1×3（默认题库公开、断网可被答题撤销、限速并发竞态）+ P2-1（答案经 jsonfilter argv 泄露，`/proc` 0444）+ P2/P3；审计证据 file:line 可复核 |
| T29 安全加固（router-dev） | ✅ | router v1.2.3：题库强制替换 503 门禁、`net.block` 清 quiz_enabled（断网权威）、`quiz.unlock --from-portal` 原子状态校验、限速 mkdir 锁串行化、jsonfilter `-i` 去 argv；**86/86** 单测、IPK **89/89**、安装模拟 **62/62** |

**本轮新增未验证（需真机/线上）**：真机 uhttpd 32 并发限速、`jsonfilter -i` 设备版本行为、动作锁真实竞争、hidepid=2 可落地性、opkg 真机 conffiles/sysupgrade、APK 真机 A20 与 release 签名、lintVital。

### 5.7 交付收口（目标完成，2026-12-12）

- **里程碑**：M0–M6 本地可验证部分全部完成，逐项对照见 [`docs/10-交付与验收总结.md`](10-交付与验收总结.md)。
- **最终证据（全部实跑，exit 0）**：`npm run verify` → static **100** / backend **143** / router **96** / router-e2e **36** / router-pack **102** / android **335** / android-jvm **41** / e2e **23**；`verify:router-lifecycle` **62/62**；`verify:staging-mock` **5 用例/65 断言**；`verify:load` **7/7**；debug APK **PASS**（7.3MiB）；staging R8 APK **PASS**（2.1MiB，−71%）。
- **QA/安全**：6 份评审（`docs/99`–`docs/105`），累计 P0×1、P1×6 全部修复并复验；负向测试证明门禁非"永远绿"。
- **未验证项**：真实 staging（docker/EMQX/nginx/CF/ACME）、OpenWrt/Android 真机、release 正式签名 —— 已在 docs/10 §4、docs/09、各 README 显式标注。

### 5.8 上线前第 5 轮（2026-12-13，已完成）

| 任务 | 状态 | 产物与证据 |
|---|---|---|
| T30 第 4 轮产物复核（qa-reviewer） | ✅ | `docs/105`：干净副本复跑 verify/生命周期/APK/R8；**5 项负向测试全部有效**（题库门禁/net.block/jsonfilter argv/postinst 幂等/R8 类保留）；本地 Go、P0=0、P1=0 |
| T31 staging mock 可复现（infra-ops） | ✅ | `tests/staging-mock/`：mock docker/curl/openssl 全链路 + 4 负向；**5 用例/65 断言**，~10s，干净拷贝可重跑、零残留 |
| T32 bind-api 并发演练（backend-dev） | ✅ | `tests/load/`：**7/7**（50 并发 auth/acl、锁定竞态计数精确、解绑/改密竞态、DB 故障 fail-closed），p95/QPS 参考值；无 fail-open、无功能缺陷 |
| T33 QA P2 修复（router-dev） | ✅ | router v1.2.4：tool-tests 独立入口（不再空转）、锁 mtime+pid 双条件、题库原子写；**90/90** 单测、IPK **89/89**、安装模拟 62/62 |
| T39 朋友分支整合（router-dev） | ✅ | router v1.2.5：年级同步/本地 APP API/题库银行/镜像构建；保留 T23/T29/T33 加固；**96/96** 单测、IPK **102/102**、安装模拟 **71/71** |

**本轮未验证（需真机/线上）**：真实 docker/EMQX/CF/ACME、真实 postgres 连接池与 2C2G 容量、OpenWrt/Android 真机、release 正式签名、lintVital。

## 6. 风险登记册

| ID | 风险 | 概率/影响 | 缓解 |
|---|---|---|---|
| R1 | 端侧从零（OpenWrt 插件 + Android）导致周期拉长 | 高/高 | 契约先冻结；M4/M5 并行；先做最小闭环（连接/订阅/一条指令） |
| R2 | Cloudflare 橙云挡 8883 | 中/高 | 独立 `mqtt` DNS-only 子域 + 文档固定检查（A21） |
| R3 | 2C2G 内存不足/OOM | 中/中 | 小规格资源限制 + 2G swap + 监控告警；必要时升配 |
| R4 | EMQX 5.8 配置语义/占位符与文档不符 | 中/高 | infra 用官方文档逐项核对；上线前 Dashboard 手工验证认证/ACL |
| R5 | 解绑后旧订阅仍收消息 | 中/高 | EMQX REST 踢会话（必须配置 API key）+ A14 验收 |
| R6 | 证书续期失败导致全网失联 | 低/高 | DNS-01 自动化 + 30/7/1 天告警 + 手动续期演练 |
| R7 | 单机故障/数据丢失 | 中/高 | 每日备份 + 异地副本 + 恢复演练；镜像版本固定可回滚 |
| R8 | OpenWrt 固件升级丢配置/丢凭据 | 中/中 | UCI 配置 + sysupgrade 保留清单 + 重配脚本；写进插件文档 |
| R9 | Android 证书信任/机型兼容 | 中/中 | network_security_config 内置 CA 为主、BKS 兼容；真机矩阵测试 |
| R10 | 儿童个人信息合规 | 低/高 | 最小化采集、家长授权、保留期限、境内存储；工程建议非法律意见 |

## 7. 时间与资源估算

- 本轮（方案+骨架+评审）：半天到 1 天（Agent 并行）。
- 实现阶段（M1–M6）：约 17 人日；按 2–3 条并行轨道，日历 6–8 个工作日（不含真机采购/域名备案等待）。
- 若端侧两人并行（router-dev、android-dev），关键路径 M1→M2→M3→M5→M6 ≈ 11 人日。

## 8. 待确认问题（第二轮，附默认值）

| ID | 问题 | 结论/默认 |
|---|---|---|
| Q7 | OpenWrt 版本与路由器型号/架构 | **多型号**：插件按 OpenWrt 23.05 通用包（procd/UCI + `mosquitto-client-ssl`）设计，M4 做型号矩阵验证（ramips/mtk/ath79） |
| Q8 | 路由器"答题上网"插件的动作清单与执行方式 | 参考 B 站视频 `BV1ALsK69EfL`（"路由器答题上网插件发布"）。**核心=答题后才能上网**；云端只透传，题目/判定/放行在路由器本地。实现前需拆出动作清单与状态机（见 docs/06 §2.1） |
| Q9 | APP 最低 Android 版本与分发 | **minSdk 24 + 内测分发**（用户已确认） |
| Q10 | 家长账号如何创建 | **内部开通（I4）**（用户已确认），后续再加自助注册 |
| Q11 | 是否需要短信/推送 | 不需要（MVP 靠 MQTT 状态） |
| Q12 | 设备数量与多家庭隔离 | ≤200 台，单租户 |
| Q13 | 下一步 | **先由用户 review 文档/骨架，再开始 M1**（用户已确认）；端侧 M4 可并行

## 9. 交付物索引

| 文档/文件 | 内容 | owner |
|---|---|---|
| `docs/01-架构与数据流.md` | 架构/链路/决策/容量/故障 | Lead |
| `docs/02-contracts.md` | 唯一接口契约 | Lead |
| `docs/03-编排与配置.md` + compose/EMQX/nginx/postgres | 编排部署 | infra-ops |
| `docs/04-bind-api设计.md` + `bind-api/` | 服务实现 | bind-api-dev |
| `docs/05-安全威胁模型与加固.md` + 审计脚本 | 安全 | security-hardening |
| `docs/06-端侧对接与联调.md` + 脚本 | OpenWrt/APP | client-integration |
| `docs/07-开发计划与多Agent协同.md` | 本文件 | Lead |
| `docs/08-运维手册.md` | 备份/续期/升级/排障 Runbook | Lead（集成后） |
| `docs/99-评审报告.md` | QA 评审 | qa-reviewer |
| `README.md` | 总览与快速开始 | Lead |
