package com.kidscloud.app.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class Iso8601Test {

    @Test
    fun parsesUtcZWithMillis() {
        assertEquals(1766145600123L, Iso8601.parseEpochMs("2025-12-19T12:00:00.123Z"))
    }

    @Test
    fun parsesPositiveOffsetAsUtc() {
        // 2025-12-19T20:00:00+08:00 == 2025-12-19T12:00:00Z
        assertEquals(
            Iso8601.parseEpochMs("2025-12-19T12:00:00Z"),
            Iso8601.parseEpochMs("2025-12-19T20:00:00+08:00"),
        )
    }

    @Test
    fun parsesNegativeOffsetAsUtc() {
        assertEquals(
            Iso8601.parseEpochMs("2025-12-19T12:00:00Z"),
            Iso8601.parseEpochMs("2025-12-19T06:30:00-05:30"),
        )
    }

    @Test
    fun offsetIsNotIgnored() {
        // S10 回归：+08:00 不能与无偏移/UTC 相等
        assertNotEquals(
            Iso8601.parseEpochMs("2025-12-19T12:00:00Z"),
            Iso8601.parseEpochMs("2025-12-19T12:00:00+08:00"),
        )
    }

    @Test
    fun missingOrInvalidTimezoneFailsClosed() {
        assertEquals(0L, Iso8601.parseEpochMs("2025-12-19T12:00:00"))
        assertEquals(0L, Iso8601.parseEpochMs("2025-12-19 12:00:00"))
        assertEquals(0L, Iso8601.parseEpochMs(""))
        assertEquals(0L, Iso8601.parseEpochMs(null))
        assertEquals(0L, Iso8601.parseEpochMs("not-a-date"))
    }

    @Test
    fun compactOffsetAndSpaceSeparator() {
        assertEquals(
            Iso8601.parseEpochMs("2025-12-19T12:00:00Z"),
            Iso8601.parseEpochMs("2025-12-19 20:00:00+0800"),
        )
    }
}
