package com.kidscloud.app.util

/**
 * 字段格式校验（契约 §0 术语 / §3.2 payload / §6.2 请求；参数 schema 与 router-agent 对齐）。
 *
 * 只做「格式」校验；设备是否存在、归属是否本人、绑定码是否正确一律由服务端判定，
 * APP 不根据错误差异猜测（契约 §6.2 P5 防枚举：设备不存在与码错统一 400 invalid_bind_code）。
 */
object Validators {

    /** 契约 §0：user_id / device_id 正则 ^[A-Za-z0-9_-]{3,64}$。 */
    private val USER_ID_REGEX = Regex("^[A-Za-z0-9_-]{3,64}$")
    private val DEVICE_ID_REGEX = Regex("^[A-Za-z0-9_-]{3,64}$")

    /** 契约 §0：bind_code 6 位十进制。 */
    private val BIND_CODE_REGEX = Regex("^[0-9]{6}$")

    /** 契约 §3.2：cmd id 为 8–64 位 [a-f0-9]/uuid。 */
    private val COMMAND_ID_REGEX = Regex("^[a-f0-9]{8,64}$")

    /** 契约 §3.2：action ≤32 字符，^[a-z][a-z0-9._-]*$。 */
    private val ACTION_REGEX = Regex("^[a-z][a-z0-9._-]{0,31}$")

    fun isValidUserId(value: String): Boolean = USER_ID_REGEX.matches(value)

    fun isValidDeviceId(value: String): Boolean = DEVICE_ID_REGEX.matches(value)

    fun isValidBindCode(value: String): Boolean = BIND_CODE_REGEX.matches(value)

    fun isValidCommandId(value: String): Boolean = COMMAND_ID_REGEX.matches(value)

    fun isValidAction(value: String): Boolean = ACTION_REGEX.matches(value)

    /**
     * `net.whitelist.set` 的 `cidr` 参数校验，规则与 router-agent `lib.sh:valid_cidr` 对齐：
     * - 仅 IPv4 或 IPv6 的单地址/CIDR（nftables set 不支持域名）；
     * - 长度 1–64，最多一个 `/`；
     * - IPv4 前缀 0–32，IPv6 前缀 0–128；
     * - IPv6 按冒号分组校验（至多一个 `::`，每组 ≤4 位 hex，总长 ≤39）；
     * - 不接受 IPv4-mapped（如 `::ffff:1.2.3.4`）等含点号形式（router-agent 同样拒绝）。
     *
     * 纯函数，便于 JVM 单测。
     */
    fun isValidCidr(value: String): Boolean {
        if (value.length !in 1..MAX_CIDR_LENGTH) return false
        if (value.count { it == '/' } > 1) return false

        val host = value.substringBefore('/')
        if (host.isEmpty()) return false

        val hasPrefix = value.contains('/')
        if (hasPrefix) {
            val prefixPart = value.substringAfter('/')
            if (prefixPart.isEmpty() || prefixPart.length > 3 || !prefixPart.all { it.isDigit() }) return false
            val prefix = prefixPart.toIntOrNull() ?: return false
            val maxPrefix = if (host.contains(':')) 128 else 32
            if (prefix > maxPrefix) return false
        }

        return if (host.contains(':')) isValidIpv6(host) else isValidIpv4(host)
    }

    /** 返回 null 表示通过，否则返回可直接展示给家长的文案。 */
    fun userIdError(value: String): String? = when {
        value.isBlank() -> "请输入家长账号"
        !isValidUserId(value) -> "账号格式不正确：3–64 位字母、数字、下划线或连字符"
        else -> null
    }

    fun deviceIdError(value: String): String? = when {
        value.isBlank() -> "请输入设备编号"
        !isValidDeviceId(value) -> "设备编号格式不正确：3–64 位字母、数字、下划线或连字符"
        else -> null
    }

    fun bindCodeError(value: String): String? = when {
        value.isBlank() -> "请输入 6 位绑定码"
        !isValidBindCode(value) -> "绑定码必须是 6 位数字"
        else -> null
    }

    /**
     * 登录密码只做长度/非空校验：格式/强度由服务端判定（契约 §6.1 body 上限 16 KiB），
     * 客户端不额外泄露「密码规则」信息。
     */
    fun passwordError(value: String): String? = when {
        value.isEmpty() -> "请输入登录密码"
        value.length > 256 -> "密码过长"
        else -> null
    }

    // ------------------------------------------------------------------
    // CIDR 内部实现（纯函数）
    // ------------------------------------------------------------------

    private fun isValidIpv4(value: String): Boolean {
        val parts = value.split('.')
        if (parts.size != 4) return false
        for (part in parts) {
            if (part.isEmpty() || part.length > 3) return false
            if (!part.all { it.isDigit() }) return false
            val octet = part.toIntOrNull() ?: return false
            if (octet !in 0..255) return false
        }
        return true
    }

    private fun isValidIpv6(value: String): Boolean {
        if (value.isEmpty() || value.length > MAX_IPV6_LENGTH) return false
        if (value.contains(":::")) return false
        if (!value.all { it.isDigit() || it in 'a'..'f' || it in 'A'..'F' || it == ':' }) return false

        val hasDoubleColon = value.contains("::")
        val colonCount = value.count { it == ':' }
        if (hasDoubleColon) {
            // 至多一个 "::"（拒绝 "1::2::3" 这类非法地址）
            if (value.indexOf("::") != value.lastIndexOf("::")) return false
            if (colonCount !in 2..8) return false
        } else if (colonCount != 7) {
            return false
        }

        for (group in value.split(':')) {
            if (group.length > 4) return false
            if (group.isNotEmpty() && !group.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }) {
                return false
            }
        }
        return true
    }

    /** router-agent valid_cidr 的长度上限。 */
    private const val MAX_CIDR_LENGTH = 64

    /** IPv6 文本最大长度（含 "::" 压缩形式）。 */
    private const val MAX_IPV6_LENGTH = 39
}
