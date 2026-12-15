package com.kidscloud.app.v2

/**
 * N27 修改密码纯逻辑（JVM 单测：PasswordChangeRulesTest）：
 * - 新密码：10–128 位，且同时包含字母（A–Z/a–z）与数字；
 * - 两次输入一致、新旧密码不同；
 * - 服务端错误（401 invalid_credentials / 400 weak_password / 网络等）→ 家长能懂的人话。
 */
object PasswordChangeRules {

    const val MIN_LENGTH = 10
    const val MAX_LENGTH = 128
    const val SUCCESS_MESSAGE = "密码已修改，请重新登录"

    fun strengthError(password: String): String? = when {
        password.isEmpty() -> "请输入新密码"
        password.length < MIN_LENGTH -> "新密码至少 10 位，且同时包含字母和数字"
        password.length > MAX_LENGTH -> "新密码过长（最多 128 位）"
        !containsLetter(password) || !containsDigit(password) -> "新密码至少 10 位，且同时包含字母和数字"
        else -> null
    }

    /** 返回第一条校验错误；null=通过。顺序：旧密码非空 → 新密码强度 → 两次一致 → 新旧不同。 */
    fun validate(oldPassword: String, newPassword: String, confirmPassword: String): String? = when {
        oldPassword.isEmpty() -> "请输入旧密码"
        else -> strengthError(newPassword)
            ?: if (confirmPassword != newPassword) "两次输入的新密码不一致"
            else if (newPassword == oldPassword) "新密码不能与旧密码相同"
            else null
    }

    /** 登录态失效（需清会话重新登录）；旧密码错误（invalid_credentials）不属于登录失效。 */
    fun shouldReauthenticate(kindName: String?, serverCode: String?): Boolean =
        kindName?.uppercase() == "UNAUTHORIZED" && serverCode != "invalid_credentials"

    fun errorMessage(kindName: String?, serverCode: String?): String = when {
        kindName?.uppercase() == "UNAUTHORIZED" && serverCode == "invalid_credentials" -> "旧密码不正确，请重新输入"
        kindName?.uppercase() == "UNAUTHORIZED" -> "登录已过期，请重新登录"
        kindName?.uppercase() == "BAD_REQUEST" && serverCode == "weak_password" ->
            "新密码不符合要求：至少 10 位，且同时包含字母和数字"
        kindName?.uppercase() == "BAD_REQUEST" -> "请填写正确的旧密码和新密码"
        kindName?.uppercase() == "RATE_LIMITED" -> "尝试次数太多，请稍后再试"
        kindName?.uppercase() == "NETWORK" || kindName?.uppercase() == "TIMEOUT" -> "网络不稳定，请检查网络后重试"
        kindName?.uppercase() == "TLS" -> "安全连接失败，请检查网络后重试"
        kindName?.uppercase() == "SERVER_ERROR" -> "服务暂时不可用，请稍后再试"
        else -> "修改失败，请稍后重试"
    }

    private fun containsLetter(value: String): Boolean = value.any { it in 'a'..'z' || it in 'A'..'Z' }
    private fun containsDigit(value: String): Boolean = value.any { it in '0'..'9' }
}
