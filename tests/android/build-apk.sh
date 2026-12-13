#!/usr/bin/env bash
# =============================================================================
# kids-cloud · Android APK 构建（便携 Android SDK，不依赖 Android Studio）
#
# 用法：
#   bash tests/android/build-apk.sh                      # 默认 debug（原行为）
#   bash tests/android/build-apk.sh --variant staging    # release/R8 本地验证
#
# 变体说明：
#   debug   → `:app:assembleDebug`：applicationId=com.kidscloud.app.debug、
#             application-debuggable、BuildConfig 使用 gradle.properties 占位域名。
#             产物 android-app/dist/app-debug.apk。
#   staging → `:app:assembleStaging`：与 release 相同的 minifyEnabled/shrinkResources/
#             proguard（R8），但用 debug keystore 签名、applicationId=com.kidscloud.app.staging。
#             仅用于本地验证 release/R8 链路，**不可对外分发**（占位域名/占位 CA + debug 签名）。
#             产物 android-app/dist/app-staging.apk；R8 mapping：android-app/app/build/outputs/mapping/staging/mapping.txt。
#             release 的占位域名保护保持不变（本脚本不构建 release、不关闭保护）。
#   release → `:app:assembleRelease`：正式版（R8/shrinkResources，签名用 android-app/.signing/test-release.keystore
#             ——本地内测用、gitignore；正式发布必须替换正式 keystore/真实域名/CA，README §15）。
#             构建时用 -PAPI_HOST/-PMQTT_HOST 传入非 example.com 的测试域名（保持 release 占位域名保护开启）。
#             产物 android-app/dist/app-release.apk，并复制 deliverables/kidscloud-app-release.apk。
#   demo    → `:app:assembleDemo`：演示版（DEMO_MODE=true，跳过登录、内置演示数据、不联网），
#             applicationId=com.kidscloud.app.demo，debug 签名、不混淆。
#             仅演示用途，**不可对外分发/不可正式使用**（占位域名/占位 CA + debug 签名）。
#             产物 android-app/dist/app-demo.apk，并复制到仓库外可交付路径
#             deliverables/kidscloud-app-demo.apk（gitignore，不入库）。
#
# 做什么（可重复执行；失败清晰退出，下载受限不伪造 PASS）：
#   1) 缓存检测/下载（全部放仓库外，不入库、不进 git）：
#        - 复用 tests/android/run-jvm-tests.sh 的 Temurin JDK 17 缓存
#          （默认 ${DSH_HOME:-$HOME}/.cache/kids-android-jvm/tools/jdk17；缺失时自动下载）
#        - Android cmdline-tools（dl.google.com）→ 接受 licenses →
#          sdkmanager 安装 platforms;android-34 / build-tools;34.0.0 / platform-tools
#        - Gradle 8.7（services.gradle.org，与 gradle-wrapper.properties 一致）
#   2) 构建指定变体（cwd 固定 ASCII 缓存目录 + -p android-app，规避中文 cwd 的 Gradle 启动问题）
#   3) aapt2 dump badging 校验：packageName / sdkVersion=24 / targetSdkVersion=34 /
#      android.permission.* 最小集 / application-debuggable（debug 有、staging 无）
#   4) staging 额外做 R8 冒烟：
#        - mapping.txt 存在（打印 mapping/seeds/usage/configuration 所在目录与大小）；
#        - dex 中按原名保留的 Paho/Tink 类仍在（dexdump 类描述符检查）；
#        - mapping 中 security-crypto(EncryptedSharedPreferences)/OkHttp/协程/App 关键类仍存在
#          （R8 可改名为短名，能出现在 mapping 即表示类未被删除）；
#        - shrinkResources 后 res/raw/kids_ca 仍在（network_security_config 引用的占位 CA 未被裁掉）。
#      demo/staging 构建默认跳过 AGP 的 lintVital（-x lintVitalDemo / -x lintVitalStaging）：本机物理内存仅 1.7GB 且与其他
#      进程共享，lintVital 会长时间 swap/假死（实测），且不属于 R8/minify 验证范围；
#      设置 KIDS_STAGING_LINT_VITAL=1 可开启（需足够空闲内存；正式发布 CI 应跑 assembleRelease 全量）。
#      staging 固定 --max-workers=1 和 -Dorg.gradle.jvmargs（默认 -Xmx1024m -XX:MaxMetaspaceSize=384m，
#      可用 KIDS_STAGING_JVMARGS 覆盖），避免 R8 在内存受限机器上换页假死。
#   5) 复制 APK 到 android-app/dist/（.gitignore 忽略，不入库），输出路径/大小/SHA256/mapping 位置；
#      staging 同时打印 debug APK 的体积/SHA256 对比（若本地已有 debug 产物）
#
# 依赖：bash、curl、tar、awk、sha256sum、网络（仅缓存缺失时）；Linux x64。
#
# 缓存路径（仓库外、可重复使用；可用环境变量覆盖）：
#   KIDS_APK_CACHE  默认 /tmp/kids-android-build（/tmp 空间不足 3000MB 时回退
#                   ${DSH_HOME:-$HOME}/.cache/kids-android-build）
#   KIDS_JVM_CACHE  JDK 缓存目录（默认同 run-jvm-tests.sh：${DSH_HOME:-$HOME}/.cache/kids-android-jvm）
#   目录结构：downloads/（cmdline-tools/gradle 归档）、tools/（jdk17、gradle-8.7）、
#             sdk/（Android SDK）、gradle-home/（Gradle 依赖缓存）、android-home/home/tmp/（SDK/工具可写目录）
#
# 已知环境适配（脚本内已固定，勿随意去掉）：
#   - 本机 /tmp 仅 256MB tmpfs：默认缓存自动回退到 ${DSH_HOME}/.cache（约 6GB 可用）。
#   - 仓库路径含中文：JDK17 必须 LANG/LC_ALL=C.utf8；Gradle 8.7 launcher 在非 ASCII
#     **当前目录**会 NoClassDefFoundError slf4j（实测），故脚本固定 cwd=$TMP_DIR
#     并 `-p "$APP_DIR"` 指到工程目录；sdkmanager 同样从 $TMP_DIR 运行。
#   - sdkmanager/AGP 默认写 $HOME/.android；本机 passwd home 不可写，故设置
#     ANDROID_USER_HOME/ANDROID_AVD_HOME 与 -Duser.home 到缓存目录。
#   - sdkmanager 需要接受 licenses；脚本用 `yes | sdkmanager --licenses`（已处理 pipefail）。
#
# 退出码：0=构建+badging(+R8 校验)通过；1=构建/校验失败；2=下载/解压/环境/参数受限
#          （下载受限时输出 UNVERIFIED，不伪造 PASS）。
# 用法：
#   bash tests/android/build-apk.sh
#   bash tests/android/build-apk.sh --variant staging
#   bash tests/android/build-apk.sh --variant demo
#   bash tests/android/build-apk.sh --variant release   # 正式版（测试签名，内测用）
#   KIDS_APK_CACHE=/data/some/space bash tests/android/build-apk.sh --variant staging
# =============================================================================
set -euo pipefail

