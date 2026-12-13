# 11 · 固件与 APK 交付说明（OpenWrt 通用插件 + x86/64 通用固件 + Android APK）

> 本文件对应本轮交付：Android debug APK、OpenWrt 通用插件 `.ipk`（架构 all）、以及可直接刷写的 **x86/64 通用 OpenWrt 整机固件**（适用于 x86 软路由/PC/虚拟机）。
> 交付目录：`deliverables/`（已 gitignore，不随仓库分发；重生成命令见下）。**所有文件已校验 sha256**（来源：OpenWrt 官方 `sha256sums`）。

## 1. 交付物清单（2026-12-13）

| 文件 | 大小 | sha256 | 用途 |
|---|---|---|---|
| `kidscloud-app-debug.apk` | 7,771,023 B | `5403592d0416c143a708b6d9f78b0b9c38e84a682fe17a3908be233d472cbfe6` | Android 调试 APK（新 UI，minSdk 24 / targetSdk 34） |
| `kidscloud-app-demo.apk` | 6,275,730 B | `bcac2de3aed7678096b5e1c3c29860e49bb5a9c198cc8e2f1af5eb58483a6b88` | **新 UI 演示版 APK**：跳过登录、本地演示数据（5 Tab 同正式版），不联网（不可分发） |
| `kidscloud-app-release.apk` | 2,234,654 B | `680f8e8a47af1a49f2d4624eec944371cba7ed46b4db3bccd130fb51d28ca780` | **正式版内测 APK**：5 Tab 管控中心、真实登录/设备/MQTT 指令、服务器可配置；R8 混淆，本地测试签名（不可上架） |
| `kids-remote_1.2.5-1_all.ipk` | 60,612 B | `8726c70af3ea8b0a2b30228c164280c4786d3955f895c7218e018590bc177f06` | OpenWrt「答题上网」插件 v1.2.5（架构 all，8 动作：答题/断网/年级同步/本地 API；适用 OpenWrt 23.05.x） |
| `openwrt-23.05.5-x86-64-generic-squashfs-combined-efi.img.gz` | 10,671,304 B | `e5300e3cb4c32029c3eec5cf8e85ac99222233a231b35e2175608badb10a7638` | x86/64 通用固件（UEFI 启动） |
| `openwrt-23.05.5-x86-64-generic-squashfs-combined.img.gz` | 10,485,443 B | `788a786a7c2692cce1ac8922b71c4030958cb8ddd7f6b507fbba79c757a04fdf` | x86/64 通用固件（Legacy BIOS 启动） |
| `sha256sums` | 124,703 B | — | OpenWrt 官方校验清单（已 `sha256sum -c` 验证两镜像 OK） |

**重新生成**：

```bash
npm run verify:android-apk                       # 产出 android-app/dist/app-debug.apk
node router-agent/tools/build-ipk.mjs            # 产出 router-agent/dist/kids-remote_1.2.5-1_all.ipk
scripts/openwrt-firmware-fetch.sh --target x86/64 --image openwrt-23.05.5-x86-64-generic-squashfs-combined-efi.img.gz --out deliverables
```

## 2. Android APK

### 2.1 演示版 APK（无服务器/无硬件时先看界面，**新 UI v1.3**）

- 文件：`deliverables/kidscloud-app-demo.apk`（`package=com.kidscloud.app.demo`，6.0MiB，minSdk24/targetSdk34，launcher=`com.kidscloud.app.v2.MainActivity`）
- 安装后**直接进入新首页**（demo 已移除旧登录页入口）：底部 4 Tab —— **首页**（孩子切换、设备卡/断网/放行 30 分、陌生设备提示、今日概览）、**统计**（日/周/月、趋势折线、分应用、答题卡片）、**计划**（模板、彩色周时间轴、规则）、**我的**（家庭/孩子、网络与访客、设置）。
- 二级页：设备详情（状态/应用/时段/记录/答题）、应用详情（限额/时段/白名单/立即放行/识别详情）、**答题看板**（正确率/平均分/累计解锁、双周趋势、分知识点、记录→逐题）、答题记录、**网络与访客**（陌生设备允许/答题放行/拉黑、访客延长/断开、安全建议）。
- 与真实版差异：新 UI 代码位于 `app/src/demo/`（仅 demo 变体编译），不联网、不读 TokenStore/Keystore/MQTT、不含真实域名/密钥/CA；应用 Logo 用分类色+首字占位（无第三方商标资产）；**仅用于看 UI 与交互，不可分发/不可用于真实家庭**。
- 重新构建：`bash tests/android/build-apk.sh --variant demo`（产物 `android-app/dist/app-demo.apk`，脚本复制到 deliverables）。
- 旧版演示（3 页设备列表/控制）已被本版取代；debug/staging/release 构建保持原有页面逻辑不变。

