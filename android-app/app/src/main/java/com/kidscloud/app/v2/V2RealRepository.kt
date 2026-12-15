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

    /** N27 修改密码（POST /api/auth/password；成功后旧 token 失效，调用方清会话并回登录页）。 */
    suspend fun changePassword(oldPassword: String, newPassword: String) {
        val repo = repository ?: throw IllegalStateException("服务未初始化")
        repo.changePassword(oldPassword, newPassword)
    }

    /** 批次12：邮箱注册（POST /api/auth/register，{email,code,password}；成功后自动保存会话）。 */
    suspend fun register(email: String, code: String, password: String, nickname: String? = null): com.kidscloud.app.net.SessionToken {
        val repo = repository ?: throw IllegalStateException("服务未初始化")
        return repo.register(email, code, password, nickname)
    }

    /** 批次12：获取邮箱验证码（purpose=register/reset）。 */
    suspend fun requestEmailCode(email: String, purpose: String): com.kidscloud.app.net.EmailCodeResult {
        val repo = repository ?: throw IllegalStateException("服务未初始化")
        return repo.requestEmailCode(email, purpose)
    }

    /** 批次12：邮箱验证码重置密码；成功后旧 token 全部失效，调用方清本地会话回登录。 */
    suspend fun resetPassword(email: String, code: String, newPassword: String) {
        val repo = repository ?: throw IllegalStateException("服务未初始化")
        repo.resetPassword(email, code, newPassword)
    }

    /** 产品化 B：绑定设备（现有 POST /api/bind，device_id + 6 位 bind_code）。 */
    suspend fun bindDevice(deviceId: String, bindCode: String): com.kidscloud.app.net.BindResult {
        val repo = repository ?: throw IllegalStateException("服务未初始化")
        return repo.bindDevice(deviceId, bindCode)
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

    /** T50b：网络时长/流量聚合（31 天，页面按日/周/月切片）。 */
    @Throws(ApiException::class)
    suspend fun telemetrySummary(days: Int = 30): TelemetrySummary {
        val repo = repository ?: throw IllegalStateException("服务器未初始化，请重新登录")
        return repo.telemetrySummary(days)
    }

    /** T50b：事件补齐（since ISO；接口未就绪时抛出由调用方降级为空态）。 */
    suspend fun events(sinceIso: String?, limit: Int = 100): EventPage {
        val repo = repository ?: throw IllegalStateException("服务器未初始化，请重新登录")
        return repo.events(sinceIso, limit)
    }

    /** T58：事件已读 ack（云端失败时调用方仍保留本地已读）。 */
    suspend fun ackEvent(eventId: String) {
        val repo = repository ?: throw IllegalStateException("服务器未初始化，请重新登录")
        repo.ackEvent(eventId)
    }

    /** T50b：云端家长动作（走 /api/device/actions，云端 command_jobs + MQTT）。 */
    suspend fun deviceAction(deviceId: String, request: CloudActionRequest): DeviceActionAck {
        val repo = repository ?: throw IllegalStateException("服务器未初始化，请重新登录")
        return repo.deviceAction(deviceId, request)
    }

    /** 退出登录：停止 MQTT/前台服务并清空 Keystore 凭据（demo 数据不受影响）。 */
    fun logout(context: Context) {
        MqttManager.stop()
        MqttForegroundService.stop(context.applicationContext)
        TokenStore.get(context).clear()
    }
}