# ---------------------------------------------------------------------------
# 参数：--variant debug|staging（默认 debug，保持原行为）
# ---------------------------------------------------------------------------
VARIANT="debug"
usage() {
    sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
}
while [ $# -gt 0 ]; do
    case "$1" in
        --variant)
            [ $# -ge 2 ] || { printf '[build-apk] ERROR: --variant 缺少取值\n' >&2; exit 2; }
            VARIANT="$2"
            shift 2
            ;;
        --variant=*)
            VARIANT="${1#*=}"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            printf '[build-apk] ERROR: 未知参数：%s\n' "$1" >&2
            usage >&2
            exit 2
            ;;
    esac
done
case "$VARIANT" in
    debug|staging|demo|release) : ;;
    prod) VARIANT="release" ;;
    *)
        printf '[build-apk] ERROR: --variant 仅支持 debug|staging|demo|release（收到：%s）\n' "$VARIANT" >&2
        exit 2
        ;;
esac

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
APP_DIR="$REPO_ROOT/android-app"

# JDK17 的 sun.jnu.encoding 跟随 locale；仓库路径含中文，必须 UTF-8（否则 InvalidPathException）
export LANG="${LANG_OVERRIDE:-C.utf8}"
export LC_ALL="${LC_ALL_OVERRIDE:-C.utf8}"

CMDLINE_TOOLS_URL='https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip'
GRADLE_URL='https://services.gradle.org/distributions/gradle-8.7-bin.zip'
ADOPTIUM_JDK_URL='https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse?project=jdk'

EXPECTED_MIN_SDK=24
EXPECTED_TARGET_SDK=34
EXPECTED_PERMISSIONS=(
    "android.permission.INTERNET"
    "android.permission.ACCESS_NETWORK_STATE"
    "android.permission.FOREGROUND_SERVICE"
    "android.permission.FOREGROUND_SERVICE_DATA_SYNC"
    "android.permission.POST_NOTIFICATIONS"
    # APP 1.1：下载 APK 后通过系统安装器安装（无 GMS 侧载，不静默安装）
    "android.permission.REQUEST_INSTALL_PACKAGES"
)

log() { printf '[build-apk] %s\n' "$*"; }
fail_env() {
    printf '[build-apk] ERROR: %s\n' "$*" >&2
    printf '[build-apk] APK BUILD: UNVERIFIED（环境受限：下载/解压/磁盘不可用；未伪造 PASS）\n' >&2
    exit 2
}
fail_build() {
    printf '[build-apk] ERROR: %s\n' "$*" >&2
    printf '[build-apk] APK BUILD: FAIL（%s 构建或校验失败）\n' "$VARIANT" >&2
    exit 1
}

pick_cache_dir() {
    if [ -n "${KIDS_APK_CACHE:-}" ]; then
        printf '%s' "$KIDS_APK_CACHE"
        return 0
    fi
    local free_mb=''
    if [ -d /tmp ]; then
        free_mb=$(df -Pm /tmp 2>/dev/null | awk 'NR==2 {print $4}' || true)
    fi
    # JDK 复用 jvm 缓存；本脚本自身需 cmdline-tools(147M)+gradle(128M)+SDK(458M)+gradle-home(≥500M)+build
    if [ -n "$free_mb" ] && [ "$free_mb" -ge 3000 ] 2>/dev/null; then
        printf '/tmp/kids-android-build'
        return 0
    fi
    printf '%s/.cache/kids-android-build' "${DSH_HOME:-$HOME}"
}

