// Kids Cloud 家长端（Android 原生，M5）—— Gradle settings。
// 版本矩阵：Gradle 8.7 + AGP 8.5.x + Kotlin 2.0.x + JDK 17，compileSdk/targetSdk 34，minSdk 24。
// 契约依据：docs/02-contracts.md §9（APP broker/username/clientid/订阅）、docs/06 §4。
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    // 只允许在此处声明仓库，模块内不得再添加（构建可复现）。
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "kids-cloud-android"
include(":app")
