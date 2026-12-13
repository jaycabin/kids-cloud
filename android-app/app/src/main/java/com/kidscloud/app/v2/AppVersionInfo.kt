package com.kidscloud.app.v2

/**
 * APP 版本信息（契约 docs/02 v1.8 §6.5 `GET /api/app/version`；字段表见 docs/plan-sections/16-cloud.md §7）。
 *
 * 纯逻辑模型（不依赖 Android），供 JVM 单测覆盖升级策略。
 */
data class AppVersionInfo(
    val versionName: String,
    val versionCode: Int,
    val minVersionCode: Int,
    val url: String,
    val sha256: String,
    val sizeBytes: Long,
    val changelog: String,
    val force: Boolean,
)

enum class UpgradeAction {
    NONE,
    OPTIONAL,
    FORCE,
}

/** 升级策略纯函数（JVM 单测：UpgradePolicyTest）。 */
object UpgradePolicy {

    private val SHA256_REGEX = Regex("^[0-9a-f]{64}$")

    /** 仅 release 变体检查升级；demo 永不检查（debug/staging 由 BuildConfig.UPGRADE_ENABLED=false 关闭）。 */
    fun upgradeEnabled(upgradeFlag: Boolean, demoMode: Boolean): Boolean = upgradeFlag && !demoMode

    fun decide(currentCode: Int, info: AppVersionInfo?, ignoredVersionCode: Int?): UpgradeAction {
        if (info == null) return UpgradeAction.NONE
        if (info.versionCode <= currentCode) return UpgradeAction.NONE
        if (info.force || currentCode < info.minVersionCode) return UpgradeAction.FORCE
        if (ignoredVersionCode != null && ignoredVersionCode == info.versionCode) return UpgradeAction.NONE
        return UpgradeAction.OPTIONAL
    }

    fun isSha256Valid(value: String): Boolean = SHA256_REGEX.matches(value.trim().lowercase())

    fun sha256Matches(expected: String, actual: String): Boolean =
        isSha256Valid(expected) && expected.trim().equals(actual.trim(), ignoreCase = true)

    /** 下载校验：sha256 + 非负 size（契约要求下载后校验，不伪造成功）。 */
    fun downloadValid(expectedSha256: String, actualSha256: String, expectedSize: Long, actualSize: Long): Boolean {
        if (!sha256Matches(expectedSha256, actualSha256)) return false
        return expectedSize <= 0L || expectedSize == actualSize
    }
}
