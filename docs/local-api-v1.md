# 本地直连 API v1（手机 APP ⇄ 路由器，局域网）

APP 在家里连上 Wi-Fi 时直连路由器，不经过公网；云端 MQTT 只负责外网场景。两条链路共用同一套指令信封、动作集和回执码。

```
局域网：APP ──HTTP 8080──▶ 路由器（uhttpd + CGI）
公网  ：APP ──HTTPS/MQTT──▶ 云端 ──MQTT──▶ 中继 ──▶ 路由器
```

## 1. 配对

APP 首次连接时用**设备配对密钥**（UCI `pair_key`，由生产镜像/工装写入并打印在机身标签/二维码）换 token。
`pair_key` 为空且 `pair_allow_wifi_key=0`（默认）时配对被禁用（403 `pair_disabled`）——**不要**用 Wi-Fi
密码作为控制凭据：受管孩子本来就知道 Wi-Fi 密码。

```
POST http://10.10.10.1:8080/cgi-bin/api?op=pair
Content-Type: application/json

{"key":"<pair_key>"}
```

成功返回：

```json
{"ok":true,"token":"<32 hex>","device_id":"ow-..."}
```

- 配对密钥优先 UCI `kids-remote.main.pair_key`；仅当显式 `pair_allow_wifi_key=1`（演示/内测）才回退 Wi-Fi 密码。
- 路由器把 token 存在 `/etc/kids-remote/pair.token`（0600，临时文件+rename 原子写），重启/升级保留；
  `96-kids-remote-provision` 首启生成 `pair_key`（0600 副本供产线读码）并预生成 token。
- APP 保存 token，后续请求带 `Authorization: Bearer <token>`。
- 配对失败按客户端 IP 限速（默认 5 次/600s → 429 + Retry-After），防暴力猜密钥。

## 2. 状态

```
GET http://10.10.10.1:8080/cgi-bin/api?op=status
Authorization: Bearer <token>
```

```json
{"ok":true,"device_id":"ow-...","state":{"state":"locked","quiz_enabled":1,"expires_at":0,"updated_at":1765...},
 "grade_default":"g5","fw":"1.0.0"}
```

## 3. 下发指令

```
POST http://10.10.10.1:8080/cgi-bin/api?op=cmd
Authorization: Bearer <token>
Content-Type: application/json

{"v":1,"id":"a1b2c3d4e5f60718","ts":1765600000,"ttl":30,
 "action":"quiz.unlock","params":{"minutes":30}}
```

回执与 MQTT 完全一致：

```json
{"v":1,"id":"a1b2c3d4e5f60718","device_id":"ow-...","code":0,"msg":"ok",
 "ts":1765600001,"data":{}}
```

支持的动作：`quiz.enable` `quiz.disable` `quiz.unlock` `quiz.extend` `quiz.grade.set`
`net.block` `net.allow` `net.whitelist.set`（与云端同一白名单，UCI `cmd_whitelist` 只能收窄）。

## 4. 发现路由器

- 家庭网络默认网关一般就是路由器：`http://<网关IP>:8080`。
- 固件默认 LAN 为 `10.10.10.1`（本项目的测试镜像）；正式产品按实际 LAN 网段。
- 后续可加 mDNS（`_kids._tcp`）自动发现，v1 先用网关 IP。

## 5. 安全

- 配对密钥 = 设备 `pair_key`（不是 Wi-Fi 密码）；Wi-Fi 密码对受管孩子公开，不能作为家长控制凭据，默认禁用该回退。
- token 0600，仅 root 可读；换 Wi-Fi 密码/换 pair_key 不会自动作废旧 token（建议生产增加轮换/撤销，属 P2 残余）。
- token 比较使用 sha256 摘要；响应 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；
  `local_api_enabled=0` 时 API 直接 403。
- 只监听 LAN（8080 由门户 uhttpd 提供，防火墙不开放 WAN）。
- 请求正文 ≤4KB；动作经 `validate.sh` 的 ts/ttl/白名单/参数 schema 校验；动作固定 argv 调用，无 eval。
- HTTP 明文仅限局域网；公网场景一律走云端 TLS（LAN 明文属已知残余风险）。

## 6. 固件实现

| 文件 | 作用 |
|---|---|
| `/usr/share/kids-remote/cgi-bin/api` | 配对、状态、指令处理 |
| `/usr/share/kids-remote/www/cgi-bin/api` | uhttpd CGI 包装（固定路径 exec） |
| `/etc/uci-defaults/96-kids-remote-provision` | 首启生成 `pair_key` / `pair.token` / 题库门禁模式 |

## 7. APP 对接建议

1. 连接家庭 Wi-Fi 后探测 `http://<网关>:8080/cgi-bin/api?op=status` 是否返回 401（说明是自家固件）。
2. 没用过 token：弹窗输入 Wi-Fi 密码 → `op=pair` → 保存 token。
3. 指令走 `op=cmd`；回执按 `id` 配对，超时按 `ttl + 5s`。
4. 离开家庭网络自动切云端 MQTT；两条链路共用同一套 action/params。

## 9. 固件侧实现更新（docs/22 A，2026-12-14）

- **独立 uhttpd 实例**：`local_api_enabled=1` 时启动，端口 `local_api_port`（默认 **8081**），docroot
  `/usr/share/kids-remote/apiwww`（只暴露 `/cgi-bin/api`）；**门户关闭不影响 API**。
  绑定 `local_api_bind`（默认 `0.0.0.0`，WAN 默认 input reject）。
- **状态字段扩展**（旧字段保留）：`model`、`capabilities[]`（16 动作）、`lan_ip`、`portal_enabled`、
  `local_api_enabled`、`server_time`。
- **动作分发补齐**：`app.block/allow`、`category.block/allow`、`net.domain.block/allow`、`exam.begin`、
  `ota.update` 均可经本地 API 调用，与 MQTT 动作集/参数一致。
- **限速与幂等**：`cmd` 按 token 60 次/分钟（超出 `429 cmd_rate_limited`）；同 `id` 600 秒内重放缓存 code。
- **HTTP 语义**：`Status` 带 reason phrase（401/403/429 不再被 uhttpd 当 200）。
- **测试**：`router-agent/tests/local-api-v1.sh`（15 项）。
- `ota.update` 无 OTA 任务/地址时返回 `1005 internal_error`（已分发，不是 `1002`）。
- LAN HTTPS（v2）与 mDNS 发现未实现，不影响 v1 联调。
