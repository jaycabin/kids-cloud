package com.kidscloud.app.v2

import android.app.Activity
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import com.kidscloud.app.R

/**
 * 批次11：设备 Tab——单设备精细管控列表：
 * 在线状态、当前策略、临时放行剩余时间、快捷临时放行/单独封锁/查看详情。
 * 只展示真实/本地体验数据，没有的数据不伪造。
 */
object DevicePage {

    fun build(host: MainActivity): View {
        val ctx = host
        val now = System.currentTimeMillis()
        val devices = HomePage.displayDevices(now)
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(V2.titleRow(ctx, "设备", "每台设备的上网状态与管控"))
        val refreshRow = V2.row(ctx)
        refreshRow.setPadding(0, 0, 0, V2.dp(ctx, 6f))
        refreshRow.addView(V2.chip(ctx, "刷新", false) { host.refreshDevicesForCurrentMode() })
        root.addView(refreshRow)

        if (devices.isEmpty()) {
            val card = V2.card(ctx)
            card.addView(V2.h2(ctx, "还没有设备"))
            card.addView(V2.body(ctx, "添加设备后，就可以在这里单独管理每一台。"))
            val add = V2.btn(ctx, "添加设备", V2.BtnStyle.BRAND)
            add.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(ctx, 48f))
            add.setOnClickListener { host.openAddDevice() }
            card.addView(add)
            root.addView(card)
            return page
        }

        // 单路由器总览（只给真实设备数/在线/受限）
        val online = devices.count { it.online }
        val restricted = devices.count { it.restricted }
        val routerHero = AppUi.heroCard(ctx)
        routerHero.addView(V2.text(ctx, "我家路由器", 12f, 0xCCFFFFFF.toInt()))
        routerHero.addView(V2.text(ctx, "小树路由器 · 单台守护", 21f, android.graphics.Color.WHITE, bold = true))
        val sub = V2.text(ctx, "已连接 " + devices.size + " 台设备 · 在线 " + online + " 台", 12f, 0xB3FFFFFF.toInt())
        sub.setPadding(0, V2.dp(ctx, 4f), 0, 0)
        routerHero.addView(sub)
        val stats = V2.row(ctx)
        stats.setPadding(0, V2.dp(ctx, 14f), 0, 0)
        stats.addView(AppUi.heroStat(ctx, "在线设备", online.toString() + " 台"), AppUi.weight())
        stats.addView(V2.space(ctx, 8f))
        stats.addView(AppUi.heroStat(ctx, "受限设备", restricted.toString() + " 台"), AppUi.weight())
        stats.addView(V2.space(ctx, 8f))
        stats.addView(AppUi.heroStat(ctx, "设备总数", devices.size.toString() + " 台"), AppUi.weight())
        routerHero.addView(stats)
        root.addView(routerHero)
        root.addView(V2.h2(ctx, "连接的设备"))

        devices.forEach { device -> root.addView(deviceCard(ctx, host, device, now)) }
        return page
    }

    private fun deviceCard(ctx: Activity, host: MainActivity, device: DemoV2Data.RealDevice, now: Long): View {
        val until = DemoV2Data.tempReleaseUntilMs[device.id]
        val remaining = ReleaseRules.remainingLabel(until, now)
        val policy = ReleaseRules.policyLabel(device.restricted, until, now)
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
        nameCol.addView(V2.caption(ctx, "在线状态：" + if (device.online) "在线" else "离线"))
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

        val policyLine = V2.caption(ctx, "当前策略：" + policy + (remaining?.let { " · 剩余放行时间：" + it } ?: ""))
        policyLine.setPadding(0, V2.dp(ctx, 8f), 0, 0)
        card.addView(policyLine)

        val actions = V2.row(ctx)
        actions.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        val release = V2.btn(ctx, "临时放行", V2.BtnStyle.SOFT)
        release.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 40f), 1f)
        release.setOnClickListener {
            chooseReleaseMinutes(ctx, "临时放行多久？") { minutes ->
                val detail = if (minutes == null) "临时放行（直到手动恢复）" else "临时放行 " + minutes + " 分钟"
                confirm(ctx, "确认临时放行", "将对「" + device.name + "」" + detail + "，确定吗？", "确认放行") {
                    host.tempAllowDevices(listOf(device.id), minutes)
                }
            }
        }
        actions.addView(release)
        actions.addView(V2.space(ctx, 6f))
        val block = V2.btn(ctx, "单独封锁", V2.BtnStyle.DANGER)
        block.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 40f), 1f)
        block.setOnClickListener {
            confirm(ctx, "单独封锁", "将限制「" + device.name + "」上网，确定吗？", "确认封锁") {
                host.blockDevices(listOf(device.id))
            }
        }
        actions.addView(block)
        actions.addView(V2.space(ctx, 6f))
        val detail = V2.btn(ctx, "查看详情", V2.BtnStyle.OUTLINE)
        detail.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 40f), 1f)
        detail.setOnClickListener { host.openDeviceDetail(device.id) }
        actions.addView(detail)
        card.addView(actions)
        return card
    }

    private fun chooseReleaseMinutes(ctx: Activity, title: String, onPick: (Int?) -> Unit) {
        val labels = arrayOf("15 分钟", "30 分钟", "1 小时", "直到手动恢复")
        val values = listOf<Int?>(15, 30, 60, null)
        AlertDialog.Builder(ctx)
            .setTitle(title)
            .setItems(labels) { _, which -> onPick(values[which]) }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun confirm(ctx: Activity, title: String, message: String, positive: String, onConfirm: () -> Unit) {
        AlertDialog.Builder(ctx)
            .setTitle(title)
            .setMessage(message)
            .setNegativeButton("取消", null)
            .setPositiveButton(positive) { _, _ -> onConfirm() }
            .show()
    }
}
