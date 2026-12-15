package com.kidscloud.app.v2

/**
 * 批次11 纯逻辑（5 Tab 信息架构）：
 * 临时放行倒计时/恢复、家庭模式、设备策略文案、事件级别/拦截放行映射。
 * 不依赖 Android/org.json，JVM 单测覆盖（ReleaseRulesTest）；没有真实数据时绝不编造。
 */
data class DeviceState(val online: Boolean, val restricted: Boolean)

enum class FamilyMode(val label: String) {
    NORMAL("正常"),
    TEMP_RELEASE("临时放行"),
    FULL_BLOCK("全封锁"),
    PARTIAL("部分受限"),
}

object ReleaseRules {

    /** untilMs=Long.MAX_VALUE 表示“直到手动恢复”。 */
    const val UNTIL_MANUAL = Long.MAX_VALUE

    fun untilMs(nowMs: Long, minutes: Int?): Long =
        if (minutes == null) UNTIL_MANUAL else nowMs + minutes.coerceIn(1, 240).toLong() * 60_000L

    fun isActive(untilMs: Long?, nowMs: Long): Boolean =
        untilMs != null && (untilMs == UNTIL_MANUAL || untilMs > nowMs)

    /** 剩余分钟数（向上取整）；手动/未生效返回 null。 */
    fun remainingMinutes(untilMs: Long?, nowMs: Long): Long? {
        if (!isActive(untilMs, nowMs) || untilMs == UNTIL_MANUAL || untilMs == null) return null
        return (untilMs - nowMs + 59_999L) / 60_000L
    }

    fun remainingLabel(untilMs: Long?, nowMs: Long): String? = when {
        !isActive(untilMs, nowMs) -> null
        untilMs == UNTIL_MANUAL -> "直到手动恢复"
        else -> remainingMinutes(untilMs, nowMs)?.let { it.toString() + " 分钟后恢复" }
    }

    /** 家庭临时放行汇总文案：任一设备手动 → 直到手动恢复；否则取最早到期剩余。 */
    fun releaseSummary(untilValues: Collection<Long>, nowMs: Long): String? {
        val active = untilValues.filter { isActive(it, nowMs) }
        if (active.isEmpty()) return null
        if (active.any { it == UNTIL_MANUAL }) return "直到手动恢复"
        val earliest = active.minOrNull() ?: return null
        return remainingLabel(earliest, nowMs)
    }

    fun familyMode(devices: List<DeviceState>, hasActiveRelease: Boolean): FamilyMode = when {
        hasActiveRelease -> FamilyMode.TEMP_RELEASE
        devices.isEmpty() -> FamilyMode.NORMAL
        devices.all { it.restricted } -> FamilyMode.FULL_BLOCK
        devices.any { it.restricted } -> FamilyMode.PARTIAL
        else -> FamilyMode.NORMAL
    }

    /** 设备当前策略：临时放行中 / 已限制 / 正常（不含技术术语）。 */
    fun policyLabel(restricted: Boolean, untilMs: Long?, nowMs: Long): String = when {
        isActive(untilMs, nowMs) -> "临时放行"
        restricted -> "已限制"
        else -> "正常"
    }

    fun effectiveRestricted(restricted: Boolean, untilMs: Long?, nowMs: Long): Boolean =
        if (isActive(untilMs, nowMs)) false else restricted

    fun activeReleaseIds(releases: Map<String, Long>, nowMs: Long): Set<String> =
        releases.filterValues { isActive(it, nowMs) }.keys

    fun pruneExpired(releases: Map<String, Long>, nowMs: Long): Map<String, Long> =
        releases.filterValues { isActive(it, nowMs) }

    /** 事件级别 → 家长可读文案。 */
    fun severityLabel(severity: String): String = when (severity.trim().lowercase()) {
        "high", "critical" -> "重要"
        "normal", "warning", "warn" -> "提醒"
        "low", "info" -> "信息"
        else -> "提醒"
    }

    /** 事件类型 → 拦截/放行映射（能映射就映射，不能则 null）。 */
    fun eventActionLabel(type: String): String? {
        val t = type.lowercase()
        return when {
            t.contains("block") || t.contains("fail") || t == "device.offline" -> "拦截"
            t.contains("allow") || t.contains("unlock") || t.contains("pass") || t == "device.online" -> "放行"
            else -> null
        }
    }
}
