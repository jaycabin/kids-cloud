package com.kidscloud.app.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EventSyncRulesTest {

    private fun event(id: String, read: Boolean = false) = AlertEvent(
        eventId = id,
        deviceId = "KIDS-TEST01",
        type = AlertRules.TYPE_NIGHT_CONNECT,
        severity = AlertRules.SEVERITY_HIGH,
        tsSeconds = 1765600000L,
        title = "深夜连接 WiFi",
        body = "小明手机连接了 WiFi",
        read = read,
    )

    @Test
    fun mergePagesDeduplicatesByIdAndKeepsRead() {
        val page1 = EventPage(listOf(event("e1", read = false), event("e2", read = true)), "2026-12-13T10:00:00Z", true)
        val page2 = EventPage(listOf(event("e1", read = true), event("e3")), "2026-12-13T11:00:00Z", false)
        val merged = EventSyncRules.mergePages(listOf(page1, page2))
        assertEquals(3, merged.events.size)
        assertTrue(merged.events.first { it.eventId == "e1" }.read)
        assertEquals("2026-12-13T11:00:00Z", merged.nextSince)
        assertFalse(merged.hasMore)
    }

    @Test
    fun shouldRequestNextLimitedByPages() {
        assertTrue(EventSyncRules.shouldRequestNext(hasMore = true, pageIndex = 0, maxPages = 5))
        assertTrue(EventSyncRules.shouldRequestNext(hasMore = true, pageIndex = 3, maxPages = 5))
        assertFalse(EventSyncRules.shouldRequestNext(hasMore = true, pageIndex = 4, maxPages = 5))
        assertFalse(EventSyncRules.shouldRequestNext(hasMore = false, pageIndex = 0, maxPages = 5))
    }

    @Test
    fun effectiveReadNeverRegresses() {
        assertTrue(EventSyncRules.effectiveRead(localRead = true, remoteAcked = false))
        assertTrue(EventSyncRules.effectiveRead(localRead = false, remoteAcked = true))
        assertFalse(EventSyncRules.effectiveRead(localRead = false, remoteAcked = false))
    }

    @Test
    fun ackModeFallback() {
        assertEquals(EventSyncRules.AckMode.CLOUD, EventSyncRules.ackMode(true))
        assertEquals(EventSyncRules.AckMode.LOCAL_FALLBACK, EventSyncRules.ackMode(false))
    }

    @Test
    fun mergeEmptyPagesHasNoNextSince() {
        val merged = EventSyncRules.mergePages(emptyList())
        assertTrue(merged.events.isEmpty())
        assertEquals(null, merged.nextSince)
        assertFalse(merged.hasMore)
    }
}
