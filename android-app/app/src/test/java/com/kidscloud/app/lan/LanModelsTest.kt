package com.kidscloud.app.lan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LanModelsTest {

    @Test
    fun privateIpv4Ranges() {
        assertTrue(LanAddressRules.isPrivateIpv4("192.168.1.1"))
        assertTrue(LanAddressRules.isPrivateIpv4("10.0.0.1"))
        assertTrue(LanAddressRules.isPrivateIpv4("172.16.5.4"))
        assertTrue(LanAddressRules.isPrivateIpv4("172.31.255.254"))
        assertTrue(LanAddressRules.isPrivateIpv4("169.254.1.1"))
        assertTrue(LanAddressRules.isPrivateIpv4("127.0.0.1"))
        assertFalse(LanAddressRules.isPrivateIpv4("172.32.0.1"))
        assertFalse(LanAddressRules.isPrivateIpv4("172.15.0.1"))
        assertFalse(LanAddressRules.isPrivateIpv4("8.8.8.8"))
        assertFalse(LanAddressRules.isPrivateIpv4("256.1.1.1"))
    }

    @Test
    fun privateIpv6Ranges() {
        assertTrue(LanAddressRules.isPrivateIpv6("::1"))
        assertTrue(LanAddressRules.isPrivateIpv6("fc00::1"))
        assertTrue(LanAddressRules.isPrivateIpv6("fd12:3456::1"))
        assertTrue(LanAddressRules.isPrivateIpv6("fe80::1"))
        assertTrue(LanAddressRules.isPrivateIpv6("::ffff:192.168.1.1"))
        assertFalse(LanAddressRules.isPrivateIpv6("2001:4860:4860::8888"))
    }

    @Test
    fun normalizeAndBaseUrl() {
        assertEquals("192.168.1.1", LanAddressRules.normalizeHost("http://192.168.1.1:8080/cgi-bin/api?op=status"))
        assertEquals("192.168.1.1", LanAddressRules.normalizeHost(" 192.168.1.1 "))
        assertEquals("http://192.168.1.1:8080", LanAddressRules.baseUrl("192.168.1.1:8080"))
        assertEquals("http://10.0.0.1:8080", LanAddressRules.baseUrl("http://10.0.0.1/cgi-bin/api"))
    }

    @Test
    fun allowedTargetRequiresAllConditions() {
        assertTrue(LanAddressRules.isAllowedTarget("192.168.1.1", wifiConnected = true, userEnabled = true, paired = true))
        assertFalse(LanAddressRules.isAllowedTarget("192.168.1.1", wifiConnected = false, userEnabled = true, paired = true))
        assertFalse(LanAddressRules.isAllowedTarget("192.168.1.1", wifiConnected = true, userEnabled = false, paired = true))
        assertFalse(LanAddressRules.isAllowedTarget("192.168.1.1", wifiConnected = true, userEnabled = true, paired = false))
        assertFalse(LanAddressRules.isAllowedTarget("8.8.8.8", wifiConnected = true, userEnabled = true, paired = true))
    }

    @Test
    fun commandIdsCountAsValid() {
        val id = LanCommandIds.newId()
        assertEquals(16, id.length)
        assertTrue(LanCommandIds.isValid(id))
        assertFalse(LanCommandIds.isValid("XYZ"))
        assertFalse(LanCommandIds.isValid("1234"))
    }

    @Test
    fun tokenAndPairKeyValidation() {
        assertTrue(LanTokenRules.isValidToken("a".repeat(32)))
        assertTrue(LanTokenRules.isValidToken("0123456789abcdef0123456789abcdef"))
        assertFalse(LanTokenRules.isValidToken("short"))
        assertFalse(LanTokenRules.isValidToken("z".repeat(32)))
        assertTrue(LanTokenRules.isValidPairKey("ABC-123_456"))
        assertFalse(LanTokenRules.isValidPairKey("bad key with spaces"))
        assertFalse(LanTokenRules.isValidPairKey("short"))
    }

    @Test
    fun fallbackOnlyForTransportErrors() {
        assertTrue(LanFallbackPolicy.shouldFallback(LanErrorKind.NETWORK))
        assertTrue(LanFallbackPolicy.shouldFallback(LanErrorKind.TIMEOUT))
        assertTrue(LanFallbackPolicy.shouldFallback(LanErrorKind.UNAVAILABLE))
        assertTrue(LanFallbackPolicy.shouldFallback(LanErrorKind.BAD_RESPONSE))
        assertFalse(LanFallbackPolicy.shouldFallback(LanErrorKind.UNAUTHORIZED))
        assertFalse(LanFallbackPolicy.shouldFallback(LanErrorKind.FORBIDDEN))
        assertFalse(LanFallbackPolicy.shouldFallback(LanErrorKind.RATE_LIMITED))
        assertFalse(LanFallbackPolicy.shouldFallback(LanErrorKind.BAD_REQUEST))
        assertFalse(LanFallbackPolicy.shouldFallback(LanErrorKind.INVALID_TARGET))
    }

    @Test
    fun errorTextIncludesFirmwareUnsupported() {
        assertTrue(LanErrorText.describeCode(1002).contains("固件版本不支持"))
        assertEquals("执行成功", LanErrorText.describeCode(0))
        assertTrue(LanErrorText.describeHttp(401, "").contains("重新配对"))
        assertTrue(LanErrorText.describeHttp(429, "").contains("频繁"))
    }

    @Test
    fun transportLabels() {
        assertEquals("局域网直连", LanFallbackPolicy.label(LanTransport.LAN))
        assertEquals("云端", LanFallbackPolicy.label(LanTransport.CLOUD))
        assertEquals("未连接", LanFallbackPolicy.label(LanTransport.NONE))
    }
}
