# router-agent · OpenWrt「答题上网」插件（M4 + M4b 本地答题页）

> 依据：[`docs/02-contracts.md`](../docs/02-contracts.md) §2/§3/§9/§10、[`docs/06-端侧对接与联调.md`](../docs/06-端侧对接与联调.md) §2.1/§3、[`docs/01-架构与数据流.md`](../docs/01-架构与数据流.md)。
> 目标平台：OpenWrt 23.05（契约 D10），procd + UCI，纯 POSIX shell（busybox ash）。
> 状态：**v1.3.0（T49a+T49b：v1.8 CNA 门户/100 分卷本地权威判分 + 遥测/事件 + 应用/类别/域名阻断 + OTA 客户端；保留 T23/T29/T33/T39 加固）· 单元测试 125/125 · 真 broker 端到端 36/36 · .ipk 结构校验 116/116 · 生命周期模拟 83/83**；
> **未在真机 / OpenWrt SDK 上构建安装验证**（见 §14.1 / §15.10）。

## 1. 业务目标与职责边界（「答题上网」）

产品闭环（docs/06 §2.1 / 契约 D12）：

```
终端连 Wi-Fi ──► 默认不能上网（仅放行答题/学习白名单）
                    │
                    ▼
              本地答题页答题 ──通过──► 插件放行一段时间（nftables forward 放行）
                    ▲                          │
                    └──────── 到期自动锁定 ◄────┘

家长 APP ──MQTT(TLS)──► kids/{device_id}/cmd ──► 插件校验/执行 ──► cmd/result
```

- **判定与放行全部在路由器本地**：题目/答案/计时/放行策略不经过云端；云端（APP）只下发
  `quiz.enable` / `quiz.disable` / `quiz.unlock` / `quiz.extend` / `net.block` / `net.allow` /
  `net.whitelist.set` 控制指令并查看状态。
- **本地答题页/判定属于 M4 后续交付**。本插件提供可被本地程序直接调用的动作入口：
  答题通过时执行 `/usr/lib/kids-remote/actions.d/quiz.unlock.sh --minutes 15` 即可（无需云端，
  后续可接 LuCI/本地 CGI）。云端 `quiz.unlock` 是「家长远程临时放行」通道。
- 插件本身**不实现答题 UI**，不保存题目/答案，符合儿童数据最小化。

## 2. 目录结构

```
router-agent/
├── Makefile                              # OpenWrt package（kids-remote, PKGARCH:=all）
├── README.md                             # 本文
├── files/
│   ├── etc/config/kids-remote            # UCI 配置（secret 600，由 postinst/provision 收紧）
│   ├── etc/kids-remote/questions.json    # 默认题库（8 题；答案只在服务端，0600）
│   ├── usr/share/kids-remote/questions.default.json  # 随包默认题库参考副本（运行期比对，0644）
│   ├── etc/uci-defaults/95-kids-quiz-portal  # 幂等：quiz.key 随机生成/题库 600/目录权限
│   ├── etc/uci-defaults/96-kids-remote-provision  # 首启：device_id/题库门禁模式/配对密钥(pair_key)
│   ├── etc/uci-defaults/97-kids-remote-migrate-v18  # v1.8 显式迁移（migrate_v18=1：paper/30min/portal 开）
│   ├── etc/init.d/kids-remote            # procd 服务（agent + watchdog + 可选 portal）
│   └── usr/
│       ├── lib/kids-remote/
│       │   ├── lib.sh                    # 常量/校验原语/日志/时钟/退避/锁/UCI 加载
│       │   ├── quiz.sh                   # 本地答题页逻辑（HMAC 令牌/判题/限速/年级题库/受限参数）
│       │   ├── exam.sh                   # v1.8 100 分卷：设备 JWT 拉卷/缓存/本地判分/上报
│       │   ├── telemetry.sh              # v1.8 遥测：5min 聚合/seq/spool 补传/隐私最小化
│       │   ├── event.sh                  # v1.8 事件：envelope/24h 去重/夜间判定/spool
│       │   ├── block.sh                  # v1.8 应用/类别/域名阻断：库→nft set+dnsmasq 原子替换
│       │   ├── ota.sh                    # v1.8 OTA：签名 manifest/sha256/机型/防降级/窗口/进度事件
│       │   ├── gcm-ghash -> ../../share/kids-remote/gcm-ghash.awk  # AES-GCM tag 校验（awk GHASH）
│       │   ├── mqtt.sh                   # mosquitto_sub/pub 封装（TLS/will/QoS1）
│       │   ├── lwt.sh                    # MQTT LWT payload 与 will 支持自检
│       │   ├── validate.sh               # payload 校验 + 动作白名单 + id 去重
│       │   ├── state.sh                  # locked/answering/unlocked 状态机 + nft 受控执行
│       │   ├── result.sh                 # cmd/result 发布（code 0/1001–1006）
│       │   ├── pub_status.sh             # retained 在线状态发布
│       │   ├── agent.sh                  # 主循环：连接/订阅/校验/执行/回执/退避重连
│       │   ├── watchdog.sh               # 到期自动回 locked（procd 第二实例）
│       │   └── actions.d/                # 每个 action 一个可执行脚本（固定 argv）
│       │       ├── quiz.enable.sh  quiz.disable.sh  quiz.unlock.sh  quiz.extend.sh
│       │       ├── quiz.grade.set.sh                 # 年级同步：写 /etc/kids-remote/grades.map
│       │       └── net.block.sh    net.allow.sh     net.whitelist.set.sh
│       └── share/kids-remote/
│           ├── nft/
│           │   ├── blocked.nft           # 锁定/答题态模板（白名单外 drop；可选 captive redirect）
│           │   └── allowed.nft           # 放行态模板
│           ├── cgi-bin/quiz              # 真实 CGI（docroot 外；source quiz.sh）
│           ├── cgi-bin/api               # 本地 APP API（配对/status/指令；Bearer 鉴权）
│           ├── cgi-bin/exam              # v1.8 100 分卷 CGI（config/paper/submit；不含答案）
│           └── www/                       # 答题页静态资源（独立 uhttpd 的 docroot）
│               ├── index.html            # 中文答题页（移动端 viewport + CSP self-only）
│               ├── app.js                # 取题/提交（textContent 渲染，无答案数据）
│               ├── style.css             # 移动端优先样式（无外链）
│               ├── cgi-bin/quiz          # uhttpd CGI 包装：固定 exec 到真实 CGI
│               ├── cgi-bin/api           # uhttpd CGI 包装：固定 exec 到真实 API
│               ├── cgi-bin/exam          # uhttpd CGI 包装：固定 exec 到 exam CGI
│               ├── hotspot-detect.html   # CNA: iOS/macOS 探测（非 Success → 弹门户）
│               ├── generate_204          # CNA: Android 探测（200 HTML → 弹门户）
│               ├── connecttest.txt/ncsi.txt  # CNA: Windows 探测（非 Connect Test → 弹门户）
│               └── library/test/success.html # CNA: iOS success 路径
├── tools/                                # 无 OpenWrt SDK 的打包/校验/生命周期/题库工具（不随包安装）
│   ├── build-ipk.mjs                     # 生成 ar + control.tar.gz + data.tar.gz → dist/
│   ├── verify-ipk.mjs                    # 解析校验 ar/tar/control/权限/内容/安全扫描
│   ├── simulate-install.mjs              # .ipk 安装/升级/卸载模拟（临时 rootfs，无 root/无真机）
│   ├── quiz-bank-import.mjs              # CSV 题库 → questions.json（严格校验，0600）
│   ├── validate_bank.py                  # 题库 JSON 校验（需 python3；与固件约束一致）
│   ├── compile_banks.py                  # 年级/学科源 JSONL → per-grade banks + manifest
│   └── mock_cloud.py                     # 本地/CI 云端模拟（MQTT 指令/年级下发）
├── build-image.sh                        # OpenWrt ImageBuilder 定制镜像（年级题库/本地 API/覆盖层）
├── packages-common.txt                   # 镜像通用包清单（uhttpd/jsonfilter/mosquitto-client-ssl…）
├── profiles/                             # 镜像构建参数（x86_64 / arm）
├── quiz-bank/                            # 题库银行：source/*.jsonl + banks/questions.gN.json + manifest
├── image-files/                          # 仅镜像覆盖层（network 等；不进 .ipk）
├── dist/                                 # 构建产物（gitignore，不入库）
├── .gitignore                            # 忽略 .sim-rootfs-*/ 等本地模拟临时目录
└── tests/
    ├── run-tests.sh                      # 纯 bash 单元/集成测试入口（125 个用例）
    ├── portal-tests.sh                   # M4b 答题页/题库/限速/captive 用例（被 run-tests source）
    ├── feature-tests.sh                  # T39 功能：年级同步/年级题库/本地 API 安全/镜像静态
    ├── tool-tests.sh                     # .ipk 生命周期模拟 + 题库导入工具用例
    ├── fixtures/quiz-bank/               # 题库导入合法/非法 CSV fixture
    └── mocks/                            # mosquitto_sub/pub、uci、jsonfilter、nft、logger、ntpd、sleep

# 仓库另有 tests/router-e2e/（真 broker 联调台，独立 npm 包；见 §14.2）
```

## 3. 安装

### 3.1 在 OpenWrt SDK 构建（本机无 SDK，未执行）

```bash
# 以 OpenWrt 23.05 SDK 为例
cd openwrt-sdk-23.05*/
cp -r /path/to/repo/router-agent package/kids-remote
make package/kids-remote/compile V=s
# 产物：bin/packages/*/base/kids-remote_1.0.0-1_all.ipk
```

> 本仓库环境没有 `make` / OpenWrt SDK，`Makefile` 只按 OpenWrt package 规范编写、**未真正编译过**；
> 无 SDK 时可用 §14.3 的 `tools/build-ipk.mjs` 生成**结构等价**的 .ipk 做自检（不等于官方构建）。
> 依赖：`mosquitto-client-ssl`、`jsonfilter`、`nftables`、`jshn`、`ca-bundle`、`chrony`
> （NTP 可换 `openntpd`/busybox ntpd，见 §14.1）。

### 3.2 在设备上安装

```sh
# 1) 传到路由器
scp kids-remote_1.0.0-1_all.ipk root@192.168.1.1:/tmp/
# 2) 安装（会自动创建 /etc/kids-remote、/run/kids-remote，收紧配置权限，
#    并把 sysupgrade 保留路径写进 /etc/sysupgrade.conf；不会启动未配置的连接）
ssh root@192.168.1.1
opkg update
opkg install /tmp/kids-remote_1.0.0-1_all.ipk
# 3) 确认文件
ls -l /etc/config/kids-remote /etc/init.d/kids-remote /usr/lib/kids-remote/
```

包内**不含** secret 与 CA 证书：安装后必须完成 §4（CA）与 §5（凭据）再启动。

### 3.3 首次 provision 后的启动顺序

```sh
# 1) 部署 CA（§4）  2) 写 UCI + secret（§5）
uci commit kids-remote
chmod 600 /etc/config/kids-remote
/etc/init.d/kids-remote enable
/etc/init.d/kids-remote start
# 3) 验证（§11 排障）：logread -e kids-remote 应看到 connected/subscribed/online
```

## 4. CA 部署（CA 链，不是叶子证书）

证书必须放 **CA 链（中间 + 根）**，否则 CF/Let's Encrypt 续期后全部设备失联（docs/06 §6.1）。
导出脚本在仓库 `scripts/export-ca-chain.sh`（docs/06 配套）：

```bash
# 云服务器/开发机（需要能访问 {MQTT_HOST}:8883）
MQTT_HOST=mqtt.example.com ./scripts/export-ca-chain.sh
# 产物 certs/client-ca.crt（已剔除服务器叶子证书，`openssl verify` 自检通过）

# 路由器
mkdir -p /etc/kids-remote
chmod 700 /etc/kids-remote
scp certs/client-ca.crt root@192.168.1.1:/etc/kids-remote/client-ca.crt
ssh root@192.168.1.1 'chown root:root /etc/kids-remote/client-ca.crt && chmod 600 /etc/kids-remote/client-ca.crt'
# UCI 里的 ca_file 默认就是 /etc/kids-remote/client-ca.crt，无需改动
```

> 端侧只信 CA 链；**不要**把服务器叶子证书当 `--cafile`，也**不要**关闭主机名校验
> （插件不提供 `--insecure` 开关）。

## 5. UCI 配置与 secret 写入

`/etc/config/kids-remote`（完整字段，注释见文件头）：

