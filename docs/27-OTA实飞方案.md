# 27 · 批次 2 OTA 实飞方案（测试签名 / 发布步骤 / QEMU 实飞 / 回滚 / 验收）

> 版本：2026-12-15（批次 2 / T51）｜负责：client-integration｜状态：**服务端链路验收通过；设备端实飞被 2 个固件/云端对接缺陷阻塞（见 §0/§6）**
>
> 关联：`docs/02-contracts.md`（A27/A30/A32/D18）、`docs/06-端侧对接与联调.md`、`docs/25-后续工作计划.md`
>
> 约束：只做测试 OTA 准备与远端 QEMU 试跑；**未改生产容器、未改 admin/router 源码、未 commit、未删除测试数据**。

## 0. 结论摘要（先看这里）

1. **测试密钥/签名/服务端链路 OK**：测试 Ed25519 密钥对（仓库外）；当前线上为 **out-ota3** 完整 1.3.2 镜像（15,491,517 B，sha256 `774c1b77…`，build `20261214T183749Z`，git `3675760`），已重签（signature `c234f30c…`）；`scripts/ota-batch2-kit.mjs` 重签结果与线上逐字节一致；`scripts/ota-batch2-readiness.mjs` 8/8 PASS（设备 JWT → 签名 manifest → 托管镜像 sha256/gzip）。旧产物 sha `1edcb36e`（15,491,381 B，signature `defa9b3d…`）在 02:40 被替换，历史见 §3。
2. **设备端 OTA 有 3 个独立缺陷（源码复核 + QEMU/生产 API 实测；不是单纯 QEMU 问题）**，任一都足以让真机/实飞失败：
   - **(a) OTA_BASE 在 source 时冻结**：`ota.sh:23` 写 `OTA_BASE=${EXAM_API_BASE:-}`；`actions.d/ota.check.sh` 与 `telemetry.sh` 都是**先 source ota.sh、后 `config_load`**（telemetry 行 18 / 行 272）→ `OTA_BASE` 为空 → `ota_check` 首行 `[ -n "$OTA_BASE" ] || return 0` → **空转并返回 0**。QEMU 实测：`ota.check.sh` rc=0 但 `/etc/kids-remote/ota` 目录都没创建。
   - **(b) `ota.update.sh` 从不 `config_load`**：`OTA_ENABLED` 为空 → `ota_install` 第一行 `[ "$OTA_ENABLED" = 1 ] || return 1` → action 退出 1005（shell 显示 237）。cmd/manual `ota.update` 必失败。
   - **(c) `ota_token()` POST 缺 `aud:"ota"` 且缺 `Content-Type: application/json`**：云端默认签 `aud=exam-api`，而 manifest 端点强制 `aud=ota`（`bind-api/src/routes/ota-device.js:27`）→ **403**（生产 API 实测：无 aud→403、aud=ota→200）；不带 Content-Type 时 `uclient-fetch --post-file` 直接失败（QEMU：POST0_RC=8；加 header 后 POST1_RC=0 拿到 token）。
   - **out-ota3（git 3675760，已上线）仍是旧代码**（staging 复核）；但 **03:10 复核发现工作区已出现修复（未 commit、未重打镜像）**：`ota.sh` 补 `Content-Type`+`aud:"ota"`+调用时重读 `OTA_BASE`；`ota.update.sh` 补 `config_load`；`build-image.sh` 补 `sysupgrade.conf` 登记（详见 §6.4/§11）。需重打镜像+重签+实飞复验，并修正保留清单（见 §11.3）。
3. **QEMU 实飞**：本机无 QEMU/KVM/root，不可行；远端 8.213.238.8（qemu 7.2.22 + OVMF，TCG 无 KVM）**可启动** 1.3.1 EFI 基线（32–38 s）与 1.3.2 镜像；本次完成设备联网、HTTPS healthz（`FETCH_RC=0`）、agent 启动/MQTT 认证（能发布 retained `online=false`），但 TCG 下 MQTT 订阅确认 >10 s 触发固件 10 s 超时 → 一直 `online=false`，cmd 收不到；`ota.update` 始终 1005（已定位到 (b)），**完整 1.3.1→1.3.2 sysupgrade 未到达**；另有同机 QEMU 抢占内存（可用 ~200MB）、工具 segfault。
4. **发布侧缺口**：生产未部署 ingest-worker → `command_jobs(ota.update)` 无人泵送、`ota.*` 事件无人入库、`ota_devices`/progress 不更新（job 1 仍 running/pending）；镜像内 `/etc/sysupgrade.conf` 为空（Makefile postinst 未在 ImageBuilder 流程执行），裸 OTA 后会丢 CA/ota.pub/pending；admin PATCH 不能改 sha256/size_bytes（本次由 Lead 用 DB 修正）。详见 §11。
5. **并发变更提醒**：02:40 线上镜像/manifest 被替换为 out-ota3（`774c1b77`）；02:41 远端出现 2 个 QEMU（含非本任务的 `/tmp/fw-ota.img`，即 Lead/其他同事的实飞）；本文件的签名/验收/产物已同步为 `774c1b77`，QEMU 实飞中 flight3/diag 使用旧 host 文件；dbg2 期间线上已切换到新镜像（其 seed manifest 为 774c1b77），仍被上述缺陷阻塞；缺陷结论对新版同样成立（已按 out-ota3 staging 复核）。

## 1. 现状快照（2026-12-15 02:xx +08，只读核对）

| 对象 | 值 |
|---|---|
| 测试固件 | `firmware.id=1`：version `1.3.2`、model `kids-x86-64`、size `15491517`、sha256 `774c1b77c00903222269a1627aeea879a2fe3d83b20eca124915f37172bef937`、min_version `1.3.1`、signature `c234f30c…7b58f26df9364a05`、url `https://api.jaynb.com/firmware/kids-1.3.2-efi.img.gz`、channel `internal`、status `published` |
| 托管镜像 | 远端 `/opt/1panel/www/sites/api/firmware/kids-1.3.2-efi.img.gz`，15,491,517 B（out-ota3，02:40 替换）；下载 sha256/gzip 完整（raw 285,507,072 B） |
| OTA job | `ota_jobs.id=1`：firmware 1、target `{"type":"devices","device_ids":["KIDS-CLOUD01"]}`、rollout 100、status `running`、executor_state `running`；`ota_devices`：KIDS-CLOUD01 `pending` / progress 0；`command_jobs.c59b9029c0628a9e` = KIDS-CLOUD01 `ota.update` `pending` attempts 0 |
| 测试设备 | KIDS-CLOUD01（owner parenttest）、KIDS-CLOUD02（owner null）：model `kids-x86-64`、fw_version `1.3.1`、secret_version 1；`devices_admin_meta.online=false`（02:53 核对 last_seen 02:15:44 +08） |
| 构建 | 1.3.2：`out-ota3`，version 1.3.2、build_id `20261214T183749Z`、git `3675760`；1.3.1 基线：`out-ota-base3`（build `20261214T183247Z`、git `d6a598f`）；实飞用的是更早的 `out-ota-base`（build `20261214T165837Z`、git `d6a598f`） |
| 测试密钥 | 私钥 `/data/dsh/home/kids-ota-batch2/keys/ota-test.key`（0600，复制自 `/data/dsh/home/.ssh-practice/ota-test/ota-test.key`）；公钥同目录 `ota-test.pub`；SHA256(PEM)=`f21c1e28322aa354f30091b70ffc733af4cf83e3bd522de0b9e2e430c61aa074`（= 镜像构建 manifest 的 `ota.pubkey_sha256`） |
| ingest-worker | **未部署**（生产容器无此服务）→ 命令泵送与事件入库均不工作 |