### 2.2 正式版内测 APK（release，推荐试用）

- 文件：`deliverables/kidscloud-app-release.apk`（2.23MB，`package=com.kidscloud.app`，launchable=`com.kidscloud.app.v2.MainActivity`，R8/shrinkResources，非 debuggable）。
- **5 Tab**：首页 / 管控 / 统计 / 计划 / 我的。首页设备卡直接给「断网/放行30分/应用/详情」；**管控中心**平铺每台设备的断网/放行/答题 + 应用管控/时段/访客/答题设置（任何管控 ≤2 次点击）；设备详情底部常驻操作条。
- 登录页可展开**服务器设置**：API 基址、MQTT host/port（持久化，默认 BuildConfig）；TLS 证书需与域名匹配；另有「体验演示（本地数据，不联网）」入口。
- 真实链路：登录→设备列表→MQTT 状态/指令回执（8s 超时）；Token 失效回登录；退出清凭据停服务。
- 统计/计划/应用管控/访客/答题数据：后端接口未就绪时显示真实空态，可点「查看示例」预览，页面明确标注“示例数据”。
- ⚠️ **本地测试签名**（`android-app/.signing/test-release.keystore`，gitignore），不可对外分发/上架；正式发布需换正式 keystore + 真实域名/CA 并跑 lintVital。构建：`bash tests/android/build-apk.sh --variant release`。
- ⚠️ 未在真机执行登录/MQTT/TLS 全链路验证（无设备）；release 使用测试域名 `*.release-test.invalid` + 占位 CA。

### 2.3 调试版 APK（连真实服务需替换配置）

- **可直接安装**：`adb install -r deliverables/kidscloud-app-debug.apk`；或传到手机侧载（设置允许「安装未知来源」）。
- **构建信息**：`package=com.kidscloud.app.debug`、`sdkVersion=24`、`targetSdkVersion=34`、`debuggable=true`；权限最小集 5 个（INTERNET / ACCESS_NETWORK_STATE / FOREGROUND_SERVICE / FOREGROUND_SERVICE_DATA_SYNC / POST_NOTIFICATIONS）。
- ⚠️ **当前 APK 用占位配置**：`API_HOST`/`MQTT_HOST` = `api.example.com` / `mqtt.example.com`，内置 CA 是占位 `res/raw/kids_ca.pem`。**能装、能看 UI，但无法连接真实服务**。
- 真机联调前：替换以下三处后重构建（`android-app/README.md` §5/§8）：
  1. `gradle.properties` 的 `API_HOST`/`MQTT_HOST`（或 `-PAPI_HOST=...`）；
  2. `app/src/main/res/raw/kids_ca.pem`（用 `scripts/export-ca-chain.sh` 导出的 CA 链）；
  3. 如需正式分发：配置 release keystore，`assembleRelease`（占位域名保护会阻止占位域名发布，这是有意的）。
- 未验证：真机 A20 全链路、release 正式签名、Android 14 前台服务/省电策略真机行为。

## 3. OpenWrt 通用插件 `.ipk`

- **架构 `all`**，可装在任何 OpenWrt 23.05.x（`opkg install`）；依赖会自动解析：`libc, mosquitto-client-ssl, jsonfilter, nftables, jshn, ca-bundle, chrony, uhttpd, openssl-util`。
- **安装（路由器需先联网）**：

