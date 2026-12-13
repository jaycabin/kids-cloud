# staging mock 集成测试（仓库内可复现）

> 目的：把 `scripts/staging-preflight.sh` + `scripts/staging-deploy.sh` 的"mock 全链路验证"从
> 一次性临时脚本变成**仓库内、无 docker/无网络即可复跑**的测试，作为第 2 轮 QA（docs/101 P2-3）
> "mock 编排不可复现"的修复。**不替代真机 staging**（真实 docker/EMQX/CF/证书仍需
> `docs/09 §1` 门禁 + A1–A21 验收）。

## 1. 快速开始

```bash
bash tests/staging-mock/run.sh                 # 跑全部 5 个用例；exit 0 = PASS
bash tests/staging-mock/run.sh --case positive # 只跑指定用例
bash tests/staging-mock/run.sh --list          # 列出用例名
bash tests/staging-mock/run.sh --lint          # 仅 bash -n 语法检查（CI 门禁用）
bash tests/staging-mock/run.sh --quiet         # 只输出失败断言与汇总
```

- 依赖：`bash >= 4`、coreutils（`timeout`/`stat`/`mktemp`/`df` 等）、git 仓库。
  **不需要** root、docker、网络；真实 `openssl` 可选（只在预检证书检查时委托使用）。
- 环境变量：`DEPLOY_TIMEOUT`（默认 120s，单次 deploy 超时保护）、`TMPDIR`。
- 测试会在**仓库根**临时创建 `certs/{fullchain,privkey}.pem`、`backups/`、`tmp/`，结束时由 trap 清理；
  若这些路径已存在（可能是真实 staging 数据/证书），脚本会**拒绝运行**，避免覆盖/误删。
- 输出：每个用例逐条 `[PASS]/[FAIL]`，最后打印用例数/断言数汇总；失败时列出明细并 exit 1。

## 2. 用例与覆盖（当前 5 用例 / 65 断言）

| 用例 | 场景 | 关键断言 |
|---|---|---|
| `positive` | 全链路：`--yes --skip-cert --no-build --seed --allow-preflight-fail` | deploy **exit 0**；`tmp/staging-seed.env` 存在且 **600**、含 13 个 e2e 变量；部署日志 **600** 且**不含** mock token/密码/secret/JWT、无 `Authorization`/`x-internal-token` argv 回显、无 `set -x` 回显；确实执行 `docker compose up`、healthy 轮询调用 `docker inspect`；无 backups/tmp 残留 |
| `check-only-gate` | 预检 FAIL（shim 令 `compose config` 失败）+ `--check-only --allow-preflight-fail` | **exit 2**（CI 门禁不可绕过）、输出含"忽略 --allow-preflight-fail"、**未执行 compose up**、**零落盘**（无 backups/tmp） |
| `preflight-fail` | 预检 FAIL 且**不带** `--allow-preflight-fail` | **exit 2**、输出含"预检 FAIL，禁止部署"、**未执行 compose up**、未生成种子文件 |
| `healthy-timeout` | `docker inspect` 永远返回 `starting`，`WAIT_TIMEOUT=2` | **exit 3**、输出含超时提示、compose up 已执行 |
| `smoke-fail` | `openssl s_client` 证书校验失败（`Verify return code: 10`） | **exit 5**、输出含"冒烟检查有 … FAIL"、失败点为 8883 TLS |

套件级断言：测试证书、`backups/`、`tmp/`、`/tmp/kids-deploy.*` 均无残留（连续跑两遍也成立）。

## 3. shim 覆盖范围（`bin/`）

所有 shim 都是**按 `scripts/staging-*.sh` 实际调用面**实现（不是通用 docker/curl 模拟器）；
参数不匹配时会记录/返回明确错误，便于脚本调用面变化时快速暴露。

