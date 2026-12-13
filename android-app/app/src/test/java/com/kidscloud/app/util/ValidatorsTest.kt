package com.kidscloud.app.util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 字段格式校验单测（契约 §0/§3.2/§6.2）：user_id/device_id 3–64、bind_code 6 位、action 正则。
 * 运行：`./gradlew testDebugUnitTest`（本仓库开发机无 JDK，未执行）。
 */
class ValidatorsTest {

    @Test
    fun `合法 user_id 与 device_id`() {
        assertTrue(Validators.isValidUserId("13800000000"))
        assertTrue(Validators.isValidUserId("parent_A-1"))
        assertTrue(Validators.isValidDeviceId("KIDS-TEST01"))
        assertNull(Validators.userIdError("parent_1"))
        assertNull(Validators.deviceIdError("KIDS-TEST01"))
    }

    @Test
    fun `非法 user_id 与 device_id`() {
        assertFalse(Validators.isValidUserId("ab"))                     // 过短
        assertFalse(Validators.isValidUserId("has space"))              // 空格
        assertFalse(Validators.isValidUserId("kids/01"))                // 斜杠（主题注入）
        assertFalse(Validators.isValidDeviceId("设备"))                  // 非 ASCII
        assertFalse(Validators.isValidDeviceId("a".repeat(65)))         // 过长
        assertTrue(Validators.deviceIdError("kids/01") != null)
    }

    @Test
    fun `bind_code 必须是 6 位数字`() {
        assertTrue(Validators.isValidBindCode("123456"))
        assertNull(Validators.bindCodeError("000000"))
        assertFalse(Validators.isValidBindCode("12345"))
        assertFalse(Validators.isValidBindCode("1234567"))
        assertFalse(Validators.isValidBindCode("abcdef"))
        assertTrue(Validators.bindCodeError("abc") != null)
    }

    @Test
    fun `action 只能是契约正则内的短字符串`() {
        assertTrue(Validators.isValidAction("net.block"))
        assertTrue(Validators.isValidAction("quiz.unlock"))
        assertTrue(Validators.isValidAction("net.whitelist.set"))
        assertFalse(Validators.isValidAction("NET.BLOCK"))              // 大写
        assertFalse(Validators.isValidAction("net block"))              // 空格
        assertFalse(Validators.isValidAction("1net.block"))             // 数字开头
        assertFalse(Validators.isValidAction("a".repeat(33)))           // >32
    }

    @Test
    fun `登录密码只做非空与长度校验`() {
        assertNull(Validators.passwordError("secret123"))
        assertEquals("请输入登录密码", Validators.passwordError(""))
        assertEquals("密码过长", Validators.passwordError("x".repeat(257)))
    }

    @Test
    fun `CIDR 支持 IPv4-IPv6 与前缀范围（与 router-agent 对齐）`() {
        assertTrue(Validators.isValidCidr("203.0.113.7"))
        assertTrue(Validators.isValidCidr("0.0.0.0/0"))
        assertTrue(Validators.isValidCidr("203.0.113.0/24"))
        assertTrue(Validators.isValidCidr("1.2.3.4/32"))
        assertTrue(Validators.isValidCidr("2001:db8::1"))
        assertTrue(Validators.isValidCidr("2001:db8::/32"))
        assertTrue(Validators.isValidCidr("::1"))
        assertTrue(Validators.isValidCidr("::"))
        assertTrue(Validators.isValidCidr("fe80::1/128"))
    }

    @Test
    fun `CIDR 拒绝域名与越界-非法形式`() {
        assertFalse(Validators.isValidCidr("example.com"))              // 白名单只支持 IP/CIDR
        assertFalse(Validators.isValidCidr("1.2.3.4/33"))               // IPv4 前缀 >32
        assertFalse(Validators.isValidCidr("256.1.1.1"))                // 越界八位组
        assertFalse(Validators.isValidCidr("2001:db8::/129"))           // IPv6 前缀 >128
        assertFalse(Validators.isValidCidr("1::2::3"))                  // 多个 ::
        assertFalse(Validators.isValidCidr("1.2.3.4//24"))              // 多个 /
        assertFalse(Validators.isValidCidr("1.2.3"))                    // 缺八位组
        assertFalse(Validators.isValidCidr(""))                         // 空
        assertFalse(Validators.isValidCidr("203.0.113.7 /24"))          // 空格
    }
}