```bash
opkg update
opkg install /tmp/kids-remote_1.2.5-1_all.ipk
uci set kids-remote.main.mqtt_host='mqtt.example.com'
uci set kids-remote.main.mqtt_port='8883'
uci set kids-remote.main.device_id='KIDS-TEST01'
uci set kids-remote.main.username='dev:KIDS-TEST01'
uci set kids-remote.main.secret='<设备一次性密码>'
uci set kids-remote.main.ca_file='/etc/kids-remote/client-ca.crt'   # 用 export-ca-chain.sh 导出后 scp 上传
uci commit kids-remote
/etc/init.d/kids-remote enable && /etc/init.d/kids-remote restart
logread -e kids-remote | tail -20        # 看到 CONNACK/online 即连上
```

- **答题页（M4b，默认关闭）**：

```bash
# 1) 导入自建题库（默认题库答案随包公开，必须替换）
node router-agent/tools/quiz-bank-import.mjs --in my-questions.csv --out /etc/kids-remote/questions.json --min-questions 6
uci set kids-remote.main.quiz_bank_customized='1'
# 2) 开启 portal（默认 8080；建议 bind 到 LAN 侧 IP 并用防火墙限制）
uci set kids-remote.main.quiz_portal_enabled='1'
uci set kids-remote.main.quiz_portal_bind='192.168.1.1'
uci commit kids-remote && /etc/init.d/kids-remote restart
```

- 动作语义：`net.block` = 强制断网且暂停答题放行（家长权威）；`quiz.enable` 恢复；答题通过 = 本地 `quiz.unlock --from-portal`（需 `quiz_enabled=1`）。
- 未验证：真机 `opkg install`/procd/`nft fib+redirect`/uhttpd CGI 并发/浏览器兼容、`jsonfilter -i` 设备版本、`hidepid=2`。

## 4. x86/64 通用整机固件（软路由/PC/虚拟机）

> OpenWrt 官方镜像**按 target 区分**：x86/64 是本文交付的"通用"镜像（任何 x86_64 设备/虚拟机），其他路由器（ramips/mt7621、ipq40xx 等）需按具体型号取对应 target 镜像。

- **写盘**（写入 U 盘/硬盘/虚拟机磁盘，会清空目标盘）：

```bash
gunzip -c deliverables/openwrt-23.05.5-x86-64-generic-squashfs-combined-efi.img.gz | sudo dd of=/dev/sdX bs=4M status=progress conv=fsync
# 或使用 balenaEtcher / Rufus 写 .img.gz 解压后的 .img
```

- Legacy BIOS 机器用 `...-combined.img.gz`；UEFI 机器用 `...-combined-efi.img.gz`（二选一）。
- 首次启动：默认管理地址 `http://192.168.1.1`，root 无密码（官方默认，请第一时间设置密码）；LAN 口接电脑，WAN 口接上游。
- 装插件：给 x86 固件联网（`opkg update`）后按 §3 安装 `.ipk`；或提前把 ipk 放到 U 盘 `scp` 上传。
- 其他型号固件获取：`scripts/openwrt-firmware-fetch.sh --target ramips/mt7621`（列出可用镜像）；下载指定镜像加 `--image <文件名>`，脚本自动校验 sha256。具体型号/版本请以 [OpenWrt Firmware Selector](https://firmware-selector.openwrt.org/) 为准。
- ⚠️ **刷机有风险**：确认设备是 x86_64 且接受清盘；生产路由器请先备份原厂固件/配置。本镜像为官方 23.05.5，未做任何修改。

## 5. 未验证 / 边界

- 云端 staging（docker/EMQX/nginx/Cloudflare）、真实 TLS 与证书链未验证——用户明确本轮先不管云端；
- 本 APK 为 debug + 占位域名/CA，不能直接用于真实家庭；
- `.ipk` 结构、安装/升级/卸载模拟已本地验证（89 项 + 62 项），但**真机 opkg/procd/nft/uhttpd** 仍需设备验证；
- x86/64 固件为官方原版镜像（sha256 已校验），未在本机实际刷写启动（本机非目标硬件）。

## 6. 相关文档

- 端侧对接：`docs/06-端侧对接与联调.md` §3.10（答题页）、§5（真机步骤）
- 上线检查单：`docs/09-上线检查单.md`（C2 答题页硬性项）
- 路由器 README：`router-agent/README.md` §14/§15
- Android README：`android-app/README.md` §5/§8
