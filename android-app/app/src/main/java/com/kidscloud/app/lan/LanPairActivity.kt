package com.kidscloud.app.lan

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.R
import com.kidscloud.app.v2.MainActivity
import com.kidscloud.app.v2.V2
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 局域网直连配对/设置（T63 B3）：
 *  - 自动读取家庭 Wi-Fi 网关 IP（可手动改，仅允许私网）；
 *  - 输入机身贴码 pair_key（不保存、不打印）；
 *  - 配对成功 token 存 EncryptedSharedPreferences；可测试连接/解除配对/进入主界面；
 *  - 不做 Wi-Fi 密码回退；LAN 明文仅在私网 + 家庭 Wi-Fi + 用户开启时启用。
 */
class LanPairActivity : AppCompatActivity() {

    private lateinit var gatewayInput: EditText
    private lateinit var pairKeyInput: EditText
    private lateinit var statusText: android.widget.TextView
    private var rendering = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        LanController.init(this)
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        render()
    }

    private fun render() {
        val pairing = LanController.currentPairing(this)
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)
        rendering = false

        root.addView(backBar())
        root.addView(V2.titleRow(this, "局域网直连", "家庭 Wi-Fi 内直连路由器，无需云端服务器"))

        root.addView(
            V2.banner(
                this,
                "仅家庭 Wi-Fi + 私网地址可用；LAN 明文仅在本通道、需你主动开启；云端 API/MQTT 仍强制 HTTPS/TLS。",
                R.color.v2_info_soft,
                R.color.v2_brand_dark,
            ),
        )

        val pairCard = V2.card(this)
        pairCard.addView(V2.h2(this, "连接设置"))
        val detected = LanNetwork.gatewayIp(this)
        pairCard.addView(
            V2.caption(
                this,
                if (LanNetwork.isOnHomeWifi(this)) {
                    if (detected != null) "已检测到家庭 Wi-Fi，网关：" + detected else "已在家庭 Wi-Fi，但未取到网关，请手动填写"
                } else {
                    "当前未连接家庭 Wi-Fi；LAN 直连仅在家庭 Wi-Fi 内可用（可先填写地址保存）"
                },
            ),
        )
        gatewayInput = input("路由器地址（如 192.168.1.1）", pairing?.baseHost ?: detected ?: "")
        pairCard.addView(gatewayInput)
        pairKeyInput = input("配对密钥 pair_key（机身贴码，不保存）", "").apply {
            inputType = InputType.TYPE_CLASS_TEXT
        }
        pairCard.addView(pairKeyInput)
        val pairButton = V2.btn(this, if (pairing != null) "重新配对" else "配对并进入", V2.BtnStyle.BRAND)
        pairButton.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
        pairButton.setOnClickListener { doPair() }
        pairCard.addView(pairButton)
        root.addView(pairCard)

        val statusCard = V2.card(this)
        statusCard.addView(V2.h2(this, "配对状态"))
        statusText = V2.body(this, if (pairing == null) "未配对" else "已配对 · " + pairing.deviceId)
        statusCard.addView(statusText)
        if (pairing != null) {
            val status = LanController.cachedStatus()
            if (status != null) {
                statusCard.addView(V2.caption(this, "固件 " + status.fw.ifBlank { "未知" } + " · 状态 " + status.state.state))
            }
            val buttons = V2.row(this)
            val test = V2.btn(this, "测试连接", V2.BtnStyle.SOFT)
            test.layoutParams = LinearLayout.LayoutParams(0, V2.dp(this, 44f), 1f)
            test.setOnClickListener { doRefreshStatus() }
            buttons.addView(test)
            buttons.addView(V2.space(this, 8f))
            val unpair = V2.btn(this, "解除配对", V2.BtnStyle.OUTLINE)
            unpair.layoutParams = LinearLayout.LayoutParams(0, V2.dp(this, 44f), 1f)
            unpair.setOnClickListener {
                LanController.forget(this)
                V2.toast(this, "已解除配对（云端登录不受影响）")
                render()
            }
            buttons.addView(unpair)
            statusCard.addView(buttons)
            val enter = V2.btn(this, "进入主界面（局域网模式）", V2.BtnStyle.BRAND)
            enter.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
            enter.setOnClickListener { goMain() }
            statusCard.addView(enter)
        }
        root.addView(statusCard)

        val note = V2.softCard(this, R.color.v2_warning_soft)
        note.addView(V2.text(this, "安全说明", 15f, V2.color(this, R.color.v2_warning), bold = true))
        note.addView(
            V2.body(
                this,
                "pair_key 仅用于首次配对，不写入磁盘/日志；配对 token 存储于 Android Keystore 加密存储。" +
                    "同网段明文传输可被嗅探，请仅在自家 Wi-Fi 使用；公网地址绝不会走 HTTP。",
            ),
        )
        root.addView(note)
        setContentView(page)
    }

    private fun doPair() {
        if (rendering) return
        rendering = true
        val host = gatewayInput.text?.toString()?.trim().orEmpty()
        val key = pairKeyInput.text?.toString()?.trim().orEmpty()
        val error = when {
            host.isBlank() -> "请填写路由器地址"
            !LanAddressRules.isPrivateHost(host) -> "路由器地址必须是私网 IP（如 192.168.x.x / 10.x.x.x）"
            !LanNetwork.isOnHomeWifi(this) -> "请先连接家庭 Wi-Fi（配对需要与路由器同一局域网）"
            else -> null
        }
        if (error != null) {
            rendering = false
            V2.toast(this, error)
            return
        }
        lifecycleScope.launch {
            try {
                val result = withContext(Dispatchers.IO) { LanController.pair(this@LanPairActivity, host, key) }
                val status = withContext(Dispatchers.IO) { LanController.refreshStatus(this@LanPairActivity) }
                if (status != null) {
                    statusText.text = "已配对 · " + result.deviceId + " · 固件 " + status.fw.ifBlank { "未知" }
                }
                V2.toast(this@LanPairActivity, "配对成功：" + result.deviceId)
                goMain()
            } catch (e: LanApiException) {
                val message = when (e.kind) {
                    LanErrorKind.UNAUTHORIZED, LanErrorKind.FORBIDDEN -> "配对失败：" + e.message
                    LanErrorKind.RATE_LIMITED -> "配对失败：尝试过于频繁，请稍后再试"
                    LanErrorKind.INVALID_TARGET -> e.message
                    else -> "配对失败：" + e.message
                }
                V2.toast(this@LanPairActivity, message)
                render()
            } catch (e: Exception) {
                V2.toast(this@LanPairActivity, "配对失败：" + (e.message ?: "网络异常"))
                render()
            } finally {
                rendering = false
            }
        }
    }

    private fun doRefreshStatus() {
        lifecycleScope.launch {
            val status = withContext(Dispatchers.IO) { LanController.refreshStatus(this@LanPairActivity) }
            if (status == null) {
                V2.toast(this@LanPairActivity, "连接失败：请确认家庭 Wi-Fi/路由器地址，或重新配对")
            } else {
                V2.toast(this@LanPairActivity, "连接成功 · 固件 " + status.fw.ifBlank { "未知" })
            }
            render()
        }
    }

    private fun input(hint: String, value: String): EditText = EditText(this).apply {
        this.hint = hint
        setText(value)
        textSize = 15f
        setTextColor(V2.color(this@LanPairActivity, R.color.v2_text_1))
        setHintTextColor(V2.color(this@LanPairActivity, R.color.v2_text_3))
        setBackground(V2.rounded(this@LanPairActivity, R.color.v2_surface, 12f, strokeColorRes = R.color.v2_border))
        setPadding(V2.dp(this@LanPairActivity, 12f), V2.dp(this@LanPairActivity, 12f), V2.dp(this@LanPairActivity, 12f), V2.dp(this@LanPairActivity, 12f))
        minHeight = V2.dp(this@LanPairActivity, 48f)
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.bottomMargin = V2.dp(this@LanPairActivity, 12f)
        layoutParams = lp
    }

    private fun backBar(): View {
        val row = V2.row(this)
        val back = V2.text(this, "‹ 返回", 15f, V2.color(this, R.color.v2_brand), bold = true)
        back.setPadding(0, V2.dp(this, 8f), V2.dp(this, 8f), V2.dp(this, 8f))
        back.isClickable = true
        back.setOnClickListener { finish() }
        row.addView(back)
        row.addView(V2.caption(this, "局域网直连"))
        return row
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
        fun intent(context: Context): Intent = Intent(context, LanPairActivity::class.java)
    }
}
