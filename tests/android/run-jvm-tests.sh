#!/usr/bin/env bash
# =============================================================================
# kids-cloud · Android 纯逻辑 JVM 单测（不依赖 Android Studio / Android SDK）
#
# 做什么（可重复执行，失败绝不伪造 PASS）：
#   1) 检测/下载便携工具到缓存目录（不入 git、不进 APK、不改 Gradle 依赖）：
#        - Temurin JDK 17（Adoptium API，tar.gz）
#        - Kotlin compiler 2.0.21（GitHub release，zip；用 JDK 自带 jar 解压，无需 unzip）
#        - JUnit 4.13.2 + hamcrest-core 1.3（Maven Central）
#        - kotlinx-coroutines-core-jvm 1.8.1（Maven Central，ResultMatcher 单测用）
#   2) 只编译/运行「不依赖 Android SDK」的纯逻辑及其单测：
#        app/src/main: Validators / TopicBuilder / ResultMatcher / CommandBuilder /
#                      CommandResult / CommandCatalog
#        app/src/test: ValidatorsTest / TopicBuilderTest / ResultMatcherTest /
#                      CommandCatalogTest / CommandBuilderTest
#        tests/android/jvm-stubs/org/json/JSONObject.kt  = 最小 org.json 桩（仅测试编译/运行，
#                                                        不解析 JSON；仅供 CommandBuilder/CommandCatalog 纯逻辑）
#        tests/android/jvm-runner/JvmTestRunner.kt       = JUnit4 运行器（输出测试数/失败数）
#      明确排除：MqttManager/MqttForegroundService/ApiClient/TokenStore/Activity/ViewModel
#                （依赖 Android framework，需 Android Studio/真机）。
#   3) 输出每个测试类 PASS/FAIL + `Tests run: N, Failures: F` + `JVM TESTS: PASS/FAIL`。
#      退出码：0=全通过；1=编译或测试失败；2=环境受限于下载/解压（明确输出 UNVERIFIED）。
#
# 依赖：bash、curl、tar、awk、网络（仅缓存缺失时）；Linux x64。
#
# 缓存路径（**不入库**，可重复使用；下载失败即 exit 2 并提示，不伪造通过）：
#   - 默认：/tmp/kids-android-jvm-cache（若 /tmp 可用空间 >= 1200MB）
#   - 回退：${DSH_HOME:-$HOME}/.cache/kids-android-jvm
#     （本机 /tmp 是 256MB tmpfs，放不下 JDK+Kotlin，故自动回退；不写仓库内、不进 git）
#   - 覆盖：KIDS_JVM_CACHE=/path/to/cache bash tests/android/run-jvm-tests.sh
#   - 目录结构：downloads/（tar.gz/zip/jar 归档）、tools/（jdk17、kotlin 解压）、
#               lib/（junit/hamcrest/coroutines jar）、build/（每次重建的 classes）
#
# 用法：
#   bash tests/android/run-jvm-tests.sh
#   KIDS_JVM_CACHE=/data/some/space bash tests/android/run-jvm-tests.sh
# =============================================================================
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
APP_DIR="$REPO_ROOT/android-app"

ADOPTIUM_JDK_URL='https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse?project=jdk'
KOTLIN_COMPILER_URL='https://github.com/JetBrains/kotlin/releases/download/v2.0.21/kotlin-compiler-2.0.21.zip'
MAVEN_CENTRAL='https://repo1.maven.org/maven2'
JUNIT_URL="$MAVEN_CENTRAL/junit/junit/4.13.2/junit-4.13.2.jar"
HAMCREST_URL="$MAVEN_CENTRAL/org/hamcrest/hamcrest-core/1.3/hamcrest-core-1.3.jar"
COROUTINES_URL="$MAVEN_CENTRAL/org/jetbrains/kotlinx/kotlinx-coroutines-core-jvm/1.8.1/kotlinx-coroutines-core-jvm-1.8.1.jar"

