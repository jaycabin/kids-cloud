# router-e2e · 真 broker 端到端联调台（aedes + mqtt.js shim）

> 目标：在没有 docker / 没有 OpenWrt 真机 / 没有真 EMQX 的机器上，给
> `router-agent/files/usr/lib/kids-remote/agent.sh` 补一层「**MQTT 协议真实**」的端到端验证，
> 覆盖契约 A19/A20 的端侧部分（连接/LWT/订阅/指令闭环）。
> 属于 [router-agent/README.md](../../router-agent/README.md) §16 的配套实现。

## 1. 组成

```
tests/router-e2e/
├── package.json          # aedes 1.0.2 + mqtt 5.14.1（独立 node_modules）
├── run.mjs               # harness：起 broker、起 agent、模拟 APP，36 条断言
└── shims/
    ├── lib.mjs           # mosquitto 参数解析 / mqtt.js 连接封装
    ├── mosquitto_sub     # mosquitto_sub 参数兼容 shim（Node，可执行）
    └── mosquitto_pub     # mosquitto_pub 参数兼容 shim（Node，可执行）
```

- **broker**：`aedes`（真实 MQTT 3.1.1 broker，127.0.0.1 随机端口，明文 TCP）。
- **agent**：把 `shims/` 放到 `PATH` 最前，直接 `sh router-agent/files/usr/lib/kids-remote/agent.sh`
  原样运行；`mosquitto_sub`/`mosquitto_pub` 由 shim 承接（内部 mqtt.js → aedes），
  其余 `uci`/`jsonfilter`/`nft`/`logger`/`ntpd`/`sleep` 仍用 `router-agent/tests/mocks/` 的桩。
- **APP**：harness 用 mqtt.js 直连 broker，订阅 `kids/{id}/status`、`kids/{id}/cmd/result`，
  发布 `kids/{id}/cmd`。

## 2. 运行

```bash
cd tests/router-e2e
npm i
npm test          # PASS=36 FAIL=0 时退出码 0
```

失败时会打印 agent 日志尾部，并把临时目录（uci 配置、mock nft/writer 记录、agent 日志）
路径放在最后一行 `artifacts: /tmp/kids-router-e2e-*` 便于排查。

## 3. 用例清单（36 条断言）

| 组 | 断言内容 |
|---|---|
| A. 上线/订阅（7） | agent 启动并发布 `online:true`；broker 侧 retained（新连接订阅可见 retain=true）；payload 含 device_id/fw/ts；**只**订阅精确主题 `kids/{id}/cmd`（等 SUBACK 再判定）；任何客户端都无 `+`/`#` 通配；长连接 clientid=`dev:{id}`（契约 §2.1） |
| B. 指令闭环（5） | APP 发 `quiz.unlock` → 收到 `cmd/result` 且 id 配对、code=0、device_id 正确；result QoS1 且 retain=false（契约 §3.1）；result 由**一次性发布 clientid=baredevice_id** 发出（非长连接 dev:{id}）；mock nft 记录 active 规则为放行（无 drop）；state.json → unlocked |
| C. P0 回归（6） | 连续 3 条 result 发布后长连接会话**从未断开**；3 条 result 全部按 id 配对到达；期间无虚假 `online:false`；之后仍能收下一条 cmd 并执行（net.block→drop 规则）；pub/sub clientid 确实不同 |
| D. 非法指令（4） | 未知 action → 1002；ts 偏差 500s → 1003；cidr 注入 → 1001；三者都不触发 nft 动作、不改 state；注入文本不落 nft/日志 |
| E. 崩溃与 LWT（6） | `kill -9` 整个 agent 进程组 → broker 立即发 `online:false`（LWT），且新订阅可见 retained offline；broker 观察到长连接断开；重启 agent → 重新发布 retained online、重新 SUBACK、指令继续可用；重放 clientid 不冲突 |
| F. 优雅停机/语义（6） | SIGTERM → agent 退出码 0 且显式发 retained `online:false`；`quiz.disable` 在真 broker 路径下落为 `unlocked + quiz_enabled=0`（docs/06 §2.1 冻结语义）；agent 日志不含 secret 明文 |

## 4. shim 支持的参数

| shim | 支持参数 |
|---|---|
| `mosquitto_sub` | `-h -p -u -P -i -t（可重复） -q -k -V -v -C -W -d`、`--cafile --capath --cert --key --tls-version`（忽略 TLS）、`--will-topic --will-payload --will-qos --will-retain`、`--help` |
| `mosquitto_pub` | `-h -p -u -P -i -t -m -q -r -V`、`--cafile --tls-version`（忽略 TLS）、`--help` |

- 退出码对齐 mosquitto 习惯：CONNACK 4/5 = 认证/授权拒绝；连接丢失 7；`-W` 超时 27；
  收到 SIGTERM/SIGINT 时发起正常 DISCONNECT（不触发 LWT）——这正是 agent 优雅停机依赖的行为；
  `kill -9` 不发 DISCONNECT，broker 因此发布 LWT。
- broker 地址：harness 通过 `ROUTER_E2E_MQTT_URL=mqtt://127.0.0.1:<port>` 注入，覆盖 `-h/-p`。

## 5. 与真机 / 真 EMQX 的差异（必须知道）

| 项 | 本联调台 | 真机 / 生产 |
|---|---|---|
| 传输 | 明文 TCP（127.0.0.1），忽略 `--cafile/--tls-version` | TLS 1.2/1.3 + `mqtt.{DOMAIN}:8883`（CF 灰云直连） |
| 鉴权 | aedes 默认放行任意 username/password | EMQX → bind-api `/mqtt/auth`（argon2id、锁定、`STRICT_DEVICE_CLIENTID`、legacy clientid audit） |
| ACL | aedes 不校验主题权限 | EMQX → bind-api `/mqtt/acl`（精确主题、`deny_action=disconnect`） |
| broker | aedes 1.0.2（单机、无 `$SYS`/共享订阅/集群/TLS） | EMQX（2C2G 单机，TLS/ACL/限速/会话踢除） |
| nft / uci | mock（记录调用与渲染文件，不碰内核/不读真 UCI） | 真 nftables / 真 UCI / 真 procd |
| LWT 触发 | kill -9 整个进程组（agent+shim 全部死） | 断电/被 OOM kill/网络断；procd 重启策略 |
| clientid 认证 | aedes 不校验裸 ID / `dev:{id}` | bind-api 对裸 ID 记 `legacy_clientid` audit；`STRICT_DEVICE_CLIENTID=true` 时 legacy 仍放行、`dev:{id}:pub` 会被拒 |

因此本联调台证明的是「**MQTT 会话语义 + agent 代码路径**」正确（尤其 P0 自踢、LWT、id 配对、
非法指令不执行），**不能替代**：真 TLS/8883、EMQX 认证/ACL、`deny_action=disconnect`、
真 nftables 内核行为、真机 opkg/procd。

## 6. 已知观察（非缺陷，真机验收注意）

- agent 采用「一次性发布连接 + 长连接订阅」双连接：先发 retained `online:true`，随后才启动
  `mosquitto_sub` 并等待 SUBACK。若 APP 在收到 `online` 的**毫秒级窗口**内立刻下发 cmd，
  而 `clean_session=true`（不堆离线指令），该条 cmd 可能丢失。
  - harness 的处理：等 broker 侧观察到 SUBACK 后再发 cmd；
  - 真机 A20 建议：APP 依赖 result 超时 + 同 id 重试（已有），或设备上线后稍等再允许下发；
    本插件亦可后续改为「订阅确认后再补发一次 retained online」（V2，未实现）。
