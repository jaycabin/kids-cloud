package com.kidscloud.app.v2

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.net.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * 批次12：登录页（邮箱 + 密码；底部“创建账号 / 忘记密码”）。
 * - 字段可填邮箱（新用户）或老账号 user_id（兼容 parenttest）；由 AuthRules.identityField 决定 POST 字段；
 * - 技术设置全部在隐藏开发者设置；品牌/关于连点 7 次进入；
 * - 新手引导仅首次/未完成/无会话展示；从引导进入（fromOnboarding）时登录成功回到引导“绑定路由器”步骤；
 * - 主流程不出现技术术语。
 */
class LoginActivity : AppCompatActivity() {

    private lateinit var identity: android.widget.EditText
    private lateinit var password: android.widget.EditText
    private lateinit var errorText: TextView
    private lateinit var loginButton: TextView
    private var secretTaps = 0
    private var fromOnboarding = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEMO_MODE) {
            goMain()
            return
        }
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        V2RealRepository.init(this)
        fromOnboarding = intent.getBooleanExtra(EXTRA_FROM_ONBOARDING, false)
        val forceLogin = intent.getBooleanExtra(MainActivity.EXTRA_FORCE_LOGIN, false)
        if (forceLogin) {
            DemoV2Data.demoSession = false
            V2RealRepository.logout(this)
        } else if (V2RealRepository.hasSession(this)) {
            // 已有会话：不重复弹引导
            OnboardingPrefs.markDone(this)
            goMain()
            return
        }
        if (!forceLogin && !fromOnboarding && !OnboardingPrefs.isDone(this)) {
            startActivity(OnboardingActivity.intent(this))
            finish()
            return
        }
        intent.getStringExtra(EXTRA_NOTICE)?.takeIf { it.isNotBlank() }?.let {
            android.widget.Toast.makeText(this, it, android.widget.Toast.LENGTH_LONG).show()
        }
        setContentView(buildUi())
    }

    private fun buildUi(): View {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        // 品牌区：连点 7 次进入开发者设置（隐藏入口）
        val brand = AppUi.authBrand(this)
        brand.isClickable = true
        brand.setOnClickListener { onSecretTap() }
        root.addView(brand)

        val card = V2.card(this)
        card.addView(V2.h2(this, "欢迎回来"))
        val lead = V2.body(this, "登录后，管理家里所有设备的上网与答题。")
        lead.setPadding(0, V2.dp(this, 6f), 0, V2.dp(this, 10f))
        card.addView(lead)

        val identityField = AppUi.field(this, "邮箱 / 账号", "请输入邮箱；老账号也可输入账号")
        identity = identityField.input
        card.addView(identityField.view)
        val passwordField = AppUi.field(this, "密码", "请输入密码", password = true)
        password = passwordField.input
        card.addView(passwordField.view)

        errorText = AppUi.errorText(this)
        card.addView(errorText)
        loginButton = AppUi.primaryButton(this, "登 录")
        loginButton.setOnClickListener { submit() }
        card.addView(loginButton)

        val links = V2.row(this)
        links.gravity = android.view.Gravity.CENTER
        links.setPadding(0, V2.dp(this, 10f), 0, 0)
        links.addView(AppUi.link(this, "创建账号") { openRegister() })
        val dot = V2.caption(this, "·")
        dot.setPadding(V2.dp(this, 8f), V2.dp(this, 10f), V2.dp(this, 8f), V2.dp(this, 10f))
        links.addView(dot)
        links.addView(AppUi.link(this, "忘记密码") { startActivity(ForgotPasswordActivity.intent(this)) })
        card.addView(links)
        root.addView(card)

        val about = V2.caption(this, "关于小树守护 · v" + BuildConfig.VERSION_NAME)
        about.setPadding(0, V2.dp(this, 24f), 0, 0)
        about.gravity = android.view.Gravity.CENTER_HORIZONTAL
        about.isClickable = true
        about.setOnClickListener { onSecretTap() }
        root.addView(about)
        return page
    }

    /** 隐藏入口：品牌/关于连点 7 次打开开发者设置（主流程不显示入口）。 */
    private fun onSecretTap() {
        secretTaps += 1
        if (secretTaps >= 7) {
            secretTaps = 0
            startActivity(Intent(this, DeveloperSettingsActivity::class.java))
        }
    }

    private fun openRegister() {
        startActivity(RegisterActivity.intent(this, fromOnboarding = fromOnboarding))
    }

    private fun submit() {
        val id = identity.text?.toString()?.trim().orEmpty()
        val pwd = password.text?.toString().orEmpty()
        if (id.isEmpty()) {
            showError("请输入邮箱或账号")
            return
        }
        if (id.contains('@') && AuthRules.emailError(id) != null) {
            showError("请输入正确的邮箱地址")
            return
        }
        if (pwd.isEmpty()) {
            showError("请输入密码")
            return
        }
        hideError()
        loginButton.isEnabled = false
        loginButton.text = "登录中…"
        lifecycleScope.launch {
            try {
                V2RealRepository.init(this@LoginActivity)
                V2RealRepository.login(id, pwd)
                if (fromOnboarding) {
                    startActivity(OnboardingActivity.resumeBindIntent(this@LoginActivity))
                    finish()
                } else {
                    OnboardingPrefs.markDone(this@LoginActivity)
                    goMain()
                }
            } catch (e: ApiException) {
                showError(AuthRules.friendlyError(e.kind.name, e.serverCode, e.retryAfterSeconds))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                showError("网络不稳定，请稍后重试")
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

    companion object {
        const val EXTRA_FROM_ONBOARDING = "extra_from_onboarding"
        const val EXTRA_NOTICE = "extra_notice"
    }
}