log() { printf '[jvm-tests] %s\n' "$*"; }
fail_env() {
    printf '[jvm-tests] ERROR: %s\n' "$*" >&2
    printf '[jvm-tests] JVM TESTS: UNVERIFIED（环境受限：下载/解压/磁盘不可用；未伪造 PASS）\n' >&2
    exit 2
}

# ---------------------------------------------------------------------------
# 缓存目录：优先 /tmp（空间足够时），否则回退到 DSH_HOME/.cache（本机 /tmp 仅 256MB）
# ---------------------------------------------------------------------------
pick_cache_dir() {
    if [ -n "${KIDS_JVM_CACHE:-}" ]; then
        printf '%s' "$KIDS_JVM_CACHE"
        return 0
    fi
    local free_mb=''
    if [ -d /tmp ]; then
        free_mb=$(df -Pm /tmp 2>/dev/null | awk 'NR==2 {print $4}' || true)
    fi
    if [ -n "$free_mb" ] && [ "$free_mb" -ge 1200 ] 2>/dev/null; then
        printf '/tmp/kids-android-jvm-cache'
        return 0
    fi
    local base="${DSH_HOME:-$HOME}"
    printf '%s/.cache/kids-android-jvm' "$base"
}

# JDK 17 的 sun.jnu.encoding 跟随 locale；本仓库路径含中文，必须 UTF-8，否则
# java.nio.file.InvalidPathException: Malformed input（FilePermission 初始化失败）。
# 本机可用 locale 为 C.utf8；显式固定，保证可重复执行。
export LANG="${LANG_OVERRIDE:-C.utf8}"
export LC_ALL="${LC_ALL_OVERRIDE:-C.utf8}"

CACHE_DIR=$(pick_cache_dir)
DOWNLOADS="$CACHE_DIR/downloads"
TOOLS="$CACHE_DIR/tools"
LIB="$CACHE_DIR/lib"
BUILD_ROOT="$CACHE_DIR/build"
JDK_DIR="$TOOLS/jdk17"
KOTLIN_HOME="$TOOLS/kotlin"
JDK_ARCHIVE="$DOWNLOADS/temurin-jdk17.tar.gz"
KOTLIN_ARCHIVE="$DOWNLOADS/kotlin-compiler-2.0.21.zip"
JUNIT_JAR="$LIB/junit-4.13.2.jar"
HAMCREST_JAR="$LIB/hamcrest-core-1.3.jar"
COROUTINES_JAR="$LIB/kotlinx-coroutines-core-jvm-1.8.1.jar"

log "仓库：$REPO_ROOT"
log "缓存目录：$CACHE_DIR（可用 KIDS_JVM_CACHE 覆盖；缓存不入库）"
if [ "$CACHE_DIR" = '/tmp/kids-android-jvm-cache' ]; then
    log "缓存选择：/tmp（可用空间 >= 1200MB）"
else
    log "缓存选择：${CACHE_DIR}（/tmp 空间不足 1200MB，自动回退到可写缓存目录）"
fi

for cmd in curl tar awk; do
    command -v "$cmd" >/dev/null 2>&1 || fail_env "缺少依赖命令：$cmd"
done

mkdir -p "$DOWNLOADS" "$TOOLS" "$LIB" "$CACHE_DIR/tmp" || fail_env "无法创建缓存目录：$CACHE_DIR"

download() { # url dest label
    local url="$1" dest="$2" label="$3"
    if [ -s "$dest" ]; then
        log "已缓存：$label（$(du -h "$dest" | cut -f1)）"
        return 0
    fi
    log "下载：$label"
    log "      $url"
    if ! curl -fL --retry 3 --retry-delay 3 --connect-timeout 20 --max-time 900 \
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
        log "JDK 已就绪：$("$JDK_DIR/bin/java" -version 2>&1 | head -n 1)"
        return 0
    fi
    download "$ADOPTIUM_JDK_URL" "$JDK_ARCHIVE" 'Temurin JDK 17（Adoptium API，tar.gz）' || return 1
    log "解压 JDK ..."
    tar -xzf "$JDK_ARCHIVE" -C "$TOOLS" || return 1
    local extracted
    extracted=$(find "$TOOLS" -maxdepth 1 -type d -name 'jdk-17*' | head -n 1)
    [ -n "$extracted" ] || return 1
    rm -rf "$JDK_DIR"
    mv "$extracted" "$JDK_DIR"
    [ -x "$JDK_DIR/bin/java" ]
}

