package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.R
import com.kidscloud.app.net.ApiErrorKind
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.lan.parseBind
import com.kidscloud.app.util.Validators
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * 产品化 B：首次使用 4 步引导（可跳过）：
 *  1 欢迎 → 2 插电/连 Wi-Fi → 3 创建账号或登录 → 4 输入设备标签 6 位绑定码（POST /api/bind）→ 完成。
 * 已有会话/已有设备不弹（LoginActivity/MainActivity 维护 OnboardingPrefs）；全流程不出现技术词。
 * bindOnly=true 时直接进入第 4 步（首页/我的「添加设备」复用）。
 */
class OnboardingActivity : AppCompatActivity() {

    private var step = 0
    private var bindOnly = false
    private var accountValue = ""
    private var passwordValue = ""
    private var deviceValue = ""
    private var codeValue = ""
    private var errorText: TextView? = null
    private var bindError: TextView? = null

    private val bindScanLauncher = registerForActivityResult(ScanContract()) { result ->
        val text = result.contents
        val qr = text?.let { parseBind(it) }
        if (qr == null) {
            V2.toast(this, "不是有效的绑定二维码")
            return@registerForActivityResult
        }
        deviceValue = qr.deviceId
        codeValue = qr.bindCode
        render()
        bindError?.let { submitBind(it) }
    }
    private var busy = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        V2RealRepository.init(this)
        bindOnly = intent.getBooleanExtra(EXTRA_BIND_ONLY, false)
        if (bindOnly) {
            if (!V2RealRepository.hasSession(this)) {
                startActivity(LoginActivity::class.java.let { Intent(this, it) })
                finish()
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
        val skipText = if (bindOnly) "取消" else "跳过引导"
        val skip = V2.text(this, skipText, 14f, V2.color(this, R.color.v2_text_2))
        skip.setPadding(V2.dp(this, 12f), V2.dp(this, 8f), 0, V2.dp(this, 8f))
        skip.isClickable = true
        skip.setOnClickListener {
            if (bindOnly) {
                finish()
            } else {
                OnboardingPrefs.markDone(this)
                goLoginOrMain()
            }
        }
        top.addView(skip)
        root.addView(top)

        if (!bindOnly) {
            root.addView(V2.caption(this, "第 " + (step + 1) + " 步 / 共 4 步"))
        }

        when (step) {
            STEP_WELCOME -> renderWelcome(root)
            STEP_SETUP -> renderSetup(root)
            STEP_ACCOUNT -> renderAccount(root)
            else -> renderBind(root)
        }
        errorText = null
        setContentView(page)
    }

    private fun errorText(): TextView = V2.text(this, "", 13f, V2.color(this, R.color.v2_danger)).also {
        it.visibility = View.GONE
        errorText = it
    }

    private fun renderWelcome(root: LinearLayout) {
        val hello = V2.column(this)
        hello.setPadding(0, V2.dp(this, 48f), 0, V2.dp(this, 24f))
        hello.gravity = android.view.Gravity.CENTER_HORIZONTAL
        hello.addView(V2.logo(this, "树", R.color.v2_brand, 72f))
        hello.addView(V2.h1(this, "欢迎使用小树守护"))
        hello.addView(V2.body(this, "把设备插上电、连好家里的 Wi-Fi，就能在手机上管孩子的上网时间。"))
        root.addView(hello)

        val next = V2.btn(this, "开始设置", V2.BtnStyle.BRAND)
        next.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
        next.setOnClickListener { goStep(STEP_SETUP) }
        root.addView(next)
    }

    private fun renderSetup(root: LinearLayout) {
        root.addView(V2.titleRow(this, "插电并连接 Wi-Fi", "三步把设备连到家里网络"))
        val card = V2.card(this)
        card.addView(stepRow("1", "把设备插上电源，等指示灯亮起"))
        card.addView(V2.divider(this))
        card.addView(stepRow("2", "用手机连接设备标签上写的 Wi-Fi 名称"))
        card.addView(V2.divider(this))
        card.addView(stepRow("3", "连好后回到这里，继续下一步"))
        root.addView(card)

        val next = V2.btn(this, "已连好，下一步", V2.BtnStyle.BRAND)
        next.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
        next.setOnClickListener { goStep(STEP_ACCOUNT) }
        root.addView(next)
        root.addView(backLink { goStep(STEP_WELCOME) })
    }

    private fun renderAccount(root: LinearLayout) {
        if (V2RealRepository.hasSession(this)) {
            goStep(STEP_BIND)
            return
        }
        root.addView(V2.titleRow(this, "创建账号或登录", "账号用来在手机上管理家里的设备"))
        val card = V2.card(this)
        card.addView(V2.h2(this, "家长账号"))
        val account = input("账号（3–64 位字母、数字、_ 或 -）", accountValue)
        card.addView(account)
        val password = input("密码", passwordValue).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        card.addView(password)
        val error = errorText()
        card.addView(error)

        val create = V2.btn(this, "创建账号并继续", V2.BtnStyle.BRAND)
        create.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
        create.setOnClickListener {
            accountValue = account.text?.toString()?.trim().orEmpty()
            passwordValue = password.text?.toString().orEmpty()
            submitAccount(register = true, error)
        }
        card.addView(create)

        val login = V2.btn(this, "已有账号，登录并继续", V2.BtnStyle.OUTLINE)
        login.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f)).apply {
            topMargin = V2.dp(this@OnboardingActivity, 10f)
        }
        login.setOnClickListener {
            accountValue = account.text?.toString()?.trim().orEmpty()
            passwordValue = password.text?.toString().orEmpty()
            submitAccount(register = false, error)
        }
        card.addView(login)
        root.addView(card)
        root.addView(backLink { goStep(STEP_SETUP) })
    }

    private fun renderBind(root: LinearLayout) {
        root.addView(V2.titleRow(this, "添加你的设备", "输入设备标签上的 6 位绑定码"))
        val card = V2.card(this)
        card.addView(V2.body(this, "设备标签上还有设备编号（形如 KIDS-XXXX），请一并填写。"))
        val scan = V2.btn(this, "扫码绑定（机身二维码）", V2.BtnStyle.SOFT)
        scan.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f)).apply {
            bottomMargin = V2.dp(this@OnboardingActivity, 10f)
        }
        scan.setOnClickListener {
            val opts = ScanOptions().apply {
                setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                setPrompt("对准机身绑定二维码")
                setBeepEnabled(false)
                setOrientationLocked(false)
            }
            try { bindScanLauncher.launch(opts) } catch (e: Exception) { V2.toast(this@OnboardingActivity, "无法打开相机") }
        }
        card.addView(scan)
        val device = input("设备编号（标签上的 KIDS-XXXX）", deviceValue)
        card.addView(device)
        val code = input("6 位绑定码", codeValue).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
        }
        card.addView(code)
        val error = errorText()
        bindError = error
        card.addView(error)
        val bind = V2.btn(this, "完成添加", V2.BtnStyle.BRAND)
        bind.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
        bind.setOnClickListener {
            deviceValue = device.text?.toString()?.trim().orEmpty()
            codeValue = code.text?.toString()?.trim().orEmpty()
            submitBind(error)
        }
        card.addView(bind)
        if (!bindOnly) {
            val later = V2.btn(this, "稍后再说，先进入", V2.BtnStyle.OUTLINE)
            later.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f)).apply {
                topMargin = V2.dp(this@OnboardingActivity, 10f)
            }
            later.setOnClickListener {
                OnboardingPrefs.markDone(this)
                goMain()
            }
            card.addView(later)
        }
        root.addView(card)
        if (!bindOnly) root.addView(backLink { goStep(STEP_ACCOUNT) })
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
        back.setPadding(0, V2.dp(this, 16f), 0, 0)
        back.isClickable = true
        back.setOnClickListener { onClick() }
        return back
    }

    private fun input(hint: String, value: String): EditText = EditText(this).apply {
        this.hint = hint
        setText(value)
        textSize = 15f
        setTextColor(V2.color(this@OnboardingActivity, R.color.v2_text_1))
        setHintTextColor(V2.color(this@OnboardingActivity, R.color.v2_text_3))
        setBackground(V2.rounded(this@OnboardingActivity, R.color.v2_surface, 12f, strokeColorRes = R.color.v2_border))
        setPadding(V2.dp(this@OnboardingActivity, 12f), V2.dp(this@OnboardingActivity, 12f), V2.dp(this@OnboardingActivity, 12f), V2.dp(this@OnboardingActivity, 12f))
        minHeight = V2.dp(this@OnboardingActivity, 48f)
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.bottomMargin = V2.dp(this@OnboardingActivity, 12f)
        layoutParams = lp
    }

    private fun submitAccount(register: Boolean, error: TextView) {
        if (busy) return
        val userId = accountValue
        val pwd = passwordValue
        val validation = Validators.userIdError(userId) ?: Validators.passwordError(pwd)
        if (validation != null) {
            showError(error, validation)
            return
        }
        busy = true
        lifecycleScope.launch {
            try {
                V2RealRepository.init(this@OnboardingActivity)
                if (register) V2RealRepository.register(userId, pwd) else V2RealRepository.login(userId, pwd)
                goStep(STEP_BIND)
            } catch (e: ApiException) {
                showError(error, friendlyAccount(e, register))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                showError(error, "网络不稳定，请稍后重试")
            } finally {
                busy = false
            }
        }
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
                showError(error, "请输入设备标签上的 6 位绑定码")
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
                // 409 already_bound 视为已在账号下，直接完成
                if (e.kind == ApiErrorKind.CONFLICT || e.serverCode == "already_bound") {
                    OnboardingPrefs.markDone(this@OnboardingActivity)
                    goMain()
                } else if (e.kind == ApiErrorKind.UNAUTHORIZED) {
                    OnboardingPrefs.markDone(this@OnboardingActivity)
                    V2RealRepository.logout(this@OnboardingActivity)
                    goLogin()
                } else {
                    showError(error, friendlyBind(e))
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

    private fun friendlyAccount(e: ApiException, register: Boolean): String = when (e.kind) {
        ApiErrorKind.UNAUTHORIZED -> if (register) "注册未成功，请稍后再试或直接登录" else "账号或密码不正确"
        ApiErrorKind.CONFLICT -> "这个账号已存在，请直接登录"
        ApiErrorKind.RATE_LIMITED -> "尝试次数太多，请稍后再试"
        ApiErrorKind.BAD_REQUEST -> "账号或密码格式不正确"
        ApiErrorKind.NETWORK, ApiErrorKind.TIMEOUT -> "网络不稳定，请检查网络后重试"
        ApiErrorKind.SERVER_ERROR -> if (register) "注册暂时不可用，请稍后再试或直接登录" else "服务暂时不可用，请稍后再试"
        else -> if (register) "注册未成功，请稍后再试或直接登录" else "操作失败，请稍后重试"
    }

    private fun friendlyBind(e: ApiException): String = when (e.kind) {
        ApiErrorKind.BAD_REQUEST -> "绑定码不正确，请检查设备标签后重试"
        ApiErrorKind.FORBIDDEN -> "这个设备已被其他账号绑定"
        ApiErrorKind.RATE_LIMITED -> "尝试次数太多，请稍后再试"
        ApiErrorKind.NETWORK, ApiErrorKind.TIMEOUT -> "网络不稳定，请检查网络后重试"
        ApiErrorKind.SERVER_ERROR -> "服务暂时不可用，请稍后再试"
        else -> "添加未成功，请稍后重试"
    }

    private fun showError(error: TextView, message: String) {
        error.visibility = View.VISIBLE
        error.text = message
    }

    private fun goStep(next: Int) {
        step = next.coerceIn(STEP_WELCOME, STEP_BIND)
        render()
    }

    private fun goLoginOrMain() {
        if (V2RealRepository.hasSession(this)) goMain() else goLogin()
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

        fun intent(context: Context): Intent = Intent(context, OnboardingActivity::class.java)

        fun bindOnlyIntent(context: Context): Intent =
            Intent(context, OnboardingActivity::class.java).putExtra(EXTRA_BIND_ONLY, true)
    }
}
