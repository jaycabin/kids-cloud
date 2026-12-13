package com.kidscloud.app.demo

import com.kidscloud.app.command.CommandBuilder
import com.kidscloud.app.command.CommandPayload
import com.kidscloud.app.mqtt.CommandExecution
import com.kidscloud.app.mqtt.DeviceConnection
import com.kidscloud.app.mqtt.DeviceStatusEvent
import com.kidscloud.app.net.DeviceInfo
import kotlinx.coroutines.delay
import org.json.JSONObject

/**
 * 演示仓库（仅 `demo` 构建变体使用；UI 侧由 `BuildConfig.DEMO_MODE` 守卫）。
 *
 * 与真实 [com.kidscloud.app.data.DeviceRepository] 的区别：**不访问 ApiClient、不读写 TokenStore、
 * 不连接 MQTT**；数据来自 [DemoData] 内存单例，指令在本地延迟数百毫秒后模拟成功，
 * 用于无服务器/无硬件时展示完整界面与交互。
 */
object DemoRepository {

    private const val LOAD_DELAY_MS = 250L
    private const val EXECUTE_DELAY_MS = 450L

    /** 模拟 P4 设备列表（3 台演示设备）。 */
    suspend fun listDevices(): List<DeviceInfo> {
        delay(LOAD_DELAY_MS)
        return DemoData.all().map(DemoData::toDeviceInfo)
    }

    fun connection(deviceId: String): DeviceConnection = DemoData.connection(deviceId)

    fun statusEvent(deviceId: String): DeviceStatusEvent? = DemoData.statusEvent(deviceId)

    /** 控制页状态摘要（quiz/网络/白名单，模拟更新后的值）。 */
    fun stateDescription(deviceId: String): String = DemoData.stateDescription(deviceId)

    /** 控制页模拟操作历史。 */
    fun historyText(deviceId: String): String = DemoData.historyText(deviceId)

    /**
     * 模拟指令下发：延迟数百 ms 后在本地更新演示设备状态与历史，返回与真实链路一致的
     * [CommandExecution]（含契约形态的 [com.kidscloud.app.command.CommandResult]，code=0 成功）。
     * 不发布 MQTT、不等待真实回执；重试沿用 [retryOf] 的同一 id（与真实逻辑一致）。
     */
    suspend fun execute(
        deviceId: String,
        action: String,
        params: JSONObject?,
        retryOf: CommandPayload? = null,
    ): CommandExecution {
        delay(EXECUTE_DELAY_MS)
        val command = retryOf ?: CommandBuilder.build(action = action, params = params)
        val result = DemoData.applyCommand(
            deviceId = deviceId,
            action = command.action,
            params = params ?: JSONObject(),
            commandId = command.id,
        )
        return CommandExecution(command = command, result = result)
    }

    /** 重置演示数据（每次进入演示流程时可复用；不影响正式逻辑）。 */
    fun reset() = DemoData.reset()
}
