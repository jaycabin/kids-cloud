package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.R
import com.kidscloud.app.net.ApiErrorKind
import com.kidscloud.app.net.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * 批次12：首次使用 4 步引导（可跳过）：
 *  1 欢迎 → 2 连接小树路由器 → 3 创建家长账号（去注册/登录） → 4 绑定路由器（设备编号 + 6 位绑定码，POST /api/bind）。
 * - 已有会话/已有设备不弹；跳过/完成后记 OnboardingPrefs；
 * - resumeBind：注册/登录成功后回到第 4 步绑定路由器；
 * - bindOnly：首页/我的「添加设备」复用绑定步骤（取消返回）。
 * 不出现技术术语；不伪造扫码。
 */
class OnboardingActivity : AppCompatActivity() {

    private var step = 0
    private var bindOnly = false
    private var resumeBind = false
    private var deviceValue = ""
    private var codeValue = ""
    private var errorText: TextView? = null
    private var busy = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        V2RealRepository.init(this)
        bindOnly = intent.getBooleanExtra(EXTRA_BIND_ONLY, false)
        resumeBind = intent.getBooleanExtra(EXTRA_RESUME_BIND, false)
        if (bindOnly || resumeBind) {
            if (!V2RealRepository.hasSession(this)) {
                goLogin()
                return
            }
            step = STEP_BIND
        } else {
            if (V2RealRepository.hasSession(this)) {
                OnboardingPrefs.markDone(this)
                goMain()
                return
            }
            step = STEP_WELCOME
        }
        render()
    }

    private fun render() {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        val top = V2.row(this)
        top.addView(V2.space(this, 1f), LinearLayout.LayoutParams(0, 1))
        val skipLabel = when {
            bindOnly -> "取消"
            step == STEP_BIND -> "稍后再说"
            else -> "跳过引导"
        }
        val skip = V2.text(this, skipLabel, 14f, V2.color(this, R.color.v2_text_2))
        skip.setPadding(V2.dp(this, 12f), V2.dp(this, 8f), 0, V2.dp(this, 8f))
        skip.isClickable = true
        skip.setOnClickListener { onSkip() }
        top.addView(skip)
        root.addView(top)

        if (!bindOnly && !resumeBind) {
            root.addView(V2.caption(this, "第 " + (step + 1) + " 步 / 共 4 步"))
        }

        when (step) {
            STEP_WELCOME -> renderWelcome(root)
            STEP_SETUP -> renderSetup(root)
            STEP_ACCOUNT -> renderAccount(root)
            else -> renderBind(root)
        }
        setContentView(page)
    }

    private fun onSkip() {
        when {
            bindOnly -> finish()
            else -> {
                OnboardingPrefs.markDone(this)
                if (V2RealRepository.hasSession(this)) goMain() else goLogin()
            }
        }
    }

    private fun errorText(): TextView = AppUi.errorText(this).also {
        errorText = it
    }

    private fun renderWelcome(root: LinearLayout) {
        val hero = AppUi.heroCard(this)
        val mark = V2.logo(this, "树", R.color.v2_brand, 72f).apply {
            setTextColor(android.graphics.Color.WHITE)
            background = android.graphics.drawable.GradientDrawable().apply {
                setColor(0x33FFFFFF)
                cornerRadius = V2.dp(this@OnboardingActivity, 22f).toFloat()
            }
            gravity = android.view.Gravity.CENTER
        }
        val heroRow = V2.row(this)
        heroRow.gravity = android.view.Gravity.CENTER
        heroRow.addView(mark)
        hero.addView(heroRow)
        val title = V2.text(this, "小树守护", 26f, android.graphics.Color.WHITE, bold = true)
        title.gravity = android.view.Gravity.CENTER
        title.setPadding(0, V2.dp(this, 14f), 0, V2.dp(this, 4f))
        hero.addView(title)
        val caption = V2.text(this, "让上网有规矩，也有温度", 13f, 0xCCFFFFFF.toInt())
        caption.gravity = android.view.Gravity.CENTER
        hero.addView(caption)
        root.addView(hero)

        root.addView(V2.h2(this, "欢迎使用小树守护"))
        val body = V2.body(this, "小树守护帮你管理家里的网络：什么时候能上网、能玩什么、答题后放行多久，都不用再吼孩子。")
        body.setPadding(0, V2.dp(this, 8f), 0, V2.dp(this, 18f))
        root.addView(body)

        val next = AppUi.primaryButton(this, "开始设置")
        next.setOnClickListener { goStep(STEP_SETUP) }
        root.addView(next)
    }

    private fun renderSetup(root: LinearLayout) {
        root.addView(V2.titleRow(this, "连接小树路由器", "三步把路由器连到家里网络"))
        val card = V2.card(this)
        card.addView(stepRow("1", "把路由器插上电源，等指示灯亮起"))
        card.addView(V2.divider(this))
        card.addView(stepRow("2", "用手机连接路由器标签上写的 Wi-Fi 名称"))
        card.addView(V2.divider(this))
        card.addView(stepRow("3", "连好后回到这里，继续下一步"))
        root.addView(card)

        val next = AppUi.primaryButton(this, "已连好，下一步")
        next.setOnClickListener { goStep(STEP_ACCOUNT) }
        root.addView(next)
        val loginLook = V2.text(this, "先登录看看", 13f, V2.color(this, R.color.v2_text_2))
        loginLook.gravity = android.view.Gravity.CENTER
        loginLook.setPadding(0, V2.dp(this, 14f), 0, 0)
        loginLook.isClickable = true
        loginLook.setOnClickListener {
            OnboardingPrefs.markDone(this)
            goLogin()
        }
        root.addView(loginLook)
        root.addView(backLink { goStep(STEP_WELCOME) })
    }

    private fun renderAccount(root: LinearLayout) {
        root.addView(V2.titleRow(this, "创建家长账号", "只需要一个邮箱和密码"))
        val card = V2.card(this)
        card.addView(
            V2.body(this, "账号用于登录和找回密码；密码至少 10 位，并同时包含字母和数字。"),
        )
        val create = AppUi.primaryButton(this, "创建账号")
        create.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 50f)).apply {
            topMargin = V2.dp(this@OnboardingActivity, 14f)
        }
        create.setOnClickListener {
            startActivity(RegisterActivity.intent(this, fromOnboarding = true))
        }
        card.addView(create)

        val login = V2.btn(this, "已有账号，去登录", V2.BtnStyle.OUTLINE)
        login.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 46f)).apply {
            topMargin = V2.dp(this@OnboardingActivity, 10f)
        }
        login.setOnClickListener {
            startActivity(Intent(this, LoginActivity::class.java).apply {
                putExtra(LoginActivity.EXTRA_FROM_ONBOARDING, true)
            })
        }
        card.addView(login)
        root.addView(card)
        root.addView(backLink { goStep(STEP_SETUP) })
    }

    private fun renderBind(root: LinearLayout) {
        root.addView(V2.titleRow(this, "绑定你的路由器", "输入路由器标签上的设备编号和 6 位绑定码"))
        if (!V2RealRepository.hasSession(this)) {
            val card = V2.card(this)
            card.addView(V2.body(this, "请先登录或创建账号，再绑定路由器。"))
            val login = AppUi.primaryButton(this, "去登录 / 创建账号")
            login.setOnClickListener {
                OnboardingPrefs.markDone(this)
                goLogin()
            }
            card.addView(login)
            root.addView(card)
            return
        }
        val card = V2.card(this)
        card.addView(V2.body(this, "设备编号和 6 位绑定码都印在路由器底部标签上。"))
        val deviceField = AppUi.field(this, "设备编号", "标签上的设备编号（形如 KIDS-XXXX）")
        deviceField.input.setText(deviceValue)
        card.addView(deviceField.view)
        val codeField = AppUi.field(this, "6 位绑定码", "请输入 6 位数字绑定码", number = true)
        codeField.input.setText(codeValue)
        card.addView(codeField.view)
        val error = errorText()
        card.addView(error)
        val bind = AppUi.primaryButton(this, "完成绑定")
        bind.setOnClickListener {
            deviceValue = deviceField.input.text?.toString()?.trim().orEmpty()
            codeValue = codeField.input.text?.toString()?.trim().orEmpty()
            submitBind(error)
        }
        card.addView(bind)
        root.addView(card)
        if (!bindOnly && !resumeBind) root.addView(backLink { goStep(STEP_ACCOUNT) })
    }

    private fun stepRow(index: String, text: String): View {
        val row = V2.row(this)
        row.setPadding(0, V2.dp(this, 12f), 0, V2.dp(this, 12f))
        row.addView(V2.avatar(this, index, R.color.v2_brand_soft, 32f))
        val body = V2.body(this, text)
        body.setPadding(V2.dp(this, 12f), 0, 0, 0)
        row.addView(body, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        return row
    }

    private fun backLink(onClick: () -> Unit): View {
        val back = V2.text(this, "上一步", 14f, V2.color(this, R.color.v2_brand), bold = true)
        back.gravity = android.view.Gravity.CENTER
        back.setPadding(0, V2.dp(this, 16f), 0, 0)
        back.isClickable = true
        back.setOnClickListener { onClick() }
        return back
    }

    private fun submitBind(error: TextView) {
        if (busy) return
        val deviceId = deviceValue
        val code = codeValue
        when {
            deviceId.isBlank() -> {
                showError(error, "请填写设备编号")
                return
            }
            !code.matches(Regex("^\\d{6}$")) -> {
                showError(error, "请输入路由器标签上的 6 位绑定码")
                return
            }
        }
        busy = true
        lifecycleScope.launch {
            try {
                V2RealRepository.init(this@OnboardingActivity)
                V2RealRepository.bindDevice(deviceId, code)
                OnboardingPrefs.markDone(this@OnboardingActivity)
                goMain()
            } catch (e: ApiException) {
                when {
                    e.kind == ApiErrorKind.CONFLICT || e.serverCode == "already_bound" -> {
                        OnboardingPrefs.markDone(this@OnboardingActivity)
                        goMain()
                    }
                    e.kind == ApiErrorKind.UNAUTHORIZED -> {
                        AccountCaches.clear(this@OnboardingActivity)
                        V2RealRepository.logout(this@OnboardingActivity)
                        goLogin()
                    }
                    else -> showError(error, friendlyBind(e))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                showError(error, "网络不稳定，请稍后重试")
            } finally {
                busy = false
            }
        }
    }

    private fun friendlyBind(e: ApiException): String = when {
        e.serverCode == "invalid_bind_code" -> "绑定码不正确，请检查路由器标签后重试"
        e.kind == ApiErrorKind.FORBIDDEN -> "这个路由器已被其他账号绑定"
        e.kind == ApiErrorKind.RATE_LIMITED -> "尝试次数太多，请稍后再试"
        e.kind == ApiErrorKind.NETWORK || e.kind == ApiErrorKind.TIMEOUT -> "网络不稳定，请检查网络后重试"
        e.kind == ApiErrorKind.SERVER_ERROR -> "服务暂时不可用，请稍后再试"
        else -> "绑定未成功，请稍后重试"
    }

    private fun showError(error: TextView, message: String) {
        error.visibility = View.VISIBLE
        error.text = message
    }

    private fun goStep(next: Int) {
        step = next.coerceIn(STEP_WELCOME, STEP_BIND)
        render()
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

    companion object {
        private const val STEP_WELCOME = 0
        private const val STEP_SETUP = 1
        private const val STEP_ACCOUNT = 2
        private const val STEP_BIND = 3
        private const val EXTRA_BIND_ONLY = "extra_bind_only"
        private const val EXTRA_RESUME_BIND = "extra_resume_bind"

        fun intent(context: Context): Intent = Intent(context, OnboardingActivity::class.java)

        /** 首页/我的「添加设备」：仅绑定步骤，取消返回。 */
        fun bindOnlyIntent(context: Context): Intent =
            Intent(context, OnboardingActivity::class.java).putExtra(EXTRA_BIND_ONLY, true)

        /** 注册/登录成功/引导流程：回到第 4 步绑定路由器。 */
        fun resumeBindIntent(context: Context): Intent =
            Intent(context, OnboardingActivity::class.java).putExtra(EXTRA_RESUME_BIND, true)
    }
}
