package com.kidscloud.app.v2

import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.lan.LanController
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.util.Validators
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * 正式版新 UI 登录页（task-36）：
 * - 账号 + 密码（复用 ApiClient/TokenStore；不新增鉴权方式）；
 * - **服务器设置**（API 基址 / MQTT host / MQTT port）可展开修改并持久化；默认取 BuildConfig；
 *   说明 TLS 证书需与配置域名匹配（内置 CA/系统 CA）；
 * - 「体验演示（本地数据，不联网）」入口：进入示例数据界面（明确标注示例数据）；
 * - 错误可操作（账号格式/密码格式/服务器不可达/认证失败分别提示）。
 *
 * demo 变体不使用本页（demo Manifest 移除本 Activity，直接进入 MainActivity 示例数据）。
 */
class LoginActivity : AppCompatActivity() {

    private lateinit var account: EditText
    private lateinit var password: EditText
    private lateinit var apiBase: EditText
    private lateinit var mqttHost: EditText
    private lateinit var mqttPort: EditText
    private lateinit var settingsPanel: LinearLayout
    private lateinit var errorText: TextView
    private lateinit var loginButton: TextView
    private lateinit var serverHint: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEMO_MODE) {
            // 防御：demo 变体应直接进 MainActivity（Manifest 已移除本页 launcher）。
            goMain()
            return
        }
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        V2RealRepository.init(this)
        // S03：401/退出登录会带 forceLogin=true（此时 token 已清）；即使有残留会话也不得自动回主界面，
        // 否则 MainActivity 再触发 401 会形成登录页 ↔ 主界面死循环。
        val forceLogin = intent.getBooleanExtra(MainActivity.EXTRA_FORCE_LOGIN, false)
        if (forceLogin) {
            DemoV2Data.demoSession = false
            V2RealRepository.logout(this)
        } else if (V2RealRepository.hasSession(this) && !DemoV2Data.demoSession) {
            goMain()
            return
        }
        setContentView(buildUi())
    }

    private fun buildUi(): View {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        // 品牌区
        val brand = V2.column(this)
        brand.setPadding(0, V2.dp(this, 24f), 0, V2.dp(this, 16f))
        brand.addView(V2.logo(this, "树", R.color.v2_brand, 56f))
        brand.addView(V2.text(this, "小树守护", 24f, V2.color(this, R.color.v2_text_1), bold = true))
        brand.addView(V2.caption(this, "让上网有规矩，也有温度"))
        root.addView(brand)

        val card = V2.card(this)
        card.addView(V2.h2(this, "家长登录"))
        account = input("账号（3–64 位字母/数字/_/-）", "")
        card.addView(account)
        password = input("登录密码", "").apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        card.addView(password)
        errorText = V2.text(this, "", 13f, V2.color(this, R.color.v2_danger))
        errorText.visibility = View.GONE
        card.addView(errorText)
        loginButton = V2.btn(this, "登 录", V2.BtnStyle.BRAND)
        loginButton.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
        loginButton.setOnClickListener { submitLogin() }
        card.addView(loginButton)
        val demo = V2.btn(this, "体验演示（本地数据，不联网）", V2.BtnStyle.SOFT)
        demo.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        demo.setOnClickListener {
            DemoV2Data.enterDemo()
            goMain()
        }
        card.addView(V2.spacer(this, 8f))
        card.addView(demo)
        LanController.init(this)
        val lan = V2.btn(
            this,
            if (LanController.isEnabled(this)) "局域网直连（已配对，进入）" else "局域网直连（无需服务器）",
            V2.BtnStyle.OUTLINE,
        )
        lan.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        lan.setOnClickListener {
            if (LanController.isEnabled(this)) {
                DemoV2Data.demoSession = false
                startActivity(
                    Intent(this, MainActivity::class.java).apply {
                        addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
                    },
                )
                finish()
            } else {
                startActivity(com.kidscloud.app.lan.LanPairActivity.intent(this))
            }
        }
        card.addView(lan)
        serverHint = V2.caption(this, "服务器：" + ServerSettings.apiBaseUrl(this) + " · MQTT " + ServerSettings.mqttHost(this) + ":" + ServerSettings.mqttPort(this))
        serverHint.setPadding(0, V2.dp(this, 10f), 0, 0)
        card.addView(serverHint)
        root.addView(card)

        // 服务器设置（可展开）
        val settingsCard = V2.card(this)
        val toggleRow = V2.row(this)
        toggleRow.addView(V2.h2(this, "服务器设置"), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        val toggle = V2.text(this, "展开 ›", 13f, V2.color(this, R.color.v2_brand), bold = true)
        toggleRow.addView(toggle)
        settingsCard.addView(toggleRow)
        settingsPanel = V2.column(this)
        settingsPanel.visibility = View.GONE
        apiBase = input("API 基址（https://...）", ServerSettings.apiBaseUrl(this))
        mqttHost = input("MQTT host（证书需匹配）", ServerSettings.mqttHost(this))
        mqttPort = input("MQTT 端口（默认 8883）", ServerSettings.mqttPort(this).toString()).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
        }
        settingsPanel.addView(apiBase)
        settingsPanel.addView(mqttHost)
        settingsPanel.addView(mqttPort)
        settingsPanel.addView(
            V2.caption(this, "默认从构建配置读取；TLS 证书必须与所配置域名匹配（内置 CA/系统 CA）。修改后需重新登录。"),
        )
        val save = V2.btn(this, "保存服务器设置", V2.BtnStyle.OUTLINE)
        save.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        save.setOnClickListener {
            val error = saveSettings()
            if (error != null) {
                showError(error)
            } else {
                V2.toast(this, "服务器设置已保存")
                serverHint.text = "服务器：" + ServerSettings.apiBaseUrl(this) + " · MQTT " + ServerSettings.mqttHost(this) + ":" + ServerSettings.mqttPort(this)
                settingsPanel.visibility = View.GONE
                toggle.text = "展开 ›"
            }
        }
        settingsPanel.addView(save)
        settingsCard.addView(settingsPanel)
        toggle.setOnClickListener {
            val show = settingsPanel.visibility != View.VISIBLE
            settingsPanel.visibility = if (show) View.VISIBLE else View.GONE
            toggle.text = if (show) "收起 ⌃" else "展开 ›"
        }
        root.addView(settingsCard)
        root.addView(V2.caption(this, "安全说明：账号密码经 Android Keystore 加密保存；连接使用 TLS；正式发布请使用自己的域名/CA/签名。"))
        return page
    }

    private fun input(hint: String, value: String): EditText = EditText(this).apply {
        this.hint = hint
        setText(value)
        textSize = 15f
        setTextColor(V2.color(this@LoginActivity, R.color.v2_text_1))
        setHintTextColor(V2.color(this@LoginActivity, R.color.v2_text_3))
        setBackground(V2.rounded(this@LoginActivity, R.color.v2_surface, 12f, strokeColorRes = R.color.v2_border))
        setPadding(V2.dp(this@LoginActivity, 12f), V2.dp(this@LoginActivity, 12f), V2.dp(this@LoginActivity, 12f), V2.dp(this@LoginActivity, 12f))
        minHeight = V2.dp(this@LoginActivity, 48f)
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.bottomMargin = V2.dp(this@LoginActivity, 12f)
        layoutParams = lp
        inputType = InputType.TYPE_CLASS_TEXT
    }

    /** 校验并保存服务器设置；返回错误文案（null=成功）。 */
    private fun saveSettings(): String? {
        val api = apiBase.text?.toString()?.trim().orEmpty()
        val host = mqttHost.text?.toString()?.trim().orEmpty()
        val port = mqttPort.text?.toString()?.trim()?.toIntOrNull()
        if (api.isBlank()) return "API 基址不能为空（默认应形如 https://api.example.com）"
        if (!api.startsWith("https://")) return "API 基址必须使用 https://（TLS）"
        if (host.isBlank()) return "MQTT host 不能为空"
        if (port == null || port !in 1..65535) return "MQTT 端口必须是 1–65535 的整数（默认 8883）"
        ServerSettings.save(this, api, host, port)
        return null
    }

    private fun submitLogin() {
        val userId = account.text?.toString()?.trim().orEmpty()
        val pwd = password.text?.toString().orEmpty()
        Validators.userIdError(userId)?.let { showError(it); return }
        Validators.passwordError(pwd)?.let { showError(it); return }
        // S11：登录前比较 API / MQTT host / MQTT port 三个字段，任意变化即保存（首次只改 MQTT 也生效）。
        val apiText = apiBase.text?.toString()?.trim().orEmpty()
        val mqttHostText = mqttHost.text?.toString()?.trim().orEmpty()
        val mqttPortText = mqttPort.text?.toString()?.trim().orEmpty()
        val settingsChanged = apiText != ServerSettings.apiBaseUrl(this) ||
            mqttHostText != ServerSettings.mqttHost(this) ||
            mqttPortText != ServerSettings.mqttPort(this).toString()
        if (ServerSettings.isCustomized(this) || settingsChanged) {
            saveSettings()?.let { showError(it); return }
        }
        hideError()
        loginButton.isEnabled = false
        loginButton.text = "登录中…"
        lifecycleScope.launch {
            try {
                V2RealRepository.init(this@LoginActivity)
                V2RealRepository.login(userId, pwd)
                goMain()
            } catch (e: ApiException) {
                showError(e.userMessage + "；请检查账号/网络/服务器设置（API 基址）")
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                showError("无法连接服务器：" + (e.message ?: e.javaClass.simpleName) + "；请检查服务器设置/网络后重试")
            } finally {
                loginButton.isEnabled = true
                loginButton.text = "登 录"
            }
        }
    }

    private fun showError(message: String) {
        errorText.visibility = View.VISIBLE
        errorText.text = message
    }

    private fun hideError() {
        errorText.visibility = View.GONE
    }

    private fun goMain() {
        startActivity(
            Intent(this, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        finish()
    }
}
