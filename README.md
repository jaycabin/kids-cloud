# kids-cloud · 儿童上网管控云侧

[![ci](https://github.com/jaycabin/kids-cloud/actions/workflows/ci.yml/badge.svg)](https://github.com/jaycabin/kids-cloud/actions/workflows/ci.yml)

一台 2C2G 云服务器 + Docker Compose 即可跑起来的云侧底座：**家长 APP ⟷ EMQX(mqtt 子域, 8883/TLS) ⟷ OpenWrt 路由器插件**，配 **bind-api**（账号/绑定/MQTT 认证与 ACL）和 **postgres**。

- 设计原则：公网只暴露 `80/443/8883`；postgres 与 bind-api 不对外；EMQX 认证/ACL 全部回调 bind-api，绑定关系是唯一事实源。
- 当前阶段：**本地可验证部分完成**（M0–M6，逐项证据见 [交付与验收总结](docs/10-交付与验收总结.md)）。云端接口已冻结并实现；容器/真实 EMQX/nginx/CF/OpenWrt/Android 真机项显式标注"待 staging/真机验证"，不得对外称"已验收"（见 docs/10 §4、docs/09）。

## 架构（30 秒版）

```
APP ── HTTPS(api.*) ──► Cloudflare ──► nginx ──► bind-api ──► postgres
 │                                                   ▲
 └── MQTT TLS(mqtt.*:8883 灰云直连) ──► EMQX ──HTTP 认证/ACL──┘
                                        ▲
路由器 OpenWrt 插件 ── MQTT TLS ─────────┘
```

细节与数据流见 [`docs/01-架构与数据流.md`](docs/01-架构与数据流.md)；接口契约见 [`docs/02-contracts.md`](docs/02-contracts.md)。

## 目录

```
.
├── docker-compose.yml        # 单机编排（edge/mqtt_cb/data 三网络）
├── .env.example              # 密钥模板（复制为 .env 并 chmod 600）
├── docs/                     # 方案、契约、设计、安全、联调、计划、运维
├── emqx/emqx.conf            # TLS/HTTP 认证/ACL/no_match=deny
├── nginx/conf.d/kids.conf    # TLS 终端/限流/反代/CF 真实 IP
├── postgres/init/            # DDL + 最小权限角色（仅空卷执行）
├── bind-api/                 # Node22 + Fastify 服务（认证/绑定/ACL 回调）
├── router-agent/             # OpenWrt「答题上网」插件（procd/UCI/agent/actions + 49 测试）
├── android-app/              # Android 原生 APP（Kotlin/Paho/Keystore + 213 静态断言）
├── tests/                    # 静态契约 / 后端集成 / 本地 MQTT E2E（无 docker 可跑）
├── certs/                    # fullchain.pem / privkey.pem（不入库）
├── backups/                  # pg_dump 输出（保留 14 天）
└── scripts/                  # provision / e2e / 备份 / 证书 / 安全审计 / 数据保留
```

## 快速开始（概要，完整步骤见 docs/03）

前置：2C2G 云服务器、域名（Cloudflare 托管）、安全组放行 80/443/8883、Docker + Compose v2。

```bash
# 1) 准备配置与证书（Cloudflare DNS-01 通配符，一次覆盖 api.* / mqtt.* / admin.*）
cp .env.example .env && chmod 600 .env    # 填 API_HOST/MQTT_HOST/密钥/CF token
sudo scripts/issue-cert.sh --dry-run      # 先验证 CF token/域名/SAN（staging，不消耗配额）
sudo scripts/issue-cert.sh                # 正式签发并部署到 ./certs，hook 自动 reload nginx

# 2) 启动（先只起后端；nginx 在证书就绪后起）
docker compose up -d postgres bind-api emqx admin
docker compose ps && curl -fsS http://127.0.0.1:3000/healthz   # 内部端口仅 loopback

# 3) 创建设备与家长账号（一次性凭据只显示一次；/internal/* 不经过 nginx，只能走 loopback + op token）
scripts/provision-device.sh --device-id KIDS-TEST01 --model R1
set -a; . ./.env; set +a
curl -X POST http://127.0.0.1:3000/internal/parents \
  -H "x-internal-token: $INTERNAL_TOKEN" -H 'content-type: application/json' \
  -d '{"user_id":"13800000000","password":"<符合策略的密码>"}'

# 3b) 商家后台（迁移 + 超管；幂等；需 .env 已配 ADMIN_HOST/ADMIN_JWT_SECRET 等，见 docs/09 §3.5）
scripts/admin-migrate.sh                 # admin 表不在 postgres/init 中：002(仅缺失)+001+GRANT
export ADMIN_SEED_PASSWORD="$(openssl rand -hex 16)"   # 只读变量，不写文件/日志
scripts/admin-init.sh                    # 只建超管（不写 demo）；密码从 ADMIN_SEED_PASSWORD 读
unset ADMIN_SEED_PASSWORD

# 4) 全链路验证（错误密码/越权/通配符订阅必须全部被拒）
docker compose up -d nginx
scripts/e2e-mqtt-test.sh --check    # 先自检 env/依赖
scripts/e2e-mqtt-test.sh            # 真实执行 A1–A10/A14/A15

# 5) 备份与安全巡检
scripts/backup-postgres.sh && scripts/security-audit.sh
```

> ⚠️ 不要在没有验证 A2/A5/A6/A7/A14（错误密码、跨设备、通配符、越权、解绑踢会话）之前接入真实用户。
> 服务器上可一键执行预检+部署+种子+冒烟：`scripts/staging-deploy.sh --seed`（幂等，见 [docs/09](docs/09-上线检查单.md)）。

## 本地验证（无 docker 也能跑）

本机/CI 没有 Docker 时，用真实替代组件跑关键链路（业务逻辑不 mock，只替换基础设施）：

| 套件 | 命令 | 覆盖 |
|---|---|---|
| 静态契约 | `npm run verify:static` | compose 拓扑/端口/网络、EMQX fail-closed、nginx、DDL 一致、变量/链接/密钥基线（101 项断言） |
| 后端集成 | `npm run verify:backend` | bind-api 158 用例：PGlite 真 Postgres + 认证/ACL（含 v1.8 新主题）/绑定/锁定/设备 JWT/家长事件/遥测/动作/OTA manifest/APP 版本 |
| 考试服务 | `npm run verify:exam` | exam-api 21 用例：试卷/答案加密/设备 JWT/结果幂等/过期与 paper_token 校验（云端不判分） |
| 遥测 worker | `npm run verify:ingest` | ingest-worker 10 用例：遥测幂等/乱序/小时日聚合/事件规则/命令队列/OTA 进度/aedes 端到端 |
| 路由器插件 | `npm run verify:router` | OpenWrt 插件 **125** 个 bash 用例（1.3.0：CNA/拉卷/本地权威判分、遥测/事件、应用类别域名阻断、OTA 验签/防降级 + v1.2.5 回归） |
| 路由器真 broker | `npm run verify:router-e2e` | aedes + mqtt 参数 shim，真实运行 agent.sh：上线/指令闭环/LWT/kill-9→重启恢复/P0 clientid 回归（36 断言；同进程自动重连未覆盖） |
| 插件打包 | `npm run verify:router-pack` | 无 SDK 生成可复现 `.ipk`（ar+control+data）并校验 **116** 项结构/权限/无密钥/CNA/16 动作/OTA 文件 |
| 插件生命周期 | `npm run verify:router-lifecycle` | `.ipk` 安装/幂等/升级保留/卸载模拟（**83** 断言）+ 工具测试（3 断言） |
| 后端并发演练 | `npm run verify:load` | 50 并发 /mqtt/auth+acl、锁定竞态、解绑/改密竞态、DB 故障 fail-closed（7 用例，输出 p95/QPS 参考） |
| staging 脚本 | `npm run verify:staging-mock` | mock docker/curl/openssl 全链路 + 4 负向（预检阻断/healthy 超时/冒烟失败），断言 65 项 |
| Android 源码 | `npm run verify:android` | **523** 项静态契约断言（主题/TLS/凭据/升级/告警/统计/阻断动作/局域网直连/回退/APK/R8 基建） |
| Android 单测 | `npm run verify:android-jvm` | 便携 JDK17+Kotlin 编译运行纯逻辑单测（**97** 个 @Test） |
| Android APK | `npm run verify:android-apk` | 便携 SDK 真实构建 debug APK + aapt2 badging 校验（1.1.0 / 7.89MiB；release 2.28MiB，`verify:android-apk-staging` 为 R8 构建） |
| 本地 MQTT E2E | `npm run verify:e2e` | aedes + 真 mqtt 客户端 + PGlite：A1–A14、retained、fail-closed（16 用例）+ TLS/证书 7 用例（近似 A15/A4） |
| 商家后台 | `npm run verify:admin` | admin-api **114** + exam-api **21** + ingest-worker **10** 测试 + admin-web **344** 项静态契约（含考试/云运营页面） |
| 全量 | `npm run verify` | 8 套件（static/backend/router/router-e2e/router-pack/android/android-jvm/e2e）；`npm run verify:full` 追加云侧（admin/exam/ingest）生命周期/并发/staging-mock/APK |

首次运行需分别安装依赖：`cd bind-api && npm ci`、`cd tests/static && npm i`、`cd tests/router-e2e && npm i`、`cd tests/local-e2e && npm i`；Android JVM 单测首次会下载便携 JDK/Kotlin 到仓库外缓存（约 680MB，可 `KIDS_JVM_CACHE` 覆盖）；Android APK 构建需再缓存 SDK/Gradle（约 1.8G，可 `KIDS_APK_CACHE` 覆盖）。

> 这些验证证明「云侧逻辑与端侧代码在契约上跑通」，**不等于生产可用**：真实 EMQX 5.8/TLS、nginx+Cloudflare、OpenWrt 真机、Android 构建/真机仍需按 `docs/03`/`docs/06` 在 staging 验证（`docs/10` §4 与 `docs/100` 列明未验证项）。

## 持续集成（GitHub Actions）

公开仓库，Actions 免费。工作流：`.github/workflows/ci.yml`，在 **push / PR / 手动** 时触发：

| Job | 内容 | 参考耗时 | 产物 |
|---|---|---|---|
| `verify` | 8 套件（static/backend/router/router-e2e/router-pack/android/android-jvm/e2e）+ 生命周期/staging-mock/load 演练 | ~3 分钟 | — |
| `android` | debug / demo / release 三个 APK（release 用 CI 临时生成的测试 keystore，不注入任何密钥） | ~5 分钟（首次含 SDK） | `android-apks` artifact（14 天） |
| `ipk` | 通用 OpenWrt `.ipk` 构建 + 89 项结构校验 | ~5 秒 | `openwrt-ipk` artifact（14 天） |

手动触发：仓库 **Actions → ci → Run workflow**。CI 不读取任何 GitHub/业务密钥；release 包仅供测试，正式发布需替换正式签名。

另有 `.github/workflows/release.yml`（**tag `v*` 触发**）：构建 APK（debug/demo）/ipk/x86+ARM64 固件矩阵 → 校验 checksum/manifest →
上传发布 bundle；`sign` job 需受保护 Environment `release-signing` + 自托管 runner/HSM，**无密钥只标 UNVERIFIED，不生成假签名**。
发布物托管/签名 URL 见 `scripts/ota-serve.md`，产线命令见下节与 [docs/03 §3.6](docs/03-编排与配置.md)。

## 构建与发布（固件 / APK / ipk，P0）

> 产线细节：docs/03 §3.6、docs/09 §3.6、`scripts/ota-serve.md`。**未签名/UNVERIFIED 产物不得对外发布。**

| 产物 | 命令 | 说明 |
|---|---|---|
| x86/64 UEFI | `bash router-agent/build-image.sh --preset x86_64-uefi --out dist/firmware` | 无无线认证风险，可 VM 验证 |
| x86/64 Legacy | `bash router-agent/build-image.sh --preset x86_64-legacy --out dist/firmware` | 老主板 |
| x86/64 双镜像 | `bash router-agent/build-image.sh --preset x86_64 --out dist/firmware` | release.yml 使用 |
| ARM64（模板） | `bash router-agent/build-image.sh --preset arm64-generic --target <target> --profile <model>` | 机型需选定并真机验证，未定机型不量产 |
| APK | `bash tests/android/build-apk.sh --variant debug` / `demo` | release 正式签名离线进行（CI 只出 debug/demo） |
| ipk | `node router-agent/tools/build-ipk.mjs && node router-agent/tools/verify-ipk.mjs` | 通用插件 |

```bash
# 固件构建（需 bash/curl/tar/xz|zstd/python3/make/gcc/git；本机无 ImageBuilder，须在构建机执行）
SOURCE_DATE_EPOCH=$(git log -1 --format=%ct) bash router-agent/build-image.sh \
  --preset x86_64 --version 24.10.5 --fw-version 1.0.0 --model kids-x86-64 \
  --out dist/firmware --expect-imagebuilder-sha256 <64hex>
node scripts/verify-image.mjs --manifest dist/firmware/manifest.json --dir dist/firmware
# 正式签名（离线 Ed25519 私钥放仓库外/HSM；不得入库）
# bash router-agent/build-image.sh --preset x86_64 --sign --sign-key /secure/ed25519.pem ...
# 发布清单（tag 触发 release.yml；或本地生成草稿）
node scripts/release-manifest.mjs build --kind all --input dist --out dist/release-manifest.json \
  --version v1.0.0 --git-sha "$(git rev-parse HEAD)" \
  --url-base https://firmware.<DOMAIN>/releases --checksums
node scripts/release-manifest.mjs verify --manifest dist/release-manifest.json --pubkey <ed25519-public.pem>
```

安全：签名私钥不得进入仓库/CI 日志/artifact；fork PR 不可触达签名 Environment；生产上线仍按 docs/09 人工执行。

## 商家后台（admin-api + admin-web）

V1.5 已补齐：固件/OTA、内容中心（题库/应用库/模板）、工单、2FA（TOTP）、设备心跳/告警自动生成（详见 [docs/15](docs/15-商家后台V1.5扩展契约.md)）。

面向闲鱼卖成品后的统一运营后台（详见 [docs/13](docs/13-云端总控后台策划.md)、[docs/14](docs/14-商家后台接口与页面契约.md)）。

```bash
cd admin-api && npm ci
npm run admin:dev      # 根目录执行：PGlite 内存库 + 自动建表 + seed + 127.0.0.1:3001 + 托管 admin-web
# 浏览器打开 http://127.0.0.1:3001 ，本地账号 admin / 123456（仅本地！生产必须 ADMIN_SEED_PASSWORD）
```

- 页面：登录、仪表盘、设备（动作/停用）、家庭/服务期/续费（¥20/年/家庭、闲鱼订单号）、订单、激活码（批量/CSV）、服务到期、告警、审计、操作员；
- **生产（compose 内网 `admin` 服务 + nginx `admin.{ADMIN_HOST}`，无宿主端口）**：
  `.env` 配 `ADMIN_HOST`、`ADMIN_JWT_SECRET`（≥32B）、`ADMIN_COOKIE_SECURE=true`、`ADMIN_ALLOWED_ORIGIN=https://{ADMIN_HOST}`，
  然后 `scripts/admin-migrate.sh`（幂等建表）→ `scripts/admin-init.sh`（只建超管）→ `docker compose up -d --build`；
  迁移/回滚/备份/改密/上线清单见 [docs/09 §3.5](docs/09-上线检查单.md) 与 [docs/03 §7.1](docs/03-编排与配置.md)。
- **staging 演示数据**：`ADMIN_SEED=true + ADMIN_SEED_PASSWORD` 可写 demo 家庭/设备（仅 staging；seed 后必须改回 false 并删密码）。
- 测试：`npm run verify:admin`（admin 114 + exam 21 + ingest 10 + 344 项静态契约）。

## 文档索引

| 文档 | 内容 |
|---|---|
| [01 架构与数据流](docs/01-架构与数据流.md) | 拓扑、认证/绑定/指令时序、ADR、容量、故障模式 |
| [02 接口契约](docs/02-contracts.md) | **唯一事实源**：端口/网络/主题/API/回调/DDL/验收矩阵/决策 |
| [03 编排与配置](docs/03-编排与配置.md) | compose 细节、证书续期、EMQX 配置、防火墙、升级回滚 |
| [04 bind-api 设计](docs/04-bind-api设计.md) | 模块、安全参数、错误码、测试策略 |
| [05 安全威胁模型与加固](docs/05-安全威胁模型与加固.md) | 攻击树、加固矩阵、审计、事件响应、残余风险 |
| [06 端侧对接与联调](docs/06-端侧对接与联调.md) | OpenWrt 插件与 Android APP 设计、CA/BKS、E2E |
| [07 开发计划与多 Agent 协同](docs/07-开发计划与多Agent协同.md) | 里程碑、任务分解、协同规则、风险、时间估算 |
| [08 运维手册](docs/08-运维手册.md) | 备份/恢复、证书续期、升级、监控、排障 Runbook |
| [09 上线检查单](docs/09-上线检查单.md) | 上线前 checklist、staging A1–A21 命令、24h 观察、回滚 |
| [99 评审报告](docs/99-评审报告.md) | 方案阶段 QA 一致性/安全/可运行性评审 |
| [100 实现评审](docs/100-实现评审.md) | 实现阶段 QA 评审、负向测试有效性、未验证项 |
| [101 第 2 轮实现评审](docs/101-实现评审-第2轮.md) | 联调台/打包/Android 单测/staging 脚本评审与负向测试 |
| [103 第 3 轮 P1 复核](docs/103-第3轮P1复核.md) | TLS minVersion/答题限速 P1 修复的独立复核与负向复现 |
| [104 答题页安全审计](docs/104-答题页安全审计.md) | M4b 答题页独立威胁审计（题库公开/断网权威/限速竞态/argv 泄露） |
| [105 第 4 轮产物复核](docs/105-第4轮产物复核.md) | R8/IPK 生命周期/答题页安全加固的独立复核与 5 项负向测试 |
| [11 固件与 APK 交付说明](docs/11-固件与APK交付说明.md) | APK/通用插件 ipk/x86-64 通用固件交付、sha256、刷写与安装步骤 |
| [12 APP 产品策划](docs/12-APP产品策划.md) | 家长端重做方案：IA/页面/视觉规范/统计与时段/后端需求/迭代计划（v1.1 已定选型） |
| [13 云端总控后台策划](docs/13-云端总控后台策划.md) | 卖成品/多客户统一管理：授权激活、订单、设备、OTA、内容、告警、工单、合规与 MVP |
| [14 商家后台接口与页面契约](docs/14-商家后台接口与页面契约.md) | admin-api/admin-web 的认证/权限/表结构/API/页面路由契约（v1.0 冻结） |
| [15 商家后台 V1.5 扩展契约](docs/15-商家后台V1.5扩展契约.md) | 固件/OTA、内容中心、工单、2FA、心跳/告警的增量表/API/页面契约 |
| [18 固件与云端交接](docs/18-固件与云端-进度同步与交接.md) | 固件侧交接文档（x86 VM 实证、24.10 门户修复、两端任务分工） |
| [20 固件侧回复](docs/20-reply-firmware.md) | 24.10 门户复测、OTA 测试签名证据、ARM64 计划与统一问题清单 |
| [22 APK↔固件内网直连清单](docs/22-APK固件内网直连对接清单.md) | 固件侧 A 清单 + APK 侧 B 清单 + 联调验收（pair/status/cmd、16 动作、LAN 回退） |
| [21 剩余问题总表](docs/21-剩余问题总表.md) | 两端合并的发布阻塞/进行中/已接受决策与依赖顺序 |
| [19 云端侧回复](docs/19-reply-cloud.md) | 对 docs/18 的逐项回应、门户修复参数、P1 更正、分工确认 |
| [17 产线与试销 SOP](docs/17-产线与试销SOP.md) | 固件/APK 签名发布、OTA 灰度、2C4G 部署、20–50 台试销与合规清单 |
| [16 完整产品实施计划](docs/16-完整产品实施计划.md) | 整机固件+认证答题+家长APP+商家后台的完整方案：架构/契约增量/排期/多Agent分工/验收 |
| [10 交付与验收总结](docs/10-交付与验收总结.md) | M0–M6 里程碑对照、最终验证证据、待线上项、上线路径 |

## 安全提醒

- `.env`、`certs/`、`backups/` **永不入库**；私钥权限 600/400。
- 公网只有 80/443/8883；EMQX Dashboard 18083 只绑 `127.0.0.1`，用 SSH 隧道访问。
- 解绑/改密后必须踢掉旧 MQTT 会话（EMQX REST），否则旧订阅仍可能收到消息。
- 儿童个人信息：最小化采集、家长授权、限制保留期限；上线前按 `docs/05` 过一遍合规清单。

## 待确认

- 路由器插件「答题上网」的**题目来源/判定方式/解锁时长/按设备还是按网络**（用户参考的 B 站视频未能抓取，需补充截图或口述），决定 M4b 本地答题页实现。
- 具体路由器型号清单（M4 真机矩阵，插件已按 OpenWrt 23.05 通用包实现）。
- Android APP 需 Android Studio 构建验证（本机无 JDK/SDK）；真机 A20 验收步骤见 `docs/06`。

架构决策见 [`docs/02` §11](docs/02-contracts.md)，实现进度见 [`docs/07` §5.3](docs/07-开发计划与多Agent协同.md)。