| 选项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `1` | 服务开关；配置未就绪时 agent 不会连接（fail-closed） |
| `mqtt_host` | `mqtt.example.com` | = `{MQTT_HOST}`（DNS-only 灰云子域，契约 §9） |
| `mqtt_port` | `8883` | TLS MQTT 端口 |
| `tls_version` | `tlsv1.2` | 只允许 `tlsv1.2`/`tlsv1.3`（契约 A15） |
| `ca_file` | `/etc/kids-remote/client-ca.crt` | CA 链路径（绝对路径） |
| `device_id` | `KIDS-TEST01` | `[A-Za-z0-9._-]{1,64}`，用于主题 `kids/{id}/...` |
| `clientid` | `dev:{device_id}` | 长连接订阅用的 clientid（契约 §2.1） |
| `pub_clientid` | 空 → 裸 `device_id` | **一次性发布**连接用的独立 clientid，必须与 `clientid` 不同（否则 MQTT 会话接管会踢掉自己的订阅，见 §12.1）；默认裸 ID 走契约 §2.1 legacy 兼容路径 |
| `username` | `dev:{device_id}` | 契约 §2.1 |
| `secret` | 空 | provision 工具写入的一次性 secret；只存本机 600，禁止入库/日志 |
| `keepalive` | `45` | 30–60s（越界自动收拢，契约 §2.1） |
| `backoff_min` / `backoff_max` | `1` / `60` | 断线重连指数退避 + 抖动（docs/06 §3.5） |
| `auth_backoff_min` / `auth_backoff_max` | `30` / `300` | 认证失败专用长退避（避免 EMQX 10 次/5min 锁定，docs/06 §3.9） |
| `quiz_enabled` | `0` | 开机是否直接进入答题模式（运行期由动作持久化到 state.json） |
| `quiz_unlock_minutes` | `15` | `quiz.unlock` 缺省放行时长 |
| `max_unlock_minutes` | `240` | 单次放行/延长上限（参数越界回 1001） |
| `quiz_whitelist` | 文档示例网段 | 锁定态仍放行的 IP/CIDR（nftables 只能匹配 IP，不能写域名） |
| `quiz_portal_enabled` | `0` | **本地答题页总开关**（M4b；默认关 = 升级不改变行为；详见 §15） |
| `quiz_portal_bind` | `0.0.0.0` | 独立 uhttpd 监听地址（建议 LAN IP；见 15.2） |
| `quiz_portal_port` | `8080` | 独立 uhttpd 端口（1024–65535） |
| `quiz_portal_questions_file` | `/etc/kids-remote/questions.json` | 题库绝对路径（0600，含答案） |
| `quiz_key_file` | `/etc/kids-remote/quiz.key` | HMAC 会话密钥路径（600；postinst 随机生成，不入包） |
| `quiz_bank_customized` | `0` | P1-1：管理员确认已替换自建题库；=1 且题库内容 ≠ 默认才允许放行 |
| `quiz_allow_default_bank` | `0` | 仅演示：允许随包默认题库（正式部署必须 0） |
| `quiz_default_questions_file` | `/usr/share/kids-remote/questions.default.json` | 随包默认题库参考副本（用于运行期比对） |
| `exam_mode` | `paper`（新镜像）/`bank`（缺项兼容） | v1.8 100 分卷模式；存量缺项回落 bank/15min |
| `exam_question_count` / `exam_total_score` / `exam_pass_score` | `10` / `100` / `60` | 10 题×10 分，≥60 通过 |
| `exam_duration_sec` | `1800` | 答题时长 30min（路由器裁决） |
| `exam_unlock_minutes` | `30` | 通过后放行 30min（`quiz.unlock source=portal`） |
| `exam_cooldown_minutes` / `exam_max_attempts_per_day` | `10` / `3` | 未过冷却 10min、每日 3 次 |
| `portal_mode` | `both` | CNA 探测（cna）/tcp-80 redirect（http302）/both |
| `walled_garden_version` | `1` | 认证前放行清单版本（nft 渲染原子替换） |
| `exam_cloud_enabled` / `exam_api_base` | `1` / 空 | 设备 JWT 拉卷；空/断网走缓存或本地题库回退 |
| `migrate_v18` | `0` | 存量设备显式迁移开关（uci-defaults 97） |
| `device_model` | 自动探测 | status.model 上报（UCI 可覆盖） |
| `telemetry_enabled` / `telemetry_interval` | 新镜像 `1`/`300` | 遥测聚合开关/周期（30–3600s）；缺项默认关 |
| `telemetry_domains` / `telemetry_hash_domains` | `0` / `1` | Top 域名可关/可哈希（默认不含域名） |
| `event_enabled` / `event_night_start` / `event_night_end` | 新镜像 `1` / `22:00` / `06:00` | 事件与夜间判定窗口；缺项默认关 |
| `parent_macs` | 空 | 家长设备 MAC（wifi/night 事件豁免，空格分隔） |
| `app_catalog_file` / `dnsmasq_dir` | `/etc/kids-remote/app-catalog.json` / `/etc/dnsmasq.d` | 内容库与 dnsmasq 黑洞片段安装目录 |
| `ota_enabled` / `ota_channel` / `ota_auto_install` | `0` / `stable` / `0` | OTA 需显式启用；daily check；自动安装默认关（云端 cmd 或置 1） |
| `ota_check_interval` / `ota_window_start` / `ota_window_end` | `86400` / `03:00` / `05:00` | 每日检查与维护窗口（本地时区） |
| `ota_pubkey_file` | `/etc/kids-remote/ota.pub` | Ed25519 公钥（缺失 fail-closed） |
| `quiz_default_grade` | `g5` | 年级题库默认年级（g1..g12/guest；§15.12） |
| `quiz_grades_map` | `/etc/kids-remote/grades.map` | 云端下发的 MAC→年级映射（0600；§15.12） |
| `quiz_banks_dir` | `/etc/kids-remote/banks` | per-grade 题库目录（questions.gN.json；缺库回退全局题库） |
| `local_api_enabled` | `1` | 本地 APP API 总开关（仅 portal uhttpd 开启时可达；§15.13） |
| `pair_key` | 空 | 本地 API 配对密钥（生产由镜像/工装注入；为空且未开 Wi-Fi 回退则禁配对） |
| `pair_allow_wifi_key` | `0` | 仅演示：允许用 Wi-Fi 密码配对（安全默认关；§15.13） |
| `quiz_questions_per_round` | `5` | 每轮出题数（1–20） |
| `quiz_questions_required` | `5` | 通过阈值（默认 5：8 题随机抽 5、全对才放行；1..每轮题数） |
| `quiz_token_ttl` | `300` | 答题会话令牌有效期（30–900 秒） |
| `quiz_rate_max_fails` | `10` | 每 IP 失败限速阈值（1–100） |
| `quiz_rate_window` | `300` | 失败统计滑动窗口（30–3600 秒） |
| `quiz_captive_redirect` | `0` | 可选 captive redirect（默认关；开启后 locked 态对 LAN→WAN tcp/80 受控 redirect，§15.7） |
| `quiz_captive_if` | `br-lan` | captive redirect 匹配的 LAN 接口名 |
| `cmd_whitelist` | 全部 8 个动作 | 本地动作白名单；只能收窄，不能扩展已知动作 |
| `result_qos` | `1` | cmd/result 发布 QoS（契约 §3.1） |
| `ntp_server` | 空 | 可选；NTP 未同步时 `ntpd -q` 单次校时用 |

写入 secret（**只在设备上写，repo/固件内不得有真实值**）：

```sh
uci set kids-remote.main.device_id='KIDS-TEST01'
uci set kids-remote.main.clientid='dev:KIDS-TEST01'
uci set kids-remote.main.username='dev:KIDS-TEST01'
# 保持默认（裸 device_id）即可；如需自定义必须 != clientid
uci set kids-remote.main.pub_clientid=''
uci set kids-remote.main.secret='<provision 工具输出的一次性 64 hex>'
uci set kids-remote.main.mqtt_host='mqtt.example.com'
uci set kids-remote.main.ca_file='/etc/kids-remote/client-ca.crt'
uci commit kids-remote
chmod 600 /etc/config/kids-remote
/etc/init.d/kids-remote restart
```

secret 轮换（契约 I2）：**先停服务 → 调云侧 rotate-secret → 写新 secret → 启服务**；旧 secret
反复重连会计入 MQTT 认证失败锁定（docs/06 §3.9）。

```sh
/etc/init.d/kids-remote stop
# 云侧：POST /internal/devices/{device_id}/rotate-secret
uci set kids-remote.main.secret='<新 secret>'; uci commit kids-remote
/etc/init.d/kids-remote start
```

## 6. 服务管理（procd）

```sh
/etc/init.d/kids-remote enable     # 开机自启
/etc/init.d/kids-remote disable
/etc/init.d/kids-remote start
/etc/init.d/kids-remote stop
/etc/init.d/kids-remote restart
/etc/init.d/kids-remote reload     # 修改 UCI 后重载（等价 restart；procd 也监听配置 file 依赖）
```

init 脚本启动 procd 实例（portal 仅在 UCI 开启时）：

| 实例 | 作用 | 重启策略 |
|---|---|---|
| `agent` | MQTT 主循环（连接/订阅/校验/执行/回执/退避重连） | `respawn 3600 5 5`（1h 内最多 5 次、每次隔 5s） |
| `watchdog` | 每 30s 检查 `unlocked` 是否到期，到期自动回 `locked` 并应用 nft 规则；补偿重试失败的 nft 应用 | `respawn 3600 5 5` |
| `portal` | 本地答题页：**独立 uhttpd** `uhttpd -f -c /var/run/kids-remote/uhttpd.conf`（生成的配置含 `listen_http`/`home`/`cgi_prefix`/`no_symlinks`，监听地址取 `quiz_portal_bind`）；仅 `quiz_portal_enabled=1` 时创建，不动系统 uhttpd 配置（§15.2） | `respawn 3600 5 5` |

网络依赖：启动顺序 `START=95` 晚于 `network`/`firewall`，首次启动时网络栈已就绪；同时
`service_triggers` 注册了 `network` reload 触发（WAN 重拨/切网后自动重启实例、立刻重连）。
agent 本身对“暂时无网络”也要鲁棒：连接失败按指数退避重试，不会退出。

日志进 `logd`：`logread -e kids-remote`。日志**不打印 secret**（`-P` 参数只出现在子进程
`/proc/PID/cmdline`，见 §13）。

## 7. sysupgrade 保留

包 `postinst` 会幂等地把以下两行追加到 `/etc/sysupgrade.conf`：

```
/etc/config/kids-remote
/etc/kids-remote
```

- `/etc/config/` 本身在 OpenWrt 默认保留列表里，所以 UCI 配置天然保留；
- `/etc/kids-remote/`（**CA 链 + state.json + 白名单**）不在默认列表，必须登记，因此由 postinst 自动加。

手动等价命令（postinst 没跑/想手工确认时）：

```sh
grep -qxF '/etc/kids-remote' /etc/sysupgrade.conf || echo '/etc/kids-remote' >> /etc/sysupgrade.conf
grep -qxF '/etc/config/kids-remote' /etc/sysupgrade.conf || echo '/etc/config/kids-remote' >> /etc/sysupgrade.conf
cat /etc/sysupgrade.conf
```

> 若做「恢复出厂/整机重刷」导致 `/etc/sysupgrade.conf` 被重置，重新安装本包（postinst 会补行）
> 或手工补上面两行即可；CA 与 state 文件在 `/etc/kids-remote/` 中，已登记保留。
> 注意：**不要**在包里直接覆盖 `/etc/sysupgrade.conf`（那是 base-files 的文件），所以采用 postinst 追加。

## 8. 卸载 / 回滚

```sh
# 卸载（保留 /etc/config/kids-remote 与 /etc/kids-remote/，便于重装/回滚）
opkg remove kids-remote

# 彻底清理（确认不再需要配置与 CA 时）
rm -rf /etc/kids-remote /run/kids-remote
rm -f /etc/config/kids-remote
# 可选：从 /etc/sysupgrade.conf 删除 /etc/kids-remote 行
```

回滚：安装历史版本 ipk（`opkg install kids-remote_<旧版本>_all.ipk`）；紧急切换 broker 只改
`mqtt_host`/`mqtt_port`/`ca_file` 后 restart，动作脚本与 nft 规则不变（docs/06 §7）。

## 9. 动作语义与本地状态机

状态（持久化 `/etc/kids-remote/state.json`，tmp+mv 原子写，600）：

```
locked ──quiz.enable──► answering ──quiz.unlock──► unlocked(expires_at)
  ▲                          │                          │
  └──── net.block ◄──────────┴── 到期(watchdog/reconcile) ┘

quiz.disable：任意状态 ──► unlocked（quiz_enabled=0，不限时放行）
  语义依据 docs/06 §2.1 冻结动作表：「关闭答题模式（直接放行）」。
```