> 说明：测试数据（KIDS-CLOUD01/02、parenttest、firmware/ota_job 测试记录）按要求**保留未删**，出测试前按 docs/25 清理。

## 2. 测试 OTA 签名密钥（仅测试）

- **算法/格式**：Ed25519；私钥 PKCS#8 PEM（0600）、公钥 SPKI PEM（0644）。
- **生成**：`node scripts/ota-batch2-kit.mjs keygen --key-dir <仓库外目录>`（`crypto.generateKeyPairSync('ed25519')`），或 `openssl genpkey -algorithm ed25519`。**私钥永不进仓库/镜像/CI**；镜像只通过 `build-image.sh --ota-pubkey <pubkey>` 内置公钥。
- **本次测试密钥**：仓库外 `/data/dsh/home/kids-ota-batch2/keys/`（原始私钥也在 `/data/dsh/home/.ssh-practice/ota-test/`）；已烧入 1.3.2 镜像 `/etc/kids-remote/ota.pub`（sha256(PEM) 与 `build-manifest-1.3.2.json` 的 `ota.pubkey_sha256` 一致）。
- **生产密钥管理建议**：离线机/HSM 生成与签名；私钥分片/双人控制；只把公钥交给构建；测试 key 与生产 key 物理隔离；轮换时先发含新公钥的镜像，再切换签名 key（旧设备只认旧公钥，过渡期需用旧 key 签新 manifest）；泄露 → 立刻轮换+吊销并评估已下发版本；签名记录留档（manifest、sha256、build_id、git_sha）。
- 生产签名脚本：`scripts/sign-firmware-manifest.mjs`（canonical：`version\nsha256\nurl\nmodel\nmin_version\n`）；`scripts/ota-batch2-kit.mjs` 与其交叉校验，避免两套实现漂移。

## 3. 镜像、manifest 签名（可复现命令）

产物在仓库外 `/data/dsh/home/kids-ota-batch2/artifacts/`：

```bash
# 1) 完整镜像（当前线上 out-ota3：远端 /opt/kids-build/out-ota3，02:40 上传；与托管 URL 同一文件）
#    历史：旧 1.3.2（out-ota2，sha 1edcb36e，size 15491381，sig defa9b3d）已于 02:40 被替换，勿再使用。
#    kids-1.3.2-full-efi.img.gz  sha256=774c1b77…  size=15491517  raw=285507072
# 2) 重签（输出 firmware-record.json / signed-manifest.json / release-plan.json）
node scripts/ota-batch2-kit.mjs stage \
  --image /data/dsh/home/kids-ota-batch2/artifacts/kids-1.3.2-full-efi.img.gz \
  --version 1.3.2 --url https://api.jaynb.com/firmware/kids-1.3.2-efi.img.gz \
  --model kids-x86-64 --min-version 1.3.1 --channel internal \
  --key /data/dsh/home/kids-ota-batch2/keys/ota-test.key \
  --pubkey /data/dsh/home/kids-ota-batch2/keys/ota-test.pub
#    → signature c234f30c…（与线上 firmware id=1 的 signature 完全一致）
# 3) 独立验签（官方脚本）
node scripts/sign-firmware-manifest.mjs verify --version 1.3.2 \
  --sha256 774c1b77c00903222269a1627aeea879a2fe3d83b20eca124915f37172bef937 \
  --url https://api.jaynb.com/firmware/kids-1.3.2-efi.img.gz --model kids-x86-64 \
  --min-version 1.3.1 \
  --signature c234f30caafce6e07522261e758d194578c6d3b5582504e8e66eb336bd3c7c978c10c7abbc049e7cd7f44e7f269b7c3c70681ee8fb16b5b47b58f26df9364a05 \
  --pubkey /data/dsh/home/kids-ota-batch2/keys/ota-test.pub   # → OK
# 4) 镜像完整性/gzip
node scripts/ota-batch2-kit.mjs verify-image \
  --image /data/dsh/home/kids-ota-batch2/artifacts/kids-1.3.2-full-efi.img.gz \
  --manifest /data/dsh/home/kids-ota-batch2/artifacts/signed-manifest.json   # → OK
```

- 历史坑：`deliverables/firmware-ota-test/` 里 1.3.2 文件是**截断的 10MB 样本**（与 manifest sha 不符），不可用于真机/QEMU；已由完整镜像替换，**不要**把它们当实飞镜像。
- `.img.gz` 末尾有填充字节（GNU `gzip -t` 返回 rc=2 “trailing garbage ignored”，**属该构建产物正常现象**；node `zlib.gunzipSync` 可完整解压）；用 `scripts/ota-batch2-kit.mjs verify-image` / readiness 的 gzip 校验判断完整性，勿只看 `gzip -t` rc。
- 托管：本次沿用旧 URL `kids-1.3.2-efi.img.gz`（响应带 `Cache-Control: immutable` 风险）；**下次建议版本化文件名**（如 `kids-1.3.2-<sha8>.img.gz`），避免 CDN/客户端缓存旧内容。

## 4. 测试发布步骤（设计 + 本次实际状态）

> 顺序：完整镜像 → 托管 → firmware 记录 → ota_job → execute → 设备拉 manifest → 安装。生产当前 `ota_job 1` 已存在（目标仅 KIDS-CLOUD01），下述为完整可重建流程。

1. **选镜像/校验**：确认是 `squashfs-combined-efi`（或项目约定的 legacy/ext4 变体）完整 gz；`sha256` + `raw` 大小 + `gzip` 完整；`build-manifest` 中 `ota.pubkey_sha256` 与镜像内 `ota.pub` 一致。
2. **上传托管**：`/opt/1panel/www/sites/api/firmware/<file>`；`curl -sI https://api.jaynb.com/firmware/<file>` 核对 content-length；`curl -s … | sha256sum` 核对。
3. **firmware 记录**：`POST /api/admin/firmware`（admin 会话 + CSRF）
   ```json
   {"version":"1.3.2","model":"kids-x86-64","size_bytes":15491517,
    "sha256":"774c1b77…f937","url":"https://api.jaynb.com/firmware/kids-1.3.2-efi.img.gz",
    "release_notes":"batch2 OTA test full image 1.3.2","status":"published",
    "signature":"c234f30c…4a05","min_version":"1.3.1","channel":"internal"}
   ```
   - **限制**：`PATCH /api/admin/firmware/:id` 仅支持 `status/release_notes/url/signature/min_version/channel`，**不能改 sha256/size_bytes/version/model**；同 `(version,model)` 唯一。本次先建 1.3.2 记录后镜像更新，由 Lead 通过 DB 修正 id=1 的 sha/size/url/signature（**属已知缺口，建议 admin 增加带审计的“替换产物”接口，或强制新版本号**）。
   - admin 最小权限/CSRF/cookie 见 `docs/02`；不要把 admin cookie 写进脚本/产物。