CACHE_DIR=$(pick_cache_dir)
DOWNLOADS="$CACHE_DIR/downloads"
TOOLS="$CACHE_DIR/tools"
SDK="$CACHE_DIR/sdk"
GRADLE_HOME="$CACHE_DIR/gradle-home"
SDK_USER_HOME="$CACHE_DIR/android-home"
SDK_AVD_HOME="$CACHE_DIR/android-avd"
FAKE_HOME="$CACHE_DIR/home"
TMP_DIR="$CACHE_DIR/tmp"
LOGS="$CACHE_DIR/logs"
GRADLE_DIR="$TOOLS/gradle-8.7"
GRADLE_BIN="$GRADLE_DIR/bin/gradle"
JVM_CACHE="${KIDS_JVM_CACHE:-${DSH_HOME:-$HOME}/.cache/kids-android-jvm}"
JDK_DIR="$JVM_CACHE/tools/jdk17"
JDK_ARCHIVE="$DOWNLOADS/temurin-jdk17.tar.gz"
CMDLINE_ARCHIVE="$DOWNLOADS/commandlinetools-linux.zip"
GRADLE_ARCHIVE="$DOWNLOADS/gradle-8.7-bin.zip"

# 变体相关配置
case "$VARIANT" in
    debug)
        GRADLE_TASK=":app:assembleDebug"
        APK_SRC="$APP_DIR/app/build/outputs/apk/debug/app-debug.apk"
        EXPECTED_PACKAGE="com.kidscloud.app.debug"
        DIST_APK="$APP_DIR/dist/app-debug.apk"
        EXPECT_DEBUGGABLE="true"
        MAPPING_FILE=""
        BUILD_LOG="$LOGS/assemble-debug.log"
        ;;
    staging)
        GRADLE_TASK=":app:assembleStaging"
        APK_SRC="$APP_DIR/app/build/outputs/apk/staging/app-staging.apk"
        EXPECTED_PACKAGE="com.kidscloud.app.staging"
        DIST_APK="$APP_DIR/dist/app-staging.apk"
        EXPECT_DEBUGGABLE="false"
        MAPPING_FILE="$APP_DIR/app/build/outputs/mapping/staging/mapping.txt"
        BUILD_LOG="$LOGS/assemble-staging.log"
        ;;
    demo)
        GRADLE_TASK=":app:assembleDemo"
        APK_SRC="$APP_DIR/app/build/outputs/apk/demo/app-demo.apk"
        EXPECTED_PACKAGE="com.kidscloud.app.demo"
        DIST_APK="$APP_DIR/dist/app-demo.apk"
        EXPECT_DEBUGGABLE="false"
        MAPPING_FILE=""
        BUILD_LOG="$LOGS/assemble-demo.log"
        ;;
    release)
        GRADLE_TASK=":app:assembleRelease"
        APK_SRC="$APP_DIR/app/build/outputs/apk/release/app-release.apk"
        EXPECTED_PACKAGE="com.kidscloud.app"
        DIST_APK="$APP_DIR/dist/app-release.apk"
        EXPECT_DEBUGGABLE="false"
        MAPPING_FILE="$APP_DIR/app/build/outputs/mapping/release/mapping.txt"
        BUILD_LOG="$LOGS/assemble-release.log"
        ;;
esac
APK_NAME=$(basename "$DIST_APK")

log "仓库：$REPO_ROOT"
log "变体：$VARIANT（任务 $GRADLE_TASK）"
log "缓存目录：$CACHE_DIR（KIDS_APK_CACHE 可覆盖；缓存不入库）"
if [ "$CACHE_DIR" = '/tmp/kids-android-build' ]; then
    log "缓存选择：/tmp（可用空间 >= 3000MB）"
else
    log "缓存选择：${CACHE_DIR}（/tmp 空间不足 3000MB，自动回退到可写缓存目录）"
fi
[ -f "$APP_DIR/app/build.gradle.kts" ] || fail_env "找不到 Android 工程：$APP_DIR"

for cmd in curl tar awk sha256sum; do
    command -v "$cmd" >/dev/null 2>&1 || fail_env "缺少依赖命令：$cmd"
done

mkdir -p "$DOWNLOADS" "$TOOLS" "$SDK" "$GRADLE_HOME" "$SDK_USER_HOME" "$SDK_AVD_HOME" "$FAKE_HOME" "$TMP_DIR" "$LOGS" \
    || fail_env "无法创建缓存目录：$CACHE_DIR"

