package com.kidscloud.app.lan

/**
 * 局域网直连（T63）纯逻辑：私网地址校验、命令 id、错误码映射、回退策略、路由结果模型。
 *
 * 安全边界（docs/22 §1/B1）：LAN 明文仅允许 **RFC1918/链路本地/loopback 私网地址 + 家庭 Wi-Fi +
 * 用户主动开启**；公网地址绝不走 HTTP；云端 API/MQTT 仍强制 HTTPS/TLS。
 * 本文件不依赖 Android/org.json，可在 JVM 单测覆盖（LanModelsTest）。
 */
enum class LanErrorKind {
    NETWORK,
    TIMEOUT,
    UNAUTHORIZED,
    FORBIDDEN,
    RATE_LIMITED,
    BAD_REQUEST,
    UNAVAILABLE,
    BAD_RESPONSE,
    INVALID_TARGET,
}

class LanApiException(
    val kind: LanErrorKind,
    override val message: String,
    val retryAfterSeconds: Long? = null,
    cause: Throwable? = null,
) : Exception(message, cause)

enum class LanTransport { LAN, CLOUD, NONE }

data class LanPairResult(val token: String, val deviceId: String)

data class LanDeviceState(
    val state: String,
    val quizEnabled: Boolean,
    val expiresAt: Long,
    val updatedAt: Long,
)

data class LanStatus(
    val deviceId: String,
    val state: LanDeviceState,
    val gradeDefault: String,
    val fw: String,
    val model: String,
    val capabilities: List<String>,
    val lanIp: String,
    val portalEnabled: Boolean,
    val localApiEnabled: Boolean,
    val serverTime: Long,
)

data class LanCommandAck(
    val id: String,
    val deviceId: String,
    val code: Int,
    val msg: String,
    val tsSeconds: Long,
)

/** TransportRouter 统一返回（UI 展示 via/回退/固件不支持）。 */
data class RoutedCommandResult(
    val via: LanTransport,
    val succeeded: Boolean,
    val code: Int,
    val commandId: String,
    val message: String,
    val firmwareUnsupported: Boolean = false,
    val fallbackFromLan: Boolean = false,
)

object LanAddressRules {

    fun normalizeHost(input: String): String {
        var value = input.trim()
        if (value.startsWith("http://", ignoreCase = true)) value = value.substring(7)
        if (value.startsWith("https://", ignoreCase = true)) value = value.substring(8)
        value = value.substringBefore('/').substringBefore('?').substringBefore('#')
        if (value.count { it == ':' } == 1) value = value.substringBefore(':') // IPv4:port
        return value.trim().removeSurrounding("[", "]")
    }

    fun isPrivateIpv4(host: String): Boolean {
        val parts = host.split('.')
        if (parts.size != 4) return false
        val nums = parts.map { it.toIntOrNull() ?: return false }
        if (nums.any { it !in 0..255 }) return false
        val a = nums[0]
        val b = nums[1]
        return when {
            a == 10 -> true
            a == 127 -> true
            a == 169 && b == 254 -> true
            a == 172 && b in 16..31 -> true
            a == 192 && b == 168 -> true
            else -> false
        }
    }

    fun isPrivateIpv6(host: String): Boolean {
        val h = host.lowercase()
        if (h == "::1") return true
        if (h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true
        // IPv4-mapped IPv6（::ffff:192.168.x.x）
        if (h.startsWith("::ffff:")) return isPrivateIpv4(h.removePrefix("::ffff:"))
        return false
    }

    fun isPrivateHost(host: String): Boolean {
        val h = normalizeHost(host)
        if (h.isBlank() || h.any { it == ' ' || it == '/' }) return false
        return isPrivateIpv4(h) || isPrivateIpv6(h)
    }

    /** LAN 是否允许：已配对+用户开启+Wi-Fi+私网地址；公网/蜂窝/VPN 一律拒绝 HTTP。 */
    fun isAllowedTarget(
        host: String,
        wifiConnected: Boolean,
        userEnabled: Boolean,
        paired: Boolean,
    ): Boolean = paired && userEnabled && wifiConnected && isPrivateHost(host)

    fun baseUrl(host: String, port: Int = 8080): String {
        val normalized = normalizeHost(host)
        val safePort = if (port in 1..65535) port else 8080
        return "http://" + normalized + ":" + safePort
    }
}

/** 配对/令牌格式（纯逻辑）：token 为 32–64 位 hex；pair_key 8–64 位字母/数字/_-。 */
object LanTokenRules {
    private val TOKEN_REGEX = Regex("^[0-9a-fA-F]{32,64}$")

    fun isValidToken(token: String): Boolean = TOKEN_REGEX.matches(token.trim())

    fun isValidPairKey(key: String): Boolean {
        val value = key.trim()
        return value.length in 8..64 && value.all { it.isLetterOrDigit() || it == '_' || it == '-' }
    }
}

object LanCommandIds {
    private val HEX = "0123456789abcdef".toCharArray()
    private val REGEX = Regex("^[a-f0-9]{8,64}$")

    fun newId(): String {
        val bytes = ByteArray(8)
        java.security.SecureRandom().nextBytes(bytes)
        return buildString {
            bytes.forEach { b ->
                append(HEX[(b.toInt() shr 4) and 0x0F])
                append(HEX[b.toInt() and 0x0F])
            }
        }
    }

    fun isValid(id: String): Boolean = REGEX.matches(id)
}

object LanErrorText {
    fun describeCode(code: Int): String = when (code) {
        0 -> "执行成功"
        1001 -> "参数错误（APP 与路由器固件版本可能不匹配）"
        1002 -> "路由器固件版本不支持该动作（1002），请升级固件或改用云端模式"
        1003 -> "指令已过期（请检查两端时间/NTP）"
        1004 -> "设备正忙，请稍后重试"
        1005 -> "设备内部错误（请重试）"
        1006 -> "设备本地策略拒绝（无权限执行该动作）"
        else -> "未知结果码 " + code
    }

    fun describeHttp(status: Int, serverError: String?): String = when (status) {
        400 -> "请求参数无效（" + (serverError ?: "invalid_payload") + "）"
        401 -> "配对令牌无效或已过期，请重新配对"
        403 -> if (serverError == "pair_disabled") "路由器未开启本地配对（pair_key 未注入）"
        else if (serverError == "pair_denied") "配对密钥错误"
        else "无权限访问局域网 API"
        404 -> "局域网 API 不存在（固件版本不支持本地直连）"
        429 -> "请求过于频繁，请稍后重试"
        503 -> "路由器本地服务暂不可用"
        else -> "局域网请求失败（HTTP " + status + "）"
    }
}

object LanFallbackPolicy {
    /** 传输层失败/非业务错误才回退云端；业务错误（1001/1002/1006 等）不回退，避免重复执行。 */
    fun shouldFallback(kind: LanErrorKind): Boolean = when (kind) {
        LanErrorKind.NETWORK,
        LanErrorKind.TIMEOUT,
        LanErrorKind.UNAVAILABLE,
        LanErrorKind.BAD_RESPONSE,
        -> true
        LanErrorKind.UNAUTHORIZED,
        LanErrorKind.FORBIDDEN,
        LanErrorKind.RATE_LIMITED,
        LanErrorKind.BAD_REQUEST,
        LanErrorKind.INVALID_TARGET,
        -> false
    }

    fun label(via: LanTransport): String = when (via) {
        LanTransport.LAN -> "局域网直连"
        LanTransport.CLOUD -> "云端"
        LanTransport.NONE -> "未连接"
    }
}
