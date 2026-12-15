package com.kidscloud.app.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthRulesTest {

    @Test
    fun emailValidation() {
        assertTrue(AuthRules.isEmail("parent@example.com"))
        assertTrue(AuthRules.isEmail("a.b+c@sub.example.cn"))
        assertFalse(AuthRules.isEmail("parent"))
        assertFalse(AuthRules.isEmail("parent@"))
        assertFalse(AuthRules.isEmail("parent@example"))
        assertEquals("请输入邮箱", AuthRules.emailError(""))
        assertEquals("请输入正确的邮箱地址", AuthRules.emailError("bad"))
        assertNull(AuthRules.emailError("parent@example.com"))
    }

    @Test
    fun identityFieldSupportsEmailAndLegacyUserId() {
        assertEquals("email", AuthRules.identityField("parent@example.com"))
        assertEquals("email", AuthRules.identityField("  parent@example.com "))
        assertEquals("user_id", AuthRules.identityField("parenttest"))
        assertEquals("user_id", AuthRules.identityField("parent_test-01"))
        assertEquals("user_id", AuthRules.identityField(""))
    }

    @Test
    fun codeValidation() {
        assertNull(AuthRules.codeError("123456"))
        assertEquals("请输入验证码", AuthRules.codeError(""))
        assertEquals("请输入 6 位数字验证码", AuthRules.codeError("12345"))
        assertEquals("请输入 6 位数字验证码", AuthRules.codeError("12345a"))
        assertEquals("请输入 6 位数字验证码", AuthRules.codeError("1234567"))
    }

    @Test
    fun registerAndResetValidationOrder() {
        assertEquals("请输入邮箱", AuthRules.registerError("", "", "", ""))
        assertEquals("请输入验证码", AuthRules.registerError("a@b.com", "", "Passw0rd123", "Passw0rd123"))
        assertTrue(AuthRules.registerError("a@b.com", "123456", "short", "short")!!.contains("至少 10 位"))
        assertEquals("两次输入的密码不一致", AuthRules.registerError("a@b.com", "123456", "Passw0rd123", "Passw0rd124"))
        assertNull(AuthRules.registerError("a@b.com", "123456", "Passw0rd123", "Passw0rd123"))
        assertEquals("两次输入的密码不一致", AuthRules.resetError("a@b.com", "123456", "Passw0rd123", "x"))
        assertNull(AuthRules.resetError("a@b.com", "123456", "Passw0rd123", "Passw0rd123"))
    }

    @Test
    fun friendlyErrorMapsEmailCodes() {
        assertTrue(AuthRules.friendlyError("CONFLICT", "email_exists").contains("已经注册过"))
        assertTrue(AuthRules.friendlyError("SERVER_ERROR", "email_not_configured").contains("邮件服务暂时不可用"))
        assertTrue(AuthRules.friendlyError("SERVER_ERROR", "email_send_failed").contains("发送失败"))
        assertEquals("验证码不正确，请重新输入", AuthRules.friendlyError("BAD_REQUEST", "invalid_code"))
        assertEquals("验证码已过期，请重新获取", AuthRules.friendlyError("BAD_REQUEST", "code_expired"))
        assertTrue(AuthRules.friendlyError("BAD_REQUEST", "weak_password").contains("至少 10 位"))
        assertEquals("邮箱或密码不正确", AuthRules.friendlyError("UNAUTHORIZED", "invalid_credentials"))
    }

    @Test
    fun friendlyErrorMapsRateLimitAndNetwork() {
        assertEquals("操作太频繁，请 60 秒后再试", AuthRules.friendlyError("RATE_LIMITED", null, 60L))
        assertEquals("操作太频繁，请稍后再试", AuthRules.friendlyError("RATE_LIMITED", "rate_limited"))
        assertEquals("网络不稳定，请检查网络后重试", AuthRules.friendlyError("NETWORK", null))
        assertEquals("网络不稳定，请检查网络后重试", AuthRules.friendlyError("TIMEOUT", null))
        assertEquals("服务暂时不可用，请稍后再试", AuthRules.friendlyError("SERVER_ERROR", null))
        assertEquals("操作失败，请稍后重试", AuthRules.friendlyError("UNKNOWN", null))
    }

    @Test
    fun countdownAndResendLabel() {
        assertEquals(60L, AuthRules.normalizeCountdown(null))
        assertEquals(30L, AuthRules.normalizeCountdown(30L))
        assertEquals(300L, AuthRules.normalizeCountdown(999L))
        assertEquals(1L, AuthRules.normalizeCountdown(0L))
        assertEquals("获取验证码", AuthRules.resendLabel(0L))
        assertEquals("重新获取（59s）", AuthRules.resendLabel(59L))
    }
}
