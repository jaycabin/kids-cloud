# 22 · APK ↔ 固件 内网直连控制对接清单（给固件 Agent 执行）

> 目的：让家长 APP 在**家庭局域网内**直接控制路由器（不走云端、不走公网），同时保留云端 MQTT 作为外网回退。
> 现状结论（2026-12-14 晚更新）：**固件 1.3.1 已完成 A1/A2/A4/A5/A10**（本地 API 独立于门户、pair_key 首启注入、status 字段齐全、16 动作分发；VM 实测 pair/status/15 动作 code=0，ota.update 因未启用 OTA 返回业务码 1005，未知动作 1002）。APK 侧 T63 双模式已完成；APK 与 1.3.1 的 C 节联调仍待做。魔改管理台已并入 1.3.1（独立 `/cgi-bin/admin`，不动 APP 的 `/cgi-bin/api`）；LuCI/管理台默认 **zh_cn 全汉化**。
> 基线：`main` `4996fd1`；固件参考 `router-agent/files/usr/share/kids-remote/cgi-bin/api`；旧文档 `docs/local-api-v1.md`。

---

## 0. 一句话结论

- **固件 1.3.1 已补齐直连主链路**：`pair/status/cmd` 16 动作、API 独立启动、pair_key 首启注入、status 新字段均完成；VM 已实证。剩余 A6（cmd 限速/更严格并发）与 A12（HTTPS/TOFU），以及和真机/APK 的 C 节联调。
- 魔改管理台（自研页面 + LuCI 高级设置）已并入该镜像：管理台走独立 `/cgi-bin/admin`，APP 仍走 `/cgi-bin/api`，互不影响。
- 改造分两队：**A 固件侧（另一个 Agent）**、**B APK 侧（我方 Android Agent）**；C 为联调验收。

---

## 1. 目标链路与决策

```
家庭 Wi-Fi 内（优先）：
  APP ── HTTP/HTTPS 局域网 ──▶ 路由器 uhttpd /cgi-bin/api ──▶ 本地动作（nft/dnsmasq/quiz/ota）
外网/不在家（回退）：
  APP ── HTTPS/MQTT 云端 ──▶ EMQX/bind-api ──▶ 路由器 MQTT agent
```

**v1 试销决策（本清单采用）**

- 传输：局域网 HTTP `http://<路由器LAN IP>:8080/cgi-bin/api`；只在**家庭 Wi-Fi + 私网地址**下启用；公网仍强制 HTTPS。
- 鉴权：`pair_key`（机身标签/二维码，非 Wi-Fi 密码）→ `token`（32 hex，Bearer）；token 存 APP 私有存储。
- APK 的 cleartext 例外：只对“局域网直连”客户端开放，并在运行时校验目标 IP 属于 RFC1918；不得放松云端 API/MQTT 的 TLS。
- 安全残余：LAN 明文可被同网段嗅探；用配对 token + 仅私网 + 用户主动开启降低风险。**量产前升级 v2：LAN HTTPS + APP TOFU/证书 pinning，移除 cleartext 例外。**

**需要产品/安全确认的点**

- [ ] 接受 v1 的 LAN 明文例外（否则只能先做 v2 HTTPS，工期更长）。
- [ ] 是否把本地 API 作为正式 P1 功能（当前 docs/02 v1.8 未纳入，属可选通道；本清单将其升级为试销功能，需同步文档/契约附录）。

---

## 2. 接口契约（两端必须一致）

### 2.1 配对

```
POST http://<router>:8080/cgi-bin/api?op=pair
Content-Type: application/json
{"key":"<pair_key>"}
```

成功 `200`：

```json
{"ok":true,"token":"<32 hex>","device_id":"KIDS-XXXX"}
```

失败：`400 invalid_payload`、`403 pair_denied` / `pair_disabled`、`429 pair_rate_limited` + `Retry-After`、`503 pair_unavailable`。

### 2.2 状态

```
GET http://<router>:8080/cgi-bin/api?op=status
Authorization: Bearer <token>
```

成功 `200`：

```json
{"ok":true,"device_id":"KIDS-XXXX",
 "state":{"state":"locked","quiz_enabled":1,"expires_at":0,"updated_at":1765600000},
 "grade_default":"g5","fw":"1.3.1"}
```

**需要固件侧补充（APP 需要）**：`model`、`capabilities[]`（与 MQTT status 的 capabilities 一致）、`lan_ip`、`portal_enabled`、`local_api_enabled`、`server_time`。旧字段不得删除。

### 2.3 指令

```
POST http://<router>:8080/cgi-bin/api?op=cmd
Authorization: Bearer <token>
Content-Type: application/json

{"v":1,"id":"a1b2c3d4e5f60718","ts":1765600000,"ttl":30,
 "action":"quiz.unlock","params":{"minutes":30}}
```

