package com.kidscloud.app.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AlertRulesTest {

    private fun event(
        type: String,
        eventId: String = "evt-1",
        ts: Long = 1765600000L,
        deviceId: String = "KIDS-TEST01",
    ) = AlertEvent(
        eventId = eventId,
        deviceId = deviceId,
        type = type,
        severity = AlertRules.severityFor(type),
        tsSeconds = ts,
        title = AlertRules.titleFor(type),
        body = AlertRules.bodyFor(type, "小明手机", "aa:bb"),
    )

    @Test
    fun s15FallbackEventIdUsesExactSecondAndDataFingerprint() {
        // 同一 10 分钟桶内不同秒/不同 data 的事件必须得到不同兜底 id（旧实现 ts/600 会碰撞）
        val a = AlertRules.fallbackEventId("KIDS-TEST01", AlertRules.TYPE_NIGHT_CONNECT, 1765600001L, "mac=aa")
        val b = AlertRules.fallbackEventId("KIDS-TEST01", AlertRules.TYPE_NIGHT_CONNECT, 1765600002L, "mac=aa")
        val c = AlertRules.fallbackEventId("KIDS-TEST01", AlertRules.TYPE_NIGHT_CONNECT, 1765600001L, "mac=bb")
        assertEquals(3, setOf(a, b, c).size)
        // 同秒同 data 才视为同一兜底事件
        assertEquals(a, AlertRules.fallbackEventId("KIDS-TEST01", AlertRules.TYPE_NIGHT_CONNECT, 1765600001L, "mac=aa"))
        // 无指纹退化为精确秒（不再用 10 分钟桶）
        assertEquals("KIDS-TEST01|night.connect|1765600001", AlertRules.fallbackEventId("KIDS-TEST01", AlertRules.TYPE_NIGHT_CONNECT, 1765600001L))
    }

    @Test
    fun titlesCoverP0Types() {
        assertEquals("深夜连接 WiFi", AlertRules.titleFor(AlertRules.TYPE_NIGHT_CONNECT))
        assertEquals("进入上网认证门户", AlertRules.titleFor(AlertRules.TYPE_PORTAL_ENTER))
        assertEquals("答题通过", AlertRules.titleFor(AlertRules.TYPE_EXAM_PASS))
        assertEquals("设备离线", AlertRules.titleFor(AlertRules.TYPE_DEVICE_OFFLINE))
    }

    @Test
    fun bodyUsesDeviceName() {
        assertTrue(AlertRules.bodyFor(AlertRules.TYPE_NIGHT_CONNECT, "小明手机", null).contains("小明手机"))
        assertTrue(AlertRules.bodyFor(AlertRules.TYPE_NIGHT_CONNECT, null, "aa:bb").contains("aa:bb"))
    }

    @Test
    fun severityMapping() {
        assertEquals(AlertRules.SEVERITY_HIGH, AlertRules.severityFor(AlertRules.TYPE_NIGHT_CONNECT))
        assertEquals(AlertRules.SEVERITY_LOW, AlertRules.severityFor(AlertRules.TYPE_DEVICE_OFFLINE))
        assertEquals(AlertRules.SEVERITY_NORMAL, AlertRules.severityFor(AlertRules.TYPE_PORTAL_ENTER))
        assertTrue(AlertRules.severityRank(AlertRules.SEVERITY_HIGH) > AlertRules.severityRank(AlertRules.SEVERITY_NORMAL))
    }

    @Test
    fun dedupeKeyUsesEventId() {
        assertEquals("evt-1", AlertRules.dedupeKey(event(AlertRules.TYPE_NIGHT_CONNECT, eventId = "evt-1")))
    }

    @Test
    fun dedupeKeyFallbackUsesTenMinuteBucket() {
        val a = AlertRules.dedupeKey(event(AlertRules.TYPE_PORTAL_ENTER, eventId = "", ts = 1765600000L))
        val b = AlertRules.dedupeKey(event(AlertRules.TYPE_PORTAL_ENTER, eventId = "", ts = 1765600001L))
        assertEquals(a, b)
        assertFalse(a == AlertRules.dedupeKey(event(AlertRules.TYPE_PORTAL_ENTER, eventId = "", ts = 1765600601L)))
    }

    @Test
    fun dndDisabledNeverSilences() {
        assertFalse(AlertRules.withinDnd(23 * 60, enabled = false, startMinute = 22 * 60, endMinute = 7 * 60))
    }

    @Test
    fun dndCrossMidnight() {
        assertTrue(AlertRules.withinDnd(23 * 60, true, 22 * 60, 7 * 60))
        assertTrue(AlertRules.withinDnd(6 * 60 + 30, true, 22 * 60, 7 * 60))
        assertFalse(AlertRules.withinDnd(12 * 60, true, 22 * 60, 7 * 60))
    }

    @Test
    fun dndDayWindowBoundaries() {
        assertTrue(AlertRules.withinDnd(9 * 60, true, 9 * 60, 17 * 60))
        assertTrue(AlertRules.withinDnd(16 * 60 + 59, true, 9 * 60, 17 * 60))
        assertFalse(AlertRules.withinDnd(17 * 60, true, 9 * 60, 17 * 60))
    }

    @Test
    fun shouldNotifyRespectsTypeAndDnd() {
        val night = event(AlertRules.TYPE_NIGHT_CONNECT)
        assertTrue(
            AlertRules.shouldNotify(night, 12 * 60, false, 22 * 60, 7 * 60, true, true, true, true, true),
        )
        assertFalse(
            AlertRules.shouldNotify(night, 23 * 60, true, 22 * 60, 7 * 60, true, true, true, true, true),
        )
        assertFalse(
            AlertRules.shouldNotify(night, 12 * 60, false, 22 * 60, 7 * 60, false, true, true, true, true),
        )
    }

    @Test
    fun filtersMatchEvents() {
        assertEquals(true, AlertRules.matches(AlertRules.FILTER_ALL, event(AlertRules.TYPE_EXAM_PASS)))
        assertEquals(false, AlertRules.matches(AlertRules.FILTER_NIGHT, event(AlertRules.TYPE_EXAM_PASS)))
        assertEquals(true, AlertRules.matches(AlertRules.FILTER_NIGHT, event(AlertRules.TYPE_NIGHT_CONNECT)))
        assertEquals(true, AlertRules.matches(AlertRules.FILTER_PORTAL, event(AlertRules.TYPE_PORTAL_ENTER)))
        assertEquals(true, AlertRules.matches(AlertRules.FILTER_EXAM, event(AlertRules.TYPE_UNLOCK_EXPIRE)))
        assertEquals(true, AlertRules.matches(AlertRules.FILTER_OFFLINE, event(AlertRules.TYPE_DEVICE_OFFLINE)))
    }
}
