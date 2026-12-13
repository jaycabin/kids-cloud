package com.kidscloud.app.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.data.DeviceRepository
import com.kidscloud.app.demo.DemoRepository
import com.kidscloud.app.mqtt.DeviceConnection
import com.kidscloud.app.mqtt.DeviceStatusEvent
import com.kidscloud.app.mqtt.MqttForegroundService
import com.kidscloud.app.mqtt.MqttManager
import com.kidscloud.app.mqtt.describeForUi
import com.kidscloud.app.mqtt.toConnection
import com.kidscloud.app.net.ApiErrorKind
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.net.DeviceInfo
import com.kidscloud.app.util.Validators
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** 设备行 UI 模型（在线状态来自 MQTT retained status；未知/离线都不会下发指令）。 */
data class DeviceRowUi(
    val deviceId: String,
    val displayName: String?,
    val role: String,
    val boundAtIso: String?,
    val connection: DeviceConnection,
    val statusReceivedAtMs: Long?,
)

data class DeviceListUiState(
    val loading: Boolean = false,
    val devices: List<DeviceRowUi> = emptyList(),
    val mqttStateLabel: String = "未连接",
    val message: String? = null,
    val bindInProgress: Boolean = false,
    val sessionExpired: Boolean = false,
)

/**
 * 设备列表 ViewModel（契约 §6.2 P4/P5/P6 + docs/06 §4.5）：
 *  - 协程调用 HTTP（登录态/设备列表/绑定/解绑）；
 *  - 观察 MqttManager 的连接状态与 retained 在线状态；
 *  - 凭据过期 → sessionExpired 事件（Activity 跳登录并清理）。
 */
class DeviceListViewModel(application: Application) : AndroidViewModel(application) {

    // demo 分支不会访问该属性（lazy），从而 DEMO_MODE 下不创建 TokenStore/ApiClient。
    private val repository: DeviceRepository by lazy { DeviceRepository(application) }
    private val _state = MutableStateFlow(DeviceListUiState())
    val state: StateFlow<DeviceListUiState> = _state.asStateFlow()

    /** 每 15s 重算一次「retained 在线但长时间无更新 → 未知」。 */
    private val statusTicker = flow {
        while (true) {
            emit(System.currentTimeMillis())
            delay(STATUS_TICK_MS)
        }
    }

    init {
        if (BuildConfig.DEMO_MODE) {
            // 演示模式：不初始化/不订阅 MQTT，直接加载内置演示数据。
            refresh()
        } else {
            MqttManager.init(application)
            viewModelScope.launch {
                MqttManager.state.collect { mqttState ->
                    _state.update { it.copy(mqttStateLabel = mqttState.describeForUi()) }
                }
            }
            viewModelScope.launch {
                combine(MqttManager.deviceStatuses, statusTicker) { statuses, now -> statuses to now }
                    .collect { (statuses, now) ->
                        _state.update { current ->
                            current.copy(
                                devices = current.devices.map { row ->
                                    val status = statuses[row.deviceId]
                                    row.copy(
                                        connection = status?.toConnection(now) ?: DeviceConnection.UNKNOWN,
                                        statusReceivedAtMs = status?.receivedAtMs,
                                    )
                                },
                            )
                        }
                    }
            }
            refresh()
        }
    }

    fun refresh() {
        if (BuildConfig.DEMO_MODE) {
            refreshDemo()
            return
        }
        if (_state.value.loading) return
        _state.update { it.copy(loading = true) }
        viewModelScope.launch {
            try {
                val devices = repository.listDevices()
                // 只订阅当前账号已绑定设备的精确主题（解绑后立刻移除）
                MqttManager.setDevices(devices.map { it.deviceId })
                // 从认证失败/TLS 失败等已停止状态恢复（幂等；已连接时无副作用）。
                MqttManager.start()
                val statuses = MqttManager.deviceStatuses.value
                _state.update { current ->
                    current.copy(
                        loading = false,
                        devices = devices.map { it.toRow(statuses) },
                    )
                }
            } catch (e: ApiException) {
                if (e.kind == ApiErrorKind.UNAUTHORIZED) {
                    expireSession(e.userMessage)
                } else {
                    _state.update { it.copy(loading = false, message = e.userMessage) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, message = "加载设备列表失败，请稍后重试") }
            }
        }
    }