成功/失败都返回回执（HTTP 200，业务码在 `code`）：

```json
{"v":1,"id":"a1b2c3d4e5f60718","device_id":"KIDS-XXXX","code":0,"msg":"ok","ts":1765600001,"data":{}}
```

错误码与 MQTT 完全一致：`0 ok / 1001 invalid_payload / 1002 unsupported_action / 1003 expired / 1004 busy / 1005 internal_error / 1006 permission_denied`。

### 2.4 动作范围

| 阶段 | 动作 | 备注 |
|---|---|---|
| 必须支持（试销） | `quiz.enable` `quiz.disable` `quiz.unlock` `quiz.extend` `quiz.grade.set` `net.block` `net.allow` `net.whitelist.set` | 现有 8 个 |
| 必须支持（与 MQTT 对齐） | `app.block` `app.allow` `category.block` `category.allow` `net.domain.block` `net.domain.allow` `exam.begin` `ota.update` | **固件侧本地 API 需补分发**；`ota.update` 只传 manifest_id/version |

未知动作一律 `1002`；参数 schema、时长/分钟范围、`req_id`/`id` 幂等与 MQTT 相同。

---

## 3. A. 固件侧任务清单（另一个 Agent 执行）

- [x] **A1. 本地 API 独立启动**：`local_api_enabled=1` 时，即使 `quiz_portal_enabled=0` 也要有 uhttpd 实例提供 `/cgi-bin/api`；推荐用独立的 uhttpd 实例/端口（如 8081）或明确“本地 API 跟随门户 8080，门户必须开”。二选一写进文档，避免 APP 配好却 404。
- [x] **A2. pair_key 注入与展示**：首启/工装生成 16–32 hex `pair_key`（`chmod 600`），提供读取命令给产线贴码/二维码；明确 reset/rotate 流程（rotate 后旧 token 失效）。测试镜像可预置测试 key，正式镜像不得使用固定 key。
- [ ] **A3. 配对接口回归**：`op=pair` 正确/错误 key、空 key、`pair_disabled`、5 次/600s 限速、token 持久化（重启/升级保留）、`Cache-Control: no-store`。
- [x] **A4. status 字段补齐**：`model/capabilities/lan_ip/portal_enabled/local_api_enabled/server_time`；`state` 字段与 MQTT status 语义一致。
- [x] **A5. cmd 分发 16 动作**：按 §2.4 补齐 8 个新动作；参数/结果封装与 `actions.d` 的 MQTT 路径完全一致；未知动作 `1002`，参数错误 `1001`。
- [ ] **A6. 失败与限速**：本地 API 增加每 token/IP 的 cmd 限速（建议 60/min）、并发串行化、`id` 去重（同 id 重放返回同一回执）；超时/`busy` 回执明确。
- [ ] **A7. LAN-only 边界**：确认 8080/8081 仅 LAN 可达（WAN drop）；不把端口暴露到 WAN；`local_api_enabled=0` 时全部 403。
- [ ] **A8. 发现地址**：提供默认网关 IP（APP 自动用 `ConnectivityManager` 网关）；可选提供 mDNS 主机名/`lan_ip` 字段；不要求 APP 硬编码 IP。
- [ ] **A9. 文档与测试**：更新 `docs/local-api-v1.md`（16 动作、status 新字段、错误码、curl 示例）；在 `router-agent/tests` 增加 pair/status/cmd 16 动作/限速/重放测试；run-tests ≥ 现有 125。
- [x] **A10. VM 实证**：x86 镜像 + VM，给出以下证据（命令 + 输出）：
  - 配好 pair_key 后 `op=pair` 200；错误 key 403；无 token 401；
  - `op=status` 200（字段齐全）；
  - `op=cmd` 对 16 个动作各返回 `code=0`（或明确前置条件失败的业务码）；
  - 重启/重刷保留配置后 token 仍有效；
  - WAN 侧 `curl http://<WAN_IP>:8080/cgi-bin/api` 不可达；
  - 门户关闭时本地 API 按 A1 的决策仍可用（或明确不支持）。
- [ ] **A11. 镜像/文档交付**：把上述写回 GitHub（分支 + PR 或直接 main 前先发 docs），镜像 sha256、pair_key 测试值（**仅测试**）一起给 APP 侧联调。
- [ ] **A12. v2 预研（不阻塞 v1）**：uhttpd TLS + 设备自签证书 + 证书指纹接口，供 APP 做 TOFU pinning；量产前替代 HTTP。

**A 部分完成标准**：APP 侧拿到一把测试 `pair_key` + VM IP，能用 curl 完成 pair→status→16 动作，且 WAN 不可达。