download() { # url dest label
    local url="$1" dest="$2" label="$3"
    if [ -s "$dest" ]; then
        log "已缓存：$label（$(du -h "$dest" | cut -f1)）"
        return 0
    fi
    log "下载：$label"
    log "      $url"
    if ! curl -4 -fL --retry 5 --retry-delay 3 --connect-timeout 25 --max-time 1800 \
        -o "$dest.part" "$url"; then
        rm -f "$dest.part"
        log "下载失败：$label"
        return 1
    fi
    mv "$dest.part" "$dest"
    log "下载完成：$label（$(du -h "$dest" | cut -f1)）"
}

ensure_jdk() {
    if [ -x "$JDK_DIR/bin/java" ]; then
        log "JDK 已就绪：$("$JDK_DIR/bin/java" -version 2>&1 | head -n 1)（$JDK_DIR）"
        return 0
    fi
    log "未找到 run-jvm-tests 的 JDK 缓存（$JDK_DIR），改为下载 Adoptium JDK 17"
    download "$ADOPTIUM_JDK_URL" "$JDK_ARCHIVE" 'Temurin JDK 17（Adoptium API，tar.gz）' || return 1
    log "解压 JDK ..."
    tar -xzf "$JDK_ARCHIVE" -C "$TOOLS" || return 1
    local extracted
    extracted=$(find "$TOOLS" -maxdepth 1 -type d -name 'jdk-17*' | head -n 1)
    [ -n "$extracted" ] || return 1
    rm -rf "$JDK_DIR"
    mkdir -p "$(dirname "$JDK_DIR")"
    mv "$extracted" "$JDK_DIR"
    [ -x "$JDK_DIR/bin/java" ]
}

export_android_env() {
    export JAVA_HOME="$JDK_DIR"
    export PATH="$JDK_DIR/bin:$PATH"
    export ANDROID_HOME="$SDK"
    export ANDROID_SDK_ROOT="$SDK"
    export GRADLE_USER_HOME="$GRADLE_HOME"
    export ANDROID_USER_HOME="$SDK_USER_HOME"
    export ANDROID_AVD_HOME="$SDK_AVD_HOME"
    # user.home 指向可写目录：AGP 默认把 debug.keystore 写到 $HOME/.android（本机 passwd home 只读）
    export JAVA_OPTS="-Djava.io.tmpdir=$TMP_DIR -Dfile.encoding=UTF-8 -Duser.home=$FAKE_HOME"
    export GRADLE_OPTS="-Dorg.gradle.internal.http.connectionTimeout=60000 -Dorg.gradle.internal.http.socketTimeout=180000"
    # sdkmanager 默认写 $HOME/.android（本机 passwd home 不可写）→ 指到缓存目录
    export SDKMANAGER_OPTS="-Duser.home=$FAKE_HOME"
}

ensure_sdk_manager() {
    local sdkmanager="$SDK/cmdline-tools/latest/bin/sdkmanager"
    if [ -x "$sdkmanager" ]; then
        log "cmdline-tools 已就绪：$( (cd "$TMP_DIR" && "$sdkmanager" --version 2>/dev/null) | head -n 1)"
        return 0
    fi
    download "$CMDLINE_TOOLS_URL" "$CMDLINE_ARCHIVE" 'Android cmdline-tools（dl.google.com，zip）' || return 1
    log "解压 cmdline-tools ..."
    rm -rf "$TMP_DIR/cmdline-unpack"
    mkdir -p "$TMP_DIR/cmdline-unpack"
    (cd "$TMP_DIR/cmdline-unpack" && "$JDK_DIR/bin/jar" xf "$CMDLINE_ARCHIVE") || return 1
    rm -rf "$SDK/cmdline-tools"
    mkdir -p "$SDK/cmdline-tools"
    mv "$TMP_DIR/cmdline-unpack/cmdline-tools" "$SDK/cmdline-tools/latest"
    rm -rf "$TMP_DIR/cmdline-unpack"
    chmod +x "$SDK/cmdline-tools/latest/bin/"* 2>/dev/null || true
    [ -x "$sdkmanager" ]
}

sdk_packages_ready() {
    [ -f "$SDK/platforms/android-34/android.jar" ] \
        && [ -x "$SDK/build-tools/34.0.0/aapt2" ]
}

ensure_sdk_packages() {
    if sdk_packages_ready; then
        log "Android SDK 包已就绪：platforms;android-34 / build-tools;34.0.0 / platform-tools"
        return 0
    fi
    local sdkmanager="$SDK/cmdline-tools/latest/bin/sdkmanager"
    local licenses_log="$LOGS/sdk-licenses.log"
    local install_log="$LOGS/sdk-install.log"

    log "接受 Android SDK licenses ..."
    # yes 在 sdkmanager 退出时会收到 SIGPIPE（141），有 pipefail 时不能用于判断结果，故临时关闭。
    set +o pipefail
    ( cd "$TMP_DIR" && yes | "$sdkmanager" --sdk_root="$SDK" --licenses ) >"$licenses_log" 2>&1 || true
    set -o pipefail

    log "安装 platforms;android-34 / build-tools;34.0.0 / platform-tools（首次约 300MB）..."
    local attempt
    for attempt in 1 2 3; do
        if ( cd "$TMP_DIR" && "$sdkmanager" --sdk_root="$SDK" \
            "platforms;android-34" "build-tools;34.0.0" "platform-tools" ) >"$install_log" 2>&1; then
            break
        fi
        log "安装失败（attempt $attempt），重试中 ..."
        tail -n 5 "$install_log" || true
        [ "$attempt" = 3 ] && return 1
        sleep 5
    done
    sdk_packages_ready || return 1
    log "Android SDK 包安装完成（$(du -sh "$SDK" | cut -f1)）"
}