    /** P5 绑定（400 invalid_bind_code / 403 forbidden / 409 already_bound / 429 locked）。 */
    fun bindDevice(deviceIdRaw: String, bindCodeRaw: String) {
        if (BuildConfig.DEMO_MODE) {
            _state.update { it.copy(message = getApplication<Application>().getString(R.string.demo_bind_disabled)) }
            return
        }
        if (_state.value.bindInProgress) return
        val deviceId = deviceIdRaw.trim()
        val bindCode = bindCodeRaw.trim()

        Validators.deviceIdError(deviceId)?.let { error ->
            _state.update { it.copy(message = error) }
            return
        }
        Validators.bindCodeError(bindCode)?.let { error ->
            _state.update { it.copy(message = error) }
            return
        }

        _state.update { it.copy(bindInProgress = true) }
        viewModelScope.launch {
            try {
                repository.bindDevice(deviceId, bindCode)
                _state.update { it.copy(bindInProgress = false, message = "绑定成功：$deviceId") }
                refresh()
            } catch (e: ApiException) {
                if (e.kind == ApiErrorKind.UNAUTHORIZED) {
                    expireSession(e.userMessage)
                } else {
                    // 409 已绑定本人：刷新列表即可看到该设备；其余展示服务端映射的人话。
                    _state.update { it.copy(bindInProgress = false, message = e.userMessage) }
                    if (e.kind == ApiErrorKind.CONFLICT) refresh()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(bindInProgress = false, message = "绑定失败，请稍后重试") }
            }
        }
    }

    /** P6 解绑：服务端会踢会话，随后重建 MQTT 连接只订阅剩余设备。 */
    fun unbindDevice(deviceId: String) {
        if (BuildConfig.DEMO_MODE) {
            _state.update { it.copy(message = getApplication<Application>().getString(R.string.demo_bind_disabled)) }
            return
        }
        viewModelScope.launch {
            try {
                repository.unbindDevice(deviceId)
                // 先本地移除该设备并撤销订阅，再重建会话（避免重连后短时间仍订阅已解绑设备）。
                _state.update { current ->
                    current.copy(
                        message = "已解绑：$deviceId",
                        devices = current.devices.filter { it.deviceId != deviceId },
                    )
                }
                MqttManager.setDevices(_state.value.devices.map { it.deviceId })
                MqttManager.reconnectNow()
                refresh()
            } catch (e: ApiException) {
                if (e.kind == ApiErrorKind.UNAUTHORIZED) {
                    expireSession(e.userMessage)
                } else {
                    _state.update { it.copy(message = e.userMessage) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(message = "解绑失败，请稍后重试") }
            }
        }
    }

    /** 退出登录：断开 MQTT、停止前台服务、清空 Keystore 中的凭据。 */
    fun logout() {
        if (BuildConfig.DEMO_MODE) {
            // 演示模式：不清理真实凭据/不断 MQTT，直接回登录页。
            _state.update {
                it.copy(
                    sessionExpired = true,
                    message = getApplication<Application>().getString(R.string.demo_logout_done),
                )
            }
            return
        }
        viewModelScope.launch {
            MqttManager.stop()
            MqttForegroundService.stop(getApplication())
            repository.clearSession()
            _state.update { it.copy(sessionExpired = true, message = "已退出登录") }
        }
    }

    fun consumeMessage() {
        _state.update { it.copy(message = null) }
    }

    /** 演示模式：加载 3 台内置设备（无网络；设备状态来自 DemoData 内存状态）。 */
    private fun refreshDemo() {
        _state.update { it.copy(loading = true) }
        viewModelScope.launch {
            val devices = DemoRepository.listDevices()
            _state.update { current ->
                current.copy(
                    loading = false,
                    mqttStateLabel = getApplication<Application>().getString(R.string.demo_mqtt_label),
                    devices = devices.map { info ->
                        DeviceRowUi(
                            deviceId = info.deviceId,
                            displayName = info.displayName,
                            role = info.role,
                            boundAtIso = info.boundAtIso,
                            connection = DemoRepository.connection(info.deviceId),
                            statusReceivedAtMs = DemoRepository.statusEvent(info.deviceId)?.receivedAtMs,
                        )
                    },
                )
            }
        }
    }

    private fun expireSession(message: String) {
        MqttManager.stop()
        MqttForegroundService.stop(getApplication())
        repository.clearSession()
        _state.update {
            it.copy(
                loading = false,
                bindInProgress = false,
                sessionExpired = true,
                message = message,
            )
        }
    }

    private fun DeviceInfo.toRow(statuses: Map<String, DeviceStatusEvent>): DeviceRowUi {
        val status = statuses[deviceId]
        return DeviceRowUi(
            deviceId = deviceId,
            displayName = displayName,
            role = role,
            boundAtIso = boundAtIso,
            connection = status?.toConnection() ?: DeviceConnection.UNKNOWN,
            statusReceivedAtMs = status?.receivedAtMs,
        )
    }

    private companion object {
        const val STATUS_TICK_MS = 15_000L
    }
}