4. **ota_job**：`POST /api/admin/ota-jobs`
   ```json
   {"firmware_id":1,"target":{"type":"devices","device_ids":["KIDS-CLOUD01"]},"rollout_percent":100}
   ```
   - **target 创建后不可改**；job 1 只含 KIDS-CLOUD01。KIDS-CLOUD02 需另建 job（或新 job 同时列两台）。
   - 灰度建议：先 1 台（rollout 10/100 取决于实现，本接口按设备集合+rollout_percent；批次 2 为测试设备直通 100%）。
5. **execute**：`POST /api/admin/ota-jobs/1/execute` → 写 `ota_devices` + `command_jobs(ota.update, manifest_id, version)`。
   - **当前生产无 ingest-worker**：execute 只落库，`command_jobs` 不会经 EMQX 下发；`ota.available/progress/result` 事件也不会入库 → admin `GET /api/admin/ota-jobs/:id/progress` 永远 pending。**发布前必须部署 ingest-worker**（或明确以 APP/测试家长发 cmd 作为触发方式，见下）。
6. **触发方式（三选一）**：
   - 设备自动：`ota_auto_install=1` + 处于维护窗口 + 每日 `ota_check`；
   - 家长/测试 APP 发 `kids/<device>/cmd`：`{"v":1,"id":"<16hex>","ts":<epoch>,"action":"ota.update","params":{"manifest_id":"1","version":"1.3.2"},"ttl":300}`（KIDS-CLOUD01 属 `parenttest`，docs/25 测试账号；本次实飞用该方式验证）；
   - 串口/调试直调：`/usr/lib/kids-remote/actions.d/ota.check.sh`、`…/ota.update.sh --manifest-id 1 --version 1.3.2`（本次 QEMU 兜底）。
   - `ota.update` 只传 `manifest_id/version`；URL/哈希/签名来自 manifest（A27/D18）。
7. **设备前置（UCI `/etc/config/kids-remote`）**：`ota_enabled=1`、`exam_api_base=https://api.jaynb.com`、`ota_pubkey_file=/etc/kids-remote/ota.pub`、`device_model=<与 manifest.model 精确匹配>`（QEMU/实机需显式设 `kids-x86-64`，自动探测 `/tmp/sysinfo/model` 不可靠）、`ota_window_start/end`（测试期可 `00:00`–`23:59`，生产保持 `03:00`–`05:00`）、`ca_file=/etc/kids-remote/client-ca.crt`、`mqtt_host=mqtt.jaynb.com`、`device_id/clientid/username=KIDS-CLOUD01`+`secret`（只从环境/密钥文件注入，不落盘明文）。
8. **观察**：`devices.fw_version`（status-bridge 由 `kids/+/status` 更新）、`devices_admin_meta.online`、`ota_devices`/progress（依赖 ingest-worker）、设备 `logread`、`/etc/kids-remote/ota/{device.jwt,manifest.json,image.bin,pending}`、`/etc/kids-remote/version`。
9. **归档**：manifest/签名/镜像 sha/构建 manifest/操作记录；出测试后按 docs/25 清测试数据。

## 5. 设备端 OTA 行为（源码事实，供排障）

- `ota.sh`：`ota_token`（POST /api/device/token，**当前未带 aud**）→ `GET /api/device/ota/manifest`（Bearer，需 aud=ota）→ `ota_manifest_verify`（字段、model 精确匹配或 `all`、目标版本 > 当前、`min_version` ≤ 当前、Ed25519）→ 写 `/etc/kids-remote/ota/manifest.json` → 发 `ota.available`。
- `ota_install(manifest_id,version)`：manifest 缺失则先 `ota_check force`；校验 `manifest_id` 字符集、version 与 manifest 一致、窗口（`KIDS_OTA_FORCE_WINDOW=1` 可绕过）、剩余空间 ≥ `OTA_MIN_FREE_KB`（32768）→ 下载到 `ota/image.bin` → sha256 → 写 `ota/pending` → `sysupgrade -q`（不加 `-n`，保留配置）→ 重启。
- 失败原因（`ota.result` 事件）：`manifest_missing`、`verify_rc_N`（3 版本/防降级、4 签名、5 机型、6 公钥、7 hex）、`manifest_id_invalid`、`version_mismatch`、`outside_window`、`no_space`、`download_failed`、`sha256_mismatch`、`sysupgrade_failed`。
- 重启后 `ota_health_check`：`pending` 目标版本 == 当前 `KIDS_VERSION` → `ota.result {ok:true,phase:booted,version}` 并清 pending；否则 `rollback_required`。
- `KIDS_VERSION` 读 `/etc/kids-remote/version`（1.3.1 镜像为 `1.3.1`；1.3.2 镜像为 `1.3.2`）——**这是 sysupgrade 保留清单必须特别处理的点**（见 §11.2）。
- 事件：`ota.available` / `ota.progress` / `ota.result` 走 `kids/<id>/event`（QoS1）；**需要 ingest-worker 入库**才能在 admin 看到进度。
- 动作返回码：`ota.check`/`ota.update` 的 action 退出码会被 agent 映射为 cmd result（1003=window/参数类，1005=其他失败）；本次 `ota.update` 返回 1005（shell 显示 `237` = 1005 mod 256）。
- 订阅超时：agent 等待 MQTT SUBACK 10 s；TCG 下 TLS 握手+订阅 >10 s → `online=false`、命令收不到（真机通常足够，但 TCG 实测暴露该窗口偏紧，如有需要可评估在 1.3.3 调大/可配）。

## 6. QEMU 实飞：可行性、实际结果、真实阻塞

### 6.1 环境
- **本机（DSH 容器）**：无 `qemu-system-x86_64`、无 `/dev/kvm`、无 root、`/tmp` 256MB、根盘 98%（≈0.8G 可用）→ **本地 QEMU 不可行**（未安装/未提权）。
- **远端 8.213.238.8**（经现成 ops 工具，只读/临时目录；未动生产容器）：`qemu-system-x86_64 7.2.22`、`/usr/share/OVMF/OVMF_{CODE,VARS}_4M.fd`、无 `/dev/kvm`（TCG）、2C/1.6G。**可启动**：1.3.2 legacy 镜像 28 s 到 console；1.3.1 EFI 基线（OVMF）32–38 s 到 console。
- **资源竞争**：远端另有他人 QEMU（`/tmp/fw-ota.img`，01:36 起、-m 256 -smp 2，非本次任务）与生产容器；实飞时 `free -m` 可用内存仅 ~190 MB，且出现 guest 内 `mosquitto_sub` segfault、agent 订阅超时。**不能把 TCG/内存不足下的超时当作产品结论**；建议在 KVM 测试机或至少停掉并行 QEMU、给足内存后复跑。

