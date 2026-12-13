package com.kidscloud.app.v2

import android.content.Context
import com.kidscloud.app.auth.TokenStore
import com.kidscloud.app.data.DeviceRepository
import com.kidscloud.app.mqtt.CommandExecution
import com.kidscloud.app.mqtt.MqttForegroundService
import com.kidscloud.app.mqtt.MqttManager
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.net.DeviceInfo
import org.json.JSONObject

/**
 * 正式版数据仓库（复用现有 [DeviceRepository]/[ApiClient]/[TokenStore]/[MqttManager]）：
 * - 登录/设备列表：bind-api（API 基址可由登录页「服务器设置」运行时覆盖）；
 * - 指令：MQTT `kids/{id}/cmd`，真实回执/超时（MqttManager.executeCommand）；
 * - 凭据：Android Keystore（TokenStore）；demo 变体不调用本类。
 *
 * 仅提供正式版需要的最小接口；统计/计划/应用/访客等后端未就绪功能在页面显示空态+示例。
 */
object V2RealRepository {

    private var repository: DeviceRepository? = null

    fun init(context: Context) {
        if (repository == null) {
            repository = DeviceRepository(context.applicationContext)
        }
    }

    fun hasSession(context: Context): Boolean = TokenStore.get(context).hasUsableSession()

    fun currentUserId(context: Context): String? = TokenStore.get(context).userId()

    /** P1 登录（ApiClient，API 基址由服务器设置决定）；成功后 TokenStore 保存 JWT/MQTT 密码。 */
    suspend fun login(userId: String, password: String): com.kidscloud.app.net.SessionToken {
        val repo = repository ?: throw IllegalStateException("服务器未初始化")
        return repo.login(userId, password)
    }

    @Throws(ApiException::class)
    suspend fun loadDevices(): List<DeviceInfo> {
        val repo = repository ?: throw IllegalStateException("服务器未初始化，请重新登录")
        return repo.listDevices()
    }

    suspend fun execute(
        deviceId: String,
        action: String,
        params: JSONObject? = null,
    ): CommandExecution = MqttManager.executeCommand(deviceId = deviceId, action = action, params = params)

    /** 退出登录：停止 MQTT/前台服务并清空 Keystore 凭据（demo 数据不受影响）。 */
    fun logout(context: Context) {
        MqttManager.stop()
        MqttForegroundService.stop(context.applicationContext)
        TokenStore.get(context).clear()
    }
}
