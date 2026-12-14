package com.kidscloud.app.lan

import android.content.Context
import org.json.JSONObject

/**
 * 局域网直连控制器（T63/M3 多设备）：配对、状态缓存、按目标设备指令、令牌失效处理、模式标识。
 *
 * - 多配对：每台路由器按 deviceId 保存 token/host/开关；active 仅用于设置页默认与 LAN-only 展示排序；
 * - S07：`canAttempt/execute` 必须按 **目标 deviceId** 精确命中配对；未配对/不匹配绝不借用其他设备 token；
 * - S09：401 只清除该目标设备配对（不影响其他 LAN 设备与云端会话），由 TransportRouter 决定回退云端；
 * - 不保存/不打印 pair_key 与 token。
 */
object LanController {

    private var initialized = false
    private var client: LanApiClient? = null
    private var book: LanPairingBook = LanPairingBook()
    private var statuses: MutableMap<String, LanStatus> = LinkedHashMap()
    private val lock = Any()

    fun init(context: Context) {
        synchronized(lock) {
            if (initialized) return
            initialized = true
            client = LanApiClient(context)
            book = LanTokenStore.loadBook(context)
        }
    }

    fun pairings(context: Context): List<LanPairing> {
        init(context)
        synchronized(lock) { return book.pairings }
    }

    fun activeDeviceId(context: Context): String? {
        init(context)
        synchronized(lock) { return book.active()?.deviceId }
    }

    /** 当前选中/默认配对（设置页展示、单设备兼容）。 */
    fun currentPairing(context: Context): LanPairing? {
        init(context)
        synchronized(lock) { return book.active() }
    }

    /** S07：按目标设备精确取配对（不存在返回 null，绝不回退到其他设备）。 */
    fun currentPairing(context: Context, deviceId: String): LanPairing? {
        init(context)
        synchronized(lock) { return book.byDevice(deviceId) }
    }

    fun isPaired(context: Context): Boolean = pairings(context).isNotEmpty()

    /** 是否至少一台 LAN 设备启用（LAN-only 入口判断）。 */
    fun isEnabled(context: Context): Boolean {
        init(context)
        synchronized(lock) { return book.hasEnabled() }
    }

    fun isEnabled(context: Context, deviceId: String): Boolean =
        currentPairing(context, deviceId)?.enabled == true

    fun enabledCount(context: Context): Int {
        init(context)
        synchronized(lock) { return book.enabledCount() }
    }

    fun cachedStatus(): LanStatus? = cachedStatus(activeDeviceIdOrEmpty())

    fun cachedStatus(deviceId: String): LanStatus? = synchronized(lock) { statuses[deviceId] }

    fun cachedStatuses(): Map<String, LanStatus> = synchronized(lock) { LinkedHashMap(statuses) }

    private fun activeDeviceIdOrEmpty(): String {
        synchronized(lock) { return book.active()?.deviceId.orEmpty() }
    }

    fun preferredHost(context: Context): String? {
        val stored = currentPairing(context)?.baseHost
        if (!stored.isNullOrBlank()) return stored
        return LanNetwork.gatewayIp(context)
    }