### 6.2 实飞配置（脚本见 `scripts/ota-qemu-flight.py`，远端副本 `/tmp/ota-flight3.py`）
- 基线：`/tmp/fw-out-ota-base/openwrt-24.10.5-x86-64-generic-squashfs-combined-efi.img.gz`（1.3.1，git d6a598f，OTA 已开、`exam_api_base=https://api.jaynb.com`）；目标：1.3.2 完整镜像（托管 URL）。
- 启动：`qemu-system-x86_64 -m 256 -smp 1 -machine q35 -drive if=pflash…OVMF_CODE_4M -drive if=pflash…OVMF_VARS_4M -drive file=<raw>,if=virtio -netdev user,id=n1 -device virtio-net-pci,netdev=n1 -nographic`（不加 `-no-reboot`，否则 sysupgrade 后无法继续）。
- 网络：该镜像 netifd/br-lan 在 TCG 下数分钟才起（`/etc/init.d/network restart` 更慢）；实飞改为 **停 netifd + 手工建 br-lan/10.0.2.15/默认路由 10.0.2.2 + `/etc/hosts` 写死 api/mqtt 的 8.213.238.8 + `/tmp/resolv.conf`**（QEMU user-net）。这属测试环境变通，真机用正常 netifd。
- 设备：`device_id=KIDS-CLOUD01`、`clientid/username=dev:KIDS-CLOUD01`、`device_model=kids-x86-64`、`mqtt_host=mqtt.jaynb.com:8883`、CA 根（ISRG Root X1，写入 `/etc/kids-remote/client-ca.crt`）、测试 `ota.pub`、`ota_enabled=1`、`ota_auto_install=0`、窗口 `00:00–23:59`、`telemetry_enabled=1`。
- 基线镜像**没有** `/etc/kids-remote/ota.pub` 与 `/etc/kids-remote/client-ca.crt`（尽管 build manifest 声明了 `ota.pubkey_sha256`）；实飞由外部注入。**1.3.2 镜像是否内置 ota.pub 需在发布前用 `build-image.sh`/镜像检查确认**（本次未单独验证）。
- sysupgrade 保留清单：手动追加 `/etc/config/kids-remote`、`/etc/config/network`（首轮）/`/etc/kids-remote/client-ca.crt`、`/etc/kids-remote/ota.pub`、`/etc/kids-remote/ota/pending`；**刻意不保留 `/etc/kids-remote/version`**（否则旧版本号覆盖新镜像 → 健康检查误判 `rollback_required`）。

### 6.3 实飞/诊断结果（2026-12-15 02:20–02:50 +08）

| 检查 | 结果 |
|---|---|
| 1.3.1 基线 UEFI 启动 | ✅ 32–38 s 到 console |
| 手工网络 → ping 10.0.2.2 / 8.213.238.8 | ✅ GW_OK / API_PING_OK |
| guest HTTPS `https://api.jaynb.com/healthz` | ✅ `FETCH_RC=0`，`{"status":"ok","db":"ok",...}` |
| 设备 agent 启动（agent.sh + mosquitto_sub） | ✅ 进程在 |
| MQTT TLS/认证（父账号 usr:parenttest） | ✅ `mosquitto_pub PUB_RC=0`；agent 能发布 retained `online=false` |
| agent 订阅确认 | ❌ TCG 下 >10 s：`subscription not confirmed within 10s … rc=27 kind=timeout`，循环重连 → 始终 `online=false`；父侧 cmd 未被消费 |
| 父侧读 retained status | `{"v":1,"device_id":"KIDS-CLOUD01","online":false,"ts":1797272659}` |
| action `ota.check.sh`（cmd 同路径） | ❌ **空转**：`CHECK1_RC=0` 但 `/etc/kids-remote/ota` 不存在（bug a）；flight3 里看到的 rc=0 即此假成功 |
| 手动 `ota_check force`（正确 source 顺序，诊断） | ❌ rc=1：仅生成 `last_check`，**无 `device.jwt`/`manifest.json`**；`ota_install` 报 `manifest_missing`（bug c：token POST 失败） |
| `uclient-fetch --post-file …/api/device/token`（无 Content-Type） | ❌ `POST0_RC=8`，无 token 输出 |
| 同上 + `--header 'Content-Type: application/json'` + aud=ota | ✅ `POST1_RC=0`，拿到 token（POST0/POST1 唯一差异=Content-Type+aud；服务端 aud 影响 manifest，见 §6.4） |
| 工作区绕过：手工写 aud=ota token + manifest | ✅ 拉 manifest 200（sha 774c1b77 新镜像）；但 action `ota.check.sh` 仍 no-op、`ota.update.sh` 仍 1005（bug a/b 仍在） |
| `ota.update.sh --manifest-id 1 --version 1.3.2` | ❌ 始终 `UPDATE_RC=237`（=1005）；未下载/未刷机/未重启；版本仍 1.3.1 |
| sysupgrade / 重启 / 健康检查 | **未到达**（前置失败） |

> 备注：QEMU 被终止前无法落盘状态；`ota.result` 事件走 MQTT 且生产无 ingest-worker，故无法读取 reason（但上述 3 条已由源码+接口实测闭环定位）。flight3 日志 `artifacts/qemu-flight3.redacted.log`，source 顺序诊断 `qemu-diag.redacted.log`，seed-token 诊断 `qemu-dbg2.redacted.log`。

### 6.4 根因（3 个独立缺陷，**本任务未改源码**）与修复建议

1. **OTA_BASE 冻结（影响 action ota.check + 自动检查）**
   - `ota.sh:23`：`OTA_BASE=${EXAM_API_BASE:-}`（source 时求值）；`config_load` 只设置 `EXAM_API_BASE`，不设置 `OTA_BASE`。
   - `actions.d/ota.check.sh`：`. lib.sh → . ota.sh → config_load → ota_check force`；`telemetry.sh`：行 18 source `ota.sh`、行 272 才 `config_load`。→ `OTA_BASE` 恒空 → `ota_check` 直接 `return 0`。
   - 修复：在 `ota_check`/`ota_install` 调用时读取 `OTA_BASE=${EXAM_API_BASE:-}`（或 `config_load` 里同时设置 `OTA_BASE`/`OTA_PUBKEY`），并统一“先 config_load 再 source ota.sh”。
2. **`ota.update.sh` 未 `config_load`（影响 cmd/manual ota.update）**
   - 该 action 只 source lib.sh/block.sh/ota.sh，不读 UCI → `OTA_ENABLED` 等为空 → `ota_install` 第一行即 `return 1` → action 1005。
   - 修复：在 source ota.sh 前加 `config_load`（与 ota.check.sh 一并调整顺序）。
3. **token POST 契约不符（影响所有 OTA 路径）**
   - `ota_token()` body：`{"device_id":"…","secret":"…"}`，缺 `"aud":"ota"` → 云端默认 `aud=exam-api` → manifest **403**（生产实测）；且 `ota_http()` POST 未设 `Content-Type: application/json` → `uclient-fetch` POST 失败（实测 rc=8，加 header 后 rc=0；bind-api 未注册 form parser）。
   - 修复：body 加 `"aud":"ota"`（可选 `ttl_minutes`），POST 加 `--header 'Content-Type: application/json'`（或 `--post-data` + header）。另建议响应统一：`ota_token` 读 `expires_in`，服务端返回 `token_expires_at`（当前回落 900s，可用但不一致）。
