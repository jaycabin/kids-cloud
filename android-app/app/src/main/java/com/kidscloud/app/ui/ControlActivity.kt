package com.kidscloud.app.ui

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.text.InputType
import android.view.View
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.command.CommandCatalog
import com.kidscloud.app.command.CommandPayload
import com.kidscloud.app.command.ParamKind
import com.kidscloud.app.databinding.ActivityControlBinding
import com.kidscloud.app.demo.DemoRepository
import com.kidscloud.app.mqtt.CommandExecution
import com.kidscloud.app.mqtt.DeviceConnection
import com.kidscloud.app.mqtt.DeviceStatusEvent
import com.kidscloud.app.mqtt.MqttForegroundService
import com.kidscloud.app.mqtt.MqttManager
import com.kidscloud.app.mqtt.describeForUi
import com.kidscloud.app.mqtt.toConnection
import com.kidscloud.app.util.Validators
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 远程控制页（契约 §3.2；docs/06 §4.6）。
 *
 * - 状态：来自 retained `kids/{id}/status`（在线/离线/未知；离线禁止下发）；
 * - 动作：docs/06 §2.1 建议清单（quiz.* / net.*），参数在本地按 schema 校验后转 JSON；
 * - 下发：`kids/{id}/cmd` QoS1 retain=false，8s 内按 id 配对回执；
 * - 超时：提示"设备可能离线/未响应"，重试沿用同一 id（路由器按 id 去重，避免重复执行）。
 */
class ControlActivity : AppCompatActivity() {

    private lateinit var binding: ActivityControlBinding
    private lateinit var deviceId: String
    private val actions = CommandCatalog.actions
    private var lastCommand: CommandPayload? = null
    private var latestStatus: DeviceStatusEvent? = null
    private var latestMqttLabel: String = "未连接"
    private var sending = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        deviceId = intent.getStringExtra(EXTRA_DEVICE_ID).orEmpty()
        if (!Validators.isValidDeviceId(deviceId)) {
            finish()
            return
        }