| action | params | 状态迁移 | nft 效果 | 幂等 |
|---|---|---|---|---|
| `quiz.enable` | 无 | locked→answering；unlocked 保持 | 锁定策略（白名单外 drop） | ✅ |
| `quiz.disable` | 无 | 任意→unlocked（quiz_enabled=0、不限时放行；docs/06 §2.1「关闭答题模式=直接放行」） | 放行 | ✅ |
| `quiz.unlock` | `minutes` 可选（默认 `quiz_unlock_minutes`，≤ `max_unlock_minutes`） | →unlocked(now+minutes) | 放行 | ✅ 同参数同结果 |
| `quiz.extend` | `minutes` 必填 | 仅 unlocked：expires_at += minutes；否则 1006 | 保持放行 | ✅（重复投递由 id 去重拦截） |
| `net.block` | 无 | 任意→locked | 锁定策略 | ✅ |
| `net.allow` | `minutes` 可选（0/缺省 = 不限时） | →unlocked | 放行 | ✅ |
| `net.whitelist.set` | `cidr` 必填（IPv4/IPv6 地址或 CIDR） | 不变 | 按当前状态重放；锁定态新白名单立即生效 | ✅ |

- 白名单默认来自 UCI `quiz_whitelist`；`net.whitelist.set` 会原子替换
  `/etc/kids-remote/whitelist.txt`（单条，语义=“设置”而非“追加”）。
- 动作脚本以固定 `argv` 调用，**不 eval、不拼 shell 字符串**；脚本内部对参数二次校验。
- 动作脚本用 `exit 1001/1006/...` 表达失败，**shell 退出码只有 8 bit**（1001→233）。
  agent 用 `exit_status_code` 映射回契约 result code（见 `lib.sh`），APP 收到的仍是 1001–1006。

## 10. 与云端契约对照（docs/02）

| 契约项 | 契约要求 | 本实现 |
|---|---|---|
| 主题 | 精确 `kids/{id}/cmd` 订阅；发布 `kids/{id}/cmd/result`、`kids/{id}/status` | ✅ 无通配符（收到通配符主题直接告警丢弃） |
| QoS/retain | cmd/result QoS1 不 retain；status QoS1 **retain**；LWT retain | ✅ `result_qos`、status `-r`、`--will-retain` |
| cmd payload | `{v,id,ts,action,params,ttl}`；payload ≤4096；params ≤2048 | ✅ 超限/缺字段回 1001 |
| v | 当前 1 | ✅ 非 1 回 1001 |
| id | 8–64 位 `[a-f0-9]` 或 uuid；QoS1 重复投递不重放 | ✅ 文件持久化去重（最近 1000 条 / 300s），重复直接回缓存 code |
| action | ≤32 `^[a-z][a-z0-9._-]*$`；未知动作回 1002 | ✅ 语法不合法 1001；语法合法但未知 1002；本地白名单关闭 1006 |
| params | object ≤2048；按动作 schema 只接受枚举/数字/受限字符 | ✅ 逐动作 schema，未知 key/嵌套/数组拒绝 |
| ts | 与本地时钟偏差 >120s 丢弃 | ✅ 回 1003；NTP 未同步告警但用单调时间兜底计时 |
| ttl | 默认 30，收到时已过 `ts+ttl` 不执行 | ✅ 回 1003（1..300） |
| result | `{v,id,device_id,code,msg,ts,data}`，0/1001–1006 | ✅ `result.sh`；非法指令只要 id 可解析也回 result |
| status | `{v,device_id,online,fw,ts}`；连接成功发 online，LWT 发 offline | ✅ `pub_status.sh` + LWT；优雅停止显式发 offline |
| keepalive | 30–60s | ✅ UCI 收拢 |
| clientid/username | `dev:{device_id}` | ✅ 长连接缺省 `dev:{id}`；username 可 UCI 覆盖 |
| clientid 隔离 | 一次性发布不得复用长连接 clientid（MQTT 3.1.1 §3.1.4 会话接管） | ✅ 发布用独立 `pub_clientid`（默认裸 `device_id`，契约 §2.1 legacy 兼容），订阅仍 `dev:{id}`；配置冲突自动自愈并告警 |
| TLS | 8883，只信 CA 链，仅 1.2/1.3 | ✅ `--cafile`、`--tls-version`，无 `--insecure` |
| clean_session | true（不堆离线指令） | ✅ mosquitto 默认 clean session（未加 `-c`） |

## 11. 排障

```sh
# 基本状态
uci show kids-remote
logread -e kids-remote | tail -50
ps | grep -E 'agent.sh|watchdog.sh|mosquitto_sub'
cat /etc/kids-remote/state.json
cat /etc/kids-remote/whitelist.txt
nft list table inet kids_remote

# 时间（ts 偏差/ TLS 都依赖）
date; chronyc tracking 2>/dev/null || ntpctl -s status 2>/dev/null

# 手机/电脑侧验证 retained 在线状态 + 指令闭环（替换 {MQTT_HOST}/{id}）
mosquitto_sub -h {MQTT_HOST} -p 8883 --cafile certs/client-ca.crt --tls-version tlsv1.2 \
  -t 'kids/{id}/status' -C 1
mosquitto_pub -h {MQTT_HOST} -p 8883 --cafile certs/client-ca.crt --tls-version tlsv1.2 \
  -t 'kids/{id}/cmd' -q 1 -m '{"v":1,"id":"8f3c2a1b9d4e4c0f","ts":'$(date +%s)',"action":"quiz.unlock","params":{"minutes":5},"ttl":30}'
mosquitto_sub -h {MQTT_HOST} -p 8883 --cafile certs/client-ca.crt --tls-version tlsv1.2 \
  -t 'kids/{id}/cmd/result' -C 1
```

| 现象 | 排查 |
|---|---|
| 日志 `secret not provisioned` / `CA chain not found` | 未 provision；补 §4/§5 后 restart（fail-closed 不会连接） |
| `authentication/authorisation rejected` + 30s 长退避 | secret/ACL 问题；**先停服务再改**，避免触发 EMQX 锁定 |
| TLS 握手失败 / 证书过期 | CA 链是否误放叶子证书；系统时间是否已 NTP 校准 |
| 指令总回 1003 | 两端时钟偏差 >120s（路由器 NTP / 手机自动时间） |
| 指令回 1002 | 动作不在白名单/APP 版本不匹配；看 `uci show | grep cmd_whitelist` |
| 指令回 1006 | 本地白名单关闭该动作，或 `quiz.extend` 时不在 unlocked |
| 指令回 1005 | nft 执行失败（`nft -f` 报错）或内部错误；手动 `nft -c -f /run/kids-remote/nft/active.nft` 检查 |
| 一直显示离线 | 看 `--will-topic/--will-retain` 是否被 mosquitto_sub 接受（§12）；retained 是否被 LWT 覆盖 |
| APP 状态抖动 / 指令时断时续 | 一次性发布是否复用了长连接 clientid：`uci get kids-remote.main.pub_clientid` 必须为空（裸 ID）或与 `clientid` 不同（§12.1）；配置冲突时 logger 有 `pub_clientid must differ` 告警 |
| 断网后长时间重连 | 指数退避+抖动正常；单设备最大 90s（60×1.5） |

## 12. MQTT 客户端选型：LWT 与 `mosquitto_sub --will-*`

**结论（选型 1，已实现）**：用**单条 `mosquitto_sub` 长连接**同时完成「精确订阅 cmd」与
「注册 LWT」，不需要额外 C 客户端。