4. **未验证部分**：修复上述后，下载（`uclient-fetch -T 30`，TCG 下 15.5MB 可能超时）、sha256、sysupgrade、重启后 `KIDS_VERSION=1.3.2`、配置保留、`ota_health_check` 仍未实飞证明；需在 KVM/真机重跑（§11）。另 out-ota3 的 3675760 已修 `manifest_id_mismatch`（F17），实飞目标镜像已含；本次基线 1.3.1 旧版无此修复。
5. **镜像内容/build**：旧 1.3.1 基线实测无 `ota.pub`/`client-ca.crt`（与 manifest 声明不符）；out-ota3 构建日志称已写 `ota.pub`（sha f21c…），但 staging 目录未见该文件，**发布前需在 QEMU/真机核对**；`/etc/sysupgrade.conf` 在 out-ota3 staging 仍为空（见 §11）。
6. **修复状态（2026-12-15 03:10 复核）**：工作区已出现针对上述 (a)(b)(c) 与 sysupgrade 登记（`build-image.sh`）的修改（未 commit）：`ota_http` 加 `Content-Type` 头、`ota_token` body 加 `"aud":"ota"`、`ota_check`/`ota_install` 调用时 `OTA_BASE=${EXAM_API_BASE:-$OTA_BASE}`、`ota.update.sh` 加 `config_load`、`build-image.sh` 追加 `/etc/kids-remote` 与 `/etc/config/kids-remote` 到 `sysupgrade.conf`。**尚未重打镜像/重签/实飞**；另注意“保留整个 `/etc/kids-remote`”会把旧 `version` 带过升级（§11.3），应改为逐项保留并排除 `version`。

## 7. 服务端链路验收（已通过）

```bash
OTA_DEVICE_SECRET="$(cat /tmp/ota-secret)" \
node scripts/ota-batch2-readiness.mjs --device-id KIDS-CLOUD01 \
  --pubkey /data/dsh/home/kids-ota-batch2/keys/ota-test.pub \
  --current-version 1.3.1 --model kids-x86-64 \
  --build-manifest /data/dsh/home/kids-ota-batch2/artifacts/build-manifest-1.3.2.json
```
实际结果（日志存 `artifacts/server-acceptance.txt`）：**PASS=8 FAIL=0**
1. 公钥 Ed25519，sha256(PEM)=`f21c1e28…a074`；
2. `POST /api/device/token`（aud=ota）→ 200，exp 30 min，sec_ver=1；
3. `GET /api/device/ota/manifest` → 200，version 1.3.2 / model kids-x86-64 / size 15491517（out-ota3）/ url；
4. manifest 字段格式 OK；
5. Ed25519 验签 OK（canonical sha256 `f578d1c6…`）；
6. 目标 1.3.2 > 当前 1.3.1；min_version 1.3.1 ≤ 当前；model 精确匹配；
7. build manifest 交叉核对：`ota.pubkey_sha256` 一致、build_id `20261214T183749Z`、产物 sha/size 匹配（新镜像）；
8. 托管镜像下载：size 15491517、sha256 `774c1b77…`、gzip 完整（raw 285,507,072）。

**反例（真实生产 API，已复现）**：无 `aud` token → manifest **403**；`aud=ota` → **200**；同一 POST 无 Content-Type 经 uclient-fetch → rc=8、加 `Content-Type: application/json` → rc=0。这证明“云端 manifest 端点本身按 aud 正确鉴权”，同时坐实设备端缺 `aud` 的对接缺陷。

## 8. 负向用例（设计；本轮未逐一上真机）

| 用例 | 构造 | 期望 |
|---|---|---|
| 篡改 sha256 | 修改 manifest sha 后重算/不重签 | `verify_rc_4`；不下载 |
| 篡改 url/model/min_version | 同改 canonical | `verify_rc_4` |
| 错误机型 | manifest model=`kids-arm64-…`，设备 `kids-x86-64` | `verify_rc_5` |
| 降级/同版本 | 当前 1.3.2，manifest 1.3.2 或 1.3.1 | `verify_rc_3`（`ota_version_gt` 不成立） |
| 错误/缺失公钥 | 换 key 或删 `/etc/kids-remote/ota.pub` | `verify_rc_4`/`verify_rc_6` |
| 错误签名 hex | 非 hex/长度不对 | `verify_rc_7` |
| 窗口外 | 当前时间不在 `ota_window_*` 且未设 `KIDS_OTA_FORCE_WINDOW=1` | action 1003 / `outside_window` |
| 截断镜像 | 托管 10MB 截断文件（历史样本） | sha256 不匹配 → `sha256_mismatch`（本次 readiness 已拒绝截断样本：gzip 解压失败/大小不符） |
| token 错 aud/错设备/过期 | 用手工 token 打 manifest | 403/401（本次 403 已复现） |
| 空间不足 | 填满 overlay | `no_space`，不下载 |
| 事件/命令健康 | 无 ingest-worker | cmd 不泵送、progress 不更新（当前生产即此状态） |

## 9. 回滚方案

1. **发布立即停**：`POST /api/admin/ota-jobs/1/cancel`（仅 queued/running；已 installed 不回退）；`pause` 可暂停后续（按接口实现）；`ota_devices` 中 pending 设备不会再被下发。
2. **固件记录下架**：`PATCH /api/admin/firmware/1` `{status:"archived"}`（admin PATCH 允许 status）；托管文件保留以便排查，但设备 manifest 接口只返回 `firmware.status=published` 且 job 有效，因此 archived 后 `no_update`。**回滚镜像不要复用带 immutable 的旧 URL**。
3. **设备侧失败回滚**：
   - 下载/sha/验签/防降级失败：fail-closed，不刷机，旧系统继续运行（本次 `manifest_missing` 即此路径）。
   - `sysupgrade_failed`：保留旧系统（`ota.result` 失败事件），需人工检查。
   - 刷入后异常：`ota_health_check` 发现 `pending` 版本 ≠ 当前 `KIDS_VERSION` → 发 `rollback_required`；**不会自动降级**（防降级禁止低版本）；用串口/救援模式重刷旧镜像，或发更高版本号的修复镜像（推荐 `1.3.3`，避免版本号倒退）。
   - 现场救援：x86 可 U 盘/网启/拆盘刷回；设备端 `/etc/kids-remote` 与 UCI 若按 §11.2 修好保留清单，重刷旧镜像后能恢复身份与 CA/pubkey。
4. **密钥回滚**：若新 key 出问题，用旧私钥对**新版本号**的 manifest 重签（旧设备只信任镜像内旧公钥）；同时把含新公钥的镜像标记 archived。
5. **测试环境回滚**：停止/删除远端 QEMU 进程与 `/tmp/ota-*.img`；删除测试 secret/ppass 文件；测试数据（KIDS-CLOUD01/02、parenttest、测试 firmware/job/command/ota_devices 行）按 docs/25 在出测试前清理；**本轮未删**。

## 10. 验收清单（对照 A27/A32/D18）

- [x] 测试密钥（仓库外、0600、公钥路径与指纹记录）；
- [x] 完整 1.3.2 镜像 + manifest 签名 + 独立验签 + 与线上记录一致；
- [x] 托管 URL 下载 sha256/size/gzip 完整；
- [x] 设备 token（aud=ota）→ manifest 200 → Ed25519 校验 → 镜像校验（readiness 8/8）；
- [x] 负向：无 aud token → manifest 403（真实复现）；截断镜像被拒绝；
- [ ] `ota.check` 实机/实 QEMU 成功（**被 aud 缺陷阻塞**）；
- [ ] `ota.update` → 下载 → sha → sysupgrade → 重启 1.3.2 → 配置保留 → `booted`（**未到达**）；
- [ ] 真机 KIDS-CLOUD01/02 在线、admin 进度/事件入库（**ingest-worker 缺失**）；
- [ ] 窗口/降级/错机型/坏签名在真机的负向（已有单测，实机未跑）。

