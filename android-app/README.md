# android-app · Kids Cloud 家长端（Android 原生 APP，M5）

家长端 APP 源码。职责（契约 `docs/02-contracts.md` §9、`docs/06-端侧对接与联调.md` §4）：

1. **账号/绑定**：`https://{API_HOST}/api/*` 登录、绑定、解绑、设备列表（Bearer JWT）；
2. **MQTT 控制**：`ssl://{MQTT_HOST}:8883` 连接 EMQX，订阅自己设备的**精确主题**
   `kids/{id}/status`、`kids/{id}/cmd/result`，发布 `kids/{id}/cmd`（QoS1、retain=false），
   以 retained status 判断在线、按 `id` 配对执行回执；
3. **本地安全**：JWT/MQTT 密码存 Android Keystore 加密存储；只信内置 CA 链；禁止明文流量；
   日志脱敏（不出现 token/密码）。

> 当前状态：**源码已完成；已用便携 Android SDK 在本机构建出**
> **debug APK（`bash tests/android/build-apk.sh`，§7.2）**、
> **staging APK（`--variant staging`，验证 release/R8/minify/shrinkResources，§7.3）**、
> **demo 演示版 APK（`--variant demo`，新 UI：5 Tab + 二级页，跳过登录/内置演示数据/不联网，§14）** 和
> **release 正式版 APK（`--variant release`，新 UI 5 Tab + 登录/服务器设置/真实设备与指令接线，测试签名，§15）**；
> 均通过 aapt2 badging 校验；产物在 `android-app/dist/`（gitignore、不入库），
> demo/release 另复制到 `deliverables/kidscloud-app-demo.apk` / `deliverables/kidscloud-app-release.apk`（gitignore）。
> **未做真机联调/A20**；release 为**本地测试签名 + 测试域名**，正式签名/真实域名/上架仍未完成；
> 构建与真机验收项见 §7.2/§7.3/§11/§14/§15。
> 本机无预装 JDK/Android SDK，工具链从仓库外缓存加载（见 §7.1–§7.3）；静态入口为
> `node tests/android/contract-check.mjs`。

## 1. 目录结构

```
android-app/
├── settings.gradle.kts
├── build.gradle.kts                  # AGP 8.5.2 / Kotlin 2.0.21（根插件）
├── gradle.properties                 # API_HOST / MQTT_HOST（默认 example.com 占位）
├── gradle/wrapper/gradle-wrapper.properties   # Gradle 8.7（无 wrapper jar，见 §3）
├── app/
│   ├── build.gradle.kts              # minSdk 24 / targetSdk 34 / BuildConfig / 依赖
│   ├── proguard-rules.pro            # Paho MQTT R8 keep 规则
│   └── src/main/
│       ├── AndroidManifest.xml       # 最小权限 / cleartext=false / 组件显式 exported
│       ├── java/com/kidscloud/app/
│       │   ├── KidsCloudApp.kt       # Application：初始化 MqttManager
│       │   ├── auth/TokenStore.kt    # EncryptedSharedPreferences + MasterKey
│       │   ├── net/ApiClient.kt      # bind-api HTTP（登录/绑定/解绑/设备列表 + 错误映射）
│       │   ├── command/              # cmd payload / 动作清单 / result 解析与 code 文案
│       │   ├── mqtt/                 # TopicBuilder / ResultMatcher / MqttManager / 前台服务
│       │   ├── data/DeviceRepository.kt
│       │   ├── ui/                   # Login / DeviceList / Control + ViewModel + Adapter
│       │   └── util/                 # Validators / Logx（脱敏）
│       ├── test/java/com/kidscloud/app/  # JVM 单测（TopicBuilder/ResultMatcher/Validators）
│       └── res/
│           ├── xml/network_security_config.xml  # 内置 CA + debug 允许用户 CA
│           ├── raw/kids_ca.pem       # **占位文件，构建前必须替换为 CA 链**
│           ├── layout/               # 登录 / 设备列表 / 设备行 / 控制页
│           ├── values/               # strings / colors / themes
│           └── drawable/             # 纯矢量图标（不提交 PNG）
└── README.md
```

配套静态检查：`tests/android/contract-check.mjs`（Node，无需 JDK/SDK）。

## 2. 版本矩阵与依赖

| 项 | 版本 | 说明 |
|---|---|---|
| Gradle | **8.7**（wrapper properties） | AGP 8.5.x 要求 Gradle ≥ 8.7 |
| Android Gradle Plugin | **8.5.2** | `compileSdk = 34` |
| Kotlin | **2.0.21** | `kotlinOptions.jvmTarget = 17` |
| JDK | **17** | Android Studio 内置 JDK 即可 |
| compileSdk / targetSdk | **34** | |
| minSdk | **24** | 契约 D11（内测分发 + Keystore/安全默认） |
| MQTT 客户端 | `org.eclipse.paho.client.mqttv3:1.2.5` | MQTT 3.1.1；`MqttAsyncClient` + 自建前台服务 |
| HTTP | `com.squareup.okhttp3:okhttp:4.12.0` | HTTPS + Bearer JWT |
| 协程 | `org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1` | |
| 凭据加密 | `androidx.security:security-crypto:1.1.0-alpha06` | EncryptedSharedPreferences + MasterKey |
| UI | Material 1.12.0 / AppCompat 1.7.0 / RecyclerView 1.3.2 / Lifecycle 2.8.4 | 简单可用 |

> 测试专用工具（JUnit 4.13.2 / Kotlin compiler 2.0.21 / Temurin JDK 17 / org.json stub）只在
> `tests/android/run-jvm-tests.sh` 里下载使用，**不是 APK 运行时依赖**；Gradle 版本与
> `implementation` 依赖未因测试改动（`testImplementation("junit:junit:4.13.2")` 为原有配置）。

## 3. 构建步骤

### 3.1 Android Studio（推荐）

1. Android Studio（Ladybug 或更新）→ **Open** → 选择 `android-app/` 目录（不要选仓库根）；
2. 首次 Sync 会读取 `gradle/wrapper/gradle-wrapper.properties` 自动下载 **Gradle 8.7**；
3. **本仓库不提交 `gradle-wrapper.jar` 二进制**（避免二进制入库；`.gitignore` 也忽略构建产物）：
   - Android Studio 打开工程时若提示 wrapper 缺失，选择自动生成/修复即可；
   - 或在本机已有 Gradle 8.7 时执行：
     ```bash
     cd android-app
     gradle wrapper --gradle-version 8.7   # 生成 gradlew / gradlew.bat / gradle-wrapper.jar（本地构建用，可不提交）
     ```
   - 也可直接使用 Android Studio 内置 Gradle 构建，无需 wrapper jar；
4. 配置主机名（见 §4），**替换内置 CA**（见 §5），否则 release 构建/运行会 fail-closed 失败；
5. `Build > Make Project` 或 `./gradlew assembleDebug`；
6. debug 包 applicationId 为 `com.kidscloud.app.debug`，可与正式包共存。

### 3.2 命令行（有 JDK 17 + Android SDK 时）

```bash
cd android-app
# 方式一：本机已有 Gradle 8.7（先补 wrapper：gradle wrapper --gradle-version 8.7）
./gradlew assembleDebug
# 方式二：不生成 wrapper，直接指定主机名构建（避免把真实域名写进 gradle.properties）
./gradlew assembleDebug -PAPI_HOST=api.<你的域名> -PMQTT_HOST=mqtt.<你的域名>
```

> 安全默认：release 构建若仍是 `example.com` 占位域名会直接失败（`app/build.gradle.kts` 的
> `GradleException`），避免发出"连不上生产"的包；debug 构建只告警。

### 3.3 无 Android Studio 构建 debug APK（已验证，可重复执行）

```bash
bash tests/android/build-apk.sh                       # debug（默认，原行为）
bash tests/android/build-apk.sh --variant staging     # release/R8 本地验证（见 §7.3）
bash tests/android/build-apk.sh --variant demo        # 演示版（跳过登录/内置演示数据，见 §13）
# 首次自动下载到仓库外缓存（不入库）：Temurin JDK 17 / Gradle 8.7 /
#   Android cmdline-tools + platforms;android-34、build-tools;34.0.0、platform-tools
# 缓存目录：/tmp/kids-android-build；/tmp 空间不足时回退 ${DSH_HOME:-$HOME}/.cache/kids-android-build
#           （可用 KIDS_APK_CACHE 覆盖；JDK 复用 run-jvm-tests 的 KIDS_JVM_CACHE 缓存）
# 产物：android-app/dist/app-debug.apk（debug）/ app-staging.apk（staging）/ app-demo.apk（demo）；
#       gitignore，不入库；demo 另复制到 deliverables/kidscloud-app-demo.apk
# 下载/解压/磁盘受限 → exit 2 + "APK BUILD: UNVERIFIED"（不伪造 PASS）；
# 构建/校验失败 → exit 1
```