        binding = ActivityControlBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.textDevice.text = getString(R.string.control_device_label, deviceId)
        binding.spinnerAction.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            CommandCatalog.labels(),
        )
        binding.spinnerAction.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) {
                updateParamInput()
            }

            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
        }

        binding.buttonSend.setOnClickListener { sendCommand(retryOf = null) }
        binding.buttonRetry.setOnClickListener {
            val retry = lastCommand
            if (retry == null) {
                showResult("没有可重试的指令")
            } else {
                sendCommand(retryOf = retry)
            }
        }

        if (BuildConfig.DEMO_MODE) {
            setupDemoMode()
        } else {
            MqttForegroundService.start(this)
            observeState()
        }
        updateParamInput()
        updateSendEnabled()
    }

    private fun observeState() {
        if (BuildConfig.DEMO_MODE) return // 演示模式：不订阅 MQTT 状态/会话事件
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch {
                    MqttManager.state.collect { state ->
                        latestMqttLabel = state.describeForUi()
                        updateMqttStateText()
                        updateSendEnabled()
                    }
                }
                launch {
                    MqttManager.deviceStatuses.collect { statuses ->
                        latestStatus = statuses[deviceId]
                        renderConnection(latestStatus)
                        updateMqttStateText()
                        updateSendEnabled()
                    }
                }
                launch {
                    MqttManager.sessionEvents.collect { hint ->
                        Toast.makeText(this@ControlActivity, hint, Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
    }

    /** 演示模式：顶部横幅 + 演示状态/历史；不订阅 MQTT、不启动前台服务。 */
    private fun setupDemoMode() {
        binding.textDemoBanner.visibility = View.VISIBLE
        binding.textDemoHistoryTitle.visibility = View.VISIBLE
        binding.textDemoHistory.visibility = View.VISIBLE
        binding.textMqttState.text = getString(R.string.demo_control_hint)
        renderDemoStatus()
    }

    /** 刷新演示设备状态 + 模拟操作历史（指令执行后调用）。 */
    private fun renderDemoStatus() {
        val online = DemoRepository.connection(deviceId) == DeviceConnection.ONLINE
        val (textRes, colorRes) = if (online) {
            R.string.device_status_online to R.color.kids_status_online
        } else {
            R.string.device_status_offline to R.color.kids_status_offline
        }
        binding.textConnectionStatus.setText(textRes)
        binding.textConnectionStatus.setTextColor(ContextCompat.getColor(this, colorRes))
        binding.textConnectionStatus.append(" · " + getString(R.string.demo_status_demo_suffix))
        binding.textDemoState.text = DemoRepository.stateDescription(deviceId)
        binding.textDemoHistory.text = DemoRepository.historyText(deviceId)
    }

    private fun renderConnection(status: DeviceStatusEvent?) {
        val connection = status?.toConnection() ?: DeviceConnection.UNKNOWN
        val (textRes, colorRes) = when (connection) {
            DeviceConnection.ONLINE -> R.string.device_status_online to R.color.kids_status_online
            DeviceConnection.OFFLINE -> R.string.device_status_offline to R.color.kids_status_offline
            DeviceConnection.UNKNOWN -> R.string.device_status_unknown to R.color.kids_status_unknown
        }
        binding.textConnectionStatus.setText(textRes)
        binding.textConnectionStatus.setTextColor(ContextCompat.getColor(this, colorRes))

        val receivedAt = status?.receivedAtMs
        binding.textConnectionStatus.append(
            if (receivedAt != null) {
                " · " + SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(receivedAt))
            } else {
                ""
            },
        )
    }

    /** MQTT 状态文案 + （未收到 retained 状态时的）提示，避免重复 append 造成文案累积。 */
    private fun updateMqttStateText() {
        if (BuildConfig.DEMO_MODE) {
            binding.textMqttState.text = getString(R.string.demo_control_hint)
            return
        }
        val connection = latestStatus?.toConnection() ?: DeviceConnection.UNKNOWN
        val hint = if (connection == DeviceConnection.UNKNOWN) {
            "\n" + getString(R.string.control_unknown_hint)
        } else {
            ""
        }
        binding.textMqttState.text = getString(R.string.control_mqtt_hint, latestMqttLabel) + hint
    }

    /**
     * 按动作 schema（与 router-agent validate.sh 对齐）渲染参数输入框：
     * - NONE：禁用输入框（如 quiz.enable/disable、net.block）；
     * - MINUTES：数字键盘，必填 1–240（quiz.unlock/quiz.extend）；
     * - OPTIONAL_MINUTES：数字键盘，可留空（net.allow，留空=不限时）；
     * - CIDR：文本键盘，IPv4/IPv6 地址或 CIDR（net.whitelist.set）。
     */
    private fun updateParamInput() {
        val spec = actions.getOrNull(binding.spinnerAction.selectedItemPosition) ?: return
        val kind = spec.paramKind
        val hasParams = kind != ParamKind.NONE

        binding.editParam.isEnabled = hasParams
        binding.inputLayoutParam.isEnabled = hasParams
        binding.inputLayoutParam.hint = if (hasParams) {
            spec.paramHint
        } else {
            getString(R.string.control_param_none_hint)
        }
        binding.editParam.inputType = when (kind) {
            ParamKind.MINUTES, ParamKind.OPTIONAL_MINUTES -> InputType.TYPE_CLASS_NUMBER
            else -> InputType.TYPE_CLASS_TEXT
        }
        if (!hasParams) {
            binding.editParam.setText("")
        }
    }

    private fun updateSendEnabled() {
        if (BuildConfig.DEMO_MODE) {
            val online = DemoRepository.connection(deviceId) == DeviceConnection.ONLINE
            binding.buttonSend.isEnabled = !sending && online
            binding.buttonRetry.isEnabled = !sending && lastCommand != null
            if (!online && !sending) {
                binding.textResult.text = getString(R.string.control_offline_disabled)
            }
            return
        }
        val connection = latestStatus?.toConnection() ?: DeviceConnection.UNKNOWN
        val mqttReady = MqttManager.isConnected()
        binding.buttonSend.isEnabled = !sending && connection != DeviceConnection.OFFLINE
        binding.buttonRetry.isEnabled = !sending && mqttReady
        if (connection == DeviceConnection.OFFLINE && !sending) {
            binding.textResult.text = getString(R.string.control_offline_disabled)
        }
    }

    private fun sendCommand(retryOf: CommandPayload?) {
        if (sending) return
        val spec = actions.getOrNull(binding.spinnerAction.selectedItemPosition) ?: return
        val connection = latestStatus?.toConnection() ?: DeviceConnection.UNKNOWN
        if (connection == DeviceConnection.OFFLINE) {
            showResult(getString(R.string.control_offline_disabled))
            return
        }

        val params: JSONObject = if (retryOf == null) {
            try {
                CommandCatalog.buildParams(spec, binding.editParam.text?.toString().orEmpty())
            } catch (e: IllegalArgumentException) {
                showResult(e.message ?: "参数不合法")
                return
            }
        } else {
            JSONObject()
        }

        sending = true
        setBusy(true)
        binding.buttonRetry.visibility = View.GONE
        val startedAtElapsed = SystemClock.elapsedRealtime()

        lifecycleScope.launch {
            try {
                val execution: CommandExecution = if (BuildConfig.DEMO_MODE) {
                    // 演示模式：本地延迟模拟成功，不发布 MQTT、不等待真实回执。
                    DemoRepository.execute(deviceId, spec.action, params, retryOf)
                } else {
                    MqttManager.executeCommand(
                        deviceId = deviceId,
                        action = spec.action,
                        params = params,
                        retryOf = retryOf,
                    )
                }
                lastCommand = execution.command ?: lastCommand
                renderExecution(execution, SystemClock.elapsedRealtime() - startedAtElapsed)
                if (BuildConfig.DEMO_MODE) renderDemoStatus()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                showResult("下发失败：${e.message ?: e.javaClass.simpleName}")
            } finally {
                sending = false
                setBusy(false)
                updateSendEnabled()
            }
        }
    }

    private fun renderExecution(execution: CommandExecution, elapsedMs: Long) {
        val prefix = if (BuildConfig.DEMO_MODE) getString(R.string.demo_result_prefix) + "\n" else ""
        val result = execution.result
        when {
            result != null -> {
                showResult(
                    prefix + getString(
                        R.string.result_format,
                        result.code,
                        result.describe(),
                        elapsedMs,
                        result.id,
                    ),
                    success = result.succeeded,
                )
                binding.buttonRetry.visibility = View.GONE
            }

            execution.timedOut -> {
                showResult(
                    prefix + getString(
                        R.string.result_timeout,
                        (MqttManager.COMMAND_TIMEOUT_MS / 1000L).toInt(),
                    ),
                )
                // 超时可重试：沿用同一指令（同 id），路由器按 id 去重不会重复执行。
                binding.buttonRetry.visibility = if (lastCommand != null) View.VISIBLE else View.GONE
            }

            execution.errorMessage != null -> {
                showResult(prefix + (execution.errorMessage ?: getString(R.string.result_publish_failed)))
            }

            execution.offline -> {
                showResult(prefix + getString(R.string.control_offline_disabled))
            }

            else -> showResult(prefix + getString(R.string.result_publish_failed))
        }
    }

    private fun setBusy(busy: Boolean) {
        binding.progressSend.visibility = if (busy) View.VISIBLE else View.GONE
        binding.buttonSend.isEnabled = !busy
        binding.buttonRetry.isEnabled = !busy
        binding.spinnerAction.isEnabled = !busy
    }

    private fun showResult(message: String, success: Boolean = false) {
        binding.textResult.text = message
        binding.textResult.setTextColor(
            ContextCompat.getColor(
                this,
                if (success) R.color.kids_status_online else R.color.kids_text_secondary,
            ),
        )
    }

    companion object {
        private const val EXTRA_DEVICE_ID = "extra_device_id"

        fun intent(context: Context, deviceId: String): Intent =
            Intent(context, ControlActivity::class.java).putExtra(EXTRA_DEVICE_ID, deviceId)
    }
}