依据：`mosquitto_sub(1)` 2.0.x 手册明确提供 will 选项（“WILLS” 节）：
`--will-topic`、`--will-payload`、`--will-qos`、`--will-retain`。已核对 mosquitto **2.0.21**
的 Debian 手册页（[mosquitto_sub(1)](https://manpages.debian.org/trixie/mosquitto-clients/mosquitto_sub.1.en.html)），
OpenWrt 23.05 的 `mosquitto-client-ssl` 为 2.0.x 系列。`agent.sh` 实际参数：

```sh
mosquitto_sub -h "$MQTT_HOST" -p 8883 --cafile "$CA_FILE" --tls-version tlsv1.2 \
  -V mqttv311 -k 45 -q 1 -i "dev:$DEVICE_ID" -u "dev:$DEVICE_ID" -P "$SECRET" \
  -t "kids/$DEVICE_ID/cmd" -v \
  --will-topic "kids/$DEVICE_ID/status" \
  --will-payload '{"v":1,"device_id":"...","online":false,"ts":...}' \
  --will-qos 1 --will-retain
```

- LWT payload 的 `ts` 是**连接时刻**的静态值，APP 以 `online` 字段为准（docs/06 §3.4）；
- 异常断线（进程被杀/断电/网络断）→ broker 代发 offline(retain)；**优雅停止**（SIGTERM/ctrl-c）
  时 mosquitto_sub 正常断开不触发 LWT，`agent.sh` 会显式 publish `online:false`，避免 APP 长期
  误显示在线（docs/06 踩坑 9）。
- LWT 能力自检已接线到 agent 启动（不再只靠手工 `lwt.sh --check`）：`mosquitto_sub --help | grep will-topic`
  不支持时 logger 告警并**继续运行**（仍可收指令/发 result，但异常断线没有 offline LWT，APP 需以
  retained online + 本地超时兜底判断）；运维也可手工 `lwt.sh --check` 复检。

### 12.1 为什么一次性发布用独立 clientid（P0 热修）

MQTT 3.1.1 §3.1.4：broker 收到相同 clientid 的新 CONNECT 时**必须**断开既有会话（会话接管）。
本插件同时需要：

- 一条长连接 `mosquitto_sub -i "dev:{device_id}"`（精确订阅 cmd + 注册 LWT）；
- 每条 result / status 一次性的 `mosquitto_pub` 发布。

若发布复用同一个 clientid，**每发一条 result 就会把订阅连接踢掉** → broker 发 LWT retained
`online:false` → APP 状态抖动；重连窗口（`clean_session=true`，不堆离线指令）内新 cmd 直接丢失，
A19/A20 必然失败。修复：发布连接使用独立的 `pub_clientid`（UCI，默认空 → 裸 `device_id`），
订阅保持 `dev:{device_id}`：

```sh
mosquitto_pub ... -i "KIDS-TEST01" ...        # 一次性发布（pub_clientid）
mosquitto_sub ... -i "dev:KIDS-TEST01" ...    # 长连接订阅（clientid）
```

- 裸 `device_id` 是契约 §2.1 明确兼容的旧端形式：bind-api `classifyDeviceClientId` 记
  `mqtt.auth.legacy_clientid` audit 并放行，**`STRICT_DEVICE_CLIENTID=true` 时也按 legacy 放行**；
- **不要**改成 `dev:{id}:pub`：会被判为 clientid 不匹配，STRICT 模式下拒绝（除非 bind-api 同步
  扩展 `classifyDeviceClientId` 并更新契约）；
- 配置层校验 `pub_clientid != clientid`，冲突时自动回退到裸 ID 并 logger 告警；`mqtt_pub_raw`
  还有二次防御（相同则拒绝发布并报错）；
- 本地 aedes 冒烟（`tests/local-e2e/node_modules/{aedes,mqtt}`）实证：两个不同 clientid 时发布
  不会关闭订阅会话；相同 clientid 时第一会话被 broker 关闭（接管语义）；真机仍需 EMQX 复核（§14.1-11）。

**备选（若目标 OpenWrt 的 mosquitto_sub 实测不支持 `--will-*`，缺失 LWT）**：

| 方案 | 做法 | 代价/风险 |
|---|---|---|
| B. 双进程 | `mosquitto_sub`（订阅，不设 will）+ 一条保持连接的 `mosquitto_pub --will-* -l`（stdin 挂 FIFO 保持连接，退出时关闭触发 LWT） | 多一条 MQTT 连接；需要第二个 clientid（`dev:{id}:lwt`），要确认 EMQX 认证/ACL 接受；运维复杂度上升 |
| C. 自研 C 客户端 | 用 libmosquitto 写最小 agent（CONNACK 回调里发 online、注册 will、自己重连） | 需要编译工具链与维护成本，作为 V2 |

> 不推荐「用 `mosquitto_pub` 每次单独发 offline」：它无法表达“异常断开”，且会与 LWT 状态打架。
> 当前实现按方案 1 交付；真机需按 §14 验证目标固件的 mosquitto 版本与 `--help` 输出。

## 13. 安全设计

- **不 eval / 不拼命令**：payload 解析结果只放 `V_*` 变量；动作分发用固定 `case`；动作脚本以
  固定 `argv` 调用（`--minutes "$V_MINUTES"` / `--cidr "$V_CIDR"`），脚本内部二次校验。
- **动作白名单双层**：内置 `KIDS_KNOWN_ACTIONS` + UCI `cmd_whitelist`（只能收窄）；未知动作 1002，
  被本地关闭 1006。
- **参数白名单**：`minutes` 仅数字且范围受限；`cidr` 只允许 `[A-Za-z0-9.:/-]` 且必须是合法 IPv4/IPv6/CIDR
  （nftables 只能写 IP，不接受域名/任意表达式）。
- **nft 边界（单次 `nft -f` 原子事务 + fail-closed，P1-1 热修）**：
  * 模板渲染到固定候选文件 `/run/kids-remote/nft/active.nft.new`，用**一次 `nft -f` 提交为单个
    netlink 事务**（文件内 `add table` + `flush table` + 规则；白名单用规则内 anonymous set，
    不引入 named set）；
  * `nft -f` 成功后才原子替换审计文件 `active.nft`；**失败时整批回滚**，内核旧规则与旧
    `active.nft` 都保持不变，返回 result `1005`，并回滚本地 state（避免「state 说放行、规则仍锁定」
    或反向漂移）；
  * 失败会置 `/run/kids-remote/apply_failed`，watchdog 每 30s 补偿重试；**不再有「先 delete
    table 再 -f」的 fail-open 窗口**；
  * 白名单在写入与读取两侧都校验，渲染只替换已校验的 IP/CIDR 元素；表名固定 `inet kids_remote`。
- **id 去重**：`/run/kids-remote/recent_ids`（1000 条 / 300s），QoS1 重复投递不重放，回缓存 code。
- **fail-closed**：配置缺 secret/CA、时钟不可信、nft 失败时不会“默认放行”；重启后按持久化状态
  重新下发 nft 规则（默认 locked）。已知残余窗口：**首次上电**若 nft 从未成功应用过（没有旧规则
  可回滚），插件无法凭空构造过滤；init/agent 启动即尝试应用并记 critical 日志，watchdog 持续
  补偿（见 §14.1-5）。
- **日志脱敏**：不打印 secret/payload 原文；mock 测试同时断言日志无 secret。
- 已知风险（沿用 docs/06 §3.4）：`-P` secret 会出现在 `/proc/PID/cmdline`，要求专用运行账号 +
  `hidepid=2` 或私有 mount ns；**不要**在不满足条件的共享机器上使用。
- **凭据不落仓库**：`secret` 默认空、`mqtt.example.com` 为文档示例；真实值只在设备上写。

## 14. 测试

```bash
# 1) 单元/集成（纯 bash + mock，无网络）
cd <repo> && bash router-agent/tests/run-tests.sh     # 预期 PASS=125 FAIL=0，退出码 0

# 2) 真 broker 端到端（aedes + mqtt.js shim，MQTT 协议真实）
cd tests/router-e2e && npm i && npm test              # 预期 PASS=36 FAIL=0，退出码 0

# 3) 无 SDK 的 .ipk 结构打包 + 校验
cd <repo> && node router-agent/tools/build-ipk.mjs && node router-agent/tools/verify-ipk.mjs
                                                      # build 输出 dist/…ipk；verify 预期 PASS=116 FAIL=0

# 4) .ipk 安装/升级/卸载生命周期模拟（临时 rootfs，无 root/无真机）
cd <repo> && node router-agent/tools/simulate-install.mjs   # 预期 PASS=83 FAIL=0

# 5) 题库导入：CSV → questions.json（严格校验；正式部署必须替换默认题库）
cd <repo> && node router-agent/tools/quiz-bank-import.mjs --check router-agent/tests/fixtures/quiz-bank/valid.csv
node router-agent/tools/quiz-bank-import.mjs --out /tmp/questions.json router-agent/tests/fixtures/quiz-bank/valid.csv
                                                      # 输出 0600；非法 fixture 必须 non-zero

# 6) 工具链独立入口（T33）：tests/tool-tests.sh 直接执行会委派唯一权威入口
#    tests/run-tests.sh 并只过滤工具链用例（输出 PASS/FAIL 汇总；失败非零）
cd <repo> && bash router-agent/tests/tool-tests.sh   # 预期 PASS=3 FAIL=0

# 7) 语法自检（发布前）
for f in router-agent/files/usr/lib/kids-remote/*.sh \
         router-agent/files/usr/lib/kids-remote/actions.d/*.sh \
         router-agent/files/etc/init.d/kids-remote \
         router-agent/tests/run-tests.sh router-agent/tests/mocks/*; do
  bash -n "$f" || echo "FAIL $f"
done
```

- **唯一权威入口**：`bash router-agent/tests/run-tests.sh`（CI/全量）。`tests/tool-tests.sh`
  直接执行时委派同一入口并只过滤工具链用例（T33，避免"只定义函数空转"）；被 run-tests source
  时只定义测试函数、不重复执行。
- 测试**纯 bash**，通过 `PATH` 注入 `tests/mocks/`：`mosquitto_sub`、`mosquitto_pub`、`uci`、
  `jsonfilter`、`nft`、`logger`、`ntpd`、`sleep`；**不会**真连 MQTT、不会真跑 nft。
- 覆盖：合法指令闭环（online→订阅→校验→执行→result）、非法 JSON（可解析 id 回 1001，无 id 不 ack）、
  非法 action（1002/1006）、注入字符被拒且 nft 不被调用、ts 偏差/TTL 过期（1003）、
  payload/params 上限、params schema 越权、`id` 重复不重放、忙 1004、认证/授权拒绝的长退避、
  断线退避有上限且抖动有界、quiz 状态机 locked→answering→unlocked→(extend)→到期 locked、
  单调时钟兜底、nft 只以固定候选路径 `-f` 调用且参数不拼接、result code 映射、离线/在线 retained 状态、
  watchdog 到期重锁、secret 不泄漏、语法与动作白名单一致性；
  **P0**：mock 断言长连接 `-i dev:{id}` 与一次性发布 `-i {device_id}` 必须不同（含 `pub_clientid`
  自定义生效、误配相同值时配置层自愈告警）；**P1-1**：`nft -f` 失败时旧 `active.nft`/旧规则不变、
  不调用 delete、state 回滚、`apply_failed` 标记 + watchdog 补偿重试成功；**P1-2**：`quiz.disable`
  落为 unlocked/quiz_enabled=0/不限时且 nft 为放行规则（docs/06 §2.1 冻结语义）。
- mock 是**简化实现**（尤其 `jsonfilter` 只支持本插件用到的表达式），真机行为以 OpenWrt 包为准。

### 14.1 未验证项（必须在真机/联调阶段验证）

1. **真机运行**：OpenWrt 23.05 各型号（procd 启动、`/run` 可写、nftables 内核版本/能力）。
2. **OpenWrt SDK 构建**：本仓库环境无 SDK/make，`.ipk` 未实际构建/安装过（Makefile 按规范编写）。
3. **LWT 真实行为**：目标固件 `mosquitto_sub` 是否接受 `--will-*`（`lwt.sh --check`）；拔网线/断电/
   进程被杀三种断线方式 LWT 是否正确；优雅停机的显式 offline 是否覆盖 retained。
4. **EMQX `deny_action=disconnect` 行为**：精确主题订阅被 ACL 拒绝时的断开/重连表现与告警日志。
5. **nftables 原子事务与规则语义**：目标 nft 版本（OpenWrt 23.05 约 1.0.x）对单文件
   `add table`/`flush table`/`add chain` 的幂等与事务行为、`inet kids_remote` 在 true 网桥/NAT/多 WAN/
   硬件加速场景是否覆盖全部转发；首次上电从未成功应用时无旧规则可回滚（残余 fail-open 窗口，见 §13）。
6. **多 LAN 终端/按设备组放行**：MVP 对整个 forward 链生效（单家庭路由器假设），设备分组是 V2。
7. **NTP 依赖**：目标固件用 chrony 还是 busybox/openntpd；`ntpd -q` 一次性校时参数是否可用
   （代码已按 best-effort 处理，失败时用单调时间兜底并在日志告警）。
8. **本地答题页（M4b）**：`tests/run-tests.sh` 用 mock 环境直接运行 CGI（GET/POST/令牌/限速/
   题库错误/captive 渲染均本地覆盖），但**真机 uhttpd `-x /cgi-bin` CGI 行为、真浏览器兼容、
   真 nft `fib`/nat redirect** 未验证（详见 §15.10）。
9. **可选心跳**：docs/06 提到可选的 60s QoS0 心跳未实现（当前仅在连接成功/停止/重连时发布 status）。
10. **IPv4-mapped IPv6**（`::ffff:192.0.2.1`）不在 `valid_cidr` 支持范围（白名单请用纯 IPv4/IPv6）。
11. **P0 复验（真机/EMQX）**：连续下发多条 cmd，确认 result 发布期间 `kids/{id}/cmd` 订阅不被断、
    retained `online` 不抖动；确认默认裸 `pub_clientid` 在 `STRICT_DEVICE_CLIENTID=true` 下被
    legacy 放行（aedes 冒烟只验证 MQTT 会话语义，不覆盖 EMQX 认证回调）。
12. **quiz.disable 语义联调**：docs/06 §2.1 已冻结为「关闭答题模式=直接放行」；APP 动作文案
    （`CommandCatalog`）与 A20 验收预期需对齐（本插件按冻结语义实现）。
13. **真机 opkg 安装/升级/卸载**：`tools/build-ipk.mjs` 只证明 ar+tar 结构、控制字段与文件清单
    可被 opkg 解析（102 项校验）、与 Makefile/文件树一致；**未在真 OpenWrt 上 `opkg install`**，
    依赖解析、postinst 执行、conffiles 冲突、sysupgrade 保留、卸载/回滚均需真机验证。
14. **真 broker 联调台的边界**：`tests/router-e2e` 覆盖 MQTT 会话语义与 agent 代码路径（36 条），
    但明文 TCP、aedes 简化鉴权/ACL；真 TLS/8883、EMQX `/mqtt/auth`、`/mqtt/acl`、
    `deny_action=disconnect`、CF 灰云、真 nftables 内核行为仍需 staging/真机（见
    `tests/router-e2e/README.md` §5 差异表）。
15. **答题页真机验收**：uhttpd 独立实例/8080/LAN-only、CGI 并发与 `Status:` 头、iOS/Android/微信
    浏览器页面、`openssl-util` 可用性、root CGI 风险；见 §15.10。
16. **captive redirect 真机验收**：`fib daddr type != local` + nat prerouting redirect 与现有
    firewall zone/redirect 的交互；默认关闭时无任何 redirect（本地已断言）；DNS 劫持属 V2。
17. **T39 本地 APP API 真机验收**：uhttpd 是否透传 `Authorization: Bearer`、APP 实机配对/指令/回执、
    802.11 客户端 MAC 反查（`/proc/net/arp`/`ip neigh`）在目标固件是否可用、配对限速真实并发表现；
    LAN HTTP 明文与 token 长期不过期属已知残余风险（§15.13）。
18. **T39 年级同步/题库真机验收**：云端 MQTT `quiz.grade.set` 下发、`grades.map` 持久化/sysupgrade、
    多设备 MAC→年级匹配、镜像 `bank-mode=production` + banks 600 端到端出题。
21. **T49b/v1.8 未验证项**：真机 nft anonymous set/内核版本与高并发策略替换、ubus/nlbwmon/conntrack 按 IP 统计口径、dnsmasq 重启/片段安装对现有 DNS 的影响、真实 WiFi 客户端接入/夜间判定（时区）、真机 sysupgrade 保配置与失败救援/回滚、Ed25519 公钥分发与云端 manifest 联调、OTA 下载中断/断电/空间不足、入网设备流量对应用/类别归属准确性、DoH/VPN 绕过（已知边界）。
20. **T49a/v1.8 未验证项**：真机 iOS/Android/Windows CNA 弹门户与 HTTPS 探测回退、真机 uhttpd 透传/超时、设备 JWT/exam API 云端联调、AES-256-GCM 解密在目标 OpenWrt openssl 版本与 busybox awk 的 GHASH 兼容、paper_token 云端语义对齐、低端机 10 题页面性能；浏览器只本地测试（无真机浏览器自动化）。
19. **T39 镜像构建未执行**：`build-image.sh` 需 ImageBuilder + 网络 + python3；本机无 python3/未执行，
    仅 `bash -n` 与静态引用检查；产线需在构建机实跑 x86_64/ARM 目标并验证镜像/尺寸/sysupgrade。

### 14.2 真 broker 端到端联调（`tests/router-e2e/`，36 条断言）

在没有 docker / 没有真 EMQX / 没有真机的条件下，用 **真实 MQTT 协议** 跑通 agent：

- 组成：`aedes 1.0.2` 本地 broker + `shims/{mosquitto_sub,mosquitto_pub}`（Node 参数兼容层，
  内部 mqtt.js 连 aedes）+ 原样运行 `agent.sh`；`uci/jsonfilter/nft/logger/ntpd/sleep` 仍为 mock。
- 运行：`cd tests/router-e2e && npm i && npm test` → 预期 **PASS=36 FAIL=0**（退出码 0）。
- 覆盖：上线 retained online / 精确订阅（无通配）/ 正常指令闭环（result QoS1 不 retain、id 配对）/
  **P0 回归**（连续 3 条 result 后订阅不断、仍收下一条 cmd、无虚假 LWT）/
  非法指令（1002/1003/1001，均不执行不改 state）/ **kill -9 进程组 → broker 发 retained offline（LWT）**
  → 重启恢复 online → 指令继续可用 / SIGTERM 优雅停机显式 offline / quiz.disable 冻结语义 /
  secret 不落日志。
- **不能替代**：明文 TCP（无 TLS/8883）、aedes 简化鉴权/ACL（真 EMQX 由 bind-api 回调判定）、
  真 nftables 内核规则、真 opkg/procd。差异表与实现细节见
  [`tests/router-e2e/README.md`](../tests/router-e2e/README.md) §5。
- 联调发现（非缺陷，A20 真机注意）：agent 先发 retained online、随后才完成 `mosquitto_sub` 订阅（双连接
  设计）；APP 若在 online 后毫秒级窗口内立即下发 cmd，且 `clean_session=true`（不堆离线指令），
  该条 cmd 可能丢失。harness 用「等 broker 侧 SUBACK 再发 cmd」规避；APP 侧已有 result 超时 +
  同 id 重试兜底，真机验收时建议同样等待/重试。

### 14.3 无 OpenWrt SDK 的 .ipk 结构打包与校验（`tools/`，102 项校验）

本机没有 OpenWrt SDK/make，无法执行官方 `make package/kids-remote/compile`；`tools/` 用 Node
直接生成 deb 格式 .ipk 并解析校验（**不是**官方构建替代品，只证明结构可被 opkg 解析）：

```bash
cd <repo>
node router-agent/tools/build-ipk.mjs     # 产物 router-agent/dist/kids-remote_<ver>-<rel>_all.ipk
node router-agent/tools/verify-ipk.mjs    # 解析校验 → 预期 PASS=116 FAIL=0，退出码 0
```

- `build-ipk.mjs`：从 `Makefile` 解析 Package/Version/Depends/Description/conffiles 与
  postinst/prerm/postrm（还原 `$$` 转义，与官方 package 定义同源）；把 `files/` 映射成 data.tar
  标准路径并保留可执行位（UCI config=0600、init.d/agent/actions=0755、nft=0644），生成
  `ar(debian-binary + control.tar.gz + data.tar.gz)`；固定 mtime，**构建可复现**（同内容同 sha256）。
- `verify-ipk.mjs`：ar 魔数/成员/顺序/长度、debian-binary=2.0、tar 校验和与条目、control 字段、
  conffiles、控制脚本可执行位与单个 shebang、data 文件集与 `files/` 逐字节一致、权限、无路径穿越、
  无测试/工具文件入包、无私钥/云密钥/真实 secret（占位 secret 必须为空）。
- **边界**：结构解析通过 ≠ 真机可安装；真 `opkg install`、依赖解析、postinst/conffiles、
  sysupgrade 保留、卸载回滚仍属 §14.1-13 未验证项。产物 `dist/` 已被根 `.gitignore` 忽略，不入库。

### 14.4 .ipk 安装/升级/卸载模拟（`tools/simulate-install.mjs`，71 项断言）

无 root / 无 OpenWrt 设备时，用临时 rootfs 模拟 opkg 生命周期（postinst/prerm/postrm 支持
`KIDS_SIM_ROOT` 测试根：生产环境该变量为空，路径与行为完全不变）：

```bash
cd <repo> && node router-agent/tools/simulate-install.mjs   # 预期 PASS=83 FAIL=0
```

覆盖：
- **安装**：解析 ar/control/data → 解包 rootfs → 校验文件树与权限（UCI config 600、
  init.d/agent/actions/CGI 755、题库 600、quiz.key 不入包）、写入 opkg info（control/list/conffiles）；
  执行 postinst：目录 700/755、sysupgrade 登记 2 条、quiz.key 随机生成 64 hex 600、init.d enable。
- **幂等**：postinst 连续执行两次 → sysupgrade 行不重复、quiz.key **不被覆盖**、enable 正常。
- **升级**：模拟用户修改 config/题库/写 state.json → 重放新包 data：
  conffiles（config、题库）保留用户内容，非 conffile 文件被新包覆盖；state.json/quiz.key 保留；
  postinst 再执行仍幂等。
- **卸载**：prerm 调用 init.d stop/disable（可观测 stub）；postrm 递归清理 `/run/kids-remote`，
  保留 `/etc/kids-remote` 与 conffiles；`IPKG_INSTROOT` 非空时 postinst 跳过（镜像构建守卫）。
- **边界**：模拟不等于真机验证；真机 opkg install/upgrade/remove、procd 启停、sysupgrade 保留
  仍需设备（§14.1-13）。临时 rootfs 放在仓库内 `.sim-rootfs-*`（/tmp 可能是 noexec，会让
  shell 的 `[ -x ]` 误判）；该目录被 `.gitignore` 忽略，运行结束自动清理。

### 14.5 题库导入工具（`tools/quiz-bank-import.mjs`）

把家长/运营维护的 CSV 题库转换为 `questions.json`（严格校验，输出 0600）：

```bash
# 只校验
node router-agent/tools/quiz-bank-import.mjs --check <input.csv> [--min-questions 6]
# 生成（默认拒绝覆盖已有文件；--force 覆盖）
node router-agent/tools/quiz-bank-import.mjs --out questions.json <input.csv>
```

- CSV 列：`question,optionA,optionB,optionC,optionD,answer[,id]`（表头可省略；id 省略时自动
  `q1..qN`）；answer 仅 A-D（小写自动转大写）。
- 校验：UTF-8（拒绝乱码）、控制字符/换行、question ≤600 字节、选项非空且 ≤300 字节、id
  `[a-z0-9]{1,16}` 唯一、题干去重、题数 [min-questions, 200]（默认 ≥6）；失败不写文件。
- 日志只含行号/规则，**不回显答案/选项/题干**；输出提示 0600 并提醒正式部署替换默认题库。
- **原子写（T33）**：同目录临时文件（创建即 0600）→ write+fsync → rename 原子替换；失败清理
  临时文件且**原输出文件不变**（不会有 0644/半写窗口）；测试覆盖覆盖写成功、失败保留原文件、
  无临时残留。
- fixture：`tests/fixtures/quiz-bank/{valid,valid-noheader}.csv` 与 9 个非法样例
  （答案越界/重复 id/重复题干/空选项/控制字符/超长/题数不足/CSV 语法/非 UTF-8），
  由 `tests/tool-tests.sh` 回归（含 quiz.sh jsonfilter 路径/CGI 出题集成）。

## 15. 本地答题页 / 题库（M4b，默认关闭；task-19 + T23 加固）

> 代码：`files/usr/share/kids-remote/cgi-bin/quiz`（真实 CGI，docroot 外）+
> `files/usr/share/kids-remote/www/`（静态页，docroot）+ `files/usr/lib/kids-remote/quiz.sh`
> （HMAC/判题/限速逻辑）+ `files/etc/kids-remote/questions.json`（服务端题库，含答案）。
> 默认 `quiz_portal_enabled=0`：**升级不改变行为**，且不启动 uhttpd。

### 15.1 功能与边界

- 孩子连上 Wi-Fi 被 nftables 锁定后，用浏览器打开 `http://<路由器 LAN IP>:8080/` 答题；
- 题目/答案/判题/会话全部在路由器本地完成（答案只在 0600 的 `questions.json` 服务端；
  GET 响应与 www 静态资源中**不含 answer 字段**）；
- 答对 ≥ `quiz_questions_required` 题后，CGI **调用受控动作** `actions.d/quiz.unlock.sh
  --minutes N`（见 15.5）→ `unlocked`：nft 原子替换为 allowed 规则；到期由 agent/watchdog
  自动回 locked；
- 家长 APP 侧的 MQTT 动作（quiz.enable/unlock/extend/net.*）不受影响，两条控制路径都落到
  同一状态机（state.json）与同一 nft 规则；
- 不改变系统 uhttpd 配置：init.d 用**独立 uhttpd 进程**（`-f -p 8080`）仅在 portal 开启时启动。

### 15.2 启用步骤

```sh
# 1) 打开开关（默认 0）
uci set kids-remote.main.quiz_portal_enabled='1'
# 可选：监听地址 / 端口 / 每轮题数 / 通过题数 / 放行分钟
uci set kids-remote.main.quiz_portal_bind='192.168.1.1'   # 默认 0.0.0.0；建议 LAN IP
uci set kids-remote.main.quiz_portal_port='8080'
uci set kids-remote.main.quiz_questions_per_round='5'
uci set kids-remote.main.quiz_questions_required='5'      # 默认 5：5 题全对才放行
uci set kids-remote.main.quiz_unlock_minutes='15'
uci commit kids-remote
# 2) 应用（reload 重启实例，并按新配置决定是否起 portal）
/etc/init.d/kids-remote reload
# 3) 确认
logread -e kids-remote | tail -20      # 出现 "quiz portal bind=... enabled"
netstat -lntp | grep ':8080'          # 独立 uhttpd 进程（生成的 /var/run/kids-remote/uhttpd.conf）
```

- **监听地址** `quiz_portal_bind` 默认 `0.0.0.0`（所有接口）；生产建议改为路由器 LAN IP，
  并配合防火墙只允许 LAN→设备 8080。OpenWrt 默认防火墙 WAN 侧 input=REJECT，但**不要把
  8080 暴露到公网**；如需显式限制，在 `/etc/config/firewall` 仅放行 LAN zone 到设备端口。
- init.d 生成独立 `/var/run/kids-remote/uhttpd.conf`（`uhttpd -f -c`），**不改系统
  /etc/config/uhttpd**；配置里同时启用 `no_symlinks`、超时/连接数上限。
- 升级时 `/etc/config/kids-remote` 是 conffiles，已开启的 portal 继续生效；题库同为 conffiles。
- **上线必做（P1-1）**：默认题库答案随包公开，必须用 `tools/quiz-bank-import.mjs` 导入自建题库后
  `uci set kids-remote.main.quiz_bank_customized='1'`，并保持 `quiz_allow_default_bank=0`；
  未替换时 portal 返回 503 `bank_not_customized`（绝不放行）。
- 关闭：`uci set kids-remote.main.quiz_portal_enabled='0'; uci commit; /etc/init.d/kids-remote reload`。

### 15.3 题库格式（`/etc/kids-remote/questions.json`，默认 8 题随机抽 5 题）

```json
{
  "version": 1,
  "questions": [
    {"id": "q1", "text": "题干（单行）", "options": ["选项A", "选项B", "选项C", "选项D"], "answer": "C"}
  ]
}
```

| 规则 | 说明 |
|---|---|
| `version` | 必须为 `1` |
| `questions` | 1..200 题；`id` 唯一，`[a-z0-9]{1,16}` |
| `text` | 非空单行（≤600 字节）；含换行会被拒绝（防破坏 JSON 响应） |
| `options` | **恰好 4 个**，每个 ≤300 字节；下标 0..3 对应 A..D |
| `answer` | `A`/`B`/`C`/`D` 之一；**仅服务端判题读取，绝不下发** |
| 文件权限 | 0600（含答案）；postinst / uci-defaults 收紧；包内为 conffiles |
| 修改题库 | 直接编辑文件即可（每次请求重新读取，无需重启服务） |
| 题目数 < 通过阈值 | GET 返回 503 `bank_too_small`（可读错误，不放行） |

- 默认口径：题库 8 题、每轮**随机抽 5 题**、`quiz_questions_required=5` → **5 题全对才放行**
  （猜中率 1/1024；可用 `quiz_questions_required` 调低，但会降低防猜强度）。
- 题库可用 `tools/quiz-bank-import.mjs` 从 CSV 生成（见 §14.5；输出 0600）；导入后放到
  `quiz_portal_questions_file` 指向的路径即可。
- ⚠️ **默认题库答案随包公开（示例性质）**：`questions.json` 随 ipk 发布，任何拿到包的人都能
  看到答案；**正式部署必须替换题目与答案**（`quiz_portal_questions_file` 指向自己的题库文件，
  或用 provision 流程下发），并保持文件 0600。
- 🔒 **P1-1 默认题库门禁（docs/104）**：portal 在 GET/POST 前校验题库与随包默认参考副本
  `/usr/share/kids-remote/questions.default.json`（sha256/字节比对）：
  - `quiz_allow_default_bank=0`（默认）时，必须 **`quiz_bank_customized=1` 且题库内容 ≠ 默认**
    才允许出题/判题；否则返回 503 `bank_not_customized`，**绝不放行**（防止未换题库即被绕过）。
  - 只把 `quiz_bank_customized` 置 1 而不换题库仍会被拒绝（双重条件）。
  - `quiz_allow_default_bank=1` 仅用于演示环境（默认 0，正式部署必须保持 0）。
  - 上线检查单：①`quiz-bank-import` 导入自建题库到 0600 文件；②`uci set ... quiz_bank_customized=1`；
    ③确认 `quiz_allow_default_bank=0`；④访问 portal 验证 GET 不再 503。

### 15.4 参数（UCI；全部经范围校验，非法值回默认）

| 选项 | 默认 | 说明 |
|---|---|---|
| `quiz_portal_enabled` | `0` | 总开关；0 时 init.d 不启动 uhttpd，且 CGI 自身 403（双重 fail-closed） |
| `quiz_portal_bind` | `0.0.0.0` | 独立 uhttpd 监听地址（建议 LAN IP；见 15.2） |
| `quiz_portal_port` | `8080` | 独立 uhttpd 端口（1024–65535） |
| `quiz_portal_questions_file` | `/etc/kids-remote/questions.json` | 题库绝对路径 |
| `quiz_key_file` | `/etc/kids-remote/quiz.key` | HMAC 密钥路径（600；postinst 随机生成，不入包） |
| `quiz_bank_customized` | `0` | P1-1：管理员确认已替换自建题库；=1 且题库 ≠ 默认 才允许放行 |
| `quiz_allow_default_bank` | `0` | 仅演示：允许随包默认题库（正式部署必须 0） |
| `quiz_default_questions_file` | `/usr/share/kids-remote/questions.default.json` | 随包默认题库参考副本（只读，用于比对） |
| `quiz_questions_per_round` | `5` | 每轮出题数（1–20，且 ≤ 题库总数） |
| `quiz_questions_required` | `5` | 通过阈值（1..每轮题数；默认 5/5 全对，降低猜中率） |
| `quiz_unlock_minutes` | `15` | 通过后放行分钟（≤ `max_unlock_minutes`） |
| `quiz_token_ttl` | `300` | 会话令牌有效期秒（30–900） |
| `quiz_rate_max_fails` | `10` | 每失败桶（IPv4 地址 / IPv6 /64）窗口上限（1–100） |
| `quiz_rate_window` | `300` | 失败统计窗口秒（30–3600） |
| `quiz_get_max_requests` | `60` | GET 出题软限速：每桶窗口内最多请求数（1–1000） |
| `quiz_get_window` | `60` | GET 软限速窗口秒（10–3600） |
| `quiz_global_max_fails` | `30` | 全局失败桶上限（跨 IP，防分布式换 IP；1–1000） |
| `quiz_global_window` | `600` | 全局失败窗口秒（60–3600） |
| `quiz_lock_fails` | `10` | 连续失败锁定阈值（1–100） |
| `quiz_lock_window` | `600` | 连续失败统计窗口秒（60–3600） |
| `quiz_lock_minutes` | `30` | 触发后锁定分钟数（1–1440；期间 GET/POST 均 429，绝不放行） |
| `quiz_captive_redirect` | `0` | 可选 captive redirect（见 15.7） |
| `quiz_captive_if` | `br-lan` | captive redirect 匹配的 LAN 接口名 |

### 15.5 通过后如何放行（二选一：选择调用受控动作）

**选择：调用受控内部动作** `actions.d/quiz.unlock.sh --minutes N`，而不是 CGI 直接
`state_set_unlocked` + 应用 nft。理由：

1. 动作脚本内部走 `state_snapshot → state_set_unlocked → state_policy_commit`，与 APP 远程放行
   完全同一条路径（状态机校验、原子 nft 候选文件、失败回滚、`apply_failed` 标记与 watchdog 补偿）；
2. 少一条「CGI 直接写 state/nft」的旁路，安全边界更小（CGI 只负责判题，不碰策略实现）；
3. 时长只来自服务端 UCI + 固定 `--minutes` argv，不接受用户输入拼命令。

动作失败（state/nft 内部错误）时 CGI 返回 500 `unlock_failed`（不放行、不泄露细节）。
默认「5 题全对」才走到该动作；未达阈值只记失败并返回 `not_passed`。

**P1-3 放行边界（docs/104）**：portal 调用动作时固定追加 `--from-portal`，动作在**状态锁内
原子校验** `quiz_enabled=1` 且 `state ∈ {locked, answering}` 才允许解锁；否则退出 1006，
CGI 返回 409 `unlock_denied`（并发忙时 1004 同样按拒绝处理）。语义：

- **家长「立即断网」是权威**：`net.block` 现在同时置 `quiz_enabled=0` + `locked`；此后本地答题
  即使全对也不能撤销断网（动作拒绝，状态保持 locked）。
- `quiz.enable` 恢复 `quiz_enabled=1`（locked → answering）后，portal 才能再次放行。
- **APP 远程 unlock 不受影响**：不带 `--from-portal`，保持「家长可随时放行」语义（即使
  `quiz_enabled=0` 也可远程解锁）。

### 15.6 安全设计

| 风险 | 措施 |
|---|---|
| 篡改/伪造会话 | HMAC-SHA256（`openssl-util`，密钥 `quiz.key` 32 字节随机 600）：令牌 `v1.<issued>.<expires>.<nonce>.<qids>.<sig>`；签名覆盖版本/时间/一次性 nonce/**本轮题目 id**（防换题/伪造）；TTL 默认 300s；`issued/expires` 范围校验 |
| 重放/并发双提交 | nonce 用 **`mkdir` 原子占位**（`/run/kids-remote/quiz_used/<expires>.<nonce>`，700 目录）；同一令牌二次提交 → 409 `token_reused`；mkdir 失败（权限/IO）→ **fail-closed** 500 `nonce_unavailable`（绝不放行） |
| 无限刷题 | ① 失败桶按 **IPv4 地址 / IPv6 `/64` 前缀**聚合（换后 64 位地址不能清零计数）；② 每桶滑动窗口 429；③ **全局失败桶**（默认 30 次/10min，跨 IP 防分布式）；④ **GET 出题软限速**（默认 60 次/60s，防刷题池探测）；⑤ **连续失败锁定**（默认 10 次/10min → 锁 30min，期间 GET/POST 均 429，绝不放行）；全部 `/run` 下 600/700 |
| 限速/动作锁（P1-2 + T33） | GET/POST 的「检查窗口 + 记录失败」在同一 **原子 mkdir 锁**临界区内串行；锁文件记录 `started`（mtime）与持有者 `pid`，**陈旧判定 = mtime 超时 且 `kill -0` 失败**（长 POST 的 pid 存活时绝不抢占，按 fail-closed 等待/503 `lock_unavailable`）；动作锁同规则（`KIDS_LOCK_STALE`，默认 120s）。uhttpd 32 并发下计数不放大；测试覆盖 pid 不存在可抢、pid 存活不抢、新锁 pid 已死也不抢（未超时） |
| 随机性 | 抽题 Fisher-Yates 使用 **`/dev/urandom`**（`od -An -N128 -tu1`）而非 `srand()`；随机源不可用 → 503 `random_unavailable`（fail-closed） |
| 答案泄露 | ① 答案只在 0600 题库；GET 响应/HTML/JS 无 answer 字段；错误不返回题号/答案；② **P1-1 默认题库门禁**：题库与随包默认参考副本字节一致（且已置 `quiz_bank_customized=1` 也不行）→ 503 `bank_not_customized`，GET/POST 都绝不放行；③ 默认题库随包公开（示例），正式部署必须换题库/答案并置 `quiz_bank_customized=1`（§15.3） |
| jsonfilter argv 泄露答案（P2-1，已修） | 题库解析改用 `jsonfilter -i <文件>`（不再 `-s "$QUIZ_BANK_JSON"`）；子进程 argv 只含文件路径与表达式，测试用 mock 记录 argv 断言不含 answer/题干/选项内容 |
| 注入 | 请求体 ≤1KB；Content-Type 白名单；JSON 只允许 `[A-Za-z0-9{}":,._-]` 且**重建比对**（拒绝多余字段）；题号/选项字母/长度严格校验；无 `eval`、无命令拼接；令牌/答案只作数据 |
| 敏感信息 | 错误只回固定 code（`portal_disabled`/`invalid_token`/`locked_out`/…），不含内部路径；日志不打印 key/答案；页面 CSP `default-src 'self'`、无外链 |
| 权限 / 监听面 | CGI 以 root 运行（uhttpd 默认）→ 严格输入校验 + 独立端口 + `quiz_portal_bind`（默认 `0.0.0.0`，建议 LAN IP）+ 防火墙仅 LAN；独立 uhttpd 配置启用 `no_symlinks`/超时/连接数上限；quiz.key/题库/限速文件均 600、目录 700 |
| 会话密钥 | postinst / uci-defaults 用 `openssl rand -hex 32`（无则 `/dev/urandom`）生成，权限 600，绝不入包/日志 |
| HMAC key 的 argv 暴露（已知残余风险） | `openssl dgst -macopt hexkey:<key>` 会使 key 在**毫秒级窗口**内出现在 `/proc/<pid>/cmdline`；该文件默认权限 **0444（world-readable）**，因此共享/多用户路由器上任何本地用户都可读取（不只 root/同 uid）。缓解：uhttpd/CGI 以 root 运行且窗口极短；**强烈建议 `/proc` 使用 `hidepid=2`**（`mount -o remount,hidepid=2 /proc`，或固件默认/内核参数），并避免在路由器上运行不受信任的本地程序；openssl CLI 无「从文件读 HMAC key」选项，故此窗口无法完全消除（写入 README 残余风险） |
| 其它残余风险（P3，已评估） | ① HMAC 签名比较为 shell 字符串比较（非严格常量时间；64 hex、网络时序噪声下利用难度高）；② `/run` 下 GET/全局失败桶/锁定/used-nonce 文件在**收到请求时才 prune**，长期无请求会短暂保留过期条目（tmpfs 重启即清）；③ `quiz_portal_bind` 默认 `0.0.0.0`，下限未做接口白名单（依赖 LAN/防火墙配置）；④ 默认题库答案公开（部署必须替换，已由 P1-1 门禁强制）；⑤ 锁 pid 复用/权限不足时 `kill -0` 可能误判（偏 fail-closed：可能延迟抢占）；rename 原子写要求输出与临时文件同一文件系统（同目录，满足），不额外 fsync 目录（掉电极端场景可能丢新文件但不会半写） |

### 15.7 可选 captive redirect（默认关）

默认 `quiz_captive_redirect=0`：**没有任何 redirect 规则**（测试断言）。开启后，仅
`locked/answering` 态的 blocked 规则集追加（`state.sh` 按 UCI 渲染）：

```
add chain inet kids_remote captive { type nat hook prerouting priority dstnat; policy accept; }
add rule inet kids_remote captive iifname "<quiz_captive_if>" tcp dport 80 \
    fib daddr type != local redirect to :<quiz_portal_port>
```

- 只影响 LAN 进入、去往**非本机**地址的 tcp/80（`fib daddr type != local` 避免劫持访问路由器
  管理页）；HTTPS/其它端口不受影响；放行态（allowed）不残留 redirect；
- **守卫（T23）**：`quiz_captive_redirect=1` 但 `quiz_portal_enabled=0` 时**不渲染任何 redirect**
  （否则 LAN→外网 tcp/80 被重定向到未启动的 8080，形成黑洞），只记 WARN 并忽略该配置；
- 风险/限制：不做 DNS 劫持（DNS 属 V2）；加密/伪装流量不保证提示；LAN 内其它 80 服务可能受
  影响；nft `fib` 表达式需真机验证（§15.10）；
- 开启：`uci set kids-remote.main.quiz_captive_redirect='1'; uci commit; /etc/init.d/kids-remote reload`。

### 15.8 sysupgrade / 卸载 / 密钥轮换

- `/etc/kids-remote/` 已在 postinst 登记 `/etc/sysupgrade.conf`：`quiz.key`、题库、CA 链、state
  均保留；`/etc/config/kids-remote` 与 `/etc/kids-remote/questions.json` 是 conffiles，升级保留
  用户修改（题库文件被用户改过时 opkg 不覆盖）。
- 怀疑 `quiz.key` 泄露 / 需要轮换：删除后手工重建并重启（uci-defaults 只在安装/升级时跑）：

  ```sh
  rm -f /etc/kids-remote/quiz.key
  openssl rand -hex 32 > /etc/kids-remote/quiz.key 2>/dev/null || \
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > /etc/kids-remote/quiz.key
  chmod 600 /etc/kids-remote/quiz.key
  /etc/init.d/kids-remote restart
  ```

  密钥缺失时 CGI fail-closed（503 `crypto_unavailable`），不会用空密钥签名。
- 卸载插件：`opkg remove kids-remote` 不删除 conffiles 与 `/etc/kids-remote/`；彻底清理见 §8。

### 15.9 家长 / 孩子使用说明（简版，可截图给用户）

1. 连上家里 Wi-Fi 若不能上网，用手机浏览器打开 `http://<路由器 LAN IP>:8080/`；
2. 每轮 5 题，**5 题全对**才通过（默认口径；管理员可调 `quiz_questions_required`）；
   通过后放行 15 分钟（管理员可改）；
3. 答错点「重新出题」再来一轮；连续失败过多会提示「稍后再试」并临时锁定 30 分钟；
4. 时间用完会自动重新锁定，需要再答一轮。

### 15.10 未验证项（真机/真浏览器必须验证）

1. 真机 uhttpd 以 `-f -c /var/run/kids-remote/uhttpd.conf` 运行、`listen_http`/`cgi_prefix`
   解析、`Status:` 头透传、CGI 并发/超时；绑定地址（`quiz_portal_bind` IPv4/IPv6）行为；
2. 真浏览器（iOS Safari / Android Chrome / 微信内置）布局与 `fetch` 兼容性；
3. 真 nftables `fib daddr type != local` 与 nat prerouting redirect 行为（含与既有 firewall
   zone/redirect 的优先级）；captive 关闭/portal 关闭时无规则（本地已断言）；
4. 目标固件上的 `uhttpd` / `openssl-util` 依赖可安装、openssl 3 `-mac HMAC -macopt hexkey:` 行为；
5. CGI 以 root 运行的权限/风险验收；LAN-only / 防火墙策略；`/proc` `hidepid=2` 加固是否可落地
   （缓解 HMAC key 毫秒级 argv 暴露，见 §15.6）；
6. 限速加固的真机行为：IPv6 `/64` 聚合在真实 LAN/双栈/NAT 下是否符合预期、全局桶/锁定阈值在
   多设备家庭中的误伤面（默认 30/10min、10 次/10min→30min 可按需调整）；
7. 默认题库（含答案）随包公开的部署风险：正式环境必须替换题库并保持 0600；
8. DNS 劫持提示页、HTTPS 证书提示、按终端分组放行均属 V2（未实现）；
9. 高并发/内存（每请求 fork uci/jsonfilter/openssl/od）在低端路由器上的表现；
10. T29 新行为真机验收：默认题库参考副本升级/替换后的门禁（`bank_not_customized`）、
    `net.block` 置 quiz_enabled=0 后 portal 拒绝与 APP 远程 unlock 并存、`--from-portal` 与
    agent 动作锁的真实并发、uhttpd 32 并发下限速计数、`jsonfilter -i` 在设备版本上的行为；
11. `/proc` 默认 0444 的 HMAC key 暴露窗口：需在目标固件验证 `hidepid=2` 是否可落地
    （见 §15.6 残余风险）。

### 15.11 测试

```bash
bash router-agent/tests/run-tests.sh     # 125 用例（54 基础 + 30 quiz portal + 4 工具链 + 2 锁 + 6 T39 + 14 T49a + 15 T49b）
```

portal 用例覆盖：默认关闭 403、GET 无 answer/令牌绑定题目、正确答案 → quiz.unlock →
state unlocked + nft allowed、错误答案不解锁 + 限速文件 600、HMAC 篡改/过期/重放、
body 超限/错误 Content-Type/方法、非法参数、429 限速与窗口恢复、题库缺失/损坏/过小、
quiz.key 缺失 fail-closed、captive redirect 默认无/开启有/放行态无、静态资源/init.d/Makefile
接线、默认题库 JSON 合法性；**T23 加固**：默认 required=5（4/5 不放行、5/5 放行）、
IPv6 同 `/64` 不同后 64 位共享失败桶并触发锁定、全局失败桶跨 IP 429、GET 软限速 429+窗口恢复、
连续失败 3 次→锁 30min（期间正确答案也拒绝，到期恢复）、captive=1/portal=0 无 redirect+WARN、
nonce 存储失败 fail-closed、随机源失败 fail-closed、`quiz_portal_bind` 默认与 init.d 生成配置；
**T29 安全加固（docs/104）**：默认题库未替换 → 503 `bank_not_customized`（含"只置
quiz_bank_customized 不换题库仍拒绝"）、显式 `quiz_allow_default_bank=1` 演示、自定义题库正常放行、
`net.block` 置 quiz_enabled=0 后答题不放行且 APP 远程 unlock 不受影响、`quiz.enable` 恢复后可放行、
10 路并发错答计数精确（=锁定阈值、无放大、无 500）、jsonfilter argv 不含答案、required 缺项兜底 5。


### 15.12 年级题库同步（T39，`quiz.grade.set`）

家长在 APP 选年级 → 云端 MQTT 下发 `quiz.grade.set` → 路由器动作写 `/etc/kids-remote/grades.map`
→ 答题页按客户端 MAC 选对应年级题库。设计见 docs/grade-sync-v1.md。

```
# 指令参数（MQTT / 本地 API 共用）
{"grade":"g5"}                             # 整机默认年级（写 default 行）
{"grade":"g3","mac":"aa:bb:cc:dd:ee:ff"}   # 按设备绑定
```

- `grades.map` 每行 `<key> <grade>`（`default` 或小写 MAC），0600，动作内临时文件+rename 原子写；
  解析顺序：客户端 MAC 行 → `default` 行 → UCI `quiz_default_grade` → 兜底 `g5`。
- 年级库：`quiz_banks_dir/questions.<grade>.json`（0600）；缺库回退全局题库，不因缺库拒绝服务。
- MAC 来源：`/proc/net/arp`（优先）或 `ip neigh`；取不到用默认年级。
- **安全（P1-1 不回归）**：年级库模式仍需 `quiz_bank_customized=1`；若年级库内容与随包默认题库
  字节相同，仍 503 `bank_not_customized`（防把默认库拷进 banks 绕过）。年级库随镜像发布时答案对
  拿到固件的人可见（与默认题库同性质），生产应基于私有源题库编译，演示库不可直接用于生产。

### 15.13 本地 APP 直连 API（T39，设计见 docs/local-api-v1.md）

手机 APP 在家连 Wi-Fi 时直连路由器（与 portal 共用独立 uhttpd；`quiz_portal_enabled=1` 才可达）：

```
POST /cgi-bin/api?op=pair    {"key":"<pair_key>"}          -> {"ok":true,"token":"<32 hex>"}
GET  /cgi-bin/api?op=status  Authorization: Bearer <token> -> 状态/设备/默认年级
POST /cgi-bin/api?op=cmd     Authorization: Bearer <token> + 指令信封 -> result 回执
```

受控动作与云端同一套（8 个），经 `validate.sh` 的 ts/ttl/`cmd_whitelist`/参数 schema 校验；
动作固定 argv 调用，不 eval/不拼 shell。安全设计：

| 项 | 设计 |
|---|---|
| 配对密钥 | **默认只接受 UCI `pair_key`**（生产由镜像/工装注入，写机身标签/二维码）；Wi-Fi 密码对受管孩子是公开的，**`pair_allow_wifi_key` 默认 0**，仅显式置 1（演示/内测）才接受 wireless key；`pair_key` 为空且回退关闭 → 403 `pair_disabled`（不降级） |
| 暴力配对 | 按客户端 IP 计失败：默认 5 次/600s，超出 429 + `Retry-After`；失败计数 0600、目录 0700，成功清零 |
| token | 32 hex，`/etc/kids-remote/pair.token` **0600**（临时文件+rename 原子写）；`Authorization: Bearer`（兼容 `HTTP_X_PAIR_TOKEN`）；比较用 sha256 摘要 |
| 请求面 | 正文 ≤4096 字节（超出 413）；方法/路径/op 白名单；错误只回固定 code；`Cache-Control: no-store`；`local_api_enabled=0` → 403 |
| 残余风险（P2/P3） | ① LAN HTTP 明文（公网仍走云端 TLS）；② token 长期有效、换 Wi-Fi 密码不失效（建议后续轮换/撤销）；③ 机身标签密钥需防拍照扩散；④ uhttpd 以 root 跑 CGI（输入已严格校验）；⑤ portal 若绑 WAN 会同时暴露 API（默认 firewall/LAN 限制，见 §15.2） |

启用：`uci set kids-remote.main.quiz_portal_enabled=1`（API 随 portal 启动）；生产镜像用
`PAIR_KEY=<32hex> ./build-image.sh` 注入配对密钥（§15.14）。`96-kids-remote-provision` 首启生成
pair_key（并写 0600 文件供产线读码）与预生成配对 token。

### 15.14 题库银行与定制镜像构建（T39）

- **题库银行**：`quiz-bank/source/*.jsonl`（年级/学科/难度）→ `tools/compile_banks.py` →
  `quiz-bank/banks/questions.gN.json` + `manifest.json`（题目数/字节/sha256/学科分布）；
  `tools/validate_bank.py` 与固件侧 quiz.sh 约束一致（≤64KB、≤200 题、id/长度/答案校验；需 python3）。
- **镜像构建**：`build-image.sh` 用 OpenWrt ImageBuilder 生成 x86_64/ARM 镜像：`files/` 文件层 +
  `image-files/`（仅镜像覆盖层，如 `/etc/config/network`，**不进入 .ipk**）+ `quiz-bank/banks` 复制到
  `/etc/kids-remote/banks`（600）+ 写 `bank-mode`（有年级库 → production）。包清单
  `packages-common.txt`，参数 `profiles/`；构建机需 bash/curl/tar/xz/python3/make。
- 示例：`PAIR_KEY=<32hex> ENABLE_PORTAL=1 DEVICE_ID=ow-... ./build-image.sh`。
- 本机无 python3/ImageBuilder/网络，**镜像构建未执行**，仅 `bash -n` + 静态引用检查；正式发布须在
  构建机实跑并校验镜像/尺寸/sysupgrade（§14.1-19）。

### 15.15 v1.8：CNA 认证门户 + 100 分卷/本地权威判分（T49a，合约 docs/02 v1.8）

- **status 能力协商**：`kids/{id}/status` 增 `model` 与 `capabilities`（exam.v1/telemetry.v1/event.v1/
  app.block.v1/category.block.v1/ota.v1），旧字段不变；云端按交集下发新能力（旧端新动作 1002）。
- **默认值（新镜像 / 存量兼容）**：新出厂 config 为 paper/10题×10分/100/≥60/1800s/放行30min/冷却10min/日3次、
  portal+captive 默认开；**缺项时 config_load 回落 legacy（bank/5题全对/15min/portal 关）**，升级 conffiles
  不强制改；管理员可置 `uci set ... migrate_v18=1` 由 97 uci-defaults 显式迁移。
- **CNA 门户**：`portal_mode cna|http302|both`；docroot 增加 iOS/macOS/Android/Windows 探测资产
  （hotspot-detect.html/generate_204/connecttest.txt/ncsi.txt 均触发“需登录”，不返回无门户标志）；
  锁定态 tcp/80 redirect 复用 nft captive 段。**不做 HTTPS MITM**；CNA 真机行为见 §14.1-20。
- **walled garden**：`/etc/kids-remote/walled-garden.list`（IP/CIDR，仅 IP 不支持域名）+ `.version`，0600；
  渲染进 blocked.nft 的 anonymous nft set，版本随规则；nft 原子事务失败保留旧 active.nft/旧内核规则（失败不放大）。
- **云端拉卷**：`POST /api/device/token`（device_id+secret）→ 设备 JWT → `GET /api/exam/papers/current`，
  返回题干 + `answers_cipher`(AES-256-GCM) + `answers_key`；**答案/密钥只存路由器 0600 缓存**，
  浏览器 `op=paper` 响应只有 questions/paper_token/时限。
- **浏览器交卷**：只提交 `{paper_id,paper_token,answers[]}`；`paper_token` 单次（attempt 目录 + sha256 + TTL），
  路由器用 openssl AES-CTR + awk GHASH 校验 GCM tag、解密答案、本地重算 100 分制；**客户端 score/pass 一律忽略**；
  时长/次数/冷却/幂等由路由器裁决；≥60 才 `quiz.unlock --from-portal`（source=portal，动作内原子校验
  `quiz_enabled=1 && state∈{locked,answering}`）；未过写 cooldown；结果 spool 后上报 `/api/exam/results`
  （云端只记录不判分）。交卷即删 paper 缓存/答案密钥；**net.block 后（quiz_enabled=0）即使 100 分也不解锁**。
- **离线**：拉卷失败用缓存 paper；缓存空回退本地题库（portal JS 切 legacy `/cgi-bin/quiz`，保留
  `quiz_bank_customized` 门禁）。
- **限速/防重放**：exam CGI 复用 quiz 原子锁 + IP 桶（config 60/min、paper 10/min、submit 30/min），
  attempt 一次性、expired/replay/cooldown/daily_limit 固定 code；答案密钥不进日志/argv/遥测。
- **新增/修改**：`files/usr/lib/kids-remote/exam.sh`、`gcm-ghash.awk`、`cgi-bin/exam`（+www 包装）、
  CNA 资产、`97-kids-remote-migrate-v18`、Makefile 依赖 `+uclient-fetch`；版本 1.3.0。
- **测试**：新增 14 条（capabilities/默认值/迁移、CNA 资产、walled garden 版本化与失败保留、exam config/
  拉卷缓存/离线/回退、本地权威判分、0/50/60/100 边界与冷却、重放/超时/net.block、GCM 篡改、A29 伪造
  score/pass、每日限次）；见 README §14 与 `tests/feature-tests.sh`。

### 15.16 v1.8：遥测/事件 + 应用/类别/域名阻断 + OTA 客户端（T49b，合约 docs/02 v1.8）

- **遥测** `kids/{id}/telemetry`（QoS1 非 retain，≤4096B，5min/10min）：`{v,device_id,seq,ts,uptime,wan{state,ip},
  clients{total,online[]},traffic{rx,tx},fw,queue.pending,可选 apps/categories/domains}`；`seq` 单调、云端按
  `(device_id,seq)` 幂等；断网 spool（≤1MB/24h）重连补传；隐私最小化（默认不含 URL/聊天/页面，域名可关/哈希）；
  procd `telemetry` 守护实例同时驱动 OTA 每日检查。
- **事件** `kids/{id}/event`（QoS1 非 retain）：`wifi.connect`、`portal.enter`、`exam.start/pass/fail`、
  `unlock.expire`、`night.connect`（本地 22:00–06:00，可配）、`device.online/offline`、`net.block/app_block`、
  `ota.progress/ota.result`；`event_id` 端侧 24h 去重（type+key+日），家长 MAC 豁免；spool 补传；不含敏感内容。
- **阻断**：新动作 `app.block/app.allow`（apps≤20）、`category.block/category.allow`（game/video/social/study/other，
  ≤5）、`net.domain.block/net.domain.allow`（域名→dnsmasq 黑洞 + nslookup→nft IP）、`exam.begin`、`ota.update`，
  共 **16** 个已知动作（v1.8 合约 14 + `net.domain.*` 任务扩展）；参数 schema 严格校验（未知字段/超限/注入 1001，
  未知动作 1002）；内容库 `app-catalog.json` → nft anonymous set + dnsmasq `address=/d/0.0.0.0` 原子替换；
  nft 应用失败回滚阻断列表并返回 1005（fail-closed）；**家长 allow/net.allow 优先**（白名单 accept 在阻断 drop 前），
  `net.block` 仍最高；DoH/VPN 绕过列为已知边界。
- **OTA**：唯一入口 manifest-pull（cmd 只传 `manifest_id/version`，URL 仅来自签名 manifest）；设备 JWT →
  `GET /api/device/ota/manifest` → Ed25519 验签（canonical=version/sha256/url/model/min_version）→ sha256/机型/
  防降级/空间/维护窗口 03:00–05:00 → 下载/fsync → `sysupgrade -q`（保配置，不加 -n）→ 重启健康检查/`ota.result`；
  伪造签名/sha 不符/机型不符/降级/非 https/缺公钥均拒绝（fail-closed），失败分类事件并保留救援提示。
- **新增文件**：`telemetry.sh`、`event.sh`、`block.sh`、`ota.sh`、8 个 actions.d 动作、`nft/blocked.nft` 阻断占位、
  init.d telemetry 实例、config 新选项、mock（nslookup/sysupgrade/uclient-fetch OTA）；`.ipk` 55 文件。
- **测试**：新增 15 条（遥测帧/seq/隐私/4096 裁剪/spool 补传、事件 envelope/24h 去重/夜间/家长豁免、应用/类别/
  域名动作参数与 nft+dnsmasq 渲染/到期/回滚、OTA 签名成功流程与 6 类拒绝/窗口、exam 事件）；run-tests **125**；
  A25–A27 本地可测项覆盖（真流控/真 sysupgrade 见 §14.1）。

## 16. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1.3.0 第二包 | 2026-12-13 | **T49b / v1.8 遥测事件+阻断+OTA**：telemetry 5min 聚合/seq/spool 补传/隐私最小化（默认无域名）；事件 envelope+24h 去重（wifi.connect/portal.enter/exam.*/unlock.expire/night.connect/device.*/ota.*，家长 MAC 豁免）；16 动作（新增 app.block/allow、category.block/allow、net.domain.block/allow、exam.begin、ota.update）+ 参数 schema/未知 1002；应用库→nft set+dnsmasq 黑洞原子替换、失败回滚 fail-closed、家长 allow 优先；OTA manifest-pull（设备 JWT/Ed25519/sha256/机型/防降级/空间/03:00–05:00 窗口/sysupgrade 保配置/进度事件/拒绝分类）。测试 110→**125**，.ipk 55 文件，verify 116/simulate 83 |
| v1.3.0 | 2026-12-13 | **T49a / v1.8 第一包**：status 增 model/capabilities；CNA 门户 v2（三系统探测资产 + portal_mode + walled garden 版本化 nft 渲染）；100 分卷（10×10/100/60/1800s/30min/冷却10/日3，新镜像默认、缺项 legacy 兼容、97 显式迁移）；设备 JWT 拉卷 + `answers_cipher`(AES-256-GCM)+`answers_key` 仅存路由器 0600、浏览器只拿题干；浏览器只交 `{paper_id,paper_token,answers[]}`，路由器本地权威判分（客户端 score/pass 忽略，GCM tag 校验，openssl CTR+awk GHASH）、时长/次数/冷却/幂等裁决、≥60 `quiz.unlock source=portal`、结果上报云端不判分；离线缓存/本地题库回退；net.block 后不解锁。测试 96→**110**，.ipk 1.3.0（43 文件，8 动作） |
| v1.2.5 | 2026-12-13 | **T39 整合朋友分支 `feature/grade-sync-ui-localapi`（932f1dd，作者 kids-cloud-bot）**：新增年级同步 `quiz.grade.set`（grades.map 原子写/按 MAC 选年级题库/缺库回退）、单题答题 UI、本地 APP 直连 API（pair/status/cmd：Bearer、0600 token、≤4KB、动作白名单、无 eval）、题库银行 + 编译/校验工具、ImageBuilder 镜像构建（profiles/packages/image-files）、4 份设计文档。**保留 T23/T29/T33 全部加固**（portal 独立 uhttpd `-c` 配置/listen_http/no_symlinks、quiz_portal 默认关、锁 mtime+pid、原子写、P1-1 门禁、net.block 权威）。整合修复：`quiz.grade.set.sh` 0755 + Makefile 安装；actions 7→**8** 同步 tests/verify-ipk/simulate；API CGI 0755；init.d/config 不覆盖（config 仅增量新增 6 项 + whitelist）；`build-image.sh` 修正 `packages/common.txt→packages-common.txt`，镜像专属 network 移到 `image-files/` 防止覆盖设备 LAN；96 provision 去掉"demo 自动允许默认题库"、默认禁用 Wi-Fi 密码配对、生成 pair_key；年级库模式仍做默认题库字节防御。测试 90→**96**（+6 T39 功能/安全用例），ipk 校验 89→**102**（8 动作/新 CGI/provision/API 安全契约），simulate 62→**71** |
| v1.2.4 | 2026-12-13 | **T33 修 docs/105 P2**：① `tests/tool-tests.sh` 增加独立入口（未 source 时委派唯一权威入口 `tests/run-tests.sh` 并只过滤工具链用例，输出 PASS/FAIL + 非零退出；被 source 时只定义函数），新增独立入口回归用例；② 动作锁/限速锁陈旧判定改为 **mtime 超时 + `kill -0` 失败** 双条件（pid 存活的长 POST 不被抢锁，fail-closed），新增 pid 不存在可抢/pid 存活不抢/新锁不抢 3 组断言；③ `quiz-bank-import.mjs` 改**原子写**（同目录临时文件 0600 → write+fsync → rename 替换；失败保留原文件并清理临时文件）并补测试；测试 86→**90** |
| v1.2.3 | 2026-12-12 | **T29 答题页安全加固（docs/104 P1/P2）**：**P1-1** 默认题库门禁（新增随包参考副本 `questions.default.json`；`quiz_bank_customized=1` 且题库 ≠ 默认 才放行，否则 503 `bank_not_customized`；`quiz_allow_default_bank=0` 默认关，仅演示可开）；**P1-3** `quiz.unlock --from-portal` 在状态锁内原子校验 `quiz_enabled=1 && state∈{locked,answering}`（否则 1006 → CGI 409 `unlock_denied`），`net.block` 改为同时 `quiz_enabled=0`（家长断网权威，答题不得撤销），`quiz.enable` 恢复，APP 远程 unlock 不受影响；**P1-2** 限速「检查+记录」用原子 mkdir 锁串行化（并发 32 不放大，锁定/等待 fail-closed 503 `lock_unavailable`）；**P2-1** jsonfilter 改 `-i` 读文件（argv 不含题库/答案），mock 断言 argv；README 更正 `/proc/<pid>/cmdline` 0444 world-readable 口径 + `hidepid=2` 建议，并记录残余风险（HMAC 比较非常量时间、prune 时机、bind 下限）；测试 80→**86**，ipk 校验 85→**89**，simulate 58→**62** |
| v1.0.0 | 2026-12-12 | 首版：OpenWrt 包结构、procd/UCI、MQTT agent（TLS/LWT/退避/去重）、答题状态机与 nftables 受控动作、bash 测试桩（49 用例） |
| v1.2.2 | 2026-12-12 | **T27 包生命周期与题库导入验证（task-27）**：新增 `tools/simulate-install.mjs`（临时 rootfs 模拟安装/升级/卸载：文件树权限、conffiles、postinst 幂等/quiz.key 不覆盖、升级保留 config+题库+state+key、prerm stop/disable、postrm 清理 run、IPKG_INSTROOT 守卫，**62 断言**；postinst/prerm/postrm/uci-defaults 增加 `KIDS_SIM_ROOT` 测试根，生产行为不变）；新增 `tools/quiz-bank-import.mjs`（CSV→questions.json 严格校验、`--check/--out/--min-questions`、0600、日志不回显答案）+ 11 个 fixture；测试 78→**80**，ipk 校验 83→**85** |
| v1.2.1 | 2026-12-12 | **T23 答题页加固（docs/102 P1-2/P2）**：限速分桶（IPv4 按地址、**IPv6 /64 聚合**）＋**全局失败桶**（默认 30/10min）＋**GET 软限速**（60/60s）＋**连续失败锁定**（默认 10/10min→30min，锁定期 GET/POST 均 429 且不放行）；`quiz_questions_required` 默认 **3→5**（8 题随机抽 5、全对才放行）；captive 守卫（captive=1 且 portal=0 不渲染 redirect，仅 WARN）；nonce 改 **mkdir 原子占位**且失败 fail-closed；抽题改用 **/dev/urandom**；新增 `quiz_portal_bind`（默认 0.0.0.0，init.d 生成独立 uhttpd 配置 `-f -c`，加 no_symlinks）；README 注明默认题库答案随包公开须替换、HMAC key argv 的 /proc 暴露建议 `hidepid=2`；测试 69→**78**（+9 加固用例），ipk 校验 79→**83** |
| v1.2.0 | 2026-12-12 | **M4b 本地答题页/题库（task-19）**：init.d 增加可选 portal 实例（独立 `uhttpd -f -p 8080`，默认关闭、不动系统 uhttpd）；POSIX CGI（GET 出题 / **HMAC-SHA256 会话令牌**（`quiz.key` postinst 随机 600）/ 服务端判题 / 每 IP 失败限速 / 1KB 请求体上限 / 严格 JSON 白名单无 eval）+ 通过后调用受控动作 `quiz.unlock`；题库 0600 conffiles；可选 captive redirect（`quiz_captive_redirect` 默认关，locked 态受控 `tcp/80 redirect`）；Makefile +`uhttpd` +`openssl-util`、新增 uci-defaults/静态页/CGI；测试 **54→69**（+15 portal），.ipk 结构校验 **51→79**；顺带修复 `lwt_check_support` 管道 SIGPIPE 竞态（`pipefail` 下偶发误判 will-topic 不支持）|
| v1.1.0 | 2026-12-12 | 热修（docs/100 评审）：**P0** 发布 clientid 隔离（新增 UCI `pub_clientid`，默认裸 ID；订阅仍 `dev:{id}`）；**P1-1** nft 改单次 `nft -f` 原子事务，失败保留旧规则/旧 active.nft、回滚 state、watchdog 补偿重试；**P1-2** `quiz.disable` 改为「关闭答题模式=直接放行」（docs/06 §2.1 冻结语义）；**P2** procd `respawn 3600 5 5`、agent 启动 LWT 能力自检（告警不退出）；测试 49→54 用例 |
| v1.1.0（T14） | 2026-12-12 | 验证层补充（插件行为不变）：新增 `tests/router-e2e/` 真 broker 端到端联调（aedes + mqtt.js shim，**36 条断言**，覆盖 P0 自踢回归/LWT/非法指令/优雅停机）；新增 `tools/build-ipk.mjs` + `verify-ipk.mjs` 无 SDK .ipk 结构打包与 **51 项**校验（可复现构建）；README 补 §14.2/§14.3 与真机未验证项 |