staging 构建在本机（1.7GB 共享内存）默认跳过 AGP 的 lintVital（`-x lintVitalStaging`，会换页假死），
并固定 `--max-workers=1` + `-Dorg.gradle.jvmargs=-Xmx1024m -XX:MaxMetaspaceSize=384m`：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `KIDS_STAGING_LINT_VITAL` | `0` | 设为 `1` 把 lintVital 纳入 staging 构建（需 ≥2GB 空闲内存；正式发布 CI 应跑 `assembleRelease` 全量） |
| `KIDS_STAGING_JVMARGS` | `-Xmx1024m -XX:MaxMetaspaceSize=384m` | 覆盖 staging 构建的 Gradle JVM 参数（内存充足机器可调大） |

脚本内置的本地环境适配（原因写在脚本注释里）：

| 现象 | 原因 | 处理 |
|---|---|---|
| Gradle 启动报 `NoClassDefFoundError: org/slf4j/LoggerFactory` | Gradle 8.7 launcher 在含中文的**当前目录**下类加载异常（本仓库路径含中文） | 脚本固定 `cd $CACHE/tmp` + `gradle -p android-app` |
| JDK 报 `InvalidPathException: Malformed input` | JDK17 `sun.jnu.encoding` 随 locale，默认 POSIX 非 UTF-8 | 固定 `LANG/LC_ALL=C.utf8` |
| AGP 报 `/home/node/.android: Read-only file system` | 本机 passwd home 只读，AGP 默认把 debug keystore/metrics 写到 `$HOME/.android` | 设 `ANDROID_USER_HOME`/`ANDROID_AVD_HOME` + `-Duser.home=<缓存目录>` |
| sdkmanager 报 `LoggerFinderLoader` / `NoSuchFileException .../.android/cache` | 同上，sdkmanager 尝试写不可写 home | 同上 + `SDKMANAGER_OPTS=-Duser.home=<缓存目录>` |
| `/tmp` 仅 256MB tmpfs，放不下 SDK+Gradle | 环境限制 | 缓存自动回退到 `${DSH_HOME}/.cache/kids-android-build` |

## 4. 主机名与端侧参数（契约 §9）

`android-app/gradle.properties`（**默认占位 `example.com`，禁止提交真实域名**）：

```properties
API_HOST=api.example.com
MQTT_HOST=mqtt.example.com
```

构建时注入 `BuildConfig`：

| BuildConfig 字段 | 值 | 契约 |
|---|---|---|
| `API_HOST` | `API_HOST` | 绑定 API 域名（Cloudflare 橙云，HTTPS/443） |
| `MQTT_HOST` | `MQTT_HOST` | MQTT 域名（Cloudflare **DNS-only 灰云**，直连 8883） |
| `MQTT_PORT` | `8883` | `ssl://{MQTT_HOST}:8883` |
| `API_BASE_URL` | `https://{API_HOST}` | |
| `MQTT_BROKER_URL` | `ssl://{MQTT_HOST}:8883` | |

运行时 MQTT 参数（`mqtt/MqttManager.kt`，全部与契约逐项对应）：

| 参数 | 值 | 契约 |
|---|---|---|
| username | `usr:{user_id}` | §2.1 |
| password | 家长登录密码（EncryptedSharedPreferences 保存） | §9 |
| clientid | `app:{user_id}:{12 位随机 hex}`（每次连接随机，8–32 位范围内） | §2.1（防同账号多端互踢） |
| keepalive | 45s | §2.1（30–60s） |
| cleanSession | `true` | §2.1（不堆积离线指令） |
| 自动重连 | **关闭 Paho automaticReconnect**，自建指数退避 1/2/4/…/60s + 抖动（网络恢复立即重试） | docs/06 §4.5 |
| 订阅 | `kids/{id}/status`、`kids/{id}/cmd/result`（**精确主题，禁通配符**） | §3.1 |
| 发布 | `kids/{id}/cmd`，QoS1，retain=false | §3.1 |
| 在线判定 | retained `online:true/false`；2 分钟无更新显示"未知" | §3.2、docs/06 §4.5 |
| result 配对 | 按 `id` 配对，默认 8s 超时；重试沿用同 id | §3.2、docs/06 §4.6 |

## 5. TLS / CA 配置（契约 §9、docs/06 §4.3）

### 5.1 方案 A（本 APP 采用）：内置 CA 链 PEM + network_security_config

1. 在云服务器/开发机导出 **CA 链（根 + 中间证书，不含服务器叶子证书）**：
   ```bash
   MQTT_HOST=mqtt.<你的域名> scripts/export-ca-chain.sh    # 产出 certs/client-ca.crt
   ```
2. 覆盖占位文件（文件名不能改，`network_security_config.xml` 通过 `@raw/kids_ca` 引用）：
   ```bash
   cp certs/client-ca.crt android-app/app/src/main/res/raw/kids_ca.pem
   grep -c 'BEGIN CERTIFICATE' android-app/app/src/main/res/raw/kids_ca.pem   # 期望 ≥2
   ```
3. 重新构建 APK。**禁止放服务器叶子证书**（Cloudflare/ACME 约 90 天续期后会全部失联）；
   证书续期后若中间/根变化，需要重新导出并发布新 APK。

代码侧（`MqttManager`）用 `CertificateFactory + KeyStore + TrustManagerFactory` 只信任该 CA 链，
并强制 `endpointIdentificationAlgorithm = "HTTPS"` 做 **主机名校验**（Paho 默认不校验证书域名），
仅允许 TLS1.2/1.3。占位文件未替换时连接会以明确错误 fail-closed（不会静默降级）。

`network_security_config.xml` 的信任差异：

| 配置 | 生效范围 | 信任锚 |
|---|---|---|
| `base-config` | 全部构建 | 系统 CA + 内置 CA（`@raw/kids_ca`） |
| `debug-overrides` | **仅 debug** | 额外信任用户安装的 CA（便于 Charles/mitmproxy 抓包） |
| release | 正式包 | 只信系统 + 内置 CA，**不信用户 CA**（Android 7+ 默认也不信） |

明文流量：Manifest `usesCleartextTraffic="false"` + `base-config cleartextTrafficPermitted="false"`，
全 App 禁止 HTTP/MQTT 明文（契约 A15；1883 未监听）。

### 5.2 方案 B（可选备选）：BKS 信任库

若必须复用旧 BKS 信任库（现有代码使用方案 A 的 PEM，切换 B 需要把 `MqttManager.buildSslSocketFactory`
改为读取 assets/BKS 并添加 BouncyCastle provider 依赖）：

```bash
keytool -importcert -noprompt -alias kids-ca -file certs/client-ca.crt \
  -keystore kids.bks -storetype BKS \
  -providerclass org.bouncycastle.jce.provider.BouncyCastleProvider \
  -providerpath bcprov-jdk18on.jar -storepass '<keystore-password>'
```

- BKS 需要内置 `org.bouncycastle:bcprov-jdk18on` 依赖并在代码中 `KeyStore.getInstance("BKS")`；
- 密码管理/CA 轮换更繁琐，且同样只能放 CA 链（不能放叶子证书）；
- 仅当无法使用方案 A（`network_security_config` + PEM）时才使用。

## 6. 功能与页面

| 页面 | 功能 | 契约 |
|---|---|---|
| `LoginActivity` | user_id/password 格式校验 → `POST /api/auth/login` → JWT/密码加密落库 | §6.2 P1 |
| `DeviceListActivity` | 设备列表、retained 在线状态、绑定（device_id + 6 位 bind_code）、解绑、退出登录 | P4/P5/P6 |
| `ControlActivity` | 按动作 schema 渲染参数（无参/分钟/可选分钟/IP-CIDR）→ 下发 cmd → 展示 code/文案/耗时，超时可重试（同 id） | §3.2、docs/06 §4.6 |
| `MqttForegroundService` | 前台服务保活 MQTT 长连接 + 常驻通知（Android 8+ channel；targetSdk 34 `dataSync`） | docs/06 §4.5 |

### 6.1 控制动作与 params（**以 router-agent `validate.sh` 为准**）

动作名与参数 schema 已与路由器插件对齐（`router-agent/files/usr/lib/kids-remote/validate.sh` 的
`params_schema_ok` 分支、`lib.sh` 的 `KIDS_KNOWN_ACTIONS`/`valid_cidr`）。APP 只做格式/范围预校验，
非法输入直接提示、不发指令；路由器仍会二次严格校验（未知 key/越界 → result `1001`）。

