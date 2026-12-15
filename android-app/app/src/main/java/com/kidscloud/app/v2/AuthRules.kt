package com.kidscloud.app.v2

/**
 * 批次12 邮箱认证纯逻辑（JVM 单测：AuthRulesTest）：
 * 邮箱/验证码/密码前端校验、身份字段选择（邮箱或老账号 user_id）、
 * 验证码倒计时文案、服务端错误码（email_exists/email_not_configured/invalid_code/code_expired/
 * weak_password/rate_limited 等）→ 家长能懂的人话。
 */
object AuthRules {

    const val RESEND_DEFAULT_SECONDS = 60L
    const val CODE_LENGTH = 6
    private const val EMAIL_MAX = 254
    private val EMAIL_REGEX = Regex("^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$")

    fun isEmail(value: String): Boolean {
        val v = value.trim()
        return v.length in 6..EMAIL_MAX && EMAIL_REGEX.matches(v)
    }

    fun emailError(email: String): String? = when {
        email.isBlank() -> "请输入邮箱"
        !isEmail(email) -> "请输入正确的邮箱地址"
        else -> null
    }

    fun codeError(code: String): String? = when {
        code.isBlank() -> "请输入验证码"
        !Regex("^\\d{6}$").matches(code.trim()) -> "请输入 6 位数字验证码"
        else -> null
    }

    /** 登录身份字段：含 @ 视为邮箱，否则为老账号 user_id（兼容 parenttest）。 */
    fun identityField(identifier: String): String =
        if (identifier.trim().contains('@')) "email" else "user_id"

    fun registerError(email: String, code: String, password: String, confirmPassword: String): String? =
        emailError(email) ?: codeError(code) ?: PasswordChangeRules.strengthError(password)
            ?: if (confirmPassword != password) "两次输入的密码不一致" else null

    fun resetError(email: String, code: String, newPassword: String, confirmPassword: String): String? =
        emailError(email) ?: codeError(code) ?: PasswordChangeRules.strengthError(newPassword)
            ?: if (confirmPassword != newPassword) "两次输入的密码不一致" else null

    /** 验证码倒计时：服务端 resend_after 缺省 60s，限制 1–300s。 */
    fun normalizeCountdown(resendAfterSeconds: Long?): Long =
        (resendAfterSeconds ?: RESEND_DEFAULT_SECONDS).coerceIn(1L, 300L)

    fun resendLabel(secondsLeft: Long): String =
        if (secondsLeft > 0L) "重新获取（" + secondsLeft + "s）" else "获取验证码"

    fun friendlyError(kindName: String?, serverCode: String?, retryAfterSeconds: Long? = null): String {
        val kind = kindName?.uppercase().orEmpty()
        val code = serverCode.orEmpty()
        return when {
            code == "email_exists" -> "这个邮箱已经注册过，请直接登录或找回密码"
            code == "email_not_configured" -> "邮件服务暂时不可用，请稍后再试或联系客服"
            code == "email_send_failed" -> "验证码邮件发送失败，请稍后重试"
            code == "invalid_code" -> "验证码不正确，请重新输入"
            code == "code_expired" -> "验证码已过期，请重新获取"
            code == "weak_password" -> "密码至少 10 位，且同时包含字母和数字"
            code == "invalid_credentials" -> "邮箱或密码不正确"
            code == "rate_limited" || kind == "RATE_LIMITED" -> {
                val wait = retryAfterSeconds?.takeIf { it > 0L }
                if (wait != null) "操作太频繁，请 " + wait + " 秒后再试" else "操作太频繁，请稍后再试"
            }
            kind == "UNAUTHORIZED" -> "登录状态已过期，请重新登录"
            kind == "NETWORK" || kind == "TIMEOUT" -> "网络不稳定，请检查网络后重试"
            kind == "TLS" -> "安全连接失败，请检查网络后重试"
            kind == "BAD_REQUEST" -> "请检查填写内容后重试"
            kind == "SERVER_ERROR" -> "服务暂时不可用，请稍后再试"
            else -> "操作失败，请稍后重试"
        }
    }
}