ensure_gradle() {
    if [ -x "$GRADLE_BIN" ]; then
        # cwd 必须是 ASCII 目录：Gradle 8.7 launcher 在含中文的当前目录下会 NoClassDefFoundError(slf4j)（实测）
        log "Gradle 已就绪：$( (cd "$TMP_DIR" && "$GRADLE_BIN" --version 2>/dev/null) | grep -m1 '^Gradle ' || echo Gradle )"
        return 0
    fi
    download "$GRADLE_URL" "$GRADLE_ARCHIVE" 'Gradle 8.7（services.gradle.org，zip）' || return 1
    log "解压 Gradle 8.7 ..."
    rm -rf "$TOOLS/gradle-extract"
    mkdir -p "$TOOLS/gradle-extract"
    (cd "$TOOLS/gradle-extract" && "$JDK_DIR/bin/jar" xf "$GRADLE_ARCHIVE") || return 1
    rm -rf "$GRADLE_DIR"
    mv "$TOOLS/gradle-extract/gradle-8.7" "$GRADLE_DIR"
    rm -rf "$TOOLS/gradle-extract"
    chmod +x "$GRADLE_DIR/bin/"* 2>/dev/null || true
    [ -x "$GRADLE_BIN" ]
}

ensure_release_keystore() {
    [ "$VARIANT" = "release" ] || return 0
    local keystore="$APP_DIR/.signing/test-release.keystore"
    if [ -f "$keystore" ]; then
        log "release 测试 keystore 已存在：$keystore（仅本地内测签名，正式发布必须替换）"
        return 0
    fi
    mkdir -p "$(dirname "$keystore")" || fail_env "无法创建 .signing 目录"
    log "生成 release 测试 keystore（仅本地内测；密码 android，不入库）..."
    "$JDK_DIR/bin/keytool" -genkeypair -keystore "$keystore" -storetype PKCS12 \
        -storepass android -keypass android -alias test-release \
        -keyalg RSA -keysize 2048 -validity 10000 \
        -dname "CN=KidsCloud Test Release,O=KidsCloud,C=CN" >"$LOGS/keytool.log" 2>&1 \
        || fail_env "生成 release 测试 keystore 失败（$LOGS/keytool.log）"
    log "release 测试 keystore 已生成：$keystore"
}

ensure_jdk || fail_env "JDK 下载/解压失败（检查网络、磁盘或 KIDS_JVM_CACHE / KIDS_APK_CACHE）"
export_android_env
ensure_gradle || fail_env "Gradle 下载/解压失败（检查 services.gradle.org 可达性/磁盘）"
ensure_sdk_manager || fail_env "cmdline-tools 下载/解压失败（检查 dl.google.com 可达性/磁盘）"
ensure_sdk_packages || fail_env "Android SDK 平台/构建工具安装失败（网络或磁盘受限）"
ensure_release_keystore

# ---------------------------------------------------------------------------
# 构建（cwd 必须在 ASCII 目录：Gradle launcher 在中文当前目录有已知类加载问题）
# ---------------------------------------------------------------------------
rm -f "$APK_SRC"
GRADLE_ARGS=(--no-daemon --console=plain --stacktrace)
if [ "$VARIANT" = "staging" ] || [ "$VARIANT" = "demo" ]; then
    # 内存/CPU 受限机器上串行执行，避免并行任务换页假死（实测 1.7GB 共享内存会卡住）
    GRADLE_ARGS+=(--max-workers=1)
    GRADLE_ARGS+=("-Dorg.gradle.jvmargs=${KIDS_APK_JVMARGS:--Xmx1024m -XX:MaxMetaspaceSize=384m}")
fi
if [ "$VARIANT" = "release" ]; then
    # release：Gradle 内存受限机器串行执行；lintVital 不在本地验收范围（正式 CI 跑全量）
    GRADLE_ARGS+=(--max-workers=1)
    GRADLE_ARGS+=("-Dorg.gradle.jvmargs=${KIDS_APK_JVMARGS:--Xmx1024m -XX:MaxMetaspaceSize=384m}")
    GRADLE_ARGS+=(-x lintVitalRelease -x lintVitalAnalyzeRelease -x lintVitalReportRelease -x generateReleaseLintVitalReportModel)
    # 保持 release 占位域名保护开启：传入非 example.com 的测试域名（正式发布用真实域名构建）
    GRADLE_ARGS+=("-PAPI_HOST=${KIDS_RELEASE_API_HOST:-api.release-test.invalid}")
    GRADLE_ARGS+=("-PMQTT_HOST=${KIDS_RELEASE_MQTT_HOST:-mqtt.release-test.invalid}")