---

## 4. B. APK 侧任务清单（我方 Android Agent 执行）

- [ ] **B1. 网络安全配置**：为 `lan` 直连增加 scoped cleartext 例外（release 也生效），同时运行时硬校验：目标必须是私网 IPv4/IPv6、当前网络是 Wi-Fi、非蜂窝/VPN 出口；公网 API/MQTT 仍强制 HTTPS。更新 `tests/android/contract-check.mjs` 与 docs/06/契约 A15 附录（明确 LAN 例外边界）。
- [ ] **B2. LanApiClient**：OkHttp/HttpURLConnection 实现 pair/status/cmd；超时（连接 3s、读 5s）；`Authorization: Bearer`；4KB body；JSON 解析容错；错误码映射。
- [ ] **B3. 发现与配对**：用 `ConnectivityManager` 取 Wi-Fi 网关 IP，拼 `http://<gateway>:8080`；设置页/首次引导输入 `pair_key`（可选扫码）；配对成功保存 token（EncryptedSharedPreferences/Keystore），失败 403/429 提示。
- [ ] **B4. 传输选择**：新增 `TransportRouter`：在家 Wi-Fi + token + status 可达 → Local；否则 Cloud MQTT；同一 action/params；指令回执按 `id` 匹配，超时 `ttl+5s`；LAN 失败自动回退 Cloud 并提示。
- [ ] **B5. UI 接线**：首页/设备详情/管控中心的断网/放行/答题/应用类别阻断/考试/OTA 操作都走 TransportRouter；状态栏显示“局域网直连/云端”标识；离线/未配对空态。
- [ ] **B6. 安全**：不打印 pair_key/token；退出家庭 Wi-Fi 不缓存 token 到日志；token 失效（401）清 token 并引导重配；禁止把 LAN 明文用于公网地址。
- [ ] **B7. 测试**：JVM 单测（URL 私网校验、pair/status/cmd 解析、回执匹配、回退策略、错误码）；contract 断言（LAN 例外仅限私网、无全局 cleartext=true、token 不落日志）；MockWebServer/本地 mock 端到端。
- [ ] **B8. 联调**：接 A 部分 VM，按 C 节跑通；记录 debug/demo/release 构建与截图/日志。
- [ ] **B9. 文档**：`android-app/README.md` 增加“局域网直连”配置/边界/回退说明；更新 docs/16 和 docs/22 的执行状态。

**B 部分完成标准**：同一 APK 在家庭 Wi-Fi 下不登录云端也能 pair/status/控制；拔掉 WAN 仍可控制；离开家庭 Wi-Fi 自动走云端。

---

## 5. C. 联调与验收（双方一起）

前置：x86 镜像（带测试 pair_key、门户/本地 API 开）、VM LAN、手机与 VM 同一网段；无真机可用模拟器 + 端口转发。

1. 手机连 Wi-Fi → APP 显示发现路由器 → 输入 pair_key → 配对成功，显示 device_id/fw。
2. `status` 与 MQTT status 字段一致（state/quiz_enabled/expires_at/capabilities）。
3. 依次执行 16 动作：UI 操作 → 本地回执 `code=0` → 路由器侧 nft/dnsmasq/state 变化；对照 MQTT 路径结果一致。
4. 断 WAN（保留 LAN）：APP 仍能控制；云端 MQTT 不可用但 APP 不崩溃。
5. 离开家庭 Wi-Fi：自动回退云端 MQTT（需 staging/本地 EMQX）。
6. 安全负向：错误 pair_key 403、无 token 401、重放同 id 不重复执行、WAN 8080 不可达、非私网目标拒绝。
7. 重启路由器：token 保留、APP 自动重连；更换 pair_key：旧 token 失效。
8. 记录：APP 版本/APK sha、固件 sha、VM IP、每条命令/回执、失败项。

**验收不通过即回退**：先保证云端 MQTT 路径不回归；本地直连作为增强，不得阻塞已有功能。

---

## 6. 双方接口/文档变更

| 文件 | 变更 | owner |
|---|---|---|
| `docs/local-api-v1.md` | 16 动作、status 新字段、A1 启动策略、安全边界 | 固件 Agent |
| `docs/02-contracts.md` 附录 | 本地直连 API 为 P1 可选通道；LAN 明文例外/升级 HTTPS | 云端/产品 |
| `docs/06-端侧对接与联调.md` | APP LAN 直连流程、回退、测试步骤 | 云端/APP |
| `tests/android/contract-check.mjs` | LAN 例外边界断言 | APK Agent |
| `router-agent/tests` | pair/status/cmd 16 动作/限速/重放 | 固件 Agent |

