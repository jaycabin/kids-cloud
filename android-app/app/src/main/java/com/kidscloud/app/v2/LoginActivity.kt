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
import com.kidscloud.app.net.ApiErrorKind
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.util.Validators
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * 产品化 A：家长登录/注册页（主流程只保留品牌、账号、密码、登录/注册、新用户入口）。
 *
 * - 技术设置（连接地址、局域网、演示数据等）全部移出主流程，仅隐藏的“开发者设置”可访问；
 * - 点击品牌（或底部关于版本）7 次进入开发者设置（需在页面内操作，主流程不出现入口）；
 * - 新用户注册走 POST /api/auth/register（{user_id,password} → token；接口未上线时按普通错误提示）；
 * - 新手引导（OnboardingActivity）仅在首次、未完成且无会话时展示；已有会话不重复弹。
 */
class LoginActivity : AppCompatActivity() {

    private lateinit var account: EditText
    private lateinit var password: EditText
    private lateinit var errorText: TextView
    private lateinit var loginButton: TextView
    private lateinit var modeTitle: TextView
    private lateinit var modeLink: TextView
    private var registerMode = false
    private var secretTaps = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEMO_MODE) {
            goMain()
            return
        }
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        V2RealRepository.init(this)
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
        if (!forceLogin && !OnboardingPrefs.isDone(this)) {
            startActivity(OnboardingActivity.intent(this))
            finish()
            return
        }
        setContentView(buildUi())
    }

    private fun buildUi(): View {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        // 品牌区：连点 7 次进入开发者设置（隐藏入口）
        val brand = V2.column(this)
        brand.setPadding(0, V2.dp(this, 36f), 0, V2.dp(this, 24f))
        brand.gravity = android.view.Gravity.CENTER_HORIZONTAL
        brand.addView(V2.logo(this, "树", R.color.v2_brand, 64f))
        brand.addView(V2.text(this, "小树守护", 26f, V2.color(this, R.color.v2_text_1), bold = true))
        brand.addView(V2.caption(this, "让上网有规矩，也有温度"))
        brand.isClickable = true
        brand.setOnClickListener { onSecretTap() }
        root.addView(brand)

        val card = V2.card(this)
        modeTitle = V2.h2(this, "家长登录")
        card.addView(modeTitle)
        account = input("账号", "")
        card.addView(account)
        password = input("密码", "").apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        card.addView(password)
        errorText = V2.text(this, "", 13f, V2.color(this, R.color.v2_danger))
        errorText.visibility = View.GONE
        card.addView(errorText)
        loginButton = V2.btn(this, "登 录", V2.BtnStyle.BRAND)
        loginButton.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
        loginButton.setOnClickListener { submit() }
        card.addView(loginButton)
        modeLink = V2.text(this, "新用户？创建账号", 14f, V2.color(this, R.color.v2_brand), bold = true)
        modeLink.setPadding(0, V2.dp(this, 14f), 0, 0)
        modeLink.isClickable = true
        modeLink.setOnClickListener { toggleMode() }
        card.addView(modeLink)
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

    private fun toggleMode() {
        registerMode = !registerMode
        modeTitle.text = if (registerMode) "创建账号" else "家长登录"
        loginButton.text = if (registerMode) "注册并登录" else "登 录"
        modeLink.text = if (registerMode) "已有账号？去登录" else "新用户？创建账号"
        errorText.visibility = View.GONE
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
    }

    private fun submit() {
        val userId = account.text?.toString()?.trim().orEmpty()
        val pwd = password.text?.toString().orEmpty()
        Validators.userIdError(userId)?.let { showError(it); return }
        Validators.passwordError(pwd)?.let { showError(it); return }
        hideError()
        val registering = registerMode
        loginButton.isEnabled = false
        loginButton.text = if (registering) "注册中…" else "登录中…"
        lifecycleScope.launch {
            try {
                V2RealRepository.init(this@LoginActivity)
                if (registering) V2RealRepository.register(userId, pwd) else V2RealRepository.login(userId, pwd)
                OnboardingPrefs.markDone(this@LoginActivity)
                goMain()
            } catch (e: ApiException) {
                showError(friendly(e))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                showError("网络不稳定，请稍后重试")
            } finally {
                loginButton.isEnabled = true
                loginButton.text = if (registering) "注册并登录" else "登 录"
            }
        }
    }

    private fun friendly(e: ApiException): String = when (e.kind) {
        ApiErrorKind.UNAUTHORIZED -> if (registerMode) "注册未成功，请稍后再试或直接登录" else "账号或密码不正确"
        ApiErrorKind.CONFLICT -> "这个账号已存在，请直接登录"
        ApiErrorKind.RATE_LIMITED -> "尝试次数太多，请稍后再试"
        ApiErrorKind.BAD_REQUEST -> "账号或密码格式不正确"
        ApiErrorKind.NETWORK, ApiErrorKind.TIMEOUT -> "网络不稳定，请检查网络后重试"
        ApiErrorKind.SERVER_ERROR -> "服务暂时不可用，请稍后再试"
        else -> "操作失败，请稍后重试"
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
