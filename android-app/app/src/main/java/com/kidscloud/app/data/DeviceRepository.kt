package com.kidscloud.app.data

import android.content.Context
import com.kidscloud.app.auth.TokenStore
import com.kidscloud.app.net.ApiClient
import com.kidscloud.app.net.BindResult
import com.kidscloud.app.net.DeviceInfo
import com.kidscloud.app.net.SessionToken
import com.kidscloud.app.v2.ServerSettings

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

    /** P1 登录：成功后保存 JWT + user_id + MQTT 密码（EncryptedSharedPreferences）。 */
    suspend fun login(userId: String, password: String): SessionToken {
        val session = api.login(userId, password)
        tokenStore.saveSession(session.token, session.userId, session.expiresAtEpochMs)
        tokenStore.saveMqttPassword(password)
        return session
    }

    /** P4 设备列表。 */
    suspend fun listDevices(): List<DeviceInfo> = api.devices()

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
