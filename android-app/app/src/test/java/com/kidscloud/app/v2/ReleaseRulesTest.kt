package com.kidscloud.app.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ReleaseRulesTest {

    @Test
    fun untilAndRemainingCountdown() {
        val now = 1_000_000L
        val until = ReleaseRules.untilMs(now, 30)
        assertEquals(now + 30 * 60_000L, until)
        assertTrue(ReleaseRules.isActive(until, now))
        assertEquals(30L, ReleaseRules.remainingMinutes(until, now))
        assertEquals("30 分钟后恢复", ReleaseRules.remainingLabel(until, now))
        assertEquals(1L, ReleaseRules.remainingMinutes(until, until - 1_000L))
        assertEquals("1 分钟后恢复", ReleaseRules.remainingLabel(until, until - 1_000L))
        assertNull(ReleaseRules.remainingLabel(until, until))
        assertFalse(ReleaseRules.isActive(until, until))
    }

    @Test
    fun manualReleaseHasNoCountdown() {
        val now = 5_000L
        val until = ReleaseRules.untilMs(now, null)
        assertEquals(ReleaseRules.UNTIL_MANUAL, until)
        assertTrue(ReleaseRules.isActive(until, now + 999_999_999L))
        assertNull(ReleaseRules.remainingMinutes(until, now))
        assertEquals("直到手动恢复", ReleaseRules.remainingLabel(until, now))
        assertEquals("直到手动恢复", ReleaseRules.releaseSummary(listOf(until), now))
    }

    @Test
    fun releaseSummaryPicksEarliestOrManual() {
        val now = 0L
        val a = now + 15 * 60_000L
        val b = now + 45 * 60_000L
        assertEquals("15 分钟后恢复", ReleaseRules.releaseSummary(listOf(a, b), now))
        assertEquals("直到手动恢复", ReleaseRules.releaseSummary(listOf(a, ReleaseRules.UNTIL_MANUAL), now))
        assertNull(ReleaseRules.releaseSummary(listOf(-1L), now))
    }

    @Test
    fun familyModeDerivation() {
        assertEquals(FamilyMode.NORMAL, ReleaseRules.familyMode(emptyList(), false))
        assertEquals(FamilyMode.NORMAL, ReleaseRules.familyMode(listOf(DeviceState(true, false)), false))
        assertEquals(FamilyMode.PARTIAL, ReleaseRules.familyMode(listOf(DeviceState(true, true), DeviceState(true, false)), false))
        assertEquals(FamilyMode.FULL_BLOCK, ReleaseRules.familyMode(listOf(DeviceState(true, true), DeviceState(false, true)), false))
        assertEquals(FamilyMode.TEMP_RELEASE, ReleaseRules.familyMode(listOf(DeviceState(true, true)), true))
    }

    @Test
    fun policyAndEffectiveRestriction() {
        val now = 100_000L
        val until = now + 10 * 60_000L
        assertEquals("正常", ReleaseRules.policyLabel(false, null, now))
        assertEquals("已限制", ReleaseRules.policyLabel(true, null, now))
        assertEquals("临时放行", ReleaseRules.policyLabel(true, until, now))
        assertFalse(ReleaseRules.effectiveRestricted(true, until, now))
        assertTrue(ReleaseRules.effectiveRestricted(true, null, now))
        assertTrue(ReleaseRules.effectiveRestricted(true, now - 1, now))
    }

    @Test
    fun activeAndPrune() {
        val now = 100L
        val releases = mapOf("a" to now + 1000L, "b" to now - 1L, "c" to ReleaseRules.UNTIL_MANUAL)
        assertEquals(setOf("a", "c"), ReleaseRules.activeReleaseIds(releases, now))
        assertEquals(setOf("a", "c"), ReleaseRules.pruneExpired(releases, now).keys)
    }

    @Test
    fun severityAndActionMapping() {
        assertEquals("重要", ReleaseRules.severityLabel("high"))
        assertEquals("提醒", ReleaseRules.severityLabel("warning"))
        assertEquals("信息", ReleaseRules.severityLabel("info"))
        assertEquals("提醒", ReleaseRules.severityLabel("unknown"))
        assertEquals("拦截", ReleaseRules.eventActionLabel("app_block"))
        assertEquals("拦截", ReleaseRules.eventActionLabel("net.block"))
        assertEquals("拦截", ReleaseRules.eventActionLabel("device.offline"))
        assertEquals("拦截", ReleaseRules.eventActionLabel("exam.fail"))
        assertEquals("放行", ReleaseRules.eventActionLabel("unlock.expire"))
        assertEquals("放行", ReleaseRules.eventActionLabel("device.online"))
        assertEquals("放行", ReleaseRules.eventActionLabel("exam.pass"))
        assertNull(ReleaseRules.eventActionLabel("night.connect"))
    }
}