## 11. 风险与待办（按优先级）

1. **P0（阻塞设备端 OTA，3 个独立缺陷，均为源码级）**：
   - (a) `OTA_BASE` 在 source `ota.sh` 时冻结；`ota.check.sh`/`telemetry.sh` 先 source、后 `config_load` → `ota_check` 空转 rc=0。
   - (b) `ota.update.sh` 无 `config_load` → `OTA_ENABLED` 空 → `ota_install` 立即失败、action 1005。
   - (c) `ota_token()` POST 缺 `aud:"ota"`（→ 403）且缺 `Content-Type: application/json`（→ uclient-fetch POST 失败）。
   - **out-ota3（git 3675760）仍是旧代码**；03:10 工作区已有修复（未 commit/未重打，见 §6.4.6）；需重打镜像 + 重签 + 重跑实飞复验。
2. **P0（发布链路）**：生产无 ingest-worker → admin `ota.update` command 不下发、`ota.*` 事件不进库、progress 不更新。发布前部署（或明确改用家长 cmd/自动检查并接受 admin 无进度）。
3. **P1（sysupgrade 保留清单）**：
   - ImageBuilder 构建不执行 opkg postinst → 镜像内 `/etc/sysupgrade.conf` 为空（旧 1.3.1 基线实测仅注释；**out-ota3/base3 staging 仍为空**；03:10 工作区 build-image.sh 已补登记但未重打）。`router-agent/Makefile:159-162` 的登记只在 opkg 安装时生效 → 裸镜像 OTA 后 `/etc/kids-remote`（CA/ota.pub/pending/题库）会丢。
   - 现有 postinst 若生效，登记整个 `/etc/kids-remote` 会把旧 `/etc/kids-remote/version` 带过升级 → `KIDS_VERSION` 回退为旧值，`ota_health_check` 误报 `rollback_required`。
   - 03:10 工作区 `build-image.sh` 已加登记，但登记的是**整个 `/etc/kids-remote`**（含 `version`）→ 仍会踩上述版本回退；应改为逐项保留（`client-ca.crt`、`ota.pub`、`questions.json`、`banks/`、`quiz.key`、`ota/pending`、`/etc/config/kids-remote`），**排除 `version`** 及 `ota/manifest.json`/`ota/image.bin`/`ota/device.jwt` 等运行态；实机核对 `sysupgrade -l`。
4. **P1（镜像内容）**：旧 1.3.1 基线实测无 `ota.pub`、无 `client-ca.crt`（与 build manifest 的 `ota.pubkey_sha256` 不符）；out-ota3 构建日志称已写 `ota.pub`，但 staging 目录未见，**发布前在 QEMU/真机核对 `/etc/kids-remote/ota.pub` 与版本**；CA 下发/保留流程需明确（或评审改用系统 ca-bundle）。另：`deliverables/firmware-ota-test/` 的 10MB 截断样本不可用。
5. **P1（admin 发布接口）**：`PATCH /firmware` 不能改 sha256/size_bytes/version/model；本次靠 DB 修正。建议加“替换镜像（带审计）”或强制新版本号；同 URL 反复替换与 `Cache-Control: immutable` 冲突，建议版本化文件名。
6. **P1（并发/版本管理）**：实飞期间 02:40 线上镜像/manifest 被替换（旧 1edcb36e → 新 774c1b77），本次产物/验收已同步新值；发布冻结期内应避免同版本覆盖，或强制新版本号（1.3.3）。
7. **P2**：`ota_job.target` 创建后不可改（job 1 只含 KIDS-CLOUD01）；`ota_token` 读 `expires_in` 而服务端返回 `token_expires_at`（回落 900s，可接受但应统一）；out-ota3 已修 F17 `manifest_id_mismatch`，基线 1.3.1 旧版无此修复。
8. **P2（QEMU 复跑）**：远端内存不足/并行 QEMU 会致 MQTT 订阅超时（固件等待 SUBACK 仅 10 s）、工具 segfault；建议 KVM 机或独占内存后重跑；TCG 下 15.5MB 下载可能触发 `uclient-fetch -T 30` 超时，复跑时需区分环境超时与产品失败。
9. **数据清理**：测试账号/设备/固件/job/command/ota_devices、远端临时文件、`/tmp` 中 secret 需在出测试前清理；**本轮保留未删**（只删了本次自己的临时 secret，见 §12）。

## 12. 交付物与路径

**仓库内（本任务新增，未 commit）**
- `docs/27-OTA实飞方案.md`（本文件）
- `scripts/ota-batch2-kit.mjs`（keygen / stage 重签 / verify / fingerprint / verify-image）
- `scripts/ota-batch2-readiness.mjs`（服务端链路验收 8 项）
- `scripts/ota-qemu-flight.py`（远端 QEMU 实飞脚本；环境/注入/保留清单见文件头与 §6）
- **未改** admin/router 源码、未动生产容器、未 commit。

**仓库外（只读/产物，不提交；当前对应当前线上 out-ota3）**
- `/data/dsh/home/kids-ota-batch2/keys/ota-test.{key,pub}`（0600/0644；SHA256(PEM)=f21c1e28…）
- `…/artifacts/kids-1.3.2-full-efi.img.gz`（15,491,517 B，sha256 774c1b77…；旧 1edcb36e 已替换）
- `…/artifacts/build-manifest-1.3.2.json`（out-ota3，build 20261214T183749Z，git 3675760）、`build-SHA256SUMS-1.3.2.txt`
- `…/artifacts/firmware-record.json`、`signed-manifest.json`、`release-plan.json`（kit stage 重签，signature c234f30c…）
- `…/artifacts/server-acceptance.txt`（readiness 8/8 PASS 新镜像）、`sign-verify.txt`、`api-manifest-kids-cloud01.json`
- `…/artifacts/qemu-flight3.redacted.log`、`qemu-diag.redacted.log`、`qemu-dbg2.redacted.log`（脱敏：JWT/secret/parent 密码已替换；设备 secret 与父密码不落盘）
- `/data/dsh/home/kids-ota-batch2/README.md`（索引与复跑命令）

**远端临时（已清理本次 secret；日志/镜像保留供复核）**：本次已删除 `/tmp/ota-secret`、`/tmp/ota-parent-pass`、`/tmp/ota-ca-root.pem`；`/tmp/ota-*.py`、`/tmp/ota-*.log`、原始镜像（脚本 finally 已删）保留少量日志；`/tmp/fw-out-ota-base*/out-ota3/` 等构建产物与 `/tmp/fw-ota.img`（他人 QEMU）**未动**；测试 DB 数据**未动**。

---

## 13. Lead 后续修复与当前状态（2026-12-15 03:xx）

