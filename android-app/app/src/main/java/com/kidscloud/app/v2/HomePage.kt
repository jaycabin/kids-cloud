package com.kidscloud.app.v2

import android.app.Activity
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import com.kidscloud.app.R

/**
 * 产品化 C：首页（家长主流程）——干净、直接：
 * - 无设备：一张「添加设备」大卡片；
 * - 有设备：每台显示名称 + 在线/离线 + 主按钮「断网 / 恢复上网」+ 进入详情；
 * - 顶部只有问候与提醒入口，不显示连接方式、在线率、统计或技术说明。
 */
object HomePage {

    fun build(host: MainActivity): View {
        val ctx = host
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(header(ctx, host))

        if (DemoV2Data.isDemoMode) {
            val devices = DemoV2Data.devices.map { device ->
                DemoV2Data.RealDevice(
                    id = device.id,
                    name = device.name,
                    model = "",
                    online = device.online,
                    statusLabel = if (device.online) "在线" else "离线",
                    restricted = device.mode == DemoV2Data.DeviceMode.ONLINE_BLOCKED,
                )
            }
            if (devices.isEmpty()) root.addView(addDeviceCard(ctx, host))
            else devices.forEach { root.addView(realDeviceCard(ctx, host, it)) }
        } else {
            when {
                DemoV2Data.realLoading -> root.addView(V2.body(ctx, "正在加载…"))
                DemoV2Data.realError != null -> root.addView(realErrorCard(ctx, host))
                DemoV2Data.realDevices.isEmpty() -> root.addView(addDeviceCard(ctx, host))
                else -> DemoV2Data.realDevices.forEach { device ->
                    root.addView(realDeviceCard(ctx, host, device))
                }
            }
        }
        return page
    }

    private fun header(ctx: Activity, host: MainActivity): View {
        val row = V2.row(ctx)
        val titleCol = V2.column(ctx)
        titleCol.addView(V2.h1(ctx, "你好"))
        titleCol.addView(V2.caption(ctx, "今天也放心让孩子上网"))
        row.addView(titleCol, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(alertEntry(ctx, host))
        row.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 12f))
        return row
    }

    private fun alertEntry(ctx: Activity, host: MainActivity): View {
        val wrap = FrameLayout(ctx)
        val unread = AlertStore.unreadCount()
        val label = if (unread > 0) "提醒 " + unread else "提醒"
        val chip = V2.text(
            ctx,
            label,
            13f,
            V2.color(ctx, if (unread > 0) R.color.v2_danger else R.color.v2_text_2),
            bold = unread > 0,
        )
        chip.setBackground(
            V2.rounded(
                ctx,
                R.color.v2_surface,
                999f,
                strokeColorRes = if (unread > 0) R.color.v2_danger_soft else R.color.v2_border,
            ),
        )
        chip.setPadding(V2.dp(ctx, 12f), V2.dp(ctx, 6f), V2.dp(ctx, 6f), V2.dp(ctx, 6f))
        chip.isClickable = true
        chip.setOnClickListener { host.openAlertCenter() }
        wrap.addView(chip)
        if (unread > 0) {
            val dot = View(ctx).apply { setBackgroundColor(V2.color(ctx, R.color.v2_danger)) }
            val size = V2.dp(ctx, 8f)
            val lp = FrameLayout.LayoutParams(size, size)
            lp.gravity = Gravity.TOP or Gravity.END
            wrap.addView(dot, lp)
        }
        return wrap
    }

    private fun addDeviceCard(ctx: Activity, host: MainActivity): View {
        val card = V2.card(ctx)
        card.isClickable = true
        card.setOnClickListener { host.openAddDevice() }
        card.addView(V2.h2(ctx, "添加设备"))
        val body = V2.body(ctx, "输入设备标签上的 6 位绑定码，就能开始守护孩子上网。")
        body.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 16f))
        card.addView(body)
        val button = V2.btn(ctx, "添加设备", V2.BtnStyle.BRAND)
        button.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(ctx, 48f))
        button.setOnClickListener { host.openAddDevice() }
        card.addView(button)
        return card
    }

    private fun realErrorCard(ctx: Activity, host: MainActivity): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "设备列表没能加载出来"))
        card.addView(V2.body(ctx, "请检查网络后重试。"))
        val row = V2.row(ctx)
        val retry = V2.btn(ctx, "重试", V2.BtnStyle.BRAND)
        retry.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 44f), 1f)
        retry.setOnClickListener { host.refreshDevicesForCurrentMode() }
        row.addView(retry)
        card.addView(row)
        return card
    }

    private fun realDeviceCard(ctx: Activity, host: MainActivity, device: DemoV2Data.RealDevice): View {
        val card = V2.card(ctx)
        card.isClickable = true
        card.setOnClickListener { host.openDeviceDetail(device.id) }
        val top = V2.row(ctx)
        top.addView(V2.avatar(ctx, device.name.take(1), R.color.v2_brand_soft).also {
            it.setTextColor(V2.color(ctx, R.color.v2_brand_dark))
        })
        val nameCol = V2.column(ctx)
        nameCol.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
        nameCol.addView(V2.text(ctx, device.name, 16f, V2.color(ctx, R.color.v2_text_1), bold = true))
        nameCol.addView(V2.caption(ctx, if (device.online) "在线" else "离线"))
        top.addView(nameCol, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        top.addView(
            V2.pill(
                ctx,
                if (device.online) "在线" else "离线",
                if (device.online) R.color.v2_success else R.color.v2_text_3,
                R.color.v2_bg,
            ),
        )
        card.addView(top)
        if (device.restricted) {
            val restricted = V2.caption(ctx, "当前已限制上网")
            restricted.setPadding(0, V2.dp(ctx, 8f), 0, 0)
            card.addView(restricted)
        }
        val actions = V2.row(ctx)
        actions.setPadding(0, V2.dp(ctx, 12f), 0, 0)
        val primary = V2.btn(
            ctx,
            if (device.restricted) "恢复上网" else "断网",
            if (device.restricted) V2.BtnStyle.BRAND else V2.BtnStyle.DANGER,
        )
        primary.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 44f), 1f)
        primary.setOnClickListener {
            if (device.restricted) host.quickAction(device.id, "net.allow", 30)
            else host.quickAction(device.id, "net.block")
        }
        actions.addView(primary)
        actions.addView(V2.space(ctx, 8f))
        val detail = V2.btn(ctx, "查看详情", V2.BtnStyle.OUTLINE)
        detail.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 44f), 1f)
        detail.setOnClickListener { host.openDeviceDetail(device.id) }
        actions.addView(detail)
        card.addView(actions)
        return card
    }
}
