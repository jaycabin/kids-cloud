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
    fun s08DomainLookalikesAreNotPrivate() {
        // S08：fc/fd/fe80 前缀域名绝不能被当成私网地址
        assertFalse(LanAddressRules.isPrivateHost("fc.example.com"))
        assertFalse(LanAddressRules.isPrivateHost("fd.example.com"))
        assertFalse(LanAddressRules.isPrivateHost("fe80.example.com"))
        assertFalse(LanAddressRules.isPrivateHost("fc00.local"))
        assertFalse(LanAddressRules.isPrivateHost("fd-router.lan"))
        assertTrue(LanAddressRules.isPrivateHost("fd00::1"))
        assertTrue(LanAddressRules.isPrivateHost("[fe80::1]"))
        assertFalse(LanAddressRules.isPrivateHost("2001:4860:4860::8888"))
    }

    @Test
    fun ipv6BaseUrlIsBracketed() {
        assertEquals("http://[fd00::1]:8080", LanAddressRules.baseUrl("fd00::1"))
        assertEquals("http://[fe80::1]:8080", LanAddressRules.baseUrl("http://[fe80::1]/cgi-bin/api"))
        assertEquals("fd00::1", LanAddressRules.normalizeHost("[fd00::1]:8080"))
    }

    @Test
    fun pairingBookUpsertsAndSelectsByDevice() {
        val a = LanPairing("a".repeat(32), "KIDS-AAA", "192.168.1.1", true)
        val b = LanPairing("b".repeat(32), "KIDS-BBB", "192.168.2.1", true)
        var book = LanPairingBook().upsert(a, makeActive = true)
        book = book.upsert(b, makeActive = true)
        assertEquals(2, book.pairings.size)
        assertEquals("KIDS-BBB", book.active()?.deviceId)
        // S07：按目标精确取，未配对返回 null（不回退到其他设备）
        assertEquals("KIDS-AAA", book.byDevice("KIDS-AAA")?.deviceId)
        assertEquals(null, book.byDevice("KIDS-CCC"))
        // 切换当前不丢其他配对/token
        book = book.select("KIDS-AAA")
        assertEquals("KIDS-AAA", book.active()?.deviceId)
        assertEquals("b".repeat(32), book.byDevice("KIDS-BBB")?.token)
        // 停用/解除不影响其他设备；解除当前设备自动回退
        book = book.setEnabled("KIDS-BBB", false)
        assertTrue(book.byDevice("KIDS-AAA")?.enabled == true)
        assertFalse(book.byDevice("KIDS-BBB")?.enabled == true)
        book = book.remove("KIDS-AAA")
        assertEquals("KIDS-BBB", book.active()?.deviceId)
        assertEquals(1, book.pairings.size)
    }

    @Test
    fun legacySinglePairingUpsertKeepsTokenAndDeduplicates() {
        val legacy = LanPairing("c".repeat(32), "KIDS-OLD", "10.0.0.1", true)
        val migrated = LanPairingBook().upsert(legacy, makeActive = true)
        assertEquals(1, migrated.pairings.size)
        assertEquals("c".repeat(32), migrated.active()?.token)
        val again = migrated.upsert(legacy.copy(enabled = false), makeActive = false)
        assertEquals(1, again.pairings.size)
        assertEquals("c".repeat(32), again.active()?.token)
        assertEquals("10.0.0.1", again.active()?.baseHost)
        assertFalse(again.active()?.enabled == true)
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
        // S09：401 清该设备配对后允许回退云端
        assertTrue(LanFallbackPolicy.shouldFallback(LanErrorKind.UNAUTHORIZED))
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