| action | params | 语义 |
|---|---|---|
| `quiz.enable` | 无 | 开启答题模式（回到锁定） |
| `quiz.disable` | 无 | 关闭答题模式 |
| `quiz.unlock` | `{"minutes": 1..240}` | 临时解锁（限时） |
| `quiz.extend` | `{"minutes": 1..240}` | 延长答题时间 |
| `net.block` | 无 | **立即断网**（回到 locked；不是"封禁域名"） |
| `net.allow` | `{"minutes"?: 1..240}` | 直接放行；**缺省/留空 = 不限时**，直到 `net.block`/`quiz.disable` |
| `net.whitelist.set` | `{"cidr": "IPv4/IPv6 地址或 CIDR"}` | 锁定态仍放行的目的地白名单（每次替换整条；nftables 只匹配 IP/CIDR，**不支持域名**） |

> `net.allow` 的「不限时」在 payload 里是**省略 `minutes` 字段**（路由器侧 `0` 会被判 1001），
> 因此 APP 对留空/0 输入统一生成 `"params":{}`。

错误 UX（`ApiClient` 映射，契约 §6.2）：

- `401 invalid_credentials` → "账号或密码错误"；token 过期 → 清理并回登录页；
- `429 locked` → 按 `Retry-After` 提示锁定秒数；
- `400 invalid_bind_code` → "绑定码错误或设备不存在"（服务端防枚举，不区分）；
- `409 already_bound` → "设备已绑定到当前账号"（自动刷新列表）；
- `403 forbidden` → "无权限/非设备所有者"；
- TLS 证书 / 时间 / 网络不可达 → 分别提示（证书链、NTP、DNS/8883 屏蔽）。

MQTT 回执码文案（`CommandResult`）：`0` 成功；`1001` 参数错误；`1002` 动作不支持；
`1003` 过期（查 NTP）；`1004` 忙；`1005` 内部错误；`1006` 本地策略拒绝。

## 7. 本地静态验证（无需 JDK/SDK）

```bash
node tests/android/contract-check.mjs
# 期望：PASS=… FAIL=0；非零退出表示契约/安全/资源引用不满足
```

### 7.1 无 Android Studio 跑纯逻辑 JVM 单测（已执行：41/41 通过）

```bash
bash tests/android/run-jvm-tests.sh
# 首次运行自动下载便携工具到缓存（缓存不入库、不进 APK、不改 app 依赖）：
#   Temurin JDK 17（Adoptium API）/ Kotlin compiler 2.0.21（GitHub release）
#   JUnit 4.13.2 + hamcrest-core 1.3 / kotlinx-coroutines-core-jvm 1.8.1（Maven Central）
# 缓存目录：/tmp/kids-android-jvm-cache（/tmp 空间不足时自动回退
#           ${DSH_HOME:-$HOME}/.cache/kids-android-jvm；可用 KIDS_JVM_CACHE=/path 覆盖）
# 下载/解压失败 → exit 2 且输出 "JVM TESTS: UNVERIFIED"（不伪造 PASS）
# 实测（2026-12-12，本机）：Tests run: 41, Failures: 0 → "JVM TESTS: PASS (41 tests)"，exit 0
```