---

## 7. 当前缺口（直接回答“现在能不能”）

| 项 | 现状 | 阻塞 |
|---|---|---|
| 固件本地 API | **1.3.1：16 动作、status 新字段、独立于门户启动、pair_key 首启注入；VM 已实测** | A6/A12 及真机联调 |
| APK 本地客户端 | **已实现**（T63：LanApiClient/LanController/TransportRouter/LanPairActivity） | 仅 C 联调 |
| APK 明文策略 | 全局 `usesCleartextTraffic=false` 保持；LAN 用原始 Socket + 运行时私网/Wi-Fi/用户开启三重校验 | 安全评审确认 v1 例外；v2 升级 HTTPS |
| pair_key | **首启自动生成 16 hex 并写 0600；VM pair 成功** | 产线贴码流程 |
| HTTPS 方案 | 无（v2） | A12 再做 |
| 云端回退 | **已实现**（LAN 传输失败/离开 Wi-Fi 回退 MQTT；同 commandId） | 真机联调验证 |

**结论：固件 1.3.1 已具备 16 动作/独立 API/status 字段；APK 侧双模式已完成，按 C 做真机联调即可验收。**

---

## 8. 下一步顺序

1. 用 1.3.1 镜像与 APK 按 C 节跑真机/VM 联调（pair_key 已在 VM 验证）。
2. 补 A6 cmd 限速/并发与 A12 HTTPS/TOFU（量产前）。
3. 魔改管理台已并入 1.3.1，后续只维护一条镜像线。
4. 按 C 通过后把“局域网直连”写入 docs/108 验收附录与 docs/17 试销配置说明。

## 9. B 部分执行记录（APK 侧，2026-12-14）

> 实现：`android-app/`（`com.kidscloud.app.lan`）+ `tests/android/`；状态：**已完成代码/静态断言/JVM 单测与 debug/demo/release 构建，真机+固件 VM 联调未执行**。

| B 项 | 实现 | 验证 |
|---|---|---|
| B1 明文边界 | 保持全局 `usesCleartextTraffic=false`；LAN 用原始 Socket（`RawSocketLanHttpTransport`），运行时三重校验「家庭 Wi-Fi + RFC1918/链路本地/loopback + 用户开启」；公网地址拒绝 | contract T 段断言；JVM 私网/公网测试; network_security_config 注释说明 |
| B2 LanApiClient | pair/status/cmd，Bearer、3s/5s 超时、JSON 容错、1001–1006 映射 | JVM mock ServerSocket；contract 断言 |
| B3 发现与配对 | `ConnectivityManager/LinkProperties` 网关自动发现 + 手动私网 IP；pair_key 输入（不保存/不打印）；token 存 EncryptedSharedPreferences + Keystore | contract；真机未验 |
| B4 TransportRouter | LAN 优先；传输失败/离开家庭 Wi-Fi 回退云端；同一 commandId；业务 1002 不回退并提示固件不支持 | JVM 回退策略；contract 断言；真机未验 |
| B5 UI 接线 | 登录页「局域网直连（无需服务器）」入口；本地-only 主界面；首页/设备详情/管控/应用类别阻断走 Router；传输标识 | contract；真机 UI 未验 |
| B6 安全 | token 401 清配对；不打印 pair_key/token；云端 HTTPS/TLS 不变 | contract 断言；安全审计待做 |
| B7 测试 | JVM 97/97；contract 523；debug/demo/release 构建 PASS | 见下 |
| B8 联调 | **未执行**（无真机/无固件 VM；需 A 部分 pair_key/VM IP） | 待联调 |
| B9 文档 | `android-app/README.md` §19；本记录 | — |

已知限制：固件本地 API 当前只分发 8 个旧动作（新动作返回 1002，APP 已显示“固件版本不支持”）；LAN 明文为 v1 过渡方案，量产前按 A12 升级 HTTPS/TOFU。

---

## 10. 商家动作补全记录（2026-12-14 晚）

固件 1.3.1 动作集从 16 扩到 **19**，新增：

| 动作 | 说明 |
|---|---|
| `device.reboot` | 远程重启；MQTT/本地 API 固定 argv，重启前写日志 |
| `config.resend` | 重发当前状态/配置（`status_publish 1`） |
| `ota.check` | 立即拉取已签名 manifest，按 OTA 策略检查/安装 |
| `ota.update` | 按 `manifest_id` + `version` 下发 OTA（原有动作，商家页已接线） |

商家页设备详情已移除“待插件支持”，三个按钮分别对应上述动作；OTA 下发弹窗要求填 `manifest_id/version`，仍需要服务器提供已签名 manifest + 公网 HTTPS 镜像地址。
