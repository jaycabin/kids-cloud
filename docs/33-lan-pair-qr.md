# 33 · 机身二维码配对（持久化登录凭证）与 APK 1.1.0 对不上清单

> 日期：2026-12-14。固件基线：1.3.1 console（`release/1.3.1-console-unified` + 本次改动）。
> 目标：家长 APP 第一次在局域网连接路由器时，扫机身贴纸二维码即可完成配对；二维码等价于"持久化配对凭证"，之后 APP 用配对得到的 token 直连。

---

## 1. 结论

**能做，而且固件侧本轮已经补上二维码内容与 PNG 接口；APK 1.1.0 还差扫码能力。**

- 固件已有 `pair_key`（32 hex）与 `POST /cgi-bin/api?op=pair`；
- 本轮新增：
  - 管理 API `GET /cgi-bin/admin?op=pair.qr` → 返回二维码内容（Bearer 鉴权）
  - 管理 API `GET /cgi-bin/admin?op=pair.qr.png` → 直接返回二维码 SVG（OpenWrt 的 `qrencode` 未编 PNG，输出 SVG；Bearer 鉴权）
  - 管理 API `POST /cgi-bin/admin?op=pair.rotate` → 轮换 pair_key、清 token（机身贴纸需重打）
  - 产线脚本 `/usr/lib/kids-remote/pairqr.sh` → 输出二维码内容，供贴纸/标签打印
  - 镜像新增 `qrencode` 包
- APK 1.1.0 **没有相机权限、没有二维码扫描库**，`LanPairActivity` 只有"路由器地址 + pair_key"手输；要实现扫码必须发新 APK。

---

## 2. 二维码内容格式（固件已实现）

```
kidscloud://pair?v=1&d=<device_id>&k=<pair_key>&i=<lan_ip>
```

示例：

```
kidscloud://pair?v=1&d=ow-00155d010433&k=63ab59f3899e438b462c3da438fc495c&i=10.10.10.1
```

- `d`：设备 device_id（`[A-Za-z0-9._-]{1,64}`）
- `k`：pair_key（32 hex）；**二维码即凭证**
- `i`：LAN IP 提示（可选；APP 也可用网关自动探测）

### 安全模型

- 贴纸 = 设备配对密钥，等同"路由器 Wi-Fi 密码贴纸"；只允许 **LAN + 私网** 使用，云端仍 TLS。
- 配对失败按 IP 限速（5 次/10 分钟）；pair 成功换 token（32 hex，存 APP Keystore）。
- 贴纸被拍照泄露的风险：同网段者可配对；用 **rotate** 轮换后旧贴纸失效，需重打。
- 建议：贴纸放在机身内侧/电池仓；包装内不要外露；售后换机/重置时重新生成。
- token 是 APP 的持久登录态；二维码只在首次/重装/换机时使用。

---

## 3. 固件侧使用方式

### 3.1 产线打码

```sh
# 路由器上
/usr/lib/kids-remote/pairqr.sh
# -> kidscloud://pair?v=1&d=ow-xxxx&k=<32hex>&i=10.10.10.1
```

把输出交给标签打印（QR 生成器/`qrencode` 均可），贴机身；同时可把 `pair_key` 写入工装数据库。

### 3.2 管理台/工具取二维码

```sh
# 取 token（管理密码或 pair_key 换）
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"key":"<pair_key>"}' 'http://10.10.10.1/cgi-bin/admin?op=pair'
# 二维码内容
curl -s -H 'Authorization: Bearer <token>' \
  'http://10.10.10.1/cgi-bin/admin?op=pair.qr'
# 二维码 SVG（op 名仍为 pair.qr.png 以兼容）
curl -s -H 'Authorization: Bearer <token>' \
  'http://10.10.10.1/cgi-bin/admin?op=pair.qr.png' -o pair.svg
# 轮换（旧贴纸作废）
curl -s -X POST -H 'Authorization: Bearer <token>' \
  'http://10.10.10.1/cgi-bin/admin?op=pair.rotate'
```

### 3.3 APP 扫码后的动作（APK 待实现）

1. 相机扫码 → 解析 `kidscloud://pair`；
2. 校验私网 + 家庭 Wi-Fi（复用 `LanAddressRules.isPrivateHost`）；
3. `POST http://<i 或网关>:8080/cgi-bin/api?op=pair` `{"key":"<k>"}`；
4. 保存 token 到 `EncryptedSharedPreferences`；
5. 后续 status/cmd 全部带 `Authorization: Bearer <token>`。

---

## 4. APK 1.1.0 与固件对不上的地方

| # | 项 | APK 1.1.0 现状 | 固件 1.3.1 现状 | 结论 |
|---|---|---|---|---|
| 1 | 二维码扫描 | **无 CAMERA 权限、无扫码库**；`LanPairActivity` 仅手输地址+pair_key | 已提供 QR 内容/PNG | **APK 需新增扫码** |
| 2 | 端口 | 默认 `:8080`（`RawLanHttpTransport`） | 1.3.1 门户/API 共享 8080 | ✅ 对得上 |
| 3 | 传输 | 原始 Socket 发 HTTP（绕过 `usesCleartextTraffic=false`），只允许私网 | 8080 HTTP | ✅ 对得上；公网仍 TLS |
| 4 | pair 流程 | `POST /cgi-bin/api?op=pair {"key":pair_key}` | 同左 | ✅ |
| 5 | status 字段 | 需要 `model/capabilities/lan_ip/portal_enabled/local_api_enabled/server_time` | 1.3.1 已提供 | ✅ |
| 6 | 错误码 | 依赖 HTTP 401/403/429 | 原 1.3.1 返回 200；**我们已修 A3** | ✅ 用 unified 版 |
| 7 | 指令 id | `LanCommandIds.isValid`（8–64 hex/UUID） | validate 同规则 | ✅ |
| 8 | 指令集 | 16 动作（app/category/domain/exam/ota） | 1.3.1 已分发 | ✅ |
| 9 | 版本/签名 | 1.1.0 vc2，`CN=KidsCloud Test Release` 测试证书 | — | ⚠️ 非正式发布签名 |
| 10 | 扫码后持久化 | 无扫码；token 已存 Keystore | — | 需 APK 扫码 + 复用 token 逻辑 |

---

## 5. APK 改造清单（下一版）

1. `AndroidManifest.xml`：加 `android.permission.CAMERA`；
2. 依赖扫码库：`com.journeyapps:zxing-android-embedded`（或 ML Kit barcode）；
3. 新 `LanScanActivity`：CameraX/ZXing 扫描 → 解析 `kidscloud://pair`；
4. `LanPairActivity` 增加"扫码"按钮/自动填 host+pair_key；仍保留手输作为兜底；
5. 校验 host 私网、pair_key 32 hex、device_id 合法；
6. 沿用现有 token 存储与 `TransportRouter`；
7. release 用正式 keystore 重签（当前是测试证书）。

---

## 6. 本轮固件改动

- `files/usr/share/kids-remote/cgi-bin/admin`：新增 `pair.qr` / `pair.qr.png` / `pair.rotate`；HTTP 状态带 reason phrase
- `files/usr/lib/kids-remote/pairqr.sh`：产线二维码内容输出
- `packages-common.txt`：新增 `qrencode`
- 构建/验证：见 `docs/32`（1.3.1 unified）与本文件 §3。
