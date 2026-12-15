package com.kidscloud.app.data

import android.content.Context
import com.kidscloud.app.auth.TokenStore
import com.kidscloud.app.net.ApiClient
import com.kidscloud.app.net.BindResult
import com.kidscloud.app.net.DeviceInfo
import com.kidscloud.app.net.SessionToken
import com.kidscloud.app.v2.CloudActionRequest
import com.kidscloud.app.v2.DeviceActionAck
import com.kidscloud.app.v2.EventPage
import com.kidscloud.app.v2.ServerSettings
import com.kidscloud.app.v2.TelemetrySummary

/**
 * 账号/绑定/设备数据仓库：组合 [ApiClient]（HTTP）与 [TokenStore]（加密凭据）。
 *
 * 契约 §9 的凭据关系：
 *  - API：Authorization: Bearer <JWT>（P4/P5/P6）；
 *  - MQTT：username=usr:{user_id}、password=登录密码（因此登录密码需要加密保存供 MQTT 重连使用）。
 */
class DeviceRepository(context: Context) {

    private val tokenStore: TokenStore = TokenStore.get(context.applicationContext)
    private val api: ApiClient = ApiClient(
        tokenProvider = { tokenStore.token() },
        // 正式版：登录页可配置 API 基址（默认 BuildConfig）；demo 不使用本仓库。
        baseUrlProvider = { ServerSettings.apiBaseUrl(context.applicationContext) },
    )

    val currentUserId: String?
        get() = tokenStore.userId()

    fun hasUsableSession(): Boolean = tokenStore.hasUsableSession()

    /**
     * P1 登录（批次12）：字段可填邮箱或老账号 user_id；成功后保存 JWT + 响应 user_id + MQTT 密码。
     * MQTT username=usr:{user_id}、password=登录密码，因此 user_id 必须取服务端返回值。
     */
    suspend fun login(identifier: String, password: String): SessionToken {
        val session = api.login(identifier, password)
        tokenStore.saveSession(session.token, session.userId, session.expiresAtEpochMs)
        tokenStore.saveMqttPassword(password)
        return session
    }

    /** 批次12：邮箱注册并保存会话（token + user_id + MQTT 密码）；自动登录。 */
    suspend fun register(email: String, code: String, password: String, nickname: String? = null): SessionToken {
        val session = api.register(email, code, password, nickname)
        tokenStore.saveSession(session.token, session.userId, session.expiresAtEpochMs)
        tokenStore.saveMqttPassword(password)
        return session
    }

    /** 批次12：获取邮箱验证码（register/reset）。 */
    suspend fun requestEmailCode(email: String, purpose: String) = api.requestEmailCode(email, purpose)

    /** 批次12：邮箱验证码重置密码（成功后旧 token 失效；不保存会话）。 */
    suspend fun resetPassword(email: String, code: String, newPassword: String) =
        api.resetPassword(email, code, newPassword)

    /** N27 修改密码（成功 204；旧 token 随后失效，调用方负责清会话回登录）。 */
    suspend fun changePassword(oldPassword: String, newPassword: String) = api.changePassword(oldPassword, newPassword)

    /** P4 设备列表。 */
    suspend fun listDevices(): List<DeviceInfo> = api.devices()

    /** T50b：网络时长/流量聚合（days 1–30）。 */
    suspend fun telemetrySummary(days: Int = 30): TelemetrySummary = api.telemetrySummary(days)

    /** T50b：家长事件补齐（since ISO / next_since）。 */
    suspend fun events(sinceIso: String?, limit: Int = 100): EventPage = api.events(sinceIso, limit)

    /** T58：事件已读 ack（家长本人；失败由 APP 降级本地已读）。 */
    suspend fun ackEvent(eventId: String) = api.ackEvent(eventId)

    /** T50b：家长云端动作（app.block/app.allow/category.block/category.allow）。 */
    suspend fun deviceAction(deviceId: String, request: CloudActionRequest, reason: String? = null): DeviceActionAck =
        api.deviceAction(deviceId, request, reason)

    /** P5 绑定设备（400 invalid_bind_code / 403 forbidden / 409 already_bound / 429 locked）。 */
    suspend fun bindDevice(deviceId: String, bindCode: String): BindResult =
        api.bind(deviceId, bindCode)

    /** P6 解绑设备（403 非 owner）。 */
    suspend fun unbindDevice(deviceId: String) {
        api.unbind(deviceId)
    }

    /** 退出登录：只清凭据；调用方负责断开 MQTT / 停止前台服务。 */
    fun clearSession() {
        tokenStore.clear()
    }

    fun hasMqttCredentials(): Boolean = tokenStore.hasMqttCredentials()
}
