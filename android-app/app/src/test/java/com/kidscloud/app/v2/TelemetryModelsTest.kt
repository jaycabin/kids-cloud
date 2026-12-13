package com.kidscloud.app.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TelemetryModelsTest {

    private fun daily(day: String, deviceId: String, minutes: Int, events: Int = 1) = TelemetryDaily(
        day = day,
        deviceId = deviceId,
        rxBytes = 100,
        txBytes = 50,
        onlineMinutes = minutes,
        eventCount = events,
    )

    private fun summary() = TelemetrySummary(
        rangeDays = 7,
        totals = TelemetryTotals(0, 0, 0, 0),
        daily = listOf(
            daily("2026-12-10", "KIDS-A", 10),
            daily("2026-12-10", "KIDS-B", 5),
            daily("2026-12-11", "KIDS-A", 20),
            daily("2026-12-11", "KIDS-B", 10),
        ),
        devices = listOf(
            TelemetryDevice("KIDS-A", 100, 50, 30, 2),
            TelemetryDevice("KIDS-B", 100, 50, 15, 2),
        ),
        apps = mapOf("com.tencent.mm" to 600L, "game.xxx" to 1200L),
        categories = mapOf("game" to 1200L, "social" to 600L),
    )

    @Test
    fun periodDaysMapping() {
        assertEquals(1, TelemetryRules.daysForPeriod("日"))
        assertEquals(7, TelemetryRules.daysForPeriod("周"))
        assertEquals(30, TelemetryRules.daysForPeriod("月"))
    }

    @Test
    fun recentDailyKeepsLatestDays() {
        val recent = TelemetryRules.recentDaily(summary().daily, 2)
        assertEquals(4, recent.size) // 两天 × 两台设备
        assertEquals(setOf("2026-12-10", "2026-12-11"), recent.map { it.day }.toSet())
    }

    @Test
    fun aggregateTotalsSumsMinutesBytesEvents() {
        val totals = TelemetryRules.aggregateTotals(summary().daily)
        assertEquals(45, totals.onlineMinutes)
        assertEquals(4, totals.eventCount)
        assertEquals(400, totals.rxBytes)
    }

    @Test
    fun dailyMinutesGroupsByDay() {
        val points = TelemetryRules.dailyMinutes(summary().daily)
        assertEquals(listOf("2026-12-10" to 15, "2026-12-11" to 30), points)
    }

    @Test
    fun todayMinutesUsesLatestDay() {
        assertEquals(20, TelemetryRules.todayMinutes(summary(), "KIDS-A"))
        assertEquals(10, TelemetryRules.todayMinutes(summary(), "KIDS-B"))
        assertEquals(0, TelemetryRules.todayMinutes(summary(), "KIDS-UNKNOWN"))
    }

    @Test
    fun topDevicesSortedByMinutes() {
        val top = TelemetryRules.topDevices(summary())
        assertEquals("KIDS-A", top.first().deviceId)
        assertEquals(30, top.first().onlineMinutes)
    }

    @Test
    fun topAppsAndCategoriesSorted() {
        assertEquals("game.xxx", TelemetryRules.topApps(summary()).first().first)
        assertEquals("game", TelemetryRules.topCategories(summary()).first().first)
    }

    @Test
    fun percentClamps() {
        assertEquals(0f, TelemetryRules.percent(10, 0), 0.0001f)
        assertEquals(0.5f, TelemetryRules.percent(5, 10), 0.0001f)
        assertEquals(1f, TelemetryRules.percent(20, 10), 0.0001f)
    }

    @Test
    fun formatMinutesAndDayLabel() {
        assertEquals("0 分钟", TelemetryRules.formatMinutes(0))
        assertEquals("45 分钟", TelemetryRules.formatMinutes(45))
        assertEquals("1 小时 5 分钟", TelemetryRules.formatMinutes(65))
        assertEquals("12-13", TelemetryRules.shortDay("2026-12-13"))
    }

    @Test
    fun usageRowsSortedWithRatios() {
        val rows = TelemetryRules.usageRows(mapOf("a" to 100L, "b" to 50L, "c" to 0L))
        assertEquals(listOf("a", "b"), rows.map { it.key }) // 0 值过滤
        assertEquals(1f, rows[0].ratio, 0.0001f)
        assertEquals(0.5f, rows[1].ratio, 0.0001f)
    }

    @Test
    fun appAndCategoryUsageRowsUseSummaryFields() {
        val apps = TelemetryRules.appUsageRows(summary())
        assertEquals("game.xxx", apps.first().key)
        val categories = TelemetryRules.categoryUsageRows(summary())
        assertEquals("游戏", categories.first().key)
        assertEquals(1200L, categories.first().value)
    }

    @Test
    fun categoryNameMapping() {
        assertEquals("游戏", TelemetryRules.categoryName("game"))
        assertEquals("视频", TelemetryRules.categoryName("video"))
        assertEquals("custom", TelemetryRules.categoryName("custom"))
    }
}