    /** 配对（阻塞 IO）。成功保存到多配对簿并设为当前；保留其他已配对设备。 */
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
        val saved = LanPairing(result.token, result.deviceId, host, enabled = true)
        val updated = synchronized(lock) {
            book = book.upsert(saved, makeActive = true)
            statuses.remove(result.deviceId)
            book
        }
        LanTokenStore.saveBook(context, updated)
        return result
    }

    /**
     * 测试连接/刷新单台状态；deviceId=null 取当前设备。
     * 失败返回 null 并保留旧缓存（不改变配对/token）。
     */
    fun refreshStatus(context: Context, deviceId: String? = null): LanStatus? {
        init(context)
        val target = deviceId ?: activeDeviceIdOrEmpty()
        val pairing = synchronized(lock) { book.byDevice(target) } ?: return null
        if (!LanNetwork.isOnHomeWifi(context) || !LanAddressRules.isPrivateHost(pairing.baseHost)) return null
        return try {
            val status = client?.status(pairing.baseHost, pairing.token) ?: return null
            synchronized(lock) { statuses[pairing.deviceId] = status }
            status
        } catch (_: LanApiException) {
            null
        }
    }

    /** 刷新所有已启用配对的状态（LAN-only 多设备首页/管理页）；单台失败不影响其他。 */
    fun refreshAllStatuses(context: Context): Map<String, LanStatus> {
        init(context)
        val targets = synchronized(lock) { book.pairings.filter { it.enabled } }
        if (!LanNetwork.isOnHomeWifi(context)) return cachedStatuses()
        val result = LinkedHashMap<String, LanStatus>()
        targets.forEach { pairing ->
            if (LanNetwork.isOnHomeWifi(context) && LanAddressRules.isPrivateHost(pairing.baseHost)) {
                try {
                    client?.status(pairing.baseHost, pairing.token)?.let { result[pairing.deviceId] = it }
                } catch (_: LanApiException) {
                    // 单台不可达：保留由 UI 显示“不可达”
                }
            }
        }
        synchronized(lock) {
            statuses = LinkedHashMap(result)
        }
        return result
    }

    /**
     * S07：仅向目标设备对应的配对下发；`deviceId` 不匹配/未配对一律拒绝，不发其他设备 token。
     */
    @Throws(LanApiException::class)
    fun execute(
        context: Context,
        deviceId: String,
        action: String,
        params: JSONObject?,
        commandId: String,
    ): LanCommandAck {
        init(context)
        val target = synchronized(lock) { book.byDevice(deviceId) }
            ?: throw LanApiException(LanErrorKind.UNAUTHORIZED, "目标设备未配对局域网直连")
        if (!target.enabled) throw LanApiException(LanErrorKind.FORBIDDEN, "该设备的局域网直连已关闭")
        if (!LanAddressRules.isAllowedTarget(target.baseHost, LanNetwork.isOnHomeWifi(context), target.enabled, true)) {
            throw LanApiException(LanErrorKind.NETWORK, "当前不在家庭 Wi-Fi 或地址不是私网，无法局域网直连")
        }
        if (!LanCommandIds.isValid(commandId)) {
            throw LanApiException(LanErrorKind.BAD_REQUEST, "指令 id 非法")
        }
        val ack = client?.cmd(target.baseHost, target.token, target.deviceId, action, params, commandId)
            ?: throw LanApiException(LanErrorKind.UNAVAILABLE, "局域网客户端未初始化")
        if (ack.deviceId != deviceId) {
            throw LanApiException(LanErrorKind.BAD_RESPONSE, "局域网回执设备不匹配，已拒绝")
        }
        return ack
    }

    fun setEnabled(context: Context, deviceId: String, enabled: Boolean) {
        val updated = synchronized(lock) {
            init(context)
            val next = book.setEnabled(deviceId, enabled)
            if (next.pairings.none { it.deviceId == deviceId }) book
            else {
                book = next
                if (!enabled) statuses.remove(deviceId)
                next
            }
        }
        LanTokenStore.saveBook(context, updated)
    }

    /** 设为当前（设置页“使用/切换”）；不存在返回 false。 */
    fun setActive(context: Context, deviceId: String): Boolean {
        init(context)
        val updated = synchronized(lock) {
            if (book.byDevice(deviceId) == null) return false
            book = book.select(deviceId)
            book
        }
        LanTokenStore.saveBook(context, updated)
        return true
    }

    /** 解除配对：指定 deviceId 或当前设备；其余设备与 token 保留。 */
    fun forget(context: Context, deviceId: String? = null) {
        init(context)
        val target = deviceId ?: activeDeviceIdOrEmpty()
        if (target.isBlank()) return
        val updated = synchronized(lock) {
            book = book.remove(target)
            statuses.remove(target)
            book
        }
        LanTokenStore.remove(context, target)
        // 兜底：确保磁盘与内存一致（含 active 回退）。
        LanTokenStore.saveBook(context, updated)
    }

    fun forgetAll(context: Context) {
        LanTokenStore.clear(context)
        synchronized(lock) {
            book = LanPairingBook()
            statuses = LinkedHashMap()
        }
    }

    /** S09：401 仅清除目标设备配对（其他 LAN 设备与云端登录不受影响），由 Router 回退云端或提示重配。 */
    fun onTokenInvalid(context: Context, deviceId: String) {
        forget(context, deviceId)
    }

    /** 旧调用兼容（无目标设备时清当前设备）。 */
    fun onTokenInvalid(context: Context) {
        forget(context, null)
    }

    /** S07：目标设备必须精确配对 + 启用 + 家庭 Wi-Fi + 私网；status 缺失也不放行其他 deviceId。 */
    fun canAttempt(context: Context, deviceId: String): Boolean {
        init(context)
        val current = synchronized(lock) { book.byDevice(deviceId) } ?: return false
        if (!current.enabled || !LanNetwork.isOnHomeWifi(context)) return false
        if (!LanAddressRules.isPrivateHost(current.baseHost)) return false
        return true
    }

    fun anyCanAttempt(context: Context): Boolean {
        init(context)
        val current = synchronized(lock) { book.pairings.filter { it.enabled } }
        if (current.isEmpty() || !LanNetwork.isOnHomeWifi(context)) return false
        return current.any { LanAddressRules.isPrivateHost(it.baseHost) }
    }

    fun label(context: Context): String = when {
        anyCanAttempt(context) -> "局域网直连"
        com.kidscloud.app.v2.V2RealRepository.hasSession(context) -> "云端"
        else -> "未连接"
    }
}
