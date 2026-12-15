package com.kidscloud.app.v2

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.EditText
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.net.ApiErrorKind
import com.kidscloud.app.net.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * 批次12：忘记密码（邮箱 → 获取验证码 60s 倒计时 → 新密码/确认 → 重置）。
 * - 验证码 purpose=reset（服务端对不存在邮箱也返回 202，不泄露存在性）；
 * - 成功后旧 token 全部失效：清本地会话/账号缓存/引导标记，回登录页并提示“密码已重置，请使用新密码登录”；
 * - 错误（email_not_configured/invalid_code/code_expired/weak_password/rate_limited）均人话。
 */
class ForgotPasswordActivity : AppCompatActivity() {

    private lateinit var emailInput: EditText
    private lateinit var codeInput: EditText
    private lateinit var passwordInput: EditText
    private lateinit var confirmInput: EditText
    private lateinit var errorText: TextView
    private lateinit var submitButton: TextView
    private lateinit var sendButton: TextView
    private var countdownJob: Job? = null
    private var secondsLeft = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEMO_MODE) {
            goLogin(null)
            return
        }
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        V2RealRepository.init(this)
        setContentView(buildUi())
    }

    private fun buildUi(): View {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        val top = V2.row(this)
        val back = V2.text(this, "‹ 返回登录", 15f, V2.color(this, R.color.v2_brand), bold = true)
        back.setPadding(0, V2.dp(this, 8f), V2.dp(this, 8f), V2.dp(this, 8f))
        back.isClickable = true
        back.setOnClickListener { finish() }
        top.addView(back)
        root.addView(top)

        root.addView(AppUi.authBrand(this))

        val card = V2.card(this)
        card.addView(V2.h2(this, "找回密码"))
        val lead = V2.body(this, "输入注册邮箱，我们会发送 6 位验证码；验证后即可设置新密码。")
        lead.setPadding(0, V2.dp(this, 6f), 0, V2.dp(this, 10f))
        card.addView(lead)

        val emailField = AppUi.field(this, "注册邮箱", "请输入注册时使用的邮箱")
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

        val passwordField = AppUi.field(this, "新密码", "至少 10 位，含字母和数字", password = true)
        passwordInput = passwordField.input
        card.addView(passwordField.view)
        val confirmField = AppUi.field(this, "确认新密码", "再输入一次新密码", password = true)
        confirmInput = confirmField.input
        card.addView(confirmField.view)

        errorText = AppUi.errorText(this)
        card.addView(errorText)
        submitButton = AppUi.primaryButton(this, "重置密码")
        submitButton.setOnClickListener { submit() }
        card.addView(submitButton)

        val linkRow = V2.row(this)
        linkRow.gravity = android.view.Gravity.CENTER
        linkRow.addView(AppUi.link(this, "想起密码了？去登录") { finish() })
        card.addView(linkRow)
        root.addView(card)

        val fine = V2.caption(this, "重置成功后，其他设备上的登录会失效，请用新密码重新登录。")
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
                val result = V2RealRepository.requestEmailCode(email, "reset")
                V2.toast(this@ForgotPasswordActivity, "如果该邮箱已注册，验证码会发送到邮箱")
                startCountdown(result.resendAfterSeconds)
            } catch (e: ApiException) {
                showError(AuthRules.friendlyError(e.kind.name, e.serverCode, e.retryAfterSeconds))
                if (e.kind == ApiErrorKind.RATE_LIMITED) {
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
        val invalid = AuthRules.resetError(email, code, password, confirm)
        if (invalid != null) {
            showError(invalid)
            return
        }
        hideError()
        submitButton.isEnabled = false
        submitButton.text = "重置中…"
        lifecycleScope.launch {
            try {
                V2RealRepository.init(this@ForgotPasswordActivity)
                V2RealRepository.resetPassword(email, code, password)
                // 重置成功：旧 token 失效 → 清本地会话/账号缓存/引导标记，回登录页
                AccountCaches.clear(this@ForgotPasswordActivity)
                V2RealRepository.logout(this@ForgotPasswordActivity)
                OnboardingPrefs.markDone(this@ForgotPasswordActivity)
                V2.toast(this@ForgotPasswordActivity, "密码已重置，请使用新密码登录")
                goLogin("密码已重置，请使用新密码登录")
            } catch (e: ApiException) {
                showError(AuthRules.friendlyError(e.kind.name, e.serverCode, e.retryAfterSeconds))
                submitButton.isEnabled = true
                submitButton.text = "重置密码"
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                showError("网络不稳定，请稍后重试")
                submitButton.isEnabled = true
                submitButton.text = "重置密码"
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

    private fun goLogin(notice: String?) {
        startActivity(
            Intent(this, LoginActivity::class.java).apply {
                if (!notice.isNullOrBlank()) putExtra(LoginActivity.EXTRA_NOTICE, notice)
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        finish()
    }

    companion object {
        fun intent(context: android.content.Context): Intent = Intent(context, ForgotPasswordActivity::class.java)
    }
}