- 已修设备端 4 类缺陷：
  1. `ota_token` 增加 `"aud":"ota"`；
  2. `ota_http` POST 增加 `Content-Type: application/json`（uclient-fetch/curl 两路）；
  3. `OTA_BASE` 在 `ota_check`/`ota_install` 调用时重读（不再 source 时冻结）；`ota.update.sh` 先 `config_load` 再 source `ota.sh`；
  4. sysupgrade 保留改为**逐项路径**（CA、ota.pub、pair_key/token、题库、ota/、state 等），排除 `version`，避免旧版本号覆盖新镜像导致 health check 误判。
- 另修 manifest_id 与 version 混用；`ota.update` 不再把固件记录 id 当版本。
- 当前构建：`/opt/kids-build/out-final2`（1.3.2，含上述修复）；最终 sha/签名以 `deliverables/firmware-ota-final` 与线上 firmware id=1 为准。
- 仍阻塞：QEMU TCG 下 MQTT 订阅确认/发布挂起，未完成 sysupgrade 实飞；真实路由或 KVM 环境复飞。ingest-worker 未部署，ota_job 的 command_jobs 需由 admin 设备动作 `ota.update` 直发替代。

## 14. 最终状态（2026-12-15 03:55）

- 最终 1.3.2 镜像：`deliverables/firmware-ota-final/openwrt-24.10.5-x86-64-generic-squashfs-combined-efi.img.gz`
  - size 15,495,184；sha256 `04d65d1772b76087068783164aeb1f63573c090fddfc0415adcfe7e51ab7e7c5`
  - 已确认构建日志“OTA 公钥已写入镜像”；sysupgrade 逐项保留 17 条（不含 version）；OTA 4 缺陷已修；固件测试 146/146。
- 线上 firmware id=1 已更新为该 sha/size/签名；ota_job 1 running；manifest 接口返回新值。
- 仍未完成：设备端 sysupgrade 实飞（QEMU 网络限制）；ingest-worker 未部署；真机/KVM 复飞后再补 docs/27 的 PASS 证据。

## 15. 真机等价 OTA 实飞成功（QEMU 控制台直调，2026-12-15 05:05–05:07）

> 绕开 QEMU 下不可靠的 MQTT 回调，直接在 1.3.1 基线控制台执行固件自己的 `ota_install`；验证的是同一套 token→签名 manifest→验签→下载→sha256→sysupgrade→重启链路。

- 基线：`/opt/kids-build/out-base5` 1.3.1 squashfs-combined-efi（含 `ota.pub`、sysupgrade 17 项、OTA 修复），QEMU 192MB。
- 设备配置：`device_id=KIDS-CLOUD01`、真实 secret、`exam_api_base=https://api.jaynb.com`、`ota_enabled=1`、窗口 00:00–23:59；`/etc/hosts` 将 api 指到 QEMU 宿主别名 **10.10.10.2**（此前误写 10.0.2.2，这也是 QEMU 下 MQTT/HTTPS 卡住的根因之一，不是云端故障）。
- 实际过程：
  1. `ota_check force`：POST `/api/device/token` 成功写入 `device.jwt`，GET manifest 写入 `manifest.json`（version 1.3.2、sha256 `04d65d…`、size 15,495,184、min 1.3.1）；
  2. 首次验签返回 **5**：`DEVICE_MODEL=QEMU_Standard_PC__i440FX___PIIX_` 与 manifest `kids-x86-64` 不一致；在 VM 设置 `uci device_model='kids-x86-64'` 后 `ota_manifest_verify` 返回 **0**。→ 已在构建中写死 `option device_model '${MODEL}'`；
  3. `OTA_MIN_FREE_KB=1024 ota_install 1 1.3.2`：下载→sha256 校验→`sysupgrade`（TERM/KILL 进程、切 ramdisk、写 vda1/vda2）→自动重启；
  4. 重启后：`/etc/kids-remote/version` = **1.3.2**；`uci device_model` 保留；`/etc/kids-remote/ota.pub` 保留；`/etc/sysupgrade.conf` 17 项保留；`ota/pending` 已被健康检查处理。
- 另发现：镜像缺 `/etc/kids-remote/client-ca.crt`，设备 MQTT 会报 CA chain not found；已在 `build-image.sh` 增加 `--ca-bundle`（默认取构建机系统 CA 链）写入镜像。
- 结论：**1.3.1→1.3.2 OTA 的 token/manifest/验签/下载/刷写/重启/状态保留全链路已真实跑通**；最终镜像（out-final5）包含 device_model 与 CA 修复，需按最终 sha 重新发布/验签。

## 16. 最终 1.3.2 镜像（out-final6）与 QEMU 真机等价上线

- 构建：`MQTT_HOST=mqtt.jaynb.com EXAM_API_BASE=https://api.jaynb.com OTA_ENABLED=1 --model kids-x86-64 --ota-pubkey ...`；修复后镜像内置：
  - `option device_model 'kids-x86-64'`（OTA 机型校验不再 rc=5）；
  - `/etc/kids-remote/client-ca.crt`（系统 CA 链，222KB，MQTT TLS 可验）；
  - `/etc/kids-remote/ota.pub`（sha256 f21c1e28…）；
  - `mqtt_host=mqtt.jaynb.com`、`exam_api_base=https://api.jaynb.com`、sysupgrade 17 项（不含 version）。
- 最终产物：`2,887,160e9b9c3dd89bee7cf79c5f78f1460137fd2a5f40e23abfc59f4892eb2c`（sha256），size **15,619,702**；`deliverables/firmware-ota-final/` 与线上 `firmware.id=1` 已同步。
- QEMU（192MB，无 KVM）最终镜像实测：1.3.2 启动 → 配网/路由 → 设置 `device_id=KIDS-CLOUD01`、真实 secret、`clientid/username=dev:KIDS-CLOUD01`（工厂脚本会同时写入；只改 device_id 会沿用首次启动的 `ow-*` username 导致 MQTT auth `unknown_principal`）→ MQTT 连接成功 → `published retained status online=true` → `devices_admin_meta.online=true`，商家侧可见在线。
- 注意：F02 慢设备兜底仍会在 SUBACK 未观测时继续（QEMU TCG 约 10s）；`mosquitto_sub -d` 的调试行进入 stdout FIFO 会产生 `unexpected topic ignored: Client` 警告，不影响在线/命令/OTA；可在后续版本移除 `-d` 并更新对应测试消除日志噪音。

## 17. OTA 任务台全自动路径闭环（2026-12-15 05:40–05:55）