ensure_kotlin() {
    if [ -x "$KOTLIN_HOME/bin/kotlinc" ]; then
        chmod +x "$KOTLIN_HOME/bin/"* 2>/dev/null || true
        log "Kotlin compiler 已就绪：$("$KOTLIN_HOME/bin/kotlinc" -version 2>&1 | tail -n 1)"
        return 0
    fi
    download "$KOTLIN_COMPILER_URL" "$KOTLIN_ARCHIVE" 'Kotlin compiler 2.0.21（GitHub release，zip）' || return 1
    log "解压 Kotlin compiler ..."
    rm -rf "$TOOLS/kotlin-unpack"
    mkdir -p "$TOOLS/kotlin-unpack"
    (cd "$TOOLS/kotlin-unpack" && "$JDK_DIR/bin/jar" xf "$KOTLIN_ARCHIVE") || return 1
    rm -rf "$KOTLIN_HOME"
    mv "$TOOLS/kotlin-unpack/kotlinc" "$KOTLIN_HOME"
    rm -rf "$TOOLS/kotlin-unpack"
    chmod +x "$KOTLIN_HOME/bin/"* 2>/dev/null || true
    [ -x "$KOTLIN_HOME/bin/kotlinc" ]
}

ensure_jars() {
    download "$JUNIT_URL" "$JUNIT_JAR" 'JUnit 4.13.2' || return 1
    download "$HAMCREST_URL" "$HAMCREST_JAR" 'hamcrest-core 1.3' || return 1
    download "$COROUTINES_URL" "$COROUTINES_JAR" 'kotlinx-coroutines-core-jvm 1.8.1' || return 1
    [ -s "$JUNIT_JAR" ] && [ -s "$HAMCREST_JAR" ] && [ -s "$COROUTINES_JAR" ]
}

ensure_jdk || fail_env "JDK 下载/解压失败（检查网络、磁盘空间或 KIDS_JVM_CACHE 指向可写目录）"
# kotlinc 启动脚本依赖 JAVA_HOME/PATH；必须在 ensure_kotlin（会调用 kotlinc -version）之前导出。
export JAVA_HOME="$JDK_DIR"
export PATH="$JDK_DIR/bin:$PATH"
export JAVA_OPTS="-Xmx1024M -Djava.io.tmpdir=$CACHE_DIR/tmp"
ensure_kotlin || fail_env "Kotlin compiler 下载/解压失败（检查网络、磁盘空间）"
ensure_jars || fail_env "JUnit/hamcrest/coroutines jar 下载失败（检查 Maven Central 可达性）"

# ---------------------------------------------------------------------------
# 只编译「不依赖 Android SDK」的纯逻辑 + 对应单测 + org.json 桩 + JUnit 运行器
# ---------------------------------------------------------------------------
MAIN_SOURCES=(
    "$APP_DIR/app/src/main/java/com/kidscloud/app/util/Validators.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/mqtt/TopicBuilder.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/mqtt/ResultMatcher.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/command/CommandBuilder.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/command/CommandResult.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/command/CommandCatalog.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/AppVersionInfo.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/AlertEvent.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/TelemetryModels.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/CloudActionCatalog.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/PasswordChangeRules.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/ReleaseRules.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/AuthRules.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/CloudApiModels.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/v2/EventSyncRules.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/lan/LanModels.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/lan/RawLanHttpTransport.kt"
    "$APP_DIR/app/src/main/java/com/kidscloud/app/net/Iso8601.kt"
)
TEST_SOURCES=(
    "$APP_DIR/app/src/test/java/com/kidscloud/app/util/ValidatorsTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/mqtt/TopicBuilderTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/mqtt/ResultMatcherTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/command/CommandCatalogTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/command/CommandBuilderTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/v2/UpgradePolicyTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/v2/AlertRulesTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/v2/TelemetryModelsTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/v2/CloudActionCatalogTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/v2/PasswordChangeRulesTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/v2/ReleaseRulesTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/v2/AuthRulesTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/v2/EventSyncRulesTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/lan/LanModelsTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/lan/RawLanTransportTest.kt"
    "$APP_DIR/app/src/test/java/com/kidscloud/app/net/Iso8601Test.kt"
)
STUB_SOURCE="$SCRIPT_DIR/jvm-stubs/org/json/JSONObject.kt"
RUNNER_SOURCE="$SCRIPT_DIR/jvm-runner/JvmTestRunner.kt"