fi
if [ "$VARIANT" = "demo" ]; then
    # demo 变体默认跳过 AGP lintVital：本机共享内存仅 1.7GB，lintVital 会换页假死（实测）；
    # lintVital 不属于新 UI 演示版验收项（正式发布 CI 用 assembleRelease 全量跑 lint）。
    GRADLE_ARGS+=(-x lintVitalDemo -x lintVitalAnalyzeDemo -x lintVitalReportDemo -x generateDemoLintVitalReportModel)
fi
if [ "$VARIANT" = "staging" ]; then
    if [ "${KIDS_STAGING_LINT_VITAL:-0}" = "1" ]; then
        log "staging 构建包含 lintVital（KIDS_STAGING_LINT_VITAL=1；需要 >=2GB 空闲内存）"
    else
        log "staging 构建跳过 lintVital（-x lintVitalStaging；本机内存受限，lintVital 由正式发布 CI 的 assembleRelease 覆盖）"
        GRADLE_ARGS+=(-x lintVitalStaging)
    fi
fi
GRADLE_ARGS+=("$GRADLE_TASK")
log "构建 $VARIANT：gradle -p android-app ${GRADLE_ARGS[*]}"
set +e
(cd "$TMP_DIR" && "$GRADLE_BIN" -p "$APP_DIR" "${GRADLE_ARGS[@]}") >"$BUILD_LOG" 2>&1
BUILD_RC=$?
set -e
if [ "$BUILD_RC" -ne 0 ]; then
    tail -n 60 "$BUILD_LOG" >&2 || true
    fail_build "Gradle $GRADLE_TASK 失败（exit $BUILD_RC，完整日志：$BUILD_LOG）"
fi
[ -f "$APK_SRC" ] || fail_build "构建结束但未找到 APK：$APK_SRC"
log "构建成功：$APK_SRC"

# ---------------------------------------------------------------------------
# aapt2 dump badging 校验（package/minSdk/targetSdk/权限最小集/debuggable）
# ---------------------------------------------------------------------------
AAPT2="$SDK/build-tools/34.0.0/aapt2"
BADGING_FILE="$LOGS/badging-$VARIANT.txt"
"$AAPT2" dump badging "$APK_SRC" >"$BADGING_FILE" 2>&1 || fail_build "aapt2 dump badging 失败（$BADGING_FILE）"

ACTUAL_PACKAGE=$(grep -m1 -o "package: name='[^']*'" "$BADGING_FILE" | sed "s/package: name='//;s/'//" || true)
ACTUAL_MIN_SDK=$(grep -m1 -o "sdkVersion:'[0-9]*'" "$BADGING_FILE" | sed "s/sdkVersion:'//;s/'//" || true)
ACTUAL_TARGET_SDK=$(grep -m1 -o "targetSdkVersion:'[0-9]*'" "$BADGING_FILE" | sed "s/targetSdkVersion:'//;s/'//" || true)
mapfile -t ACTUAL_PERMISSIONS < <(grep -o "uses-permission: name='[^']*'" "$BADGING_FILE" | sed "s/uses-permission: name='//;s/'//" | sort -u)

log "badging：package=${ACTUAL_PACKAGE:-?} minSdk=${ACTUAL_MIN_SDK:-?} targetSdk=${ACTUAL_TARGET_SDK:-?} permissions=${#ACTUAL_PERMISSIONS[@]}"
[ "$ACTUAL_PACKAGE" = "$EXPECTED_PACKAGE" ] || fail_build "packageName 不符：期望 $EXPECTED_PACKAGE，实际 ${ACTUAL_PACKAGE:-空}"
[ "$ACTUAL_MIN_SDK" = "$EXPECTED_MIN_SDK" ] || fail_build "minSdk 不符：期望 $EXPECTED_MIN_SDK，实际 ${ACTUAL_MIN_SDK:-空}"
[ "$ACTUAL_TARGET_SDK" = "$EXPECTED_TARGET_SDK" ] || fail_build "targetSdk 不符：期望 $EXPECTED_TARGET_SDK，实际 ${ACTUAL_TARGET_SDK:-空}"

# application-debuggable：debug 必须有；staging（release/R8 链路验证）必须没有
if grep -q '^application-debuggable' "$BADGING_FILE"; then
    ACTUAL_DEBUGGABLE="true"
else
    ACTUAL_DEBUGGABLE="false"
fi
[ "$ACTUAL_DEBUGGABLE" = "$EXPECT_DEBUGGABLE" ] \
    || fail_build "application-debuggable 不符：期望 $EXPECT_DEBUGGABLE，实际 $ACTUAL_DEBUGGABLE"

# 只比较 android.permission.* 最小集；AndroidX 会通过 manifest 合并自动追加
# <applicationId>.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION（signature 级，用于 registerReceiver 安全参数），
# 该权限不是额外业务权限，允许存在并单独列明。
ACTUAL_ANDROID_PERMISSIONS=()
EXTRA_PERMISSIONS=()
for perm in "${ACTUAL_PERMISSIONS[@]}"; do
    case "$perm" in
        android.permission.*) ACTUAL_ANDROID_PERMISSIONS+=("$perm") ;;
        *) EXTRA_PERMISSIONS+=("$perm") ;;
    esac