- 修复任务台真缺口：`POST /api/admin/ota-jobs` 原先只建 `ota_jobs`（`dispatch: stub`），不生成 `/command_jobs`/`ota_devices`，永远到不了设备。现在：解析目标设备（all/model 仅 active；devices 校验存在）→ 事务写 `ota_jobs(running/running)` + 每台 `ota_devices(pending)` + 每台 `command_jobs(action=ota.update, params={manifest_id,version}, expires=+30m)`；响应 `dispatched` 台数；审计 `dispatch=command_jobs`。
- 修复回执时序：升级重启后 QoS1 重投的 `ota.update` 会在新版本上再次执行并回 1005；ingest 记录回执时若 `devices.fw_version == 目标版本` 则按成功；并新增 `reconcileOtaJobs()` 每 5s 扫 `ota_devices`（非 installed 且 `fw_version == firmware.version` → installed/100、命令 done、重算 stats/job）；不依赖回执到达顺序。
- 实测（QEMU 1.3.1 基线，真实 job）：
  - job 2：设备收到并回 1003（窗口外）→ 失败（链路通，业务按窗口拒绝）；
  - job 3：升级到 1.3.2，但重启后重投回执 1005 → 曾误判 failed（暴露时序 bug）；
  - job 4：窗口外再次 1003 → 失败；
  - job 5：设窗口=00:00–23:59 → 设备收到 → 真实 sysupgrade → 重启 1.3.2 → 对账后：`ota_devices.status=installed, progress=100`、`ota_jobs.status=done, executor_state=done, stats={installed:1,failed:0}`、`command_jobs.status=done, msg=installed_after_reboot`、`devices.fw_version=1.3.2`。
- 测试：admin `v15-firmware-ota.test.js` 10/10；ingest `worker.test.js` 全绿（新增对账逻辑无回归）。
- 清理：删除旧测试 job 1–4 及对应命令，保留 job 5 作为成功证据；QEMU 已停，`testadmin` 已禁用；磁盘 3.9GB（90%）。

## 18. 批次 4 OTA 可靠性修复（2026-12-15 07:45）

- F15：新增独立 OTA 守护（`ota-daemon.sh`，`ota_enabled=1` 即启动），遥测 daemon 不再跑 OTA tick；关闭遥测仍能 OTA/健康检查。
- F16：`last_check` 改为 manifest 拉取+验签成功后写入；失败下一轮 60s 重试，不再等 86400s。
- N24：`ota_check` 在 OTA 关闭/无 API base 时返回非 0，不再假成功（`ota.check` 动作会失败）。
- N19：任务台按 `rollout_percent` 只取前 N 台下发（至少 1 台）；测试 11/11。
- N20：取消 running 任务时把该 job 的 pending/offline 命令置 cancelled；已 sent/进行中的无法撤回。
- N21（缓解）：`command_jobs.params.ota_job_id` 记录任务归属；回执/对账按 job 归属；仍缺数据库外键，N18/N21 保留在未修清单。
- N29：`GET /api/me` 返回 nickname（外网实测 201 注册后回显“小树家长”）。
- 固件测试 **149/149**；最终 1.3.2 镜像 out-final7：sha256 `67634a2c4ba4985f1eefaf76f4f2c620fbcfd5a2c3e9ee5be5168023756a7e0f`，size 15,619,818；已签名、更新线上 firmware id=1，并发送 QQ。

## 19. 批次 4 补丁（final8，2026-12-15 08:00）

- N18/N21：迁移 `008_command_jobs_ota_job.sql` 增加 `command_jobs.ota_job_id`；任务台派发写列；回执/对账按列归属；版本对账限定到该设备该固件的**最新任务**，旧失败任务不再被后来成功升级连带标 installed。
- N22：固件订阅读取忽略 `mosquitto_sub -d` 的 `Client/Subscribed` 调试行，日志不再刷 `unexpected topic ignored`；固件测试 149/149。
- 最终镜像 out-final8：sha256 `add712343940a28fe849e1b157055d8df04f6e11e6130def2c7097615d9cbf27`，size 15,619,831；已签名、更新线上 firmware id=1、已发 QQ。
- 100 Bug：**93 已修 / 7 未修**（N23、N25、N26、N27、N28、N30、N31）。

## 20. 批次 5：恢复演练/遥测告警/产线脚本（2026-12-15 08:10）

- 备份恢复演练：新备份 `kids-20261215T000342Z.dump`，恢复临时库 `kids_restore_check`（--no-owner --no-acl），devices/parents/admins/firmware/command_jobs/ota_jobs/admin_audit 行数与生产一致，随后删临时库；异地/加密副本仍未做。
- 遥测/事件/告警 E2E：以 `dev:KIDS-CLOUD01` 向生产 MQTT 发 telemetry 与 `night.connect` event → `telemetry_raw` 入库、`alerts` 生成 night_connect/open；测试行已清。usr 推送/APP 通知仍未验。
- N26：`factory-provision.mjs` 增加 `--mqtt-host`/`--device-api-base`，apply 脚本写 mqtt_host/exam_api_base/device_model；2 台 dry-run 验证通过；真实产线写入/回读未验。
- 100 Bug：**94 已修 / 6 未修**（N23、N25、N27、N28、N30、N31）。

## 21. 批次 6：N27 修改密码（2026-12-15 08:30）

- APP 我的页新增“修改密码”：旧/新/确认，10–128 位含字母数字、新旧不同；走 `POST /api/auth/password`；旧密码错不退出，登录过期才回登录；成功后清缓存/token/MQTT 并强制重登。帮助页增加“忘记密码：联系购买渠道/客服重置”（无自助找回，不伪造）。
- JVM **120/120**、contract **717/717**；新 APK `kidscloud-app-1.2.2-password.apk`：2,324,747 B，sha256 `47c20cdf10c8f1c286010e41b79292f0bde69a3686a7d2ec582490e9b5387aec`。
- 100 Bug：**96 已修 / 4 未修**（N23、N25、N30、N31）。

## 22. 批次 7：发布密钥（2026-12-15 08:30）

- N31：生成独立生产 OTA 密钥（`.keys/kids-ota-prod-20261215.key`，0600，不入仓库/QQ），构建 `out-final9` 使用该公钥并 `--sign --sign-key-id kids-ota-prod-20261215`；镜像 `.sig` 存在；manifest 用生产密钥签名；线上 firmware id=1 更新为 sha256 `c6c2b520add1a81c92f32a00efad47a76a7ea6c99c8eb9facc27a6530a008e0b`，size 15,619,828。
- N30：生成独立 Android release keystore（`.keys/kidscloud-android-release.p12`，0600，密码文件 `.keys/…pass`，不入仓库/QQ；keytool 生成 RSA3072/10000 天/alias kidscloud-release）；`app/build.gradle.kts` 支持 `KIDS_RELEASE_STORE_FILE` 等环境变量；APK 用 `CN=KidsCloud Release` 签名（apksigner 验证）；`lintVital` 未跑。
- 100 Bug：**98 已修 / 2 未修**（N23、N25）。

## 23. 批次 10：N23 SUBACK 真实流修复（2026-12-15 08:40）

- 远端 docker `eclipse-mosquitto:2` 真实 `mosquitto_sub -d` 连接生产 8883：调试行 603B 在 **stdout**，stderr 仅 10B 超时；确认旧 readiness 读 stderr 永远看不到 SUBACK。
- `mqtt.sh`：新增 stdout 过滤器（`${errfile}.raw` → 仅 `topic payload` 入 agent FIFO；`*SUBACK*` 写 `${errfile}.ready`）；删除“SUBACK 未观测但进程存活就继续”的兜底，超时返回 2 由 agent 退避重试；默认等待 20s。
- 固件测试 **149/149**；final10 用生产 OTA 密钥签名：sha256 `bd92d3498a2a6aca400fc32db5f39f899d5136eeb65f39cf48c7851f96e79775`，size 15,621,317；线上 firmware id=1 已更新。
- 100 Bug：**99 已修 / 1 未修**（N25）。
