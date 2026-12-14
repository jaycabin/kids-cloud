package com.kidscloud.app.v2

import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.lan.LanController
import com.kidscloud.app.lan.LanPairActivity
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * 开发者设置（隐藏页，主流程不出现入口）：
 * 只有从登录页品牌/关于连点 7 次，或「我的」版本号连点 7 次才能进入。
 * 这里才允许出现服务器地址、MQTT host/port、演示模式、局域网配对/直连与构建信息。
 */
class DeveloperSettingsActivity : AppCompatActivity() {

    private lateinit var apiBase: EditText
    private lateinit var mqttHost: EditText
    private lateinit var mqttPort: EditText
    private lateinit var errorText: android.widget.TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        render()
    }

    private fun render() {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        val backRow = V2.row(this)
        val back = V2.text(this, "‹ 返回", 15f, V2.color(this, R.color.v2_brand), bold = true)
        back.setPadding(0, V2.dp(this, 8f), V2.dp(this, 8f), V2.dp(this, 8f))
        back.isClickable = true
        back.setOnClickListener { finish() }
        backRow.addView(back)
        backRow.addView(V2.caption(this, "开发者设置"))
        root.addView(backRow)
        root.addView(V2.titleRow(this, "开发者设置", "仅开发/运维使用，家长主流程不显示本页入口"))

        // 服务器设置（主流程已移除）
        val serverCard = V2.card(this)
        serverCard.addView(V2.h2(this, "服务器设置"))
        serverCard.addView(V2.caption(this, "API 基址必须 https://；TLS 证书需匹配所配置域名；修改后需重新登录。"))
        apiBase = input("API 基址（https://...）", ServerSettings.apiBaseUrl(this))
        mqttHost = input("MQTT host", ServerSettings.mqttHost(this))
        mqttPort = input("MQTT 端口（默认 8883）", ServerSettings.mqttPort(this).toString()).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
        }
        serverCard.addView(apiBase)
        serverCard.addView(mqttHost)
        serverCard.addView(mqttPort)
        errorText = V2.text(this, "", 13f, V2.color(this, R.color.v2_danger))
        errorText.visibility = View.GONE
        serverCard.addView(errorText)
        val save = V2.btn(this, "保存服务器设置", V2.BtnStyle.BRAND)
        save.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        save.setOnClickListener {
            val error = saveSettings()
            if (error != null) {
                errorText.visibility = View.VISIBLE
                errorText.text = error
            } else {
                errorText.visibility = View.GONE
                V2.toast(this, "已保存；请重新登录或重启应用后生效")
            }
        }
        serverCard.addView(save)
        root.addView(serverCard)

        // 演示模式
        val demoCard = V2.card(this)
        demoCard.addView(V2.h2(this, "演示模式"))
        demoCard.addView(V2.caption(this, "使用本地示例数据进入主界面（不联网、不访问真实设备）；仅调试/演示使用。"))
        val demoBtn = V2.btn(
            this,
            if (DemoV2Data.demoSession) "退出演示模式（返回真实模式）" else "进入演示模式",
            V2.BtnStyle.OUTLINE,
        )
        demoBtn.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        demoBtn.setOnClickListener {
            if (DemoV2Data.demoSession) {
                // 先落盘“已退出”，再导航；旧版只在内存里清且 finishAffinity 会闪退/重开仍演示。
                DemoV2Data.exitDemo()
                if (V2RealRepository.hasSession(this)) goMain() else goLogin()
            } else {
                DemoV2Data.enterDemo()
                goMain()
            }
        }
        demoCard.addView(demoBtn)
        root.addView(demoCard)

        // 局域网直连
        LanController.init(this)
        val lanCard = V2.card(this)
        lanCard.addView(V2.h2(this, "局域网直连"))
        val lanAll = LanController.pairings(this)
        val active = LanController.currentPairing(this)
        lanCard.addView(
            V2.caption(
                this,
                if (lanAll.isEmpty()) "未配对。仅家庭 Wi-Fi + 私网地址可用。"
                else "已配对 " + lanAll.size + " 台 · 当前 " + (active?.deviceId ?: "-"),
            ),
        )
        val pairBtn = V2.btn(this, "局域网配对 / 多设备管理", V2.BtnStyle.SOFT)
        pairBtn.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        pairBtn.setOnClickListener { startActivity(LanPairActivity.intent(this)) }
        lanCard.addView(pairBtn)
        val enterLan = V2.btn(this, "使用局域网模式进入主界面", V2.BtnStyle.OUTLINE)
        enterLan.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        enterLan.setOnClickListener {
            if (!LanController.isEnabled(this)) {
                V2.toast(this, "请先配对并启用至少一台局域网设备")
            } else {
                DemoV2Data.demoSession = false
                goMain()
            }
        }
        lanCard.addView(enterLan)
        root.addView(lanCard)

        // 构建信息 + 新手引导重置
        val infoCard = V2.card(this)
        infoCard.addView(V2.h2(this, "构建信息"))
        infoCard.addView(V2.labelledRow(this, "版本", BuildConfig.VERSION_NAME + "（" + BuildConfig.VERSION_CODE + "）"))
        infoCard.addView(V2.labelledRow(this, "包名", BuildConfig.APPLICATION_ID))
        infoCard.addView(V2.labelledRow(this, "构建类型", if (BuildConfig.DEBUG) "debug" else "release"))
        infoCard.addView(V2.labelledRow(this, "API 基址", ServerSettings.apiBaseUrl(this)))
        infoCard.addView(
            V2.labelledRow(
                this,
                "MQTT",
                ServerSettings.mqttHost(this) + ":" + ServerSettings.mqttPort(this),
            ),
        )
        infoCard.addView(V2.labelledRow(this, "新手引导", if (OnboardingPrefs.isDone(this)) "已完成" else "未完成"))
        val resetOnboarding = V2.btn(this, "重置新手引导（下次启动重新显示）", V2.BtnStyle.OUTLINE)
        resetOnboarding.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        resetOnboarding.setOnClickListener {
            OnboardingPrefs.reset(this)
            V2.toast(this, "已重置新手引导")
            render()
        }
        infoCard.addView(resetOnboarding)
        root.addView(infoCard)

        setContentView(page)
    }

    private fun input(hint: String, value: String): EditText = EditText(this).apply {
        this.hint = hint
        setText(value)
        textSize = 15f
        setTextColor(V2.color(this@DeveloperSettingsActivity, R.color.v2_text_1))
        setHintTextColor(V2.color(this@DeveloperSettingsActivity, R.color.v2_text_3))
        setBackground(V2.rounded(this@DeveloperSettingsActivity, R.color.v2_surface, 12f, strokeColorRes = R.color.v2_border))
        setPadding(V2.dp(this@DeveloperSettingsActivity, 12f), V2.dp(this@DeveloperSettingsActivity, 12f), V2.dp(this@DeveloperSettingsActivity, 12f), V2.dp(this@DeveloperSettingsActivity, 12f))
        minHeight = V2.dp(this@DeveloperSettingsActivity, 48f)
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.bottomMargin = V2.dp(this@DeveloperSettingsActivity, 12f)
        layoutParams = lp
    }

    /** 校验并保存服务器设置（原登录页 S11 逻辑迁入隐藏页）。 */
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

    private fun goMain() {
        startActivity(
            Intent(this, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        finish()
    }

    private fun goLogin() {
        startActivity(
            Intent(this, LoginActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        finish()
    }
}