done
EXPECTED_SORTED=$(printf '%s\n' "${EXPECTED_PERMISSIONS[@]}" | sort -u)
ACTUAL_ANDROID_SORTED=$(printf '%s\n' "${ACTUAL_ANDROID_PERMISSIONS[@]}" | sort -u)
if [ "$EXPECTED_SORTED" != "$ACTUAL_ANDROID_SORTED" ]; then
    printf '[build-apk] 期望 android 权限：\n%s\n[build-apk] 实际 android 权限：\n%s\n' "$EXPECTED_SORTED" "$ACTUAL_ANDROID_SORTED" >&2
    fail_build "APK android.permission.* 不是最小集（见上）"
fi
for perm in "${EXTRA_PERMISSIONS[@]}"; do
    if [ "$perm" != "$EXPECTED_PACKAGE.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION" ]; then
        fail_build "APK 出现未预期的非 android.permission 权限：$perm"
    fi
done
log "minSdk/targetSdk/权限最小集校验通过（android.permission.*=${#ACTUAL_ANDROID_PERMISSIONS[@]} 个；额外 signature 权限=${#EXTRA_PERMISSIONS[@]} 个 Auto 生成）"

# ---------------------------------------------------------------------------
# staging：R8 冒烟（mapping 文件 + 关键类未被误删）
# ---------------------------------------------------------------------------
verify_r8() {
    [ -n "$MAPPING_FILE" ] || return 0
    [ -s "$MAPPING_FILE" ] || fail_build "R8 mapping 文件缺失/为空：$MAPPING_FILE（minifyEnabled 是否生效？）"
    local mapping_lines mapping_size mapping_dir
    mapping_dir=$(dirname "$MAPPING_FILE")
    mapping_lines=$(wc -l < "$MAPPING_FILE")
    mapping_size=$(du -h "$MAPPING_FILE" | cut -f1)
    log "R8 mapping：$MAPPING_FILE（${mapping_size}，${mapping_lines} 行）"
    log "R8 产物目录：$mapping_dir（mapping/seeds/usage/configuration/resources）"

    local dexdump="$SDK/build-tools/34.0.0/dexdump"
    [ -x "$dexdump" ] || fail_build "缺少 build-tools dexdump：$dexdump"

    local dex_dir="$TMP_DIR/dexcheck-$VARIANT"
    rm -rf "$dex_dir"
    mkdir -p "$dex_dir"
    local dex_entries
    dex_entries=$("$JDK_DIR/bin/jar" tf "$APK_SRC" | grep -E '^classes[0-9]*\.dex$' || true)
    [ -n "$dex_entries" ] || fail_build "APK 内未找到 classes*.dex"
    local dex
    while IFS= read -r dex; do
        (cd "$dex_dir" && "$JDK_DIR/bin/jar" xf "$APK_SRC" "$dex") || fail_build "解包 dex 失败：$dex"
    done <<< "$dex_entries"

    local dump="$dex_dir/dexdump.txt"
    : > "$dump"
    for dex in "$dex_dir"/*.dex; do
        "$dexdump" "$dex" >>"$dump" 2>/dev/null || fail_build "dexdump 失败：$dex"
    done

    # 1) dex 中按原名保留的类：Paho（proguard keep-all 保留类名）；Tink（security-crypto 底层，JNI/反射敏感）
    local required_dex=(
        "Lorg/eclipse/paho/client/mqttv3/MqttAsyncClient;"
        "Lorg/eclipse/paho/client/mqttv3/MqttConnectOptions;"
        "Lorg/eclipse/paho/client/mqttv3/MqttCallbackExtended;"
        "Lcom/google/crypto/tink/"
    )
    local pattern
    for pattern in "${required_dex[@]}"; do
        if ! grep -qF "$pattern" "$dump"; then
            fail_build "R8 后 dex 中缺少 $pattern（keep/consumer 规则不足，可能运行时崩溃）"
        fi
        log "R8 dex 保留 OK：$pattern"
    done

    # 2) mapping 中仍存在的关键类：R8 可把库类改成短名，因此不能只查 dex 原名；
    #    能出现在 mapping 即表示类没有被删除/内联（凭据存储/网络/协程/APP 核心入口）。
    local required_mapped=(
        "androidx.security.crypto.EncryptedSharedPreferences ->"
        "okhttp3.OkHttpClient ->"
        "kotlinx.coroutines.CompletableDeferred ->"
        "com.kidscloud.app.mqtt.MqttManager ->"
        "com.kidscloud.app.net.ApiClient ->"
        "com.kidscloud.app.auth.TokenStore ->"
    )
    local cls
    for cls in "${required_mapped[@]}"; do
        if ! grep -qF "$cls" "$MAPPING_FILE"; then
            fail_build "R8 mapping 中缺少 $cls（类被删除/内联，可能运行时崩溃）"
        fi
        log "R8 mapping 保留 OK：$cls"
    done

    # 3) shrinkResources 不能裁掉 network_security_config 引用的占位 CA
    #    先落盘再 grep：pipefail 下 grep -q 提前退出会让 aapt2 收到 SIGPIPE，导致误报失败（实测）
    local res_dump="$dex_dir/resources.txt"
    "$AAPT2" dump resources "$APK_SRC" >"$res_dump" 2>/dev/null || fail_build "aapt2 dump resources 失败"
    if ! grep -q 'raw/kids_ca' "$res_dump"; then
        fail_build "shrinkResources 后 res/raw/kids_ca 缺失（network_security_config 的 trust-anchors 引用被破坏）"
    fi
    if ! grep -q 'xml/network_security_config' "$res_dump"; then
        fail_build "shrinkResources 后 xml/network_security_config 缺失"
    fi
    log "shrinkResources 保留 OK：raw/kids_ca + xml/network_security_config（network_security_config 引用）"
}
verify_r8

# ---------------------------------------------------------------------------
# 输出：复制到 android-app/dist/（gitignore，不入库），打印大小/SHA256
# ---------------------------------------------------------------------------
DIST_DIR="$APP_DIR/dist"
mkdir -p "$DIST_DIR" || fail_build "无法创建 dist 目录：$DIST_DIR"
cp -f "$APK_SRC" "$DIST_APK" || fail_build "复制 APK 到 dist 失败"
APK_SIZE=$(stat -c '%s' "$DIST_APK" 2>/dev/null || stat -f '%z' "$DIST_APK")
APK_SHA256=$(sha256sum "$DIST_APK" | awk '{print $1}')

# demo/release 额外复制到仓库外可交付路径（deliverables/ 已 gitignore，不入库）
DELIVERABLE_PATH=""
if [ "$VARIANT" = "demo" ] || [ "$VARIANT" = "release" ]; then
    DELIVERABLES_DIR="$REPO_ROOT/deliverables"
    mkdir -p "$DELIVERABLES_DIR" || fail_build "无法创建 deliverables 目录：$DELIVERABLES_DIR"
    if [ "$VARIANT" = "demo" ]; then
        DELIVERABLE_PATH="$DELIVERABLES_DIR/kidscloud-app-demo.apk"
    else
        DELIVERABLE_PATH="$DELIVERABLES_DIR/kidscloud-app-release.apk"
    fi
    cp -f "$DIST_APK" "$DELIVERABLE_PATH" || fail_build "复制 APK 到 deliverables 失败"
fi

# staging 时打印 debug 产物对比（若本地已有；不重新构建 debug）
DEBUG_COMPARE=""
if [ "$VARIANT" = "staging" ]; then
    for candidate in "$APP_DIR/dist/app-debug.apk" "$APP_DIR/app/build/outputs/apk/debug/app-debug.apk"; do
        if [ -s "$candidate" ]; then
            DEBUG_SIZE=$(stat -c '%s' "$candidate" 2>/dev/null || stat -f '%z' "$candidate")
            DEBUG_SHA=$(sha256sum "$candidate" | awk '{print $1}')
            DEBUG_COMPARE="debug_apk=$candidate debug_size_bytes=$DEBUG_SIZE debug_sha256=$DEBUG_SHA"
            log "对比 debug：$DEBUG_COMPARE"
            break
        fi
    done
    if [ -z "$DEBUG_COMPARE" ]; then
        log "对比 debug：本地尚无 debug APK（可先 bash tests/android/build-apk.sh）"
    fi
fi

echo '----------------------------------------'
log "APK: $DIST_APK"
log "APK_NAME: $APK_NAME"
log "APK_VARIANT: $VARIANT"
log "APK_SIZE_BYTES: $APK_SIZE"
log "APK_SHA256: $APK_SHA256"
log "BADGING: package=$ACTUAL_PACKAGE minSdk=$ACTUAL_MIN_SDK targetSdk=$ACTUAL_TARGET_SDK permissions=${#ACTUAL_PERMISSIONS[@]} debuggable=$ACTUAL_DEBUGGABLE"
if [ -n "$MAPPING_FILE" ]; then
    log "MAPPING: $MAPPING_FILE"
fi
if [ "$VARIANT" = "release" ]; then
    log "DELIVERABLE: $DELIVERABLE_PATH"
    log "注意：release 为本地测试签名（.signing/test-release.keystore）+ 测试域名（api/mqtt.release-test.invalid）；"
    log "      正式发布必须替换真实域名/CA + 自己的 release keystore，并跑完整 lintVital（README §15）。"
elif [ "$VARIANT" = "demo" ]; then
    log "DELIVERABLE: $DELIVERABLE_PATH"
    log "注意：demo 包仅用于演示（跳过登录/内置演示数据/不联网），"
    log "      占位域名/占位 CA + debug keystore 签名，不可对外分发、不可正式使用。"
elif [ "$VARIANT" = "staging" ]; then
    log "注意：staging 包不可对外分发（占位域名/占位 CA + debug keystore 签名）；"
    log "      release 正式发布仍需真实域名/CA + release keystore，并关闭/改由 CI 注入占位域名保护。"
else
    log "注意：debug 包使用 gradle.properties 的 example.com 占位域名与 res/raw/kids_ca.pem 占位 CA；"
    log "      真机联调前必须替换 CA/域名（README §5/§8），release 构建仍需正式签名。"
fi
log "APK BUILD: PASS（$VARIANT）"
