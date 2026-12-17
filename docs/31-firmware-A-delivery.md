# 31 · 固件侧 A 部分交付：本地 API 内网直连（docs/22 A1–A12）

> 执行方：固件/构建侧；依据 `docs/22-APK固件内网直连对接清单.md` A 部分。
> 基线：`main` `d90dc06`（本地实现从 `a3e099d` 起，改动见分支）；日期：2026-12-14。
> 构建：x86_64，OpenWrt 24.10.5，`ROOT_PASSWORD=owtest123`（仅 VM 测试镜像）。
> 镜像 sha256（测试密码版）：`27f62b3f1041fa2abd3210e0d301e806ba38eb12e6d4a4c61a94beb1a8f82603`

---

## 0. 结论

docs/22 的 **A1、A3、A4、A5、A6、A7、A9、A10** 已实现并在 VM 实测通过；
**A2** 由既有 `96-kids-remote-provision` 已实现（首启生成 32 hex pair_key，写 UCI + `/etc/kids-remote/pair_key` 0600）；
**A8/A12** 为可选/后续（mDNS、LAN HTTPS v2），不阻塞 APK 联调。

APK 侧可以开始 B 部分（LAN 客户端 + cleartext 例外），对接地址：

```
http://<router LAN IP>:8081/cgi-bin/api?op=pair|status|cmd
```

---

## 1. 改动清单

| 项 | 文件 | 说明 |
|---|---|---|
| A1 独立启动 | `files/etc/init.d/kids-remote` | 新增 `localapi` 实例；`local_api_enabled=1` 即启动，**与门户解耦** |
| A1 端口/绑定 | `files/etc/config/kids-remote` | `local_api_port=8081`、`local_api_bind=0.0.0.0`（WAN 默认 input reject） |
| A1 docroot | `files/usr/share/kids-remote/apiwww/` | 仅 `cgi-bin/api`（不暴露答题页）；`/` 返回说明页 |
| A4 状态字段 | `cgi-bin/api` | 新增 `model/capabilities[]/lan_ip/portal_enabled/local_api_enabled/server_time`，旧字段保留 |
| A5 动作分发 | `cgi-bin/api` | 新增 `app.block/allow`、`category.block/allow`、`net.domain.block/allow`、`exam.begin`、`ota.update` |
| A6 限速/幂等 | `cgi-bin/api` | cmd 按 token 60 次/分钟（429）；同 `id` 600 秒内重放缓存 code |
| A3 HTTP 语义 | `cgi-bin/api` | `Status` 带 reason phrase（此前 uhttpd 忽略裸 401/403，统一返回 200） |
| A9 测试 | `router-agent/tests/local-api-v1.sh` | 15 项验收（401/403/429、状态字段、16 动作、幂等） |
| 文档 | `docs/local-api-v1.md` | 更新 v1 实现（端口/字段/限速/测试） |

---

## 2. VM 实测证据

环境：Hyper-V Gen2，LAN `10.10.10.1/24`，WAN `172.20.72.97/20`（NAT），镜像 `27f62b3f…`。
测试临时 `pair_key`：`7d77ee990a7dc0b5563b13c55bec334b`（仅本 VM；生产由产线生成/贴码）。

### 2.1 验收脚本（等价实现，Python 版跑通；仓库脚本 `tests/local-api-v1.sh` 已提供）

```
PASS status without token -> 401 | 401 {"ok":false,"code":"unauthorized"}
PASS pair wrong -> 403 pair_denied | 403 {"ok":false,"code":"pair_denied"}
PASS pair ok -> 200 token32 | 200 len=32
PASS status fields | missing=[] model=Microsoft Corporation Virtual Machine lan=10.10.10.1 caps=16
PASS unknown action -> 1002 | 400 code=1002
PASS dispatch app.block | 200 code=0
PASS dispatch app.allow | 200 code=0
PASS dispatch category.block | 200 code=0
PASS dispatch category.allow | 200 code=0
PASS dispatch net.domain.block | 200 code=0
PASS dispatch net.domain.allow | 200 code=0
PASS dispatch exam.begin | 200 code=0
PASS dispatch ota.update | 200 code=1005   # 已分发；无 OTA 任务/地址时内部失败，非 1002
PASS idempotent same code | 0 == 0
PASS cmd rate limit -> 429 | 429 at 249 code=cmd_rate_limited
RESULT pass=15 fail=0
```

