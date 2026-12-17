// Kids Cloud 家长端 app 模块。
// 契约依据：docs/02-contracts.md §2.1（username/clientid/keepalive/clean_session）、§3（主题/payload）、
//           §6（HTTP API）、§9（端侧参数）、§10 A20（验收）。
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// ---------------------------------------------------------------------------
// 端侧主机名：只从 gradle.properties / -P 读取，源码与 Manifest 中不得硬编码域名。
// 默认值必须是 example.com 占位（fail-closed，见下方 release 校验）。
// ---------------------------------------------------------------------------
val apiHost: String = providers.gradleProperty("API_HOST").orElse("api.example.com").get()
val mqttHost: String = providers.gradleProperty("MQTT_HOST").orElse("mqtt.example.com").get()
val placeholderHosts = setOf("api.example.com", "mqtt.example.com")

// broker 端口固定 8883/TLS（契约 §9）；不开放明文端口。
val mqttPort = 8883

// 是否在本次构建中显式请求 release 产物（避免 Android Studio 首次 Sync 就失败：Sync 也会配置 release 变体）。
val releaseBuildRequested = gradle.startParameter.taskNames.any { task ->
    task.contains("release", ignoreCase = true)
}
androidComponents {
    // release 包若仍是占位域名，直接拒绝构建：避免把连不上生产/误连示例域的包发出去。
    onVariants(selector().withBuildType("release")) {
        if (apiHost in placeholderHosts || mqttHost in placeholderHosts) {
            val message =
                "release 构建拒绝 example.com 占位域名：请在 android-app/gradle.properties 配置真实 " +
                    "API_HOST/MQTT_HOST（或 -PAPI_HOST=... -PMQTT_HOST=...），见 README.md"
            if (releaseBuildRequested) {
                throw GradleException(message)
            } else {
                logger.warn("[kids-cloud] $message（当前非 release 构建，仅告警）")
            }
        }
    }
}

