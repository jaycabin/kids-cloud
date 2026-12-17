package com.kidscloud.app.lan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class LanQrRulesTest {
    @Test
    fun parsesPairQr() {
        val qr = LanQrRules.parse("kidscloud://pair?v=1&d=ow-00155d01043b&k=0123456789abcdef0123456789abcdef&i=10.10.10.1")
        assertNotNull(qr)
        assertEquals("ow-00155d01043b", qr?.deviceId)
        assertEquals("10.10.10.1", qr?.host)
    }

    @Test
    fun parsesBindQr() {
        val qr = parseBind("kidscloud://bind?v=1&d=KIDS-0001&c=123456")
        assertNotNull(qr)
        assertEquals("KIDS-0001", qr?.deviceId)
        assertEquals("123456", qr?.bindCode)
    }

    @Test
    fun rejectsBadQr() {
        assertNull(parseBind("kidscloud://bind?v=1&d=KIDS-0001&c=12345"))
        assertNull(parseBind("kidscloud://bind?v=1&d=KIDS-0001&c=abcdef"))
        assertNull(LanQrRules.parse("https://example.com/pair?k=00"))
        assertNull(LanQrRules.parse("kidscloud://pair?v=1&d=ow-1&k=zzzz"))
    }
}
