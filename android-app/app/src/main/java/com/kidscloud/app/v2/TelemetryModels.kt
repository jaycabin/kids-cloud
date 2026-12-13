package com.kidscloud.app.v2

import java.util.Locale

/**
 * 遥测/统计数据模型（T50b：`GET /api/telemetry/summary?days=`）。
 *
 * 纯数据 + 聚合规则（JVM 测试：TelemetryModelsTest）；JSON 解析见 TelemetryParser（Android org.json）。
 * 口径：网络在线时长（分钟）与流量字节；应用/类别为路由器域名级聚合（当前 summary 可能不返回，见 UI 空态）。
 */
data class TelemetryTotals(
    val rxBytes: Long,
    val txBytes: Long,
    val onlineMinutes: Int,
    val eventCount: Int,
)

data class TelemetryDaily(
    val day: String,
    val deviceId: String,
    val rxBytes: Long,
    val txBytes: Long,
    val onlineMinutes: Int,
    val eventCount: Int,
)

data class TelemetryDevice(
    val deviceId: String,
    val rxBytes: Long,
    val txBytes: Long,
    val onlineMinutes: Int,
    val eventCount: Int,
)

/** 内容 Top 行（T58 summary.apps/categories：key→字节/计数；UI 按流量排序展示）。 */
data class TelemetryUsageRow(
    val key: String,
    val value: Long,
    val ratio: Float,
)

data class TelemetrySummary(
    val rangeDays: Int,
    val totals: TelemetryTotals,
    val daily: List<TelemetryDaily>,
    val devices: List<TelemetryDevice>,
    /** 可选：部分服务端版本会返回分应用/类别秒数；没有则 UI 空态，不伪造。 */
    val apps: Map<String, Long> = emptyMap(),
    val categories: Map<String, Long> = emptyMap(),
)

/** 统计页纯聚合逻辑（可在 JVM 单测覆盖；不依赖 Android/org.json）。 */
object TelemetryRules {

    const val PERIOD_DAY = "日"
    const val PERIOD_WEEK = "周"
    const val PERIOD_MONTH = "月"
    val PERIODS: List<String> = listOf(PERIOD_DAY, PERIOD_WEEK, PERIOD_MONTH)

    /** UI 周期 → 查询天数。 */
    fun daysForPeriod(period: String): Int = when (period) {
        PERIOD_DAY -> 1
        PERIOD_WEEK -> 7
        PERIOD_MONTH -> 30
        else -> 7
    }

    /** 从 daily 取最近 days 天（按 day 字符串降序取并回排序为升序）。 */
    fun recentDaily(daily: List<TelemetryDaily>, days: Int): List<TelemetryDaily> {
        if (days <= 0 || daily.isEmpty()) return emptyList()
        val recentDays = daily.map { it.day }.distinct().sorted().takeLast(days)
        return daily.filter { it.day in recentDays }
    }

    fun aggregateTotals(daily: List<TelemetryDaily>): TelemetryTotals {
        var rx = 0L
        var tx = 0L
        var minutes = 0
        var events = 0
        daily.forEach {
            rx += it.rxBytes
            tx += it.txBytes
            minutes += it.onlineMinutes
            events += it.eventCount
        }
        return TelemetryTotals(rx, tx, minutes, events)
    }

    /** 按天聚合在线分钟（用于趋势图；同一天多设备求和）。 */
    fun dailyMinutes(daily: List<TelemetryDaily>): List<Pair<String, Int>> =
        daily.groupBy { it.day }
            .toSortedMap()
            .map { (day, rows) -> day to rows.sumOf { it.onlineMinutes } }

    fun dailyEventCounts(daily: List<TelemetryDaily>): List<Pair<String, Int>> =
        daily.groupBy { it.day }
            .toSortedMap()
            .map { (day, rows) -> day to rows.sumOf { it.eventCount } }

    /** 跨设备去重后的今日在线分钟：按设备分钟之和（APP 无法从 summary 判定重叠，明确口径）。 */
    fun todayMinutes(summary: TelemetrySummary, deviceId: String): Int {
        val latestDay = summary.daily.maxOfOrNull { it.day } ?: return 0
        return summary.daily.filter { it.day == latestDay && it.deviceId == deviceId }
            .sumOf { it.onlineMinutes }
    }

    fun totalMinutesForDevice(summary: TelemetrySummary, deviceId: String): Int =
        summary.devices.firstOrNull { it.deviceId == deviceId }?.onlineMinutes ?: 0

    fun topDevices(summary: TelemetrySummary, limit: Int = 5): List<TelemetryDevice> =
        summary.devices.sortedByDescending { it.onlineMinutes }.take(limit)

    fun topApps(summary: TelemetrySummary, limit: Int = 6): List<Pair<String, Long>> =
        summary.apps.entries.sortedByDescending { it.value }.take(limit).map { it.key to it.value }

    fun topCategories(summary: TelemetrySummary, limit: Int = 6): List<Pair<String, Long>> =
        summary.categories.entries.sortedByDescending { it.value }.take(limit).map { it.key to it.value }

    /** 分应用/类别 Top 行：按值降序，ratio=相对最大值（0..1）。 */
    fun usageRows(source: Map<String, Long>, limit: Int = 10): List<TelemetryUsageRow> {
        val entries = source.entries.filter { it.value > 0L }.sortedByDescending { it.value }.take(limit)
        val max = entries.maxOfOrNull { it.value } ?: 0L
        return entries.map { TelemetryUsageRow(it.key, it.value, percent(it.value, max)) }
    }

    fun appUsageRows(summary: TelemetrySummary, limit: Int = 10): List<TelemetryUsageRow> =
        usageRows(summary.apps, limit)

    fun categoryUsageRows(summary: TelemetrySummary, limit: Int = 10): List<TelemetryUsageRow> {
        val mapped = summary.categories.mapKeys { (key, _) -> categoryName(key) }
        return usageRows(mapped, limit)
    }

    fun percent(part: Long, total: Long): Float =
        if (total <= 0L) 0f else (part.toDouble() / total.toDouble()).toFloat().coerceIn(0f, 1f)

    fun formatMinutes(minutes: Int): String {
        if (minutes <= 0) return "0 分钟"
        val hours = minutes / 60
        val rest = minutes % 60
        return if (hours > 0) "${hours} 小时 ${rest} 分钟" else "${rest} 分钟"
    }

    fun formatBytes(bytes: Long): String = when {
        bytes < 1024 -> bytes.toString() + " B"
        bytes < 1024 * 1024 -> String.format(Locale.US, "%.1f KiB", bytes / 1024.0)
        bytes < 1024L * 1024 * 1024 -> String.format(Locale.US, "%.1f MiB", bytes / 1024.0 / 1024.0)
        else -> String.format(Locale.US, "%.2f GiB", bytes / 1024.0 / 1024.0 / 1024.0)
    }

    /** 图表 X 轴短标签：2026-12-13 → 12-13。 */
    fun shortDay(day: String): String {
        val parts = day.split('-')
        return if (parts.size >= 3) parts[1] + "-" + parts[2] else day
    }

    /** 类别中文名（未知类别原样显示）。 */
    fun categoryName(key: String): String = when (key) {
        "game" -> "游戏"
        "video" -> "视频"
        "social" -> "社交"
        "study" -> "学习"
        "other" -> "其他"
        else -> key
    }
}