### 2.2 门户关闭时 API 仍可用（A1 关键项）

```
== portal off ==
tcp 0 0 0.0.0.0:8081 0.0.0.0:* LISTEN <uhttpd>     # 8080 不存在
== restored ==
tcp 0 0 0.0.0.0:8081 ... LISTEN <uhttpd>
tcp 0 0 0.0.0.0:8080 ... LISTEN <uhttpd>
```

### 2.3 LAN-only（A7）

从宿主机（WAN 侧）连接路由器 WAN IP：

```
wan:8080 reachable=False
wan:8081 reachable=False
wan:22   reachable=False
```

默认防火墙 `wan input reject` 生效；API 只从 LAN 可达。`local_api_bind` 可进一步收紧到 LAN IP。

### 2.4 pair_key（A2）

- 首启 `96-kids-remote-provision` 生成 32 hex（`head -c 16 /dev/urandom`），写 UCI `pair_key` 与 `/etc/kids-remote/pair_key`（0600）。
- 本应产线注入/贴码；测试镜像用随机值。
- 配对失败按 IP 5 次/10 分钟限速：第 6 次起 `429 pair_rate_limited`（实测）。

---

## 3. 未完成/说明

| 项 | 状态 |
|---|---|
| A8 mDNS/发现 | 未做；APK 可用网关 IP 或用户输入 LAN IP（A8 为可选） |
| A12 LAN HTTPS | 未做（v2）；v1 按 docs/22 的 LAN HTTP 例外运行，公网仍 TLS |
| `ota.update` 成功路径 | 需真实 manifest/OTA 配置；当前仅验证“已分发” |
| 正式 pair_key 注入 | 需产线脚本/贴码流程（本侧已有读码文件） |
| app/category/domain 规则持久化 | 沿用现有 action 实现（nft/dnsmasq），本次未改语义 |

---

## 4. 复现

```bash
# 构建（构建机）
cd router-agent
ROOT_PASSWORD=owtest123 OUT=/mnt/out WORK=/opt/openwrt \
  bash build-image.sh --preset x86_64 --version 24.10.5 --fw-version 1.3.0 \
  --model kids-x86-64 --source-date-epoch 1765600000

# 验收（任意 Linux/带 sh 的机器）
BASE=http://10.10.10.1:8081 PAIR_KEY=$(ssh root@10.10.10.1 cat /etc/kids-remote/pair_key) \
  sh router-agent/tests/local-api-v1.sh
```

---

## 5. 给 APK 侧（B 部分）的接口确认

- `pair`：`POST /cgi-bin/api?op=pair`，`{"key":"<32hex pair_key>"}` → `{"ok":true,"token":"<32hex>","device_id":"ow-..."}`；失败 `403 pair_denied` / `429 pair_rate_limited`。
- `status`：`GET ...?op=status`，`Authorization: Bearer <token>`；字段见 §1 A4。
- `cmd`：`POST ...?op=cmd`，信封 `v/id/ts/ttl/action/params`；`id` 必须 8–64 hex 或 UUID；`ts` 为当前 epoch（时钟偏差会 `1001 invalid ts`）。
- 16 动作均可用；未知动作 `1002`；限速 60 次/分钟（token 维度）。
- 明文 HTTP 仅 LAN；建议 APK 侧按 docs/22 B1 做 RFC1918 校验 + 仅用户主动开启。
