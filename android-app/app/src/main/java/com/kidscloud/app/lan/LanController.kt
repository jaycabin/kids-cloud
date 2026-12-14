package com.kidscloud.app.lan

import android.content.Context
import org.json.JSONObject

/**
 * 局域网直连控制器（T63 B3/B4）：配对、状态缓存、指令下发、令牌失效处理、模式标识。
 *
 * 单例内存缓存 + [LanTokenStore] 加密持久化；不保存/不打印 pair_key 与 token。
 */
object LanController {

    private var initialized = false
    private var client: LanApiClient? = null
    private var pairing: LanTokenStore.Pairing? = null
    private var lastStatus: LanStatus? = null
    private val lock = Any()

    fun init(context: Context) {
        synchronized(lock) {
            if (initialized) return
            initialized = true
            client = LanApiClient(context)
            pairing = LanTokenStore.load(context)
        }
    }

    fun currentPairing(context: Context): LanTokenStore.Pairing? {
        init(context)
        synchronized(lock) { return pairing }
    }

    fun isPaired(context: Context): Boolean = currentPairing(context) != null

    fun isEnabled(context: Context): Boolean = currentPairing(context)?.enabled == true

    fun cachedStatus(): LanStatus? = synchronized(lock) { lastStatus }

    fun preferredHost(context: Context): String? {
        val stored = currentPairing(context)?.baseHost
        if (!stored.isNullOrBlank()) return stored
        return LanNetwork.gatewayIp(context)
    }

    /** 配对（阻塞 IO；调用方用 lifecycleScope + IO）。成功保存 EncryptedSharedPreferences。 */
    @Throws(LanApiException::class)
    fun pair(context: Context, baseHost: String, pairKey: String): LanPairResult {
        init(context)
        val host = LanAddressRules.normalizeHost(baseHost)
        if (!LanAddressRules.isPrivateHost(host)) {
            throw LanApiException(LanErrorKind.INVALID_TARGET, "只允许私网路由器地址（如 192.168.x.x）")
        }
        if (!LanTokenRules.isValidPairKey(pairKey)) {
            throw LanApiException(LanErrorKind.BAD_REQUEST, "配对密钥格式不正确（8–64 位字母/数字/_-）")
        }
        val result = client?.pair(host, pairKey.trim())
            ?: throw LanApiException(LanErrorKind.UNAVAILABLE, "局域网客户端未初始化")
        val saved = LanTokenStore.Pairing(result.token, result.deviceId, host, enabled = true)
        LanTokenStore.save(context, saved)
        synchronized(lock) {
            pairing = saved
            lastStatus = null
        }
        return result
    }

    /** 测试连接/刷新状态；失败返回 null 并保留旧缓存（UI 显示“局域网不可用”）。 */
    fun refreshStatus(context: Context): LanStatus? {
        init(context)
        val current = currentPairing(context) ?: return null
        return try {
            val status = client?.status(current.baseHost, current.token) ?: return null
            synchronized(lock) { lastStatus = status }
            status
        } catch (_: LanApiException) {
            null
        }
    }

    @Throws(LanApiException::class)
    fun execute(
        context: Context,
        action: String,
        params: JSONObject?,
        commandId: String,
    ): LanCommandAck {
        init(context)
        val current = currentPairing(context)
            ?: throw LanApiException(LanErrorKind.UNAUTHORIZED, "尚未配对局域网直连")
        if (!current.enabled) throw LanApiException(LanErrorKind.FORBIDDEN, "局域网直连已关闭")
        val host = current.baseHost
        if (!LanAddressRules.isAllowedTarget(host, LanNetwork.isOnHomeWifi(context), current.enabled, true)) {
            throw LanApiException(LanErrorKind.NETWORK, "当前不在家庭 Wi-Fi 或地址不是私网，无法局域网直连")
        }
        if (!LanCommandIds.isValid(commandId)) {
            throw LanApiException(LanErrorKind.BAD_REQUEST, "指令 id 非法")
        }
        return client?.cmd(host, current.token, current.deviceId, action, params, commandId)
            ?: throw LanApiException(LanErrorKind.UNAVAILABLE, "局域网客户端未初始化")
    }

    fun setEnabled(context: Context, enabled: Boolean) {
        LanTokenStore.setEnabled(context, enabled)
        synchronized(lock) { pairing = LanTokenStore.load(context) }
    }

    fun forget(context: Context) {
        LanTokenStore.clear(context)
        synchronized(lock) {
            pairing = null
            lastStatus = null
        }
    }

    /** 401：令牌失效 → 清除配对（引导重新配对），不影响云端登录。 */
    fun onTokenInvalid(context: Context) {
        forget(context)
    }

    /** 是否满足 LAN 尝试条件（配对+开启+Wi-Fi+私网+设备匹配）。 */
    fun canAttempt(context: Context, deviceId: String): Boolean {
        val current = currentPairing(context) ?: return false
        if (!current.enabled || !LanNetwork.isOnHomeWifi(context)) return false
        if (!LanAddressRules.isPrivateHost(current.baseHost)) return false
        val status = cachedStatus()
        return status == null || status.deviceId == deviceId || current.deviceId == deviceId
    }

    fun label(context: Context): String = when {
        canAttempt(context, currentPairing(context)?.deviceId ?: "") -> "局域网直连"
        com.kidscloud.app.v2.V2RealRepository.hasSession(context) -> "云端"
        else -> "未连接"
    }
}
