package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import com.kidscloud.app.R

/**
 * 网络与访客页（docs/12 P12 / §15.2）：WiFi 概况、陌生设备处理（允许为家庭 / 答题放行 / 拉黑）、
 * 访客列表（剩余时长 / 延长 / 断开）、已拉黑设备、安全建议。
 */
class GuestActivity : DemoBaseActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!com.kidscloud.app.BuildConfig.DEMO_MODE) return
        if (!DemoV2Data.isDemoMode) {
            renderDemoOnlyEmpty("网络与访客", "需要服务端客户端/访客接口", "网络与访客")
            return
        }
        render()
    }

    private fun render() {
        val content = pageContent()
        content.addView(demoBanner("演示模式 · 网络与访客数据为本地演示，不操作真实路由器"))
        content.addView(wifiCard())
        content.addView(strangerCard())
        content.addView(guestCard())
        content.addView(blockedCard())
        content.addView(securityCard())
        showPage("网络与访客", "陌生设备 / 访客答题 / 蹭网防护", content)
    }

    private fun wifiCard(): View {
        val card = V2.card(this)
        val row = V2.row(this)
        row.addView(V2.avatar(this, "Wi", R.color.v2_info, 44f))
        val col = V2.column(this)
        col.setPadding(V2.dp(this, 12f), 0, 0, 0)
        col.addView(V2.h2(this, "张家 WiFi"))
        col.addView(V2.caption(this, "安全状态：良好 · WPA2/WPA3 · 访客网络已隔离"))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.pill(this, "良好", R.color.v2_success, R.color.v2_success_soft))
        card.addView(row)
        val families = DemoV2Data.guests.count { it.status == DemoV2Data.GuestStatus.FAMILY }
        card.addView(
            V2.caption(
                this,
                "已连接 ${DemoV2Data.guests.size + 4} 台 · 家庭 ${4 + families} · 访客 ${DemoV2Data.guestList().size} · 陌生 ${DemoV2Data.strangers().size}",
            ),
        )
        val actions = V2.row(this)
        actions.setPadding(0, V2.dp(this, 10f), 0, 0)
        actions.addView(actionButton("访客 WiFi 二维码", V2.BtnStyle.OUTLINE) {
            V2.toast(this, "演示：展示访客 WiFi 二维码（正式版可扫码）")
        })
        actions.addView(V2.space(this, 8f))
        actions.addView(actionButton("网络安全检查", V2.BtnStyle.SOFT) {
            V2.toast(this, "演示：安全检查通过（关闭 WPS / 弱密码 / 访客隔离）")
        })
        card.addView(actions)
        return card
    }

    private fun strangerCard(): View {
        val wrap = V2.column(this)
        val strangers = DemoV2Data.strangers()
        wrap.addView(V2.sectionHeader(this, "陌生设备（${strangers.size}）"))
        if (strangers.isEmpty()) {
            val empty = V2.softCard(this, R.color.v2_success_soft)
            empty.addView(V2.body(this, "暂无陌生设备，网络环境良好。"))
            wrap.addView(empty)
            return wrap
        }
        strangers.forEach { device ->
            val card = V2.card(this)
            val row = V2.row(this)
            row.addView(V2.avatar(this, "?", R.color.v2_warning, 40f))
            val col = V2.column(this)
            col.setPadding(V2.dp(this, 12f), 0, 0, 0)
            col.addView(V2.text(this, device.name, 15f, V2.color(this, R.color.v2_text_1), bold = true))
            col.addView(V2.caption(this, "${device.ip} · ${device.vendor} · 首次出现 ${device.firstSeen}"))
            row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(V2.pill(this, "已限制上网", R.color.v2_warning, R.color.v2_warning_soft))
            card.addView(row)
            card.addView(V2.caption(this, device.note))
            val actions = V2.row(this)
            actions.setPadding(0, V2.dp(this, 10f), 0, 0)
            actions.addView(actionButton("允许为家庭", V2.BtnStyle.SOFT) {
                DemoV2Data.trustGuest(device.mac)
                V2.toast(this, "已允许为家庭设备（演示）")
                render()
            })
            actions.addView(V2.space(this, 8f))
            actions.addView(actionButton("答题放行", V2.BtnStyle.BRAND) {
                DemoV2Data.quizAllowGuest(device.mac)
                V2.toast(this, "答题放行 30 分钟（演示）")
                render()
            })
            actions.addView(V2.space(this, 8f))
            actions.addView(actionButton("拉黑", V2.BtnStyle.DANGER) {
                DemoV2Data.blockGuest(device.mac)
                V2.toast(this, "已拉黑（演示）")
                render()
            })
            card.addView(actions)
            wrap.addView(card)
        }
        return wrap
    }

    private fun guestCard(): View {
        val wrap = V2.column(this)
        val guests = DemoV2Data.guestList()
        wrap.addView(V2.sectionHeader(this, "访客（${guests.size}）"))
        if (guests.isEmpty()) {
            val empty = V2.softCard(this, R.color.v2_bg)
            empty.addView(V2.body(this, "暂无访客。陌生设备答题通过后可临时放行（默认 30 分钟）。"))
            wrap.addView(empty)
            return wrap
        }
        guests.forEach { device ->
            val card = V2.card(this)
            val row = V2.row(this)
            row.addView(V2.avatar(this, device.name.take(1), R.color.v2_info, 40f))
            val col = V2.column(this)
            col.setPadding(V2.dp(this, 12f), 0, 0, 0)
            col.addView(V2.text(this, device.name, 15f, V2.color(this, R.color.v2_text_1), bold = true))
            col.addView(V2.caption(this, "${device.ip} · 剩余 ${formatRemaining(device.remainingSec)}"))
            row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(V2.pill(this, "放行中", R.color.v2_success, R.color.v2_success_soft))
            card.addView(row)
            card.addView(V2.caption(this, device.note))
            val actions = V2.row(this)
            actions.setPadding(0, V2.dp(this, 10f), 0, 0)
            actions.addView(actionButton("延长 15 分钟", V2.BtnStyle.SOFT) {
                DemoV2Data.extendGuest(device.mac)
                V2.toast(this, "已延长 15 分钟（演示）")
                render()
            })
            actions.addView(V2.space(this, 8f))
            actions.addView(actionButton("立即断开", V2.BtnStyle.OUTLINE) {
                DemoV2Data.disconnectGuest(device.mac)
                V2.toast(this, "已断开访客（演示）")
                render()
            })
            card.addView(actions)
            wrap.addView(card)
        }
        return wrap
    }

    private fun blockedCard(): View {
        val wrap = V2.column(this)
        val blocked = DemoV2Data.blockedList()
        if (blocked.isEmpty()) return wrap
        wrap.addView(V2.sectionHeader(this, "已拉黑（${blocked.size}）"))
        val card = V2.card(this)
        blocked.forEach { device ->
            val row = V2.row(this)
            row.addView(V2.avatar(this, "×", R.color.v2_text_3, 32f))
            val col = V2.column(this)
            col.setPadding(V2.dp(this, 10f), 0, 0, 0)
            col.addView(V2.text(this, device.name, 14f, V2.color(this, R.color.v2_text_1)))
            col.addView(V2.caption(this, "${device.ip} · ${device.note}"))
            row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(V2.pill(this, "已拉黑", R.color.v2_danger, R.color.v2_danger_soft))
            row.setPadding(0, V2.dp(this, 8f), 0, V2.dp(this, 8f))
            card.addView(row)
        }
        wrap.addView(card)
        return wrap
    }

    private fun securityCard(): View {
        val card = V2.softCard(this, R.color.v2_brand_soft)
        card.addView(V2.text(this, "安全建议", 15f, V2.color(this, R.color.v2_brand_dark), bold = true))
        listOf(
            "关闭 WPS，使用 WPA2/WPA3 加密",
            "访客网络独立 SSID + 客户端隔离 + 限速（10Mbps/设备）",
            "新设备默认锁网，答题通过后才临时放行",
            "定期检查长期不活跃设备并清理",
        ).forEach { tip ->
            val text = V2.body(this, "· $tip")
            text.setPadding(0, V2.dp(this, 4f), 0, 0)
            card.addView(text)
        }
        return card
    }

    private fun actionButton(
        label: String,
        style: V2.BtnStyle,
        onClick: () -> Unit,
    ): View = V2.btn(this, label, style).apply {
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            V2.dp(this@GuestActivity, 38f),
        )
    }

    private fun formatRemaining(seconds: Int): String {
        if (seconds <= 0) return "已到期"
        return "%d:%02d".format(seconds / 60, seconds % 60)
    }

    companion object {
        fun intent(context: Context): Intent = Intent(context, GuestActivity::class.java)
    }
}
