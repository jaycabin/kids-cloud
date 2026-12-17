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
import com.kidscloud.app.v2.V2RealRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 局域网直连配对/多设备管理（T63/M3）：
 *  - 自动读取家庭 Wi-Fi 网关 IP（可手动改，仅允许私网）；输入机身 pair_key（不保存/不打印）；
 *  - 配对成功 token 存 EncryptedSharedPreferences；**按 deviceId 多台管理**：设为当前/测试连接/启停/解除；
 *  - 切换设备不丢其他配对 token；LAN-only 与云端混合时可逐台启用；
 *  - 不做 Wi-Fi 密码回退；LAN 明文仅在私网 + 家庭 Wi-Fi + 用户开启时启用。
 */
class LanPairActivity : AppCompatActivity() {

    private lateinit var gatewayInput: EditText
    private var pendingHost: String? = null
    private var pendingKey: String? = null
    private var pendingAuto = false
    private lateinit var pairKeyInput: EditText
    private var rendering = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        LanController.init(this)
        pendingHost = intent.getStringExtra(EXTRA_HOST)
        pendingKey = intent.getStringExtra(EXTRA_KEY)
        pendingAuto = intent.getBooleanExtra(EXTRA_AUTO, false)
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        render()
    }

    private fun render() {
        val pairings = LanController.pairings(this)
        val activeId = LanController.activeDeviceId(this)
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)
        rendering = false

        root.addView(backBar())
        root.addView(V2.titleRow(this, "局域网直连", "家庭 Wi-Fi 内直连路由器 · 支持多台设备"))

        root.addView(
            V2.banner(
                this,
                "仅家庭 Wi-Fi + 私网地址可用；LAN 明文仅在本通道、需你主动开启；云端 API/MQTT 仍强制 HTTPS/TLS。",
                R.color.v2_info_soft,
                R.color.v2_brand_dark,
            ),
        )

        // 已配对设备列表（多台管理）
        val listCard = V2.card(this)
        listCard.addView(V2.h2(this, "已配对设备（" + pairings.size + " 台）"))
        if (pairings.isEmpty()) {
            listCard.addView(V2.body(this, "尚未配对。请在下方填写路由器地址与 pair_key。"))
        } else {
            pairings.forEach { pairing ->
                listCard.addView(pairingBlock(pairing, isActive = pairing.deviceId == activeId, total = pairings.size))
                listCard.addView(V2.divider(this))
            }
            if (LanController.isEnabled(this)) {
                val enter = V2.btn(
                    this,
                    if (V2RealRepository.hasSession(this)) "进入主界面" else "进入主界面（局域网模式）",
                    V2.BtnStyle.BRAND,
                )
                enter.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
                enter.setOnClickListener { goMain() }
                listCard.addView(enter)
            } else {
                listCard.addView(V2.caption(this, "所有局域网设备均已停用；启任意一台后可进入局域网模式。"))
            }
        }
        root.addView(listCard)

        // 新增/重新配对
        val pairCard = V2.card(this)
        pairCard.addView(V2.h2(this, if (pairings.isEmpty()) "连接设置" else "添加 / 重新配对设备"))
        val scanBtn = V2.btn(this, "扫码配对（机身二维码）", V2.BtnStyle.SOFT)
        scanBtn.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        scanBtn.setOnClickListener { startActivity(LanScanActivity.intent(this)) }
        pairCard.addView(scanBtn)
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
        val activePairing = LanController.currentPairing(this)
        gatewayInput = input("路由器地址（如 192.168.1.1）", pendingHost ?: (activePairing?.baseHost ?: detected ?: ""))
        pairCard.addView(gatewayInput)
        pairKeyInput = input("配对密钥 pair_key（机身贴码，不保存）", pendingKey.orEmpty()).apply {
            inputType = InputType.TYPE_CLASS_TEXT
        }
        pairCard.addView(pairKeyInput)
        val pairButton = V2.btn(this, if (pairings.isEmpty()) "配对并进入" else "配对并添加设备", V2.BtnStyle.BRAND)
        pairButton.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 48f))
        pairButton.setOnClickListener { doPair() }
        pairCard.addView(pairButton)
        pairCard.addView(V2.caption(this, "同一路由器重复配对会更新该设备 token；不同路由器各存一条，互不影响。"))
        root.addView(pairCard)

        val note = V2.softCard(this, R.color.v2_warning_soft)
        note.addView(V2.text(this, "安全说明", 15f, V2.color(this, R.color.v2_warning), bold = true))
        note.addView(
            V2.body(
                this,
                "pair_key 仅用于首次配对，不写入磁盘/日志；配对 token 按设备存储于 Android Keystore 加密存储。" +
                    "同网段明文传输可被嗅探，请仅在自家 Wi-Fi 使用；公网地址绝不会走 HTTP。",
            ),
        )
        root.addView(note)
        setContentView(page)
        if (pendingAuto && !pendingHost.isNullOrBlank() && !pendingKey.isNullOrBlank()) {
            pendingAuto = false
            doPair()
        }
    }

    private fun pairingBlock(pairing: LanPairing, isActive: Boolean, total: Int): View {
        val block = V2.column(this)
        block.setPadding(0, V2.dp(this, 8f), 0, V2.dp(this, 8f))
        val titleRow = V2.row(this)
        titleRow.addView(
            V2.text(this, pairing.deviceId, 15f, V2.color(this, R.color.v2_text_1), bold = true),
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
        )
        if (isActive) titleRow.addView(V2.pill(this, "当前", R.color.v2_brand, R.color.v2_brand_soft))
        if (!pairing.enabled) titleRow.addView(V2.pill(this, "已停用", R.color.v2_text_3, R.color.v2_bg))
        block.addView(titleRow)
        block.addView(V2.caption(this, "地址 " + pairing.baseHost + (if (total > 1) " · 多台已配对" else "")))
        val status = LanController.cachedStatus(pairing.deviceId)
        block.addView(
            V2.caption(
                this,
                if (status != null) {
                    "固件 " + status.fw.ifBlank { "未知" } + " · 状态 " + status.state.state
                } else if (pairing.enabled) {
                    "状态未测试/不可达（点击“测试”）"
                } else {
                    "已停用"
                },
            ),
        )
        val buttons = V2.row(this)
        if (!isActive) {
            val use = V2.btn(this, "设为当前", V2.BtnStyle.SOFT)
            use.layoutParams = LinearLayout.LayoutParams(0, V2.dp(this, 40f), 1f)
            use.setOnClickListener {
                if (LanController.setActive(this, pairing.deviceId)) {
                    V2.toast(this, "已切换当前局域网设备：" + pairing.deviceId)
                }
                render()
            }
            buttons.addView(use)
            buttons.addView(V2.space(this, 6f))
        }
        val test = V2.btn(this, "测试", V2.BtnStyle.SOFT)
        test.layoutParams = LinearLayout.LayoutParams(0, V2.dp(this, 40f), 1f)
        test.setOnClickListener { doRefreshStatus(pairing.deviceId) }
        buttons.addView(test)
        buttons.addView(V2.space(this, 6f))
        val toggle = V2.btn(this, if (pairing.enabled) "停用" else "启用", V2.BtnStyle.OUTLINE)
        toggle.layoutParams = LinearLayout.LayoutParams(0, V2.dp(this, 40f), 1f)
        toggle.setOnClickListener {
            LanController.setEnabled(this, pairing.deviceId, !pairing.enabled)
            V2.toast(this, pairing.deviceId + if (pairing.enabled) " 已停用" else " 已启用")
            render()
        }
        buttons.addView(toggle)
        buttons.addView(V2.space(this, 6f))
        val unpair = V2.btn(this, "解除", V2.BtnStyle.OUTLINE)
        unpair.layoutParams = LinearLayout.LayoutParams(0, V2.dp(this, 40f), 1f)
        unpair.setOnClickListener {
            LanController.forget(this, pairing.deviceId)
            V2.toast(this, "已解除配对：" + pairing.deviceId + "（其他设备与云端不受影响）")
            render()
        }
        buttons.addView(unpair)
        block.addView(buttons)
        return block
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
                withContext(Dispatchers.IO) { LanController.refreshStatus(this@LanPairActivity, result.deviceId) }
                V2.toast(this@LanPairActivity, "配对成功并设为当前：" + result.deviceId)
                render()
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

    private fun doRefreshStatus(deviceId: String) {
        lifecycleScope.launch {
            val status = withContext(Dispatchers.IO) { LanController.refreshStatus(this@LanPairActivity, deviceId) }
            if (status == null) {
                V2.toast(this@LanPairActivity, "连接失败：请确认家庭 Wi-Fi/路由器地址，或重新配对")
            } else {
                V2.toast(this@LanPairActivity, "连接成功 · " + deviceId + " · 固件 " + status.fw.ifBlank { "未知" })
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
        if (!LanController.isEnabled(this)) {
            V2.toast(this, "请先启用至少一台局域网设备")
            return
        }
        startActivity(
            Intent(this, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        finish()
    }

    companion object {
        const val EXTRA_HOST = "lan_host"
        const val EXTRA_KEY = "lan_pair_key"
        const val EXTRA_AUTO = "lan_auto_pair"

        fun intent(context: Context): Intent = Intent(context, LanPairActivity::class.java)

        fun intent(context: Context, host: String?, key: String, deviceId: String?): Intent =
            intent(context).apply {
                if (!host.isNullOrBlank()) putExtra(EXTRA_HOST, host)
                putExtra(EXTRA_KEY, key)
                putExtra(EXTRA_AUTO, true)
                if (!deviceId.isNullOrBlank()) putExtra("lan_device_id", deviceId)
            }
    }
}