for src in "${MAIN_SOURCES[@]}" "${TEST_SOURCES[@]}" "$STUB_SOURCE" "$RUNNER_SOURCE"; do
    [ -f "$src" ] || fail_env "缺少源文件：$src"
done

rm -rf "$BUILD_ROOT"
mkdir -p "$BUILD_ROOT/classes"
CLASSPATH_COMPILE="$JUNIT_JAR:$HAMCREST_JAR:$COROUTINES_JAR"

log "编译（kotlinc 2.0.21，-jvm-target 17）：纯逻辑 ${#MAIN_SOURCES[@]} 个 + 单测 ${#TEST_SOURCES[@]} 个 + org.json stub + runner"
set +e
"$KOTLIN_HOME/bin/kotlinc" -jvm-target 17 -nowarn \
    -cp "$CLASSPATH_COMPILE" \
    -d "$BUILD_ROOT/classes" \
    "$STUB_SOURCE" "${MAIN_SOURCES[@]}" "${TEST_SOURCES[@]}" "$RUNNER_SOURCE"
COMPILE_RC=$?
set -e
if [ "$COMPILE_RC" -ne 0 ]; then
    printf '[jvm-tests] JVM TESTS: FAIL（编译失败，exit %s；不是测试通过）\n' "$COMPILE_RC" >&2
    exit 1
fi
log "编译完成：$BUILD_ROOT/classes"

log "运行 JUnit4（纯逻辑单测；排除 Android 依赖类 MqttManager/ApiClient/TokenStore/Activity/ViewModel）"
log "org.json：使用 tests/android/jvm-stubs 最小桩（仅测试；不解析真实 JSON）"
RUN_CLASSPATH="$BUILD_ROOT/classes:$JUNIT_JAR:$HAMCREST_JAR:$COROUTINES_JAR:$KOTLIN_HOME/lib/kotlin-stdlib.jar"
set +e
"$JDK_DIR/bin/java" -cp "$RUN_CLASSPATH" jvmtest.JvmTestRunner \
    com.kidscloud.app.util.ValidatorsTest \
    com.kidscloud.app.mqtt.TopicBuilderTest \
    com.kidscloud.app.mqtt.ResultMatcherTest \
    com.kidscloud.app.command.CommandCatalogTest \
    com.kidscloud.app.command.CommandBuilderTest \
    com.kidscloud.app.v2.UpgradePolicyTest \
    com.kidscloud.app.v2.AlertRulesTest \
    com.kidscloud.app.v2.TelemetryModelsTest \
    com.kidscloud.app.v2.CloudActionCatalogTest \
    com.kidscloud.app.v2.PasswordChangeRulesTest \
    com.kidscloud.app.v2.ReleaseRulesTest \
    com.kidscloud.app.v2.AuthRulesTest \
    com.kidscloud.app.v2.EventSyncRulesTest \
    com.kidscloud.app.lan.LanModelsTest \
    com.kidscloud.app.lan.RawLanTransportTest \
    com.kidscloud.app.net.Iso8601Test
TEST_RC=$?
set -e
if [ "$TEST_RC" -ne 0 ]; then
    printf '[jvm-tests] JVM TESTS: FAIL（测试失败/运行器异常，exit %s）\n' "$TEST_RC" >&2
    exit 1
fi
log "全部通过（exit 0）：纯逻辑 JVM 单测"