android {
    namespace = "com.kidscloud.app"
    compileSdk = 34

    // 本地 release 测试签名（仅用于产出可安装的内测 APK）：
    // keystore 位于 android-app/.signing/（已 gitignore，不入库），由 tests/android/build-apk.sh 自动生成；
    // **正式发布必须替换为自己的 keystore/域名/CA**（README §15）。
    signingConfigs {
        create("testRelease") {
            storeFile = file("../.signing/test-release.keystore")
            storePassword = "android"
            keyAlias = "test-release"
            keyPassword = "android"
        }
        // 正式/自持 release 密钥：通过环境变量注入，不落仓库（N30）。
        val prodStore = System.getenv("KIDS_RELEASE_STORE_FILE")
        if (!prodStore.isNullOrBlank()) {
            create("releaseProd") {
                storeFile = file(prodStore)
                storePassword = System.getenv("KIDS_RELEASE_STORE_PASSWORD") ?: ""
                keyAlias = System.getenv("KIDS_RELEASE_KEY_ALIAS") ?: "kidscloud-release"
                keyPassword = System.getenv("KIDS_RELEASE_KEY_PASSWORD") ?: ""
            }
        }
    }

    defaultConfig {
        applicationId = "com.kidscloud.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 4
        versionName = "1.1.2"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        // BuildConfig：源码统一从这里取主机名，禁止在 Kotlin/Manifest 写死域名（静态检查会校验）。
        buildConfigField("String", "API_HOST", "\"$apiHost\"")
        buildConfigField("String", "MQTT_HOST", "\"$mqttHost\"")
        buildConfigField("int", "MQTT_PORT", mqttPort.toString())
        buildConfigField("String", "API_BASE_URL", "\"https://$apiHost\"")
        // 契约 §9：APP broker = ssl://{MQTT_HOST}:8883
        buildConfigField("String", "MQTT_BROKER_URL", "\"ssl://$mqttHost:$mqttPort\"")

        vectorDrawables.useSupportLibrary = true
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            // debug 允许 MQTT/HTTP 诊断日志（仍然脱敏，不打印 token/密码）。
            buildConfigField("boolean", "MQTT_DIAGNOSTIC_LOGS", "true")
            // 演示模式开关：只有 demo 变体为 true，正式变体恒为 false（静态检查会校验）。
            buildConfigField("boolean", "DEMO_MODE", "false")
            // APP 升级检查：仅 release 正式版启用（debug/demo 不弹强更）。
            buildConfigField("boolean", "UPGRADE_ENABLED", "false")
            // debug-overrides 允许用户 CA 抓包联调（见 res/xml/network_security_config.xml）。
            manifestPlaceholders["networkSecurityDebug"] = "true"
        }
        release {
            buildConfigField("boolean", "MQTT_DIAGNOSTIC_LOGS", "false")
            buildConfigField("boolean", "DEMO_MODE", "false")
            buildConfigField("boolean", "UPGRADE_ENABLED", "true")
            manifestPlaceholders["networkSecurityDebug"] = "false"
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            // 优先使用环境变量注入的正式 release 密钥；否则退回本地测试 keystore（仅内测）。
            val prodStore = System.getenv("KIDS_RELEASE_STORE_FILE")
            val testKeystore = file("../.signing/test-release.keystore")
            when {
                !prodStore.isNullOrBlank() && file(prodStore).exists() -> signingConfig = signingConfigs.getByName("releaseProd")
                testKeystore.exists() -> signingConfig = signingConfigs.getByName("testRelease")
                else -> logger.warn("[kids-cloud] release 未找到签名密钥（产物将未签名）")
            }
        }
        create("staging") {
            // 本地验证 release/R8 用构建类型：与 release 相同的 minify/shrinkResources/proguard，
            // 但用 debug keystore 签名、applicationId 加 .staging 后缀。
            // **不可对外分发**：仍使用占位域名/占位 CA，且不是正式签名（README §7.2/§11）。
            // release 的占位域名保护保持不变：本类型仅用于本地 R8 验证，不影响 release 构建。
            applicationIdSuffix = ".staging"
            versionNameSuffix = "-staging"
            buildConfigField("boolean", "MQTT_DIAGNOSTIC_LOGS", "false")
            buildConfigField("boolean", "DEMO_MODE", "false")
            buildConfigField("boolean", "UPGRADE_ENABLED", "false")
            manifestPlaceholders["networkSecurityDebug"] = "false"
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = signingConfigs.getByName("debug")
        }
        create("demo") {
            // 「演示版」：无服务器/无硬件时展示软件内容用——跳过登录、使用内置演示数据、不联网。
            // 仅演示用途：占位域名/占位 CA + debug keystore 签名，**不可对外分发、不可正式使用**
            // （README §7.4）。release 的占位域名保护与本类型无关（不构建 release）。
            applicationIdSuffix = ".demo"
            versionNameSuffix = "-demo"
            buildConfigField("boolean", "DEMO_MODE", "true")
            buildConfigField("boolean", "UPGRADE_ENABLED", "false")
            buildConfigField("boolean", "MQTT_DIAGNOSTIC_LOGS", "false")
            manifestPlaceholders["networkSecurityDebug"] = "false"
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
        viewBinding = true
    }

    packaging {
        resources {
            excludes += setOf(
                "META-INF/INDEX.LIST",
                "META-INF/DEPENDENCIES",
            )
        }
    }

    lint {
        abortOnError = true
        // 未使用资源在骨架阶段只告警，不阻断构建。
        warningsAsErrors = false
        disable += setOf("MissingTranslation", "UnusedResources")
    }
}

dependencies {
    // AndroidX 基础
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.2")
    implementation("androidx.recyclerview:recyclerview:1.3.2")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("com.google.android.material:material:1.12.0")

    // 生命周期 / ViewModel / 协程
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.8.4")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.4")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // 凭据加密存储（Android Keystore + EncryptedSharedPreferences，契约 §9 / docs/06 §4.4）
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // HTTP（HTTPS + Bearer JWT，契约 §6）
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // 机身二维码扫码（LAN 首次配对）
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    // MQTT 3.1.1（契约 §2.1）。使用 mqttv3 的 MqttAsyncClient + 自建前台服务，
    // 不引入已停止维护的 org.eclipse.paho.android.service（理由见 README「与 docs/06 §4.2 的差异」）。
    implementation("org.eclipse.paho:org.eclipse.paho.client.mqttv3:1.2.5")

    // 本地 JVM 单测（纯函数：TopicBuilder/ResultMatcher/Validators/CommandBuilder；本仓库不跑 APK 构建）
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.6.1")
}
