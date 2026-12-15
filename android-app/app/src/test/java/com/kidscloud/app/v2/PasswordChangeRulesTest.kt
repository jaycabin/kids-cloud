package com.kidscloud.app.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PasswordChangeRulesTest {

    @Test
    fun acceptsStrongDifferentPasswords() {
        assertNull(PasswordChangeRules.validate("OldPass123!", "NewPass1234", "NewPass1234"))
        assertNull(PasswordChangeRules.strengthError("abcdefghij1"))
        assertNull(PasswordChangeRules.strengthError("ABCDEFGHIJ1"))
        assertEquals("密码已修改，请重新登录", PasswordChangeRules.SUCCESS_MESSAGE)
    }

    @Test
    fun rejectsOldOrNewEmptyAndShortPasswords() {
        assertEquals("请输入旧密码", PasswordChangeRules.validate("", "NewPass1234", "NewPass1234"))
        assertEquals("请输入新密码", PasswordChangeRules.validate("OldPass123!", "", ""))
        assertTrue(PasswordChangeRules.strengthError("Abcdefg12").orEmpty().contains("至少 10 位"))
        assertTrue(PasswordChangeRules.strengthError("abcdefghijk").orEmpty().contains("字母和数字"))
        assertTrue(PasswordChangeRules.strengthError("1234567890").orEmpty().contains("字母和数字"))
        // 后端规则为 A-Z/a-z；中文不算字母
        assertTrue(PasswordChangeRules.strengthError("密码密码密码密码12").orEmpty().contains("字母和数字"))
        assertTrue(PasswordChangeRules.strengthError("A1" + "a".repeat(130)).orEmpty().contains("过长"))
    }

    @Test
    fun rejectsMismatchAndSameAsOld() {
        assertEquals("两次输入的新密码不一致", PasswordChangeRules.validate("OldPass123!", "NewPass1234", "NewPass12345"))
        assertEquals("新密码不能与旧密码相同", PasswordChangeRules.validate("NewPass1234", "NewPass1234", "NewPass1234"))
    }

    @Test
    fun mapsServerErrorsToHumanMessages() {
        assertEquals("旧密码不正确，请重新输入", PasswordChangeRules.errorMessage("UNAUTHORIZED", "invalid_credentials"))
        assertEquals("登录已过期，请重新登录", PasswordChangeRules.errorMessage("UNAUTHORIZED", "invalid_token"))
        assertTrue(PasswordChangeRules.errorMessage("BAD_REQUEST", "weak_password").contains("至少 10 位"))
        assertEquals("尝试次数太多，请稍后再试", PasswordChangeRules.errorMessage("RATE_LIMITED", "locked"))
        assertEquals("网络不稳定，请检查网络后重试", PasswordChangeRules.errorMessage("NETWORK", null))
        assertEquals("网络不稳定，请检查网络后重试", PasswordChangeRules.errorMessage("TIMEOUT", null))
        assertEquals("修改失败，请稍后重试", PasswordChangeRules.errorMessage("UNKNOWN", null))
    }

    @Test
    fun onlyExpiredTokenRequiresReauth() {
        assertFalse(PasswordChangeRules.shouldReauthenticate("UNAUTHORIZED", "invalid_credentials"))
        assertTrue(PasswordChangeRules.shouldReauthenticate("UNAUTHORIZED", "invalid_token"))
        assertTrue(PasswordChangeRules.shouldReauthenticate("UNAUTHORIZED", null))
        assertFalse(PasswordChangeRules.shouldReauthenticate("BAD_REQUEST", "weak_password"))
        assertFalse(PasswordChangeRules.shouldReauthenticate("NETWORK", null))
    }
}
