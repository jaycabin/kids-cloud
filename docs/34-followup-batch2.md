# 34 · 第二批（无真机可做项）交付：绑定二维码 / 题库 CSV / 管理台 QR / 硬化

> 日期：2026-12-15。基线：main `0c05188` + PR #1。目标：把 N25、管理台二维码、题库完善、镜像硬化在无真机条件下做完。

## 1. 云端绑定二维码（N25）

- 载荷：`kidscloud://bind?v=1&d=<device_id>&c=<6位绑定码>`
- 固件：`GET /cgi-bin/admin?op=bind.qr` → 读取 UCI `kids-remote.main.bind_code`（由产线 apply 脚本写入），返回绑定二维码内容；未配置返回 409 `bind_not_configured`
- 产线：`scripts/factory-provision.mjs` 的 `labels.csv` 新增 `bind_qr`、`pair_qr` 两列；`apply-*.sh` 增加 `uci set kids-remote.main.bind_code=...`
- APK：`OnboardingActivity` 第 4 步新增「扫码绑定（机身二维码）」，ZXing 扫描 `kidscloud://bind`，自动填 device_id + 6 位码并提交绑定（解析器 `LanQrRules.parseBind` + JVM 单测 `LanQrRulesTest`）
- 说明：APK 扫码只填字段并触发 `POST /api/bind`；云端逻辑未改。

## 2. 管理台二维码卡片

- 系统页新增「绑定二维码」面板：
  - 展示 `pair.qr` 生成的二维码（SVG）与 payload；
  - 复制内容、下载 SVG；
  - **换码**：`POST pair.rotate`，旧贴纸/旧 token 失效；接口返回新 token，管理台自动续期（不会把自己踢出登录）；
  - 绑定码已配置时显示云端绑定二维码内容。
- `pair.rotate` 行为变化：不再直接删除 token，而是生成新 token 写入并返回；旧 token 立即 401。
- `pair.qr` / `pair.qr.png`（SVG）/ `bind.qr` 均需 Bearer。

## 3. 题库完善

- **CSV 导入**：`POST bank.import&grade=gX` 支持 `question,optionA,optionB,optionC,optionD,answer[,id]`（可选表头，UTF-8，支持引号转义）；无 id 自动生成 `gXqNNNN`
- **选项唯一校验**：同题四个选项重复 → 400 `duplicate_option`
- **删除年级题库**：`POST bank.delete&grade=gX`，管理台「清除该年级题库」按钮
- 生成器 `tools/generate-bank.mjs`：选项去重（`uniqueOpts`），减少重复选项
- 仍保留 JSON 导入、导出、统计（题型/大小/题量/自定义状态）

## 4. 镜像硬化

- `build-image.sh` 新增 `DISABLE_DROPBEAR=1`：向 ImageBuilder 传 `-dropbear`，镜像不带 SSH
- 已有 `PAIR_KEY`、`ROOT_PASSWORD`、`--ota-pubkey`、`--git-sha` 可组合用于测试/生产
- 本轮构建：
  - 测试镜像：`ROOT_PASSWORD=owtest123`（便于 VM 测试）
  - 硬化镜像：`DISABLE_DROPBEAR=1 PAIR_KEY=0123...`（无 SSH；固定 pair_key 仅测试用）

## 5. VM 实测（测试镜像，sha256 `3944da76…`）

```
csv import: 200 {"grade":"g4","questions":3,"bytes":248,"total":18}
csv dup options: 400 duplicate_option
csv bad: 400 invalid_csv
stats g4: questions=3 bytes=248
delete g4: 200 deleted=true total=15
bind.qr: 200 {"payload":"kidscloud://bind?v=1&d=ow-00155d010443&c=123456"}
rotate: 200 rotated=true newtoken=32 payload=kidscloud://pair?...&k=<new>
old token after rotate: 401 unauthorized
new token pair.qr: 200 payload 正常
```

此前一轮已验证：题库 JSON 导入/导出、API 15/15（401/403/429、状态字段、16 动作、幂等、限速）、QR SVG、`net.online`。

## 6. 未在本批完成

- OTA 本地实飞（main 已在 QEMU 验证 1.3.1→1.3.2；本批未重复）
- ARM64 构建（367MB IB 未下载）
- 真机/模拟器相机扫码
- UI 整体视觉重做（只做了二维码面板 + 统计/导入面板增量）
- 本地云端 compose 联调