覆盖（41 个 @Test / 5 个测试类）：`TopicBuilder` 三条精确主题/拒绝通配符与主题注入、
`ResultMatcher` 按 id 配对/超时/迟到回执丢弃/跨设备拒绝/同 id 重试/**回执早到竞态回归**、
`Validators` user_id/device_id/bind_code/action 正则与 CIDR（IPv4/IPv6 前缀范围）、
`CommandCatalog` 7 个动作与 router-agent `validate.sh` 的 params schema 对齐
（net.block 无参、net.allow 可选 minutes、whitelist 用 cidr）、`CommandBuilder` payload 字段/
id/4096 字节上限/ttl 校验。

- **排除**（依赖 Android framework，需 Android Studio/真机）：`MqttManager`、`MqttForegroundService`、
  `ApiClient`、`TokenStore`、`Activity/ViewModel` 等；
- `org.json` 使用 `tests/android/jvm-stubs/org/json/JSONObject.kt` 最小桩（仅测试编译/运行，
  只断言字段、不解析真实 JSON；未实现路径显式抛异常，避免“假通过”）；
- 本轮通过真实运行发现并修复纯逻辑 bug：`ResultMatcher.complete()` 原先在处理回执时立即删除
  pending 记录，若回执早于 `awaitResult()` 到达（QoS1 下 publish 返回 PUBACK 后回执可能立刻到）
  会误报超时；现改为由 `awaitResult`/`cancel`/`expireOverdue` 清理，并新增回归单测。

Android Studio/CI 也可跑同一批单测：

```bash
cd android-app && ./gradlew testDebugUnitTest
```

### 7.2 便携 Android SDK 构建 debug APK（已执行：exit 0，badging 校验通过）

```bash
bash tests/android/build-apk.sh
# 工具链（首次自动下载到仓库外缓存，不入库）：
#   Temurin JDK 17.0.21.1+2 / Gradle 8.7 / cmdline-tools 12.0
#   platforms;android-34 / build-tools;34.0.0 / platform-tools
# 缓存：/tmp/kids-android-build（/tmp 不足 3000MB 时回退 ${DSH_HOME:-$HOME}/.cache/kids-android-build；
#       KIDS_APK_CACHE 可覆盖；JDK 复用 run-jvm-tests 的 KIDS_JVM_CACHE）
# 产物：android-app/dist/app-debug.apk（.gitignore 忽略，不入库）
# 下载/解压受限 → exit 2 + "APK BUILD: UNVERIFIED"（不伪造 PASS）；构建/校验失败 → exit 1
```

实测（2026-12-12，本机）：
- 结果：**BUILD SUCCESSFUL** → `APK BUILD: PASS`，退出码 0
- APK：`android-app/dist/app-debug.apk`，大小 **7,842,315 bytes（约 7.5 MiB）**
- SHA256：`2a19c8d3ac917f0d81b84e941750982c7805d04d3f7e7f2bdb266400041a33ca`
- aapt2 badging 摘要：
  - `package: com.kidscloud.app.debug`（debug applicationId 后缀），versionName `0.1.0-debug`
  - `sdkVersion: 24`、`targetSdkVersion: 34`、`compileSdkVersion: 34`
  - `uses-permission`（android.permission.* 最小集 = 5）：INTERNET / ACCESS_NETWORK_STATE /
    FOREGROUND_SERVICE / FOREGROUND_SERVICE_DATA_SYNC / POST_NOTIFICATIONS
  - 另有 AndroidX manifest 合并自动生成的 signature 权限
    `com.kidscloud.app.debug.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`（非业务权限，脚本已白名单校验）

> ⚠️ 该 APK 是 **debug** 包：BuildConfig 使用占位 `api.example.com`/`mqtt.example.com`，
> `res/raw/kids_ca.pem` 仍是占位 CA —— 仅用于构建/契约验证。**真机联调前必须替换 CA/域名
> （§5/§8）并重构建**；release 构建仍需正式签名，且占位域名保护保持开启（未关闭）。

### 7.3 release/R8 本地验证（staging 变体，已执行：exit 0）

`release` buildType 仍 **不配置签名、占位域名保护保持不变**（不构建 release）。为验证
release 的 R8/minify/shrinkResources 链路，新增 **`staging`** buildType（仅本地验证）：

```kotlin
create("staging") {
    applicationIdSuffix = ".staging"
    versionNameSuffix = "-staging"
    isMinifyEnabled = true
    isShrinkResources = true
    proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    signingConfig = signingConfigs.getByName("debug")   // 仅本地验证，不可对外分发
}
```

```bash
bash tests/android/build-apk.sh --variant staging
# → :app:assembleStaging（R8 full mode + shrinkResources + debug 签名）
# → dist/app-staging.apk；R8 产物在 app/build/outputs/mapping/staging/
```

实测（2026-12-12，本机）：
- 结果：`BUILD SUCCESSFUL` → `APK BUILD: PASS（staging）`，退出码 0
- APK：`android-app/dist/app-staging.apk`，大小 **2,234,650 bytes（约 2.1 MiB）**；
  SHA256 `9965a9541c88f3a632a802d9c641af115bc0f94874e56b1e250cdd6b1a7b3ed6`
- aapt2 badging：`package=com.kidscloud.app.staging`、`sdkVersion=24`、`targetSdkVersion=34`、
  `application-debuggable` **不存在**（release 语义）、`android.permission.*` 最小集 5 个
  （同 debug，另有 AndroidX 自动生成的 signature 权限）
- R8 产物：`android-app/app/build/outputs/mapping/staging/`（`mapping.txt` 8.2MB/**89,187 行**、
  `seeds.txt`、`usage.txt`、`configuration.txt`、`resources.txt`），**不入库**
- R8 冒烟（脚本自动断言）：
  - dex 中 Paho 类按原名保留（`MqttAsyncClient`/`MqttConnectOptions`/`MqttCallbackExtended`，
    keep 规则 `proguard-rules.pro`）；Tink 类保留（`Lcom/google/crypto/tink/`）
  - mapping 中 `EncryptedSharedPreferences`（凭据存储）、`OkHttpClient`、`CompletableDeferred`
    及 App 关键类（`MqttManager`/`ApiClient`/`TokenStore`）仍存在（R8 可改名，出现在 mapping 即未被删除）
  - `shrinkResources` 后 `res/raw/kids_ca` 与 `xml/network_security_config` 仍在
    （network_security_config 的 trust-anchors 引用未被裁坏）
- 体积对比：**debug 7,770,935 bytes → staging 2,234,650 bytes（-5,536,285 bytes，约 -71.2%）**；
  debug 仍带 ViewBinding/资源未压缩与 `application-debuggable`，故大得多
- 本轮 R8/构建问题与修复：
  1. Kotlin DSL 自定义 buildType 不能写 `staging { ... }`，必须 `create("staging") { ... }`（首次失败）；
  2. AGP 对 release-like 变体会跑 `lintVital`；本机 1.7GB 共享内存下 lintVital 严重换页（实测 swap
     494MB、约 20 分钟无进展甚至假死）→ 脚本 staging 默认 `-x lintVitalStaging` + `--max-workers=1` +
     `-Xmx1024m`（lintVital 不属于 R8 验证范围，正式发布 CI 应跑 `assembleRelease` 全量）；
  3. 校验脚本自身 bug：`aapt2 dump resources | grep -q` 在 `pipefail` 下会因 SIGPIPE 误报
     "raw/kids_ca 缺失" → 改为先落盘再 grep；
  4. **无需新增 keep 规则**：Paho 已有 keep-all、security-crypto/Tink/OkHttp 的 consumer 规则足够，
     R8 构建与类保留检查一次通过（未用 `-dontwarn` 全关兜底）。

| 项 | debug | staging | release |
|---|---|---|---|
| applicationId | `com.kidscloud.app.debug` | `com.kidscloud.app.staging` | `com.kidscloud.app` |
| versionNameSuffix | `-debug` | `-staging` | 无 |
| minifyEnabled / shrinkResources | false / false | **true / true（R8）** | true / true |
| signingConfig | debug keystore | debug keystore（仅本地验证） | 未配置（正式签名由发布流程注入） |
| debuggable | true | false | false |
| 主机名/CA | 占位 example.com / 占位 CA | 占位（同左） | 占位域名保护开启；真实域名+CA 才能构建 |
| 可对外分发 | 否 | **否**（占位 CA/域名 + debug 签名） | 仅正式签名+真实域名+关闭占位保护后 |
| lintVital | 不跑 | 本机默认跳过（`KIDS_STAGING_LINT_VITAL=1` 开启） | 正式发布 CI 全量 |

> ⚠️ staging/release 仍使用占位域名与占位 CA；staging 用 debug keystore 签名，
> **禁止对外分发**。正式发布需：替换真实 CA/域名（§5/§8）+ release keystore 签名
> + 在 CI 注入真实主机名构建（占位域名保护保持开启，不修改保护逻辑）。
> 本轮只验证了 `assembleStaging` 的 R8/minify/shrinkResources 构建链路，未在真机安装运行。

构建过程中发现并修复的问题（均只改源码/测试，不改 Gradle 版本或运行时依赖）：
- Paho `MqttException.REASON_CODE_*` 是 `short` 而 `getReasonCode()` 是 `int` ——
  Kotlin 不允许 `Int == Short`，改为 `.toInt()`；
- `MqttManager` 从 `kotlinx.coroutines.flow` 导入 `BufferOverflow`（实际在 `kotlinx.coroutines.channels`）；
- 单例 `object` 内不能声明 `inner class`：Paho 回调改为工厂函数返回匿名 `MqttCallbackExtended`；
- `ApiClient` 引用了不存在的 `HttpResult.requestId`，改为 `requestIdHeader`。

检查内容（摘要）：Gradle 版本/minSdk/targetSdk/BuildConfig 注入/依赖；Manifest 最小权限、
cleartext=false、组件 exported、前台服务类型；network_security_config 信任边界（base 只信
系统+内置 CA、debug 才允许用户 CA、禁止全信任）；CA 占位；MQTT 主题/参数/retain/QoS/退避/TLS；
API 路径与错误码；Keystore 凭据存储；资源引用与 ViewBinding 字段对应；明文私钥/真实域名/明文协议扫描；
README 交付项与 XML 良构性。

## 8. 验收清单 A20（需真机 + 云侧已全绿）

> 前置：云侧 A1–A15/A21 全绿（`scripts/e2e-mqtt-test.sh`），MQTT 域名灰云直连 8883 可达，
> APK 已替换内置 CA 链（§5.1）。

| # | 步骤 | 期望 |
|---|---|---|
| 1 | 新装 debug APK，打开登录页 | 显示 API/MQTT 域名；无崩溃 |
| 2 | 输入错误密码 | 401 → "账号或密码错误"，不泄漏账号是否存在 |
| 3 | 正确登录 | 200；JWT/MQTT 密码加密落库；进入设备列表 |
| 4 | 列表为空 → 输入 D1 的 device_id + 6 位 bind_code 绑定 | 200；列表出现 D1 |
| 5 | 对同一设备再次绑定 | 409 → "设备已绑定到当前账号" 并刷新列表 |
| 6 | 绑定他人已绑定设备 | 403 → 无权限提示 |
| 7 | 绑定码连续错误 5 次 | 第 6 次 429 锁定，提示按 Retry-After 等待 |
| 8 | 设备在线 | 列表/控制页显示"在线"（retained `online:true`）；仅订阅 2 条精确主题 |
| 9 | 下发 `net.allow`（分钟参数，留空=不限时）与 `net.block`（无参） | 8s 内各显示 result `code=0`，含 id 与耗时 |
| 9b | 下发 `net.whitelist.set`（如 `203.0.113.7/32`）与非法 CIDR（如 `example.com`） | 合法 → `code=0`；非法在 APP 侧即提示，不发出指令 |
| 10 | 下发后拔网线/停路由器 | LWT `online:false` → APP 立即显示离线；离线时禁止下发并提示 |
| 11 | 恢复网络 | 退避重连（1/2/4…60s + 抖动）；retained `online:true` 恢复，可再次下发 |
| 12 | 点"刷新" | 重新订阅并刷新 retained 状态 |
| 13 | 解绑设备 | 204；服务端踢会话；列表移除，重连后不再订阅该设备主题 |
| 14 | 退出登录 | 清 Keystore 凭据、断开 MQTT、停止前台服务，回登录页 |
| 15 | `adb logcat` 检查 | 无 token/密码/JWT/绑定码明文；仅脱敏后的 id |
| 16 | 把手机时间改错 5 分钟+ | 指令 `1003` 或 TLS/JWT 错误提示"校准时间"；改回后恢复 |

## 9. 安全与隐私要点

- 凭据：`EncryptedSharedPreferences` + `MasterKey`（Android Keystore，AES256-GCM 值 / AES256-SIV 键）；
  初始化损坏时删除重建并强制重新登录，**绝不回退明文存储**；
- `allowBackup=false`，凭据不进入系统备份；
- 不信任用户 CA（release）、不实现"信任所有证书"的 TrustManager、强制主机名校验；
- 主题精确匹配、禁止通配符（`deny_action=disconnect` 下通配符订阅会直接断连）；
- 日志：`Logx.redactSecret/maskId`；不添加 OkHttp LoggingInterceptor（Authorization 头不入日志）；
- MQTT 密码只经 TokenStore → MqttManager 内存读取，不通过 Intent/Bundle 传递；
- 儿童数据最小化：APP 不采集/上报答题内容，只做远程控制与状态展示。

## 10. 故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 提示"内置 CA 仍是占位文件" | 未替换 `res/raw/kids_ca.pem` | 按 §5.1 覆盖并重建 |
| TLS 证书校验失败 | CA 链错误/放了叶子证书/手机时间错 | 重新导出 CA 链；打开系统自动时间/NTP |
| 连接被反复断开 | 设备已解绑/在别处登录/订阅被 ACL 拒 | APP 停止重连并提示；刷新列表或重新登录 |
| 一直"状态未知" | retained 未送达/LWT/设备未上线 | 云侧确认设备在线并发布 retained status；点刷新重订阅 |
| 8883 连不上 | 公司网/校园网屏蔽、Cloudflare 误设橙云 | `nc -vz {MQTT_HOST} 8883`；MQTT 域名必须 DNS-only |
| 下发超时（无回执） | 设备离线/路由器未执行/返回失败 | 看路由器日志；重试沿用同 id，避免重复执行 |
| result `1001` | APP 与路由器动作/参数 schema 不一致（例如 `net.whitelist.set` 传了域名、`quiz.unlock` 缺 minutes、`net.allow` 显式传 0） | 按 §6.1 schema 输入；升级 APP/路由器到对齐版本 |
| result `1002` | 动作不被路由器白名单支持 | 确认 router-agent `cmd_whitelist`/`KIDS_KNOWN_ACTIONS`；必要时升级 |
| 同一账号两台手机互踢 | clientid 冲突 | 已用 `app:{user}:{随机}`，正常不应发生；检查是否改过代码 |
| release 构建失败提示 example.com | 未配置真实主机名 | 配置 `API_HOST/MQTT_HOST`（勿提交真实域名） |

## 11. 未验证项（本机无法验证，交付后必须做）

1. **APK 构建：debug + staging(R8) 已构建（见 §7.2/§7.3）；release/正式签名/上架未验证**：
   本机已用便携 SDK 构建 debug APK 与 staging APK（minifyEnabled+shrinkResources+debug 签名，
   验证 release/R8 链路），aapt2 badging 与 R8 关键类保留检查通过。仍未验证：
   - release buildType 本身（占位域名保护开启，需真实域名才能构建；正式签名/CI 流程未在本机配置）；
   - **lintVital（AGP release lint）未在本机跑完**（1.7GB 共享内存会 swap/假死，staging 默认跳过；
     正式发布前 CI 需跑 `assembleRelease` 全量含 lintVital）；
   - R8 后**运行时行为**（Paho 连接/凭据解密/协程）未在真机验证，仅做了构建 + 类保留静态检查；
   - staging/debug 真机安装、正式签名、上架/内测分发流程。
2. **JVM 单测已执行（41/41 通过）**：`bash tests/android/run-jvm-tests.sh` 实际 exit 0
   （便携 JDK/Kotlin 从 /tmp 或 `$DSH_HOME/.cache` 缓存加载，不入库）；覆盖纯逻辑
   TopicBuilder/ResultMatcher/Validators/CommandCatalog/CommandBuilder，并修复了
   `ResultMatcher` 回执早到竞态。仍需 Android Studio/模拟器执行 `./gradlew testDebugUnitTest`
   做交叉验证（Gradle 路径未在本机跑）。
3. **真机 A20 未执行**：未在 minSdk 24 实机/模拟器上跑通登录→绑定→状态→指令→回执闭环。
4. **与真实云端未联调**：EMQX 8883 TLS 握手、CA 链、Cloudflare 灰云、系统 NTP 时间。
5. **BKS 备选方案未实现**：代码当前只实现 PEM + network_security_config 方案（方案 A）。
6. **动作参数 schema 已与 router-agent 对齐（仍待真机联调确认）**：`CommandCatalog` 按
   `router-agent/files/usr/lib/kids-remote/validate.sh` 实现（`net.block` 无参=断网、
   `net.allow` 可选 minutes、`net.whitelist.set` 使用 `cidr`、不再有域名参数）。若路由器侧后续
   调整 schema，需同步 `CommandCatalog` 与 `tests/android/contract-check.mjs`，否则会回 `1001`。
7. **Android 后台限制未真机验证**：Doze/厂商省电策略、Android 14 前台服务（dataSync）行为、
   通知权限被拒时的表现。
8. **与 docs/06 §4.2 的差异**：docs/06 推荐 `MqttAndroidClient`；本实现使用同库的
   `MqttAsyncClient` + 自建前台服务（`MqttForegroundService`），原因：`MqttAndroidClient` 依赖
   已停止维护的 `org.eclipse.paho.android.service`/LocalBroadcastManager，且自带 Service
   与我们的前台服务生命周期管理重复。协议行为（MQTT 3.1.1/TLS/QoS1/cleanSession）与契约一致。
9. **演示版（demo）未真机验证 UI 效果**：本机无 Android 设备/模拟器，demo APK 仅通过构建、
   aapt2 badging 与静态检查验证；演示按钮、3 台设备、控制页本地模拟指令/历史/横幅的实际显示
   效果需在真机或 Android Studio 模拟器上复测（§13）。

## 12. 与契约的映射（便于 QA 对照）

| 契约条目 | 实现位置 |
|---|---|
| §2.1 username/clientid/keepalive/clean_session | `mqtt/MqttManager.kt`（`USERNAME_PREFIX`/`CLIENT_ID_PREFIX`/`KEEP_ALIVE_SECONDS`/`isCleanSession`） |
| §3.1 主题表（精确主题、QoS、retain） | `mqtt/TopicBuilder.kt` + `MqttManager.publish/subscribe` |
| §3.2 cmd/result/status payload 与 code | `command/CommandBuilder.kt`、`command/CommandResult.kt` |
| 控制动作名与 params schema（与 router-agent `validate.sh`/`lib.sh` 对齐） | `command/CommandCatalog.kt`、`util/Validators.kt`（CIDR）、`ui/ControlActivity.kt` |
| §6.2 P1/P4/P5/P6 + 错误码 | `net/ApiClient.kt`、`data/DeviceRepository.kt` |
| §9 端侧参数（broker/TLS/username/订阅发布/绑定 API） | `MqttManager`、`ApiClient`、`res/xml/network_security_config.xml` |
| §10 A20 | §8 验收清单 |
| docs/06 §4.3 TLS 信任 | §5；`MqttManager.buildSslSocketFactory` |
| docs/06 §4.4 凭据存储 | `auth/TokenStore.kt` |
| docs/06 §4.5 连接时序/retained/重连 | `MqttManager`（退避 + 网络恢复唤醒 + retained 解析） |
| docs/06 §4.6 指令配对/错误 UX | `mqtt/ResultMatcher.kt`、`ui/ControlActivity.kt`、`net/ApiClient.kt` |
| 纯逻辑 JVM 单测（可重复，无需 Android Studio） | `tests/android/run-jvm-tests.sh`、`app/src/test/`、`tests/android/jvm-stubs/`、`tests/android/jvm-runner/` |

## 13. 旧版演示（demo 变体旧流程，已被 §14 新 UI 替代）

> ⚠️ v1.3 起 demo 变体的桌面入口直接进入新 UI `MainActivity`（见 §14），旧 LoginActivity
> 已在 demo Manifest 中移除；本节描述的「登录页 demo 按钮 → 旧设备列表/控制页」在 demo APK 中
> **不可达**，仅作为历史实现保留（旧页面代码仍在非 demo 变体中）。新 UI 演示版以 §14 为准。


用途：用户暂无服务器/硬件/真实域名与 CA 时，仍可**跳过登录直接查看软件内容**（登录页 → 设备列表 →
控制页 → 指令回执），**不联网、不需要账号密码**。仅演示用途，**不可对外分发/不可正式使用**。

```bash
bash tests/android/build-apk.sh --variant demo
# 任务：:app:assembleDemo（DEMO_MODE=true，不混淆）
# 产物：android-app/dist/app-demo.apk（gitignore，不入库）
#       deliverables/kidscloud-app-demo.apk（仓库外可交付路径，gitignore）
# badging：package=com.kidscloud.app.demo / sdkVersion=24 / targetSdkVersion=34 / 无 application-debuggable
```

> 历史版本实测（已被 §14 新 UI 取代，仅供追溯）：旧 demo APK 约 6.18MB
> （SHA256 `044fca1d3a530fb78c74744c34ffa4419c3561c7d573982b47f1e2ee25c22303`）；
> 当前 `deliverables/kidscloud-app-demo.apk` 已替换为新 UI 版本（见 §14 实测）。

### 13.1 演示内容清单

1. **登录页**：显示醒目的「进入演示模式（无需登录/不联网）」按钮；原登录表单保留，但提示演示版不连接
   服务器（点击登录会提示改用演示模式，不发起任何请求）。
2. **设备列表**：内置 3 台演示设备，顶部「演示模式」横幅；绑定/解绑入口隐藏（演示数据只读）；
   「刷新」重新加载演示数据：
   - `KIDS-DEMO01` **小明手机**（所有者）：**在线**、答题模式开启（锁定）、剩余解锁 25 分钟、
     30 分钟放行、白名单 `203.0.113.0/24`；
   - `KIDS-DEMO02` **客厅平板**（成员）：**离线**（模拟已断网）；
   - `KIDS-DEMO03` **学习机**（成员）：在线、答题模式关闭（自由上网）、限时放行 120 分钟。
3. **控制页**：7 个动作全部可演示——`quiz.enable` / `quiz.disable` / `quiz.unlock` /
   `quiz.extend` / `net.block` / `net.allow` / `net.whitelist.set`；参数校验与真实版一致
   （分钟 1–240、CIDR）；下发后约 0.45s 本地模拟成功，显示「演示模式（本地模拟）」+ `code=0`
   回执，并实时更新顶部设备状态与「模拟操作历史」；离线设备禁止下发；「重试」沿用同一 id。
4. **退出**：设备列表「退出演示模式」→ 回登录页；演示数据仅内存，进程重启恢复初始数据；
   正式凭据/网络全程不触碰。

### 13.2 与真实版差异

| 项 | debug / staging / release | demo 演示版 |
|---|---|---|
| 登录/凭据 | P1 登录 + Android Keystore | **跳过**（不初始化 TokenStore） |
| 数据来源 | bind-api + MQTT retained | `DemoData` 内存数据（3 台） |
| 网络/MQTT/TLS | 真实 HTTP / MQTT / TLS | **完全不联网**（不初始化 MQTT/前台服务/不启动 API） |
| 指令执行 | MQTT 发布 + 等待 8s 真实回执 | 本地延迟约 450ms 模拟 `code=0` |
| 绑定/解绑 | 可用 | 隐藏/提示「演示模式不支持」 |
| R8 混淆 | release/staging 开启 | 关闭（便于演示/排障） |
| 签名 | 正式 release keystore | debug keystore（**不可分发**） |

### 13.3 安全与限制

- 所有演示分支均由 `BuildConfig.DEMO_MODE` 守卫；debug/staging/release 中该字段恒为 `false`，
  **正式逻辑与网络/MQTT/凭据路径未改变**（`tests/android/contract-check.mjs` 会校验
  「仅 demo 变体 `DEMO_MODE=true`」及演示数据无真实域名/密钥/JWT）。
- demo 仍使用占位域名/占位 CA（演示版不会发起网络请求）；不打印 token/密码等敏感信息。
- **不可对外分发、不可上架、不可作为正式版使用**；正式版仍需真实域名/CA + release keystore（§7.3/§11）。
- 未验证：演示版未在真机/模拟器验证 UI 效果与点击流程（本机无设备，仅构建 + badging + 静态检查）。

## 14. 新 UI 演示版（demo 变体，按 docs/12 v1.3 策划）

用途：按 `docs/12-APP产品策划.md` v1.3 实现的新版家长端界面（**已迁入 `app/src/main`，正式版同用，不再维护两套 UI**），
供**无服务器/无硬件/无真实域名与 CA** 时直接安装演示：demo 变体作为桌面入口直接进入新 `MainActivity`
（**跳过登录**），底部 **5 Tab（首页/管控/统计/计划/我的）** + 二级页全部使用本地示例数据，
**不联网、不读 TokenStore/Keystore、不连 MQTT**；正式变体走登录页 + 真实设备/指令（§15）。

```bash
bash tests/android/build-apk.sh --variant demo
# 任务：:app:assembleDemo（demo 仅切数据源：DEMO_MODE=true + demo Manifest；新 UI 在 src/main）
# 产物：android-app/dist/app-demo.apk（gitignore）
#       deliverables/kidscloud-app-demo.apk（仓库外可交付路径，gitignore）
# badging：package=com.kidscloud.app.demo / sdkVersion=24 / targetSdkVersion=34
```

实测（2026-12-13，本机，5 Tab 版本）：`BUILD SUCCESSFUL` → `APK BUILD: PASS（demo）`，退出码 0；
APK **6,326,274 bytes（约 6.0 MiB）**，SHA256
`76466330121964059fe1c71dc7abbe3b07966cf6be07ef8da440aae28381889e`，
已复制到 `deliverables/kidscloud-app-demo.apk`。badging：`package=com.kidscloud.app.demo`、
`launchable-activity=com.kidscloud.app.v2.MainActivity`、`sdkVersion=24`、`targetSdkVersion=34`、
无 `application-debuggable`；登录页已从 demo Manifest 移除（打开即进 5 Tab 新 UI 示例数据）。

### 14.1 设计系统（src/demo/res/values）

| Token | 值 | 说明 |
|---|---|---|
| 品牌色 | `#1FA971`（深 `#15805A`，浅底 `#E6F6EF`） | 主按钮/选中态/进度/图表主色 |
| 背景/卡片/分割线 | `#F6F7F9` / `#FFFFFF` / `#E6E9EE` | 浅灰底 + 白卡 + 细边框 |
| 文字 | `#1A1D21` / `#5B6470` / `#9AA3AF` | 标题/正文次级/辅助 |
| 语义色 | 成功 `#22C55E`、警告 `#F59E0B`、危险 `#EF4444`、信息 `#3B82F6` | 状态/图表 |
| 布局 | 8pt 栅格、页面边距 16dp、卡片圆角 16dp、按钮高 44–48dp | 系统字体（禁用书法体） |
| 字号 | 标题 22sp / 正文 15sp / 数字大卡 30sp | 支持系统字体缩放 |

- 导航/图表全部**自绘 Canvas**（不引入 MPAndroidChart 等重型依赖）：
  `BottomNavView`（4 Tab 图标+文字）、`LineChartView`（单/双线趋势）、`PlanTimelineView`（周计划时间轴）、
  `ProgressView`（额度进度）；
- 应用 Logo 使用**分类色圆角块 + 首字占位**（王/抖/快/微/?），不使用第三方商标图片资产；
- 轻量新增依赖：无（仅使用工程既有 AndroidX/Material）。

### 14.2 页面清单

| 页面 | 内容（demo 变体为本地示例数据；正式版控制器见 §15） |
|---|---|
| 首页 | 孩子切换条（全部/小明/小红/+）、设备卡（状态/剩余时长/今日额度进度/4 个快捷动作：断网/放行30分/应用/详情）、陌生设备提示条、今日家庭概览三宫格、一键全断（二次确认） |
| 管控 | **管控中心（新增）**：每台设备快捷行（断网/放行30分/答题）+ 应用管控/时段计划/网络与访客/答题设置入口，任何管控 ≤2 次点击 |
| 统计 | 日/周/月切换 + 上网时长趋势折线（自绘）+ 分应用 TOP 横向条 + 答题看板入口（正确率/平均分/最近记录） |
| 计划 | 模板切换（上学日/周末/假期/自定义）、当前模板卡、本周时间轴（自绘彩色时段）、规则列表、临时调整 |
| 我的 | 家庭与成员、孩子列表、网络与访客入口、消息/隐私/关于设置、演示模式说明、退出演示 |
| 设备详情 | 设备头部 + 5 Tab：状态（模式/剩余/快捷操作）、应用（Logo/时长/开关→应用详情）、时段（时间轴+规则）、记录（指令与告警）、答题（汇总→答题看板） |
| 应用详情 | Logo/分类/识别精度、今日/本周+趋势、允许开关/每日限额/允许时段/生效范围/白名单、立即放行 30 分钟、识别详情（域名级）与黑名单 |
| 答题看板 | 正确率/平均分/累计解锁三卡、近 7 天双线趋势（正确率/平均分）、分知识点正确率、最近记录→逐题详情 |
| 答题记录 | 得分/正确率/用时/通关/解锁 + 逐题对错（题干、孩子选择、正确选项、用时、知识点） |
| 网络与访客 | WiFi 概况与安全状态、陌生设备（允许为家庭/答题放行/拉黑）、访客列表（剩余/延长/断开）、已拉黑设备、安全建议 |

演示数据（`DemoV2Data`）：2 个孩子（小明/小红）、4 台家庭设备、5 个应用（王者荣耀/抖音/快手/微信/未知应用）、
3 轮答题记录（含逐题）、1 台陌生设备 + 2 台访客 + 1 台已拉黑。

### 14.3 与正式版差异（不改动正式变体）

- 新 UI 代码/资源位于 `android-app/app/src/main/`（`com.kidscloud.app.v2` + `res/values/v2_*`），
  全部变体编译；demo 变体只通过 `BuildConfig.DEMO_MODE`/`DemoV2Data.demoSession` 切换为示例数据；
  `app/src/demo/AndroidManifest.xml` 仅把 `MainActivity` 设为 demo 的桌面入口（MAIN/LAUNCHER），
  并移除登录页（demo 跳过登录）；新 UI 代码在 `src/main`，正式变体使用同一套页面；
- debug/staging/release 仍使用原登录 → 设备列表 → 控制页流程，主源码与页面未改
  （静态检查会断言 demo 源集不引用 ApiClient/TokenStore/MqttManager）；
- demo 仍使用占位域名/占位 CA + debug keystore 签名，**仅演示用途，不可对外分发/正式使用**；
- 正式版仍需要真实域名/CA + release keystore（§7.3/§11）。

### 14.4 未验证

- **未在真机/模拟器实际点击验证**：页面滚动、Tab 切换、AlertDialog/开关交互、Canvas 图表渲染、
  多分辨率/字体缩放适配（本机无 Android 设备，仅通过构建 + aapt2 badging + 静态检查）；
- 深色模式本轮未实现（策划为可选；当前仅浅色主题）；
- Android 14 通知权限/后台行为与本演示版无关（新 UI 演示不启动前台服务）。

## 15. 正式版（release 变体：新 UI 5 Tab + 登录/服务器设置 + 真实设备与指令）

用途：面向真实家长用户的**正式版 APP**（本轮由 demo 新 UI 升级而来）。与 demo 的唯一差异是**数据源**：
新 UI 页面全部在 `src/main`，正式变体通过 `ApiClient`/`TokenStore`/`MqttManager`/`DeviceRepository` 接真实
服务器/设备；统计/计划/应用/访客等后端未就绪功能显示**真实空态 + 「查看示例」**（明确标注示例数据，不伪装）。

### 15.1 入口与页面结构（控件前置，管控 ≤2 次点击）

1. **入口**：`v2.MainActivity` 为 launcher（badging `launchable-activity=com.kidscloud.app.v2.MainActivity`）；未登录时先进入**新 UI 登录页**（`v2.LoginActivity`，内部页）：账号/密码登录 + **服务器设置**
   （API 基址 / MQTT host / MQTT port，可展开修改并持久化到 SharedPreferences，默认取 BuildConfig；
   说明 TLS 证书必须与配置域名匹配）+「**体验演示（本地数据，不联网）**」入口；错误可操作
   （账号/密码格式、服务器不可达、认证失败分别提示）。
2. **主界面**（`v2.MainActivity`）底部 **5 Tab**：首页 / **管控** / 统计 / 计划 / 我的。
   - 首页：孩子切换（示例数据）+ 设备卡 **4 个快捷动作（断网/放行30分/应用/详情）** + 陌生设备提示 +
     今日概览 + 一键全断；设备卡/详情点击进设备详情。
   - **管控中心（新 Tab，解决“管控藏太深”）**：每台设备一行，直接「断网 / 放行30分 / 答题」；
     下方 2 列宫格聚合 **应用管控 / 时段计划 / 网络与访客 / 答题设置**——任何管控 ≤2 次点击。
   - 统计/计划/我的：v2 设计；真实模式下统计/计划为空态+示例（后端未就绪）。
3. **设备详情**（`v2.DeviceDetailActivity`）：状态/应用/时段/记录/答题 5 Tab + **底部常驻操作条**
   （断网 / 放行30分 / 答题解锁）；应用/时段/记录/答题真实模式为空态+示例。
4. **真实接线**：登录后设备列表走 P4 API；状态订阅 MQTT retained `kids/{id}/status`；指令发布
   `kids/{id}/cmd`（QoS1）并按 id 配对 8s 回执/超时；错误在页面提示（重试/重新登录/退出登录）；
   Token 失效自动回登录页；退出登录清 Keystore 凭据并停前台服务。

### 15.2 release 构建与签名（测试 keystore，仅本地内测）

```bash
bash tests/android/build-apk.sh --variant release
# 任务：:app:assembleRelease（R8 + shrinkResources；签名用 android-app/.signing/test-release.keystore）
# 首次运行自动用 keytool 生成测试 keystore（密码 android，PKCS12，alias=test-release）→ .signing/ 已 gitignore
# 构建参数：-PAPI_HOST=api.release-test.invalid -PMQTT_HOST=mqtt.release-test.invalid
#          （保持 release 占位域名保护开启；正式发布必须改为真实域名/CA）
# 产物：android-app/dist/app-release.apk（gitignore）
#       deliverables/kidscloud-app-release.apk（仓库外可交付路径，gitignore）
# badging：package=com.kidscloud.app / sdkVersion=24 / targetSdkVersion=34 / 非 debuggable
```

实测（2026-12-13，本机）：`BUILD SUCCESSFUL` → `APK BUILD: PASS（release）`，退出码 0；
APK **2,259,150 bytes（约 2.2 MiB）**，SHA256
`b0d8ac3a0ab05fe5cec8fa6f0935bc1d838f44e9bcd3fcc576632a61efdc37ac`，
已复制到 `deliverables/kidscloud-app-release.apk`。badging：`package=com.kidscloud.app`、
`launchable-activity=com.kidscloud.app.v2.MainActivity`、`sdkVersion=24`、`targetSdkVersion=34`、
非 debuggable。versionName **1.1.0** / versionCode 2；R8：mapping 8.3MB/**89,633 行**；Paho/OkHttp/Tink/TokenStore/ApiClient/MqttManager
keep 校验通过；`shrinkResources` 保留 `raw/kids_ca` + `network_security_config`。
签名：本地测试 keystore（`.signing/test-release.keystore`，PKCS12，alias=test-release），**不是正式签名**。

**签名限制**：`.signing/test-release.keystore` 是本地测试签名，**不是正式签名**；`gitignore` 不入库。
正式发布必须：① 替换为自己的 release keystore（CI secrets / 本地安全路径）；② 用真实域名/CA 构建；
③ 跑完整 lintVital（本机内存受限，`build-apk.sh` 对 release 跳过 lintVital，正式 CI 必跑）并上架检查。

### 15.3 四个变体差异

| 项 | debug | staging | demo | release（正式版） |
|---|---|---|---|---|
| 包名 | `.debug` | `.staging` | `.demo` | `com.kidscloud.app` |
| 入口 | MainActivity（未登录跳 v2 登录页） | MainActivity（未登录跳 v2 登录页） | MainActivity（跳过登录） | MainActivity（未登录跳 v2 登录页） |
| 数据源 | 真实 API/MQTT | 真实 API/MQTT | 本地示例数据 | 真实 API/MQTT |
| R8/minify | 否 | 是 | 否 | 是 |
| 签名 | debug | debug | debug | **本地测试 keystore**（正式发布需替换） |
| 用途 | 开发联调 | R8 验证 | 无服务器演示 | 内测正式版 |

### 15.4 未验证

- **真机登录联调未执行**：本机无 Android 设备；release 使用占位域名/占位 CA + 测试签名，
  真实服务器（bind-api/MQTT/TLS）登录、设备列表、指令回执/超时需在真机 + 真实环境验证；
- **正式签名/上架未做**：release APK 仅本地测试签名，不可对外分发；正式发布需替换 keystore 与真实域名/CA；
- **lintVital 未在本机跑完**（内存受限跳过；正式 CI `assembleRelease` 必跑）；
- 真机 UI 布局/点击/滚动/Canvas 图表/多分辨率/字体缩放/深色模式未验证（深色模式本轮未实现）；
- Android 14 通知权限/前台服务实际行为未真机验证。

## 16. APP 1.1（T52a：APP 升级弹窗 + 告警中心/通知权限/免打扰）

> 状态：**已实现，四变体构建 PASS**；服务端版本 API / `usr/{uid}/events` 推送未上线时降级为静默失败
> 与本地空态，不伪造数据。统计/内容接线等 T50b 接口后再开 T52b。

| 项 | 内容 |
|---|---|
| 版本 | `versionCode=2` / `versionName=1.1.0`（debug/staging/demo 后缀不变）；仅 release 启用升级检查（`UPGRADE_ENABLED=true`），debug/demo/staging 不检查、不弹强更 |
| 版本 API | `GET /api/app/version?platform=android&channel=release&code=`；解析 `version_code/version_name/min_version_code/url/sha256/size/changelog/force`；URL 必须 https、sha256 必须 64 hex |
| 升级弹窗 | 启动检查（24h 间隔）+「我的 → 检查更新」手动；`force` 或 `code<min_version_code` 为强更（不可取消），否则可选（稍后/本次忽略）；下载进度 → sha256/大小校验 → `FileProvider` + `ACTION_VIEW(application/vnd.android.package-archive)` 安装；`REQUEST_INSTALL_PACKAGES` + 未知来源引导；无 GMS 侧载可用 |
| 告警中心 | 订阅 MQTT `usr/{uid}/events`（契约 v1.8；单独 best-effort 订阅，旧服务端/ACL 不支持不影响设备控制）+ 打开 APP 时 `GET /api/events?since=` 增量补齐（1 分钟节流，接口未就绪时空返回）；本地 `AlertStore` 保留最近 200 条、eventId 去重；列表/未读/全部已读/筛选（全部/夜间/门户/答题/离线）/空态 |
| 通知 | 渠道 `alerts`（IMPORTANCE_HIGH，可响铃/横幅）与 `service`（IMPORTANCE_LOW，MQTT 前台服务）；Android 13+ 首次进主界面解释并申请 `POST_NOTIFICATIONS`（拒绝仍可看告警中心/红点）；免打扰默认 22:00–07:00 可配置、告警类型开关、去重 |
| 入口 | 首页头部「告警」红点（未读数）；我的 → 告警中心/通知设置/检查更新；5 Tab 结构未重构 |
| 权限 | 新增 `REQUEST_INSTALL_PACKAGES`（升级安装）；其余仍为最小集；不申请定位/通讯录/短信/无障碍；无 Firebase/GMS 依赖 |
| JVM 单测 | **60/60 PASS**（新增 `UpgradePolicyTest`：强更/可选/忽略/sha256/版本比较；`AlertRulesTest`：类型/严重度/免打扰/去重/筛选） |
| 契约检查 | `node tests/android/contract-check.mjs` → **PASS=434 WARN=0 FAIL=0**（新增 Q 段 30+ 断言；权限最小集/升级/告警/usr 事件） |
| 构建 | debug **7,811,355 B** `580ea7b5…`；staging **2,253,130 B** `9965a954…`（R8）；demo **6,305,062 B** `ae18d33a…`；release **2,259,150 B** `b0d8ac3a…`（4 变体全部 `APK BUILD: PASS`，package/launcher/minSdk/target/badging 通过） |
| 限制/未验证 | 服务端版本 API 与事件推送接口未上线：升级检查失败静默（手动点会提示失败）、告警中心空态；**真机通知权限/前台/后台/被杀推送、真实下载安装 APK 未验证**；release 为本地测试签名不可上架；无 GMS 厂商省电策略下可能延迟/收不到（设置页已说明） |

## 17. APP 1.1 第二包（T52b：统计/内容接线 + 应用与类别阻断 + 事件告警补齐）

> 状态：**已实现，debug/demo 构建 PASS、JVM/contract 全绿**；依赖 T50b 家长接口。
> 真机/真实 MQTT/浏览器端到端未验证（本机无设备/服务器）；release/staging 本轮未重建（T52a 产物保留）。

| 项 | 内容 |
|---|---|
| 统计接线 | `GET /api/telemetry/summary?days=30`（家长 JWT）：totals/daily/devices → 日/周/月切片、网络时长趋势（Canvas 折线）、设备时长排行；加载中/错误重试/空态；口径标注“网络使用时长，非屏幕时间；域名级识别”。**T50b summary 未返回 apps/categories 时显示真实空态说明，不伪造**；若后续返回则自动展示分应用/类别 |
| 首页/设备详情 | 首页真实设备卡显示今日网络时长（summary）+ 在线状态（MQTT）；刷新同时刷设备与遥测；设备详情状态 Tab 显示今日时长/连接状态/指令记录 |
| 应用/类别阻断 | `POST /api/device/actions`（app.block/app.allow/category.block/category.allow，参数与后端 12 动作白名单一致）；设备详情「应用」Tab：类别行阻断30分/放行、应用 key 输入阻断；**二次确认** + 云端受理/排队/失败回显 + 指令记录；`CloudActionCatalog` 校验 ≤20 项/1–240 分钟/类别合法 |
| 事件告警 | `GET /api/events?since=ISO&limit=100` 增量补齐（next_since 持久化，`acked→已读`）+ MQTT `usr/{uid}/events`；告警中心打开/回到前台时补齐，本地 eventId 去重、未读红点/已读/筛选；无接口时本地/空态 |
| 通知/升级回归 | T52a 的 Android 13 权限、`alerts` HIGH/`service` LOW 渠道、免打扰、升级弹窗/调试变体不弹强更均保留（contract Q/R 断言） |
| JVM 单测 | **78/78 PASS**（新增 `TelemetryModelsTest` 周期/聚合/排行/格式化；`CloudActionCatalogTest` 白名单/参数/确认文案） |
| 契约检查 | `node tests/android/contract-check.mjs` → **PASS=463 WARN=0 FAIL=0**（新增 R 段 20+ 断言：summary/events/actions 接线、空态口径、二次确认、JVM runner） |
| 构建 | debug **7,842,315 B** `2a19c8d3…`；demo **6,326,274 B** `76466330…`；均 `APK BUILD: PASS`（package/launcher/minSdk/target/badging/权限最小集） |
| 未验证/限制 | 无真机、无真实 MQTT/EMQX、无浏览器：登录→遥测→事件→云端动作端到端未跑；`summary` 无会话/剩余时长字段（仅 MQTT 在线状态+每日分钟）；无云端“已读上报”接口（本地已读，云端 acked 映射为已读）；release/staging 未随本包含新代码重建 |

## 18. APP 1.1 收尾（T61：summay.apps/categories + 事件分页/已读 ack）

> 状态：已实现，debug/demo 构建 PASS、JVM 85/85、contract 480。依赖 T58 后端（summary apps/categories、events has_more、`POST /api/events/{id}/ack`）。

| 项 | 内容 |
|---|---|
| 统计内容 | `GET /api/telemetry/summary` 的 `apps`/`categories`（key→流量字节）真实展示：类别占比（ProgressView + 字节数）、应用 Top（按流量）；为空时真实空态（“暂无应用/类别数据”），**不再使用“查看示例”占位**；口径标注“域名级识别/网络流量，非屏幕时间” |
| 告警分页 | `/api/events` 新增 `has_more` → `EventSyncRules.mergePages` 分页拉取（最多 5 页，按 eventId 去重、已读优先、合并 next_since）；`acked` 同步为本地已读且不反向回退 |
| 已读 ack | 单条已读/全部已读调用 `POST /api/events/{event_id}/ack`；失败降级本地已读并提示“云端已读同步失败，已按本地已读处理”；批量 ack 失败即停止（离线友好） |
| JVM | **85/85 PASS**（新增 `EventSyncRulesTest` 5 项：分页合并/上限/已读优先/ack 映射；`TelemetryModelsTest` 新增 usageRows/appUsageRows/categoryUsageRows） |
| contract | **PASS=480 WARN=0 FAIL=0**（新增 S 段：has_more/ack 端点/分页合并/降级提示/apps/categories 字节展示/runner；Q/R 回归） |
| 构建 | debug **7,848,739 B** `fd9b3565…`；demo **6,331,366 B** `983016b1…`（`APK BUILD: PASS`，package/launcher/minSdk/target/权限最小集） |
| 未验证/限制 | 无真机/真实服务端/MQTT：分页、ack、apps/categories 均为静态断言+JVM，端到端未跑；release/staging 未随本包重建；summary apps/categories 按“流量字节”展示（与路由器 telemetry 采集口径一致，若服务端未来改秒需同步 UI） |

## 19. 局域网直连（T63：家庭 Wi-Fi 直连固件 + 云端回退）

> 状态：已实现，JVM/contract 断言通过，debug/demo/release 构建见下；真机/固件 VM 未联调（无设备/无固件环境）。

| 项 | 内容 |
|---|---|
| 入口 | 登录页「**局域网直连（无需服务器）**」→ `LanPairActivity`；配对成功可直接进入主界面（本地-only，云端数据页空态）；已配对时首页/我的显示「局域网直连」标识 |
| 配对/设置 | 自动读取家庭 Wi-Fi 网关 IP（`ConnectivityManager/LinkProperties`，可手动填私网 IP）；输入机身 `pair_key`（不保存/不打印）；`POST /cgi-bin/api?op=pair` → token/device_id；token 存 **EncryptedSharedPreferences + Keystore AES256_GCM**；支持测试连接/解除配对 |
| 本地 API | `LanApiClient`：pair/status/cmd；`Authorization: Bearer`；连接 3s/读 5s；回执与 MQTT 完全一致（0/1001–1006）；JSON 容错；token 失效 401 清配对并引导重配 |
| 双模式 | `TransportRouter`：配对+家庭 Wi-Fi+私网 → **局域网优先**；传输失败/不在家庭 Wi-Fi → **云端回退**（MQTT 原 7 动作 / 云端 `/api/device/actions` 应用类别动作）；LAN 与云端 **同一 commandId**（复用去重/回执配对）；失败提示并标识来源 |
| 固件能力差异 | 固件本地 API 当前只分发 8 个旧动作；新动作本地返回 `1002` → UI 显示“路由器固件版本不支持该动作（1002），请升级固件或改用云端”，**不崩溃、不重复下发** |
| 安全 | 云端 API/MQTT 仍强制 HTTPS/TLS；LAN 明文仅原始 Socket + 运行时「家庭 Wi-Fi + RFC1918/链路本地/loopback 私网 + 用户主动开启」三重校验；公网地址拒绝；`usesCleartextTraffic=false`/network_security_config 保持全局禁止明文（LAN 例外在应用层实现并注明）；pair_key/token 不落日志 |
| 测试 | JVM **97/97**（新增 `LanModelsTest` 9 项：私网 v4/v6、URL/命令 id、token/pair_key、回退策略、错误文案；`RawLanTransportTest` 3 项：本地 ServerSocket mock pair 请求/403/公网拒绝） |
| 构建 | debug **7,894,043 B** `ca6e766f…`；demo **6,361,362 B** `7f847df4…`；release **2,283,726 B** `d2563e7c…`（均 `APK BUILD: PASS`；release 用本地测试签名，不可上架；staging 本轮未构建） |
