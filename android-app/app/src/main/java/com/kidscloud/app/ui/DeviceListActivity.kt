package com.kidscloud.app.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.recyclerview.widget.LinearLayoutManager
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.auth.TokenStore
import com.kidscloud.app.databinding.ActivityDeviceListBinding
import com.kidscloud.app.mqtt.MqttForegroundService
import com.kidscloud.app.mqtt.MqttManager
import kotlinx.coroutines.launch

/**
 * 设备列表页（契约 §6.2 P4/P5/P6；docs/06 §4.5）。
 *
 * - 展示已绑定设备 + retained 在线状态；
 * - 输入 device_id + 6 位 bind_code 绑定；
 * - 点击设备进入控制页；行内「解绑」；
 * - 登录态失效 / MQTT 会话被拒 → 清理并回登录页。
 *
 * 进入页面即启动 [MqttForegroundService]（登录后保持 MQTT 长连接，退后台也能收状态）。
 */
class DeviceListActivity : AppCompatActivity() {

    private lateinit var binding: ActivityDeviceListBinding
    private val viewModel: DeviceListViewModel by viewModels()
    private lateinit var adapter: DeviceAdapter
    private var navigatingAway = false

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (!granted) {
            toast("未授予通知权限：后台连接状态通知可能不可见（不影响功能）")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityDeviceListBinding.inflate(layoutInflater)
        setContentView(binding.root)

        adapter = DeviceAdapter(
            onOpen = { row -> startActivity(ControlActivity.intent(this, row.deviceId)) },
            onUnbind = { row -> viewModel.unbindDevice(row.deviceId) },
            showUnbind = !BuildConfig.DEMO_MODE,
        )
        binding.recyclerDevices.layoutManager = LinearLayoutManager(this)
        binding.recyclerDevices.adapter = adapter

        binding.buttonRefresh.setOnClickListener { viewModel.refresh() }
        binding.buttonLogout.setOnClickListener { viewModel.logout() }
        binding.buttonBind.setOnClickListener {
            viewModel.bindDevice(
                binding.editDeviceId.text?.toString().orEmpty(),
                binding.editBindCode.text?.toString().orEmpty(),
            )
        }

        if (BuildConfig.DEMO_MODE) {
            setupDemoUi()
        }
        observeState()
        if (!BuildConfig.DEMO_MODE) {
            requestNotificationPermissionIfNeeded()
        }
    }

    /** 演示模式（demo 变体）：顶部横幅 + 隐藏绑定/解绑等真实操作入口。 */
    private fun setupDemoUi() {
        binding.textDemoBanner.visibility = View.VISIBLE
        binding.textBindTitle.visibility = View.GONE
        binding.inputLayoutDeviceId.visibility = View.GONE
        binding.inputLayoutBindCode.visibility = View.GONE
        binding.buttonBind.visibility = View.GONE
        binding.buttonLogout.text = getString(R.string.demo_logout)
    }

    override fun onStart() {
        super.onStart()
        if (BuildConfig.DEMO_MODE) return // 演示模式不建立 MQTT 连接/前台服务
        // 已登录才需要 MQTT；服务内部会再次校验凭据（fail-closed）。
        if (TokenStore.get(this).hasUsableSession()) {
            MqttForegroundService.start(this)
        }
    }

    private fun observeState() {
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                launch {
                    viewModel.state.collect { state -> render(state) }
                }
                if (!BuildConfig.DEMO_MODE) {
                    launch {
                        // ACL deny_action=disconnect / 被踢会话等提示：刷新列表，若仍失败则回登录。
                        MqttManager.sessionEvents.collect { hint ->
                            toast(hint)
                            viewModel.refresh()
                        }
                    }
                }
            }
        }
    }

    private fun render(state: DeviceListUiState) {
        binding.progressDevices.visibility = if (state.loading) View.VISIBLE else View.GONE
        binding.buttonBind.isEnabled = !state.bindInProgress
        binding.buttonRefresh.isEnabled = !state.loading
        binding.textMqtt.text = getString(R.string.devices_mqtt_label, state.mqttStateLabel)

        adapter.submitList(state.devices)
        binding.textEmpty.visibility =
            if (!state.loading && state.devices.isEmpty()) View.VISIBLE else View.GONE

        val message = state.message
        if (message != null) {
            binding.textMessage.text = message
            binding.textMessage.visibility = View.VISIBLE
            viewModel.consumeMessage()
        } else {
            binding.textMessage.visibility = View.GONE
        }

        if (state.sessionExpired) {
            goToLogin()
        }
    }

    private fun goToLogin() {
        if (navigatingAway) return
        navigatingAway = true
        if (!BuildConfig.DEMO_MODE) {
            MqttManager.stop()
            MqttForegroundService.stop(this)
        }
        startActivity(
            Intent(this, LoginActivity::class.java).apply {
                addFlags(
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_CLEAR_TASK or
                        Intent.FLAG_ACTIVITY_NEW_TASK,
                )
            },
        )
        finish()
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
    }
}
