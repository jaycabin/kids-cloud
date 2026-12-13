package com.kidscloud.app.ui

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.inputmethod.EditorInfo
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.auth.TokenStore
import com.kidscloud.app.data.DeviceRepository
import com.kidscloud.app.databinding.ActivityLoginBinding
import com.kidscloud.app.demo.DemoRepository
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.util.Validators
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * 登录页：P1 `POST /api/auth/login`（契约 §6.2）。
 *
 * 流程：账号/密码格式校验 → 登录 → JWT + MQTT 密码加密落库 → 进入设备列表。
 * 401/429 等错误按契约映射为人话（ApiClient 负责映射，本页只展示）。
 */
class LoginActivity : AppCompatActivity() {

    private lateinit var binding: ActivityLoginBinding
    private val tokenStore: TokenStore by lazy { TokenStore.get(this) }
    private val repository: DeviceRepository by lazy { DeviceRepository(this) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityLoginBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.textServer.text = buildString {
            append(getString(R.string.login_server_label, BuildConfig.API_HOST))
            append('\n')
            append(getString(R.string.login_server_mqtt, BuildConfig.MQTT_HOST))
        }

        // 演示版（demo 变体）：无需账号密码，点击按钮直接进入内置演示数据；
        // 不访问 TokenStore/ApiClient/MQTT（正式变体 BuildConfig.DEMO_MODE=false，走原逻辑）。
        if (BuildConfig.DEMO_MODE) {
            binding.textDemoHint.visibility = View.VISIBLE
            binding.buttonDemo.visibility = View.VISIBLE
            binding.textServer.text = getString(R.string.demo_server_label)
            binding.buttonDemo.setOnClickListener {
                DemoRepository.reset()
                openDeviceList()
            }
            binding.buttonLogin.setOnClickListener {
                showError(getString(R.string.demo_login_unavailable))
            }
            return
        }

        // 已登录（token 未过期）直接进入设备列表。
        if (tokenStore.hasUsableSession()) {
            openDeviceList()
            return
        }

        binding.buttonLogin.setOnClickListener { submitLogin() }
        binding.editPassword.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) {
                submitLogin()
                true
            } else {
                false
            }
        }
    }

    private fun submitLogin() {
        val userId = binding.editUserId.text?.toString()?.trim().orEmpty()
        val password = binding.editPassword.text?.toString().orEmpty()

        Validators.userIdError(userId)?.let { showError(it); return }
        Validators.passwordError(password)?.let { showError(it); return }

        hideError()
        setBusy(true)
        lifecycleScope.launch {
            try {
                repository.login(userId, password)
                openDeviceList()
            } catch (e: ApiException) {
                showError(e.userMessage)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                showError("登录失败，请稍后重试")
            } finally {
                setBusy(false)
            }
        }
    }

    private fun openDeviceList() {
        startActivity(Intent(this, DeviceListActivity::class.java))
        finish()
    }

    private fun setBusy(busy: Boolean) {
        binding.progressLogin.visibility = if (busy) android.view.View.VISIBLE else android.view.View.GONE
        binding.buttonLogin.isEnabled = !busy
        binding.editUserId.isEnabled = !busy
        binding.editPassword.isEnabled = !busy
    }

    private fun showError(message: String) {
        binding.textError.text = message
        binding.textError.visibility = android.view.View.VISIBLE
    }

    private fun hideError() {
        binding.textError.visibility = android.view.View.GONE
    }
}