| shim | 覆盖的调用 | 说明 |
|---|---|---|
| `docker` | `--version`、`info`、`inspect --format <tpl> <cid>`、`volume ls -q`、`compose {version[--short],config[-q],up -d,ps [-q SVC|--format TPL],logs --tail N SVC}` | compose up/ps/logs 记录到 `$MOCK_STATE_DIR/calls.log`（断言用）；`inspect` 健康状态由场景控制 |
| `curl` | 普通参数（`-sS/-I/-D -/-o/-w/-X/-d/-H/-u/--max-time`）与 `--config` 配置文件模式 | 模拟 bind-api/EMQX 的 HTTP 响应（healthz/登录/internal 设备/绑定/解绑）；不联网、不校验证书 |
| `openssl` | `rand -hex N`（固定 mock 串）、`s_client`（成功/TLS1.0-1.1 拒绝/`fail_tls` 校验失败） | 其余子命令（`x509`/`pkey` 等）委托给 `$MOCK_REAL_OPENSSL`（预检证书检查用），不可用时非零退出 |
| `getent` | `getent ahostsv4/ahosts/hosts <host>` | `api.kids-mock.test` → Cloudflare 网段 IP；`mqtt.kids-mock.test` → 源站直连 IP |
| `timedatectl` | `show -p NTPSynchronized --value` | 固定 `yes`（真机该检查由真实时钟决定） |
| `crontab` | `crontab -l` | 返回 mock 备份/保留 cron（预检 OPS-03） |
| `ufw`/`iptables`/`nft` | `ufw status`、`iptables -S DOCKER-USER`、`nft list ruleset` | 只读快照（仅在 root 下被预检读取） |
| `_common.sh` | — | 场景读取（`$MOCK_STATE_DIR/scenario.env`）、调用记录、curl 配置值解析 |

场景开关（`scenario.env`，由 `run.sh` 按用例写入）：

| key | 默认 | 作用 |
|---|---|---|
| `inspect_status` | `healthy` | docker inspect 返回的健康状态（`starting` → healthy 超时） |
| `health_code` | `200` | curl 对 `/healthz` 返回的 HTTP 码（可用于扩展冒烟失败场景） |
| `fail_tls` | `0` | `1` = s_client 输出证书校验失败 |
| `fail_compose_config` | `0` | `1` = `docker compose config` 失败（构造预检 FAIL） |
| `fail_docker_info` | `0` | `1` = `docker info` 失败 |

## 4. fixtures（全部为占位假值）

- `fixtures/mock.env`：测试用 `.env`，变量名与 `.env.example` 对齐，值全部为 `mock-*` 占位
  （假域名 `*.kids-mock.test`、假 token/密码，长度满足预检强度阈值）。
- `fixtures/certs/`：**固定测试证书**（仅供 mock 测试，禁止用于任何真实环境/域名）：
  - `fullchain.chain`：leaf + 测试 CA（2 张，满足 CERT-05a）
  - `leaf.privkey`：leaf 私钥（测试假 key）
  - `ca.pem.fixture`：测试 CA（`CA_FILE` 指向它，供 deploy 冒烟里的 `e2e --check` 使用）
  - 有效期 10 年、SAN 覆盖 `api.kids-mock.test` / `mqtt.kids-mock.test`。
- 文件后缀刻意用 `.chain/.privkey/.fixture`：仓库 `.gitignore` 忽略 `*.pem/*.key/*.crt`，
  这样测试证书能随仓库提交；`run.sh` 运行时再复制为 `certs/{fullchain,privkey}.pem`。
- 重新生成（可选，需真实 openssl；有效期/SAN 保持一致）：

```bash
cd tests/staging-mock/fixtures/certs
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 -keyout ca.key.tmp -out ca.pem.fixture \
  -subj "/CN=Mock KidCloud Staging CA (TEST ONLY)"
openssl req -newkey rsa:2048 -nodes -sha256 -keyout leaf.privkey -out leaf.csr -subj "/CN=api.kids-mock.test"
printf 'subjectAltName=DNS:api.kids-mock.test,DNS:mqtt.kids-mock.test\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' > leaf.ext
openssl x509 -req -in leaf.csr -CA ca.pem.fixture -CAkey ca.key.tmp -CAcreateserial -days 3650 -sha256 -extfile leaf.ext -out leaf.crt.tmp
cat leaf.crt.tmp ca.pem.fixture > fullchain.chain
rm -f ca.key.tmp leaf.csr leaf.ext leaf.crt.tmp ca.pem.srl
```

