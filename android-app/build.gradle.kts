// 根构建脚本：只声明插件版本；模块配置在 app/build.gradle.kts。
// AGP 8.5.x 要求 Gradle >= 8.7 与 JDK 17（见 gradle/wrapper/gradle-wrapper.properties 与 README.md）。
plugins {
    id("com.android.application") version "8.5.2" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
}
