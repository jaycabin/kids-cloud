package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.EditText
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.net.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * 批次12：邮箱注册（邮箱 → 获取验证码 60s 倒计时 → 验证码 → 密码/确认 → 注册并登录）。
 * - 密码 ≥10 位且同时含字母数字；前后端双重校验；
 * - 成功后清理旧账号缓存，保存新会话（user_id + 密码供 MQTT），并引导绑定路由器；
 * - 错误（email_exists/email_not_configured/invalid_code/code_expired/weak_password/rate_limited）均人话。
 */
class RegisterActivity : AppCompatActivity() {

    private lateinit var emailInput: EditText
    private lateinit var codeInput: EditText
    private lateinit var passwordInput: EditText
    private lateinit var confirmInput: EditText
    private lateinit var errorText: TextView
    private lateinit var submitButton: TextView
    private lateinit var sendButton: TextView
    private var fromOnboarding = false
    private var countdownJob: Job? = null
    private var secondsLeft = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEMO_MODE) {
            goMain()
            return
        }
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        V2RealRepository.init(this)
        fromOnboarding = intent.getBooleanExtra(EXTRA_FROM_ONBOARDING, false)
        setContentView(buildUi())
    }

    private fun buildUi(): View {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        val top = V2.row(this)
        val back = V2.text(this, "‹ 返回", 15f, V2.color(this, R.color.v2_brand), bold = true)
        back.setPadding(0, V2.dp(this, 8f), V2.dp(this, 8f), V2.dp(this, 8f))
        back.isClickable = true
        back.setOnClickListener { finish() }
        top.addView(back)
        root.addView(top)

        root.addView(AppUi.authBrand(this))

        val card = V2.card(this)
        card.addView(V2.h2(this, "创建家长账号"))
        val lead = V2.body(this, "只需要一个邮箱和密码。密码至少 10 位，并同时包含字母和数字。")
        lead.setPadding(0, V2.dp(this, 6f), 0, V2.dp(this, 10f))
        card.addView(lead)

        val emailField = AppUi.field(this, "邮箱", "用于登录和找回密码", number = false)
        emailInput = emailField.input
        card.addView(emailField.view)

        val codeField = AppUi.field(this, "验证码", "请输入邮箱收到的 6 位验证码", number = true)
        codeInput = codeField.input
        card.addView(codeField.view)
        val codeRow = V2.row(this)
        codeRow.gravity = android.view.Gravity.END
        sendButton = V2.chip(this, "获取验证码", false) { requestCode() }
        codeRow.addView(sendButton)
        card.addView(codeRow)

        val passwordField = AppUi.field(this, "密码", "至少 10 位，含字母和数字", password = true)
        passwordInput = passwordField.input
        card.addView(passwordField.view)
        val confirmField = AppUi.field(this, "确认密码", "再输入一次密码", password = true)
        confirmInput = confirmField.input
        card.addView(confirmField.view)

        errorText = AppUi.errorText(this)
        card.addView(errorText)
        submitButton = AppUi.primaryButton(this, "注册并登录")
        submitButton.setOnClickListener { submit() }
        card.addView(submitButton)

        val linkRow = V2.row(this)
        linkRow.gravity = android.view.Gravity.CENTER
        linkRow.addView(AppUi.link(this, "已有账号？去登录") {
            startActivity(Intent(this, LoginActivity::class.java).apply {
                putExtra(LoginActivity.EXTRA_FROM_ONBOARDING, fromOnboarding)
            })
            finish()
        })
        card.addView(linkRow)
        root.addView(card)

        val fine = V2.caption(this, "验证码 10 分钟内有效；注册后请按提示绑定路由器。")
        fine.setPadding(0, V2.dp(this, 18f), 0, 0)
        fine.gravity = android.view.Gravity.CENTER_HORIZONTAL
        root.addView(fine)
        return page
    }

    private fun requestCode() {
        if (secondsLeft > 0L) return
        val email = emailInput.text?.toString()?.trim().orEmpty()
        val invalid = AuthRules.emailError(email)
        if (invalid != null) {
            showError(invalid)
            return
        }
        hideError()
        sendButton.isEnabled = false
        sendButton.text = "发送中…"
        lifecycleScope.launch {
            try {
                val result = V2RealRepository.requestEmailCode(email, "register")
                V2.toast(this@RegisterActivity, "验证码已发送，请查收邮箱")
                startCountdown(result.resendAfterSeconds)
            } catch (e: ApiException) {
                showError(AuthRules.friendlyError(e.kind.name, e.serverCode, e.retryAfterSeconds))
                if (e.kind == com.kidscloud.app.net.ApiErrorKind.RATE_LIMITED) {
                    startCountdown(e.retryAfterSeconds ?: AuthRules.RESEND_DEFAULT_SECONDS)
                } else {
                    sendButton.text = AuthRules.resendLabel(secondsLeft)
                    sendButton.isEnabled = secondsLeft <= 0L
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                showError("网络不稳定，请稍后重试")
                sendButton.text = AuthRules.resendLabel(secondsLeft)
                sendButton.isEnabled = secondsLeft <= 0L
            }
        }
    }

    private fun startCountdown(seconds: Long) {
        countdownJob?.cancel()
        var left = AuthRules.normalizeCountdown(seconds)
        secondsLeft = left
        countdownJob = lifecycleScope.launch {
            while (left > 0L) {
                sendButton.text = AuthRules.resendLabel(left)
                sendButton.isEnabled = false
                delay(1_000L)
                left -= 1L
                secondsLeft = left
            }
            sendButton.text = AuthRules.resendLabel(0L)
            sendButton.isEnabled = true
        }
    }

    private fun submit() {
        val email = emailInput.text?.toString()?.trim().orEmpty()
        val code = codeInput.text?.toString()?.trim().orEmpty()
        val password = passwordInput.text?.toString().orEmpty()
        val confirm = confirmInput.text?.toString().orEmpty()
        val invalid = AuthRules.registerError(email, code, password, confirm)
        if (invalid != null) {
            showError(invalid)
            return
        }
        hideError()
        submitButton.isEnabled = false
        submitButton.text = "注册中…"
        lifecycleScope.launch {
            try {
                V2RealRepository.init(this@RegisterActivity)
                V2RealRepository.register(email, code, password)
                // 注册成功：清理旧账号缓存（新会话已保存；MQTT 使用返回的 user_id + 密码）
                AccountCaches.clear(this@RegisterActivity)
                if (fromOnboarding) {
                    startActivity(OnboardingActivity.resumeBindIntent(this@RegisterActivity))
                } else {
                    V2.toast(this@RegisterActivity, "注册成功，请继续绑定路由器")
                    startActivity(OnboardingActivity.resumeBindIntent(this@RegisterActivity))
                }
                finish()
            } catch (e: ApiException) {
                showError(AuthRules.friendlyError(e.kind.name, e.serverCode, e.retryAfterSeconds))
                submitButton.isEnabled = true
                submitButton.text = "注册并登录"
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                showError("网络不稳定，请稍后重试")
                submitButton.isEnabled = true
                submitButton.text = "注册并登录"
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
        fun intent(context: Context, fromOnboarding: Boolean): Intent =
            Intent(context, RegisterActivity::class.java).putExtra(EXTRA_FROM_ONBOARDING, fromOnboarding)
    }
}