## 5. 与真机 staging 的差异（诚实声明）

- **不运行**真实 docker/EMQX/postgres/nginx/certbot：`compose up/ps/inspect/logs` 是模拟；
  没有真实 TLS 握手、DNS、Cloudflare、8883 连通性。
- `staging-preflight.sh` 仍会执行**真实主机检查**：`/proc/net/tcp` 端口面、`df`、`/proc/meminfo`、
  `git`、`stat`、OS/内核等。CI/开发机非 root、无监听端口时会出现环境性 FAIL/WARN，
  因此 **positive 用例使用 `--allow-preflight-fail`**，断言只针对"部署编排行为"，
  **不等于预检全绿**；真机预检必须在 staging 服务器按 `docs/09 §1` 实跑。
- 预检证书检查若宿主机无真实 `openssl`，相关项会 WARN/FAIL（被 allow 放行），不影响用例结论。
- deploy 冒烟里的 e2e 只跑 `scripts/e2e-mqtt-test.sh --check`（配置自检），**不跑** A1–A10/A14/A15
  真 broker 用例；seed 只在 mock HTTP 层验证请求/响应，不验证真实 DB 约束。
- 失败路径只覆盖 `exit 2/3/5` 三类；`exit 4`（证书/启动失败）与 `exit 6`（seed 失败）未覆盖。

## 6. 维护提示

- 改 `scripts/staging-*.sh` 的**调用面**（新增命令/参数/JSON 字段/输出关键字）时，必须同步
  对应 `bin/` shim 与 `run.sh` 断言；否则测试会以明确失败暴露（不要绕过断言）。
- `.env.example` 新增必填变量时：同步 `fixtures/mock.env` 并更新 `run.sh` 的种子变量/凭据断言列表。
- 负向用例必须保持"非零退出"语义；新增用例沿用 `begin_case/end_case` 与 `ok/no` 断言函数。
- 建议由 Lead/仓库 owner 在 `package.json` 增加 `"verify:staging-mock": "bash tests/staging-mock/run.sh"`
  （本目录不修改其它文件）；CI 可先跑 `run.sh --lint` 再跑全量。
- **不要**把真实 `.env`、真实证书、真实 token 放进 `fixtures/`；测试证书/私钥仅限 mock。

## 7. 已知脚本可测性问题（本轮未改 scripts，仅记录建议）

1. **仓库根硬编码路径**：deploy 固定写 `certs/{fullchain,privkey}.pem`、`tmp/staging-seed.env`、
   `backups/staging-deploy-*.log`。测试必须在仓库根串行执行且要求干净状态；并行/隔离运行需脚本未来
   支持可配置部署根目录（如 `DEPLOY_ROOT` 环境变量）。
2. **预检主机检查不可 mock**：`/proc` 端口、`df`、`/proc/meminfo`、root/sudo 判定无法用 PATH shim
   替换，导致 positive 必须依赖 `--allow-preflight-fail`；若希望 CI 能断言"预检全绿"，建议预检增加
   `--skip-host-checks`（或显式 mock 模式）参数。
3. **healthy 轮询固定 sleep 5s**（无 `WAIT_INTERVAL` 旋钮）：healthy-timeout 用例约 6s；如需更快/更精确
   可增加可配间隔（低优先级）。
4. **退出时 `tee` flush 竞争**：deploy 用进程替换 `exec > >(scrub_stream | tee -a LOG)`，进程退出瞬间
   调用方立刻读日志可能读到未刷完的最后几行（人工查看无影响；测试以 `sleep 0.3` 规避）。可考虑
   `wait` 子进程或写文件后 `exec` 收尾（低优先级）。
5. **e2e `--check` 依赖 `CA_FILE` 环境变量**（测试导出 fixtures CA）；无硬编码绝对路径，暂无阻塞。
6. **seed 幂等路径未覆盖**：当前 mock 只走"首次创建"分支；"已存在→I2 rotate-secret/I3 rotate-bind-code/I5
   reset-password"路径需要 scenario 增加 `devices_exist=1` 分支才能覆盖（可后续扩展）。
