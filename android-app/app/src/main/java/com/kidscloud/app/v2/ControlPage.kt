package com.kidscloud.app.v2

import android.app.Activity
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import com.kidscloud.app.R

/**
 * 管控中心（task-36 新增第 2 个 Tab）：把家长最常用的管控前置，任何管控 ≤2 次点击。
 *
 * 结构：
 *  - 设备快捷操作行：每台设备一行，直接「断网 / 放行30分 / 答题」（真实模式走 MQTT 指令+回执）；
 *  - 2 列宫格入口：应用管控 / 时段计划 / 网络与访客 / 答题设置；
 *  - 底部：刷新 + 连接状态（真实模式）。
 *
 * 正式版：设备动作走真实 MQTT；应用/时段/访客/答题后端未就绪 → 打开对应页显示空态+示例。
 * demo 变体：全部为本地示例数据，操作即时生效。
 */
object ControlPage {

    fun build(host: MainActivity): View {
        val ctx = host
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        if (DemoV2Data.isDemoMode) {
            root.addView(
                V2.banner(
                    ctx,
                    "演示模式 · 管控操作为本地示例，不联网、不操作真实设备",
                    R.color.v2_brand_soft,
                    R.color.v2_brand_dark,
                ),
            )
        } else {
            root.addView(V2.sampleTopBanner(ctx))
        }

        root.addView(V2.titleRow(ctx, "管控中心", "常用管控前置，最多两步完成"))

        // 真实模式：刷新 + 连接状态
        if (!DemoV2Data.isDemoMode) {
            val status = V2.row(ctx)
            status.setPadding(0, V2.dp(ctx, 4f), 0, V2.dp(ctx, 8f))
            status.addView(V2.caption(ctx, "服务器：${DemoV2Data.realMqttLabel}"))
            status.addView(V2.space(ctx, 12f))
            val refresh = V2.chip(ctx, "刷新设备", false) { host.refreshDevicesForCurrentMode() }
            status.addView(refresh)
            root.addView(status)
            if (DemoV2Data.realLoading) {
                root.addView(V2.body(ctx, "正在加载设备…"))
            }
            DemoV2Data.realError?.let { error ->
                val card = V2.card(ctx)
                card.addView(V2.h2(ctx, "设备加载失败"))
                card.addView(V2.body(ctx, error))
                val retry = V2.btn(ctx, "重试", V2.BtnStyle.SOFT)
                retry.setOnClickListener { host.refreshRealDevices() }
                card.addView(retry)
                root.addView(card)
            }
        }

        root.addView(deviceQuickSection(ctx, host))
        root.addView(entryGrid(ctx, host))
        return page
    }

    private fun deviceQuickSection(ctx: Activity, host: MainActivity): View {
        val wrap = V2.column(ctx)
        wrap.addView(V2.sectionHeader(ctx, "设备快捷操作", "全部设备"))
        if (DemoV2Data.isDemoMode) {
            DemoV2Data.devices.forEach { device -> wrap.addView(demoDeviceRow(ctx, host, device)) }
        } else if (DemoV2Data.realDevices.isEmpty() && !DemoV2Data.realLoading && DemoV2Data.realError == null) {
            wrap.addView(V2.body(ctx, "还没有绑定设备。请先在网页/旧版「设备列表」绑定，或点下方「查看示例」了解界面。"))
        } else {
            DemoV2Data.realDevices.forEach { device -> wrap.addView(realDeviceRow(ctx, host, device)) }
        }
        return wrap
    }

    private fun demoDeviceRow(ctx: Activity, host: MainActivity, device: DemoV2Data.Device): View {
        val card = V2.card(ctx)
        val row = V2.row(ctx)
        row.addView(V2.avatar(ctx, device.name.take(1), R.color.v2_brand, 36f))
        val col = V2.column(ctx)
        col.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
        col.addView(V2.text(ctx, device.name, 15f, V2.color(ctx, R.color.v2_text_1), bold = true))
        col.addView(V2.caption(ctx, DemoV2Data.statusText(device)))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        card.addView(row)
        card.addView(actionRow(ctx, host, device.id, device.mode == DemoV2Data.DeviceMode.ONLINE_QUIZ))
        card.setOnClickListener { host.openDeviceDetail(device.id) }
        return card
    }

    private fun realDeviceRow(ctx: Activity, host: MainActivity, device: DemoV2Data.RealDevice): View {
        val card = V2.card(ctx)
        val row = V2.row(ctx)
        row.addView(V2.avatar(ctx, device.name.take(1), R.color.v2_brand, 36f))
        val col = V2.column(ctx)
        col.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
        col.addView(V2.text(ctx, device.name, 15f, V2.color(ctx, R.color.v2_text_1), bold = true))
        col.addView(V2.caption(ctx, "${device.id} · ${device.statusLabel}"))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        card.addView(row)
        card.addView(actionRow(ctx, host, device.id, false))
        return card
    }

    private fun actionRow(
        ctx: Activity,
        host: MainActivity,
        deviceId: String,
        quizMode: Boolean,
    ): View {
        val actions = V2.row(ctx)
        actions.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        actions.addView(quickButton(ctx, "断网", V2.BtnStyle.DANGER) {
            host.quickAction(deviceId, "net.block")
        })
        actions.addView(V2.space(ctx, 8f))
        actions.addView(quickButton(ctx, "放行30分", V2.BtnStyle.SOFT) {
            host.quickAction(deviceId, "net.allow", 30)
        })
        actions.addView(V2.space(ctx, 8f))
        actions.addView(quickButton(ctx, if (quizMode) "答题解锁" else "答题", V2.BtnStyle.BRAND) {
            host.quickAction(deviceId, "quiz.unlock", 30)
        })
        return actions
    }

    private fun entryGrid(ctx: Activity, host: MainActivity): View {
        val wrap = V2.column(ctx)
        wrap.addView(V2.sectionHeader(ctx, "更多管控"))
        val grid = V2.column(ctx)
        grid.addView(entryRow2(ctx, host, "应用管控", "按应用禁/放、限额", R.color.v2_info) {
            if (DemoV2Data.isDemoMode) {
                if (DemoV2Data.devices.isNotEmpty()) host.openDeviceDetail(DemoV2Data.devices.first().id, 1)
            } else if (DemoV2Data.realDevices.isNotEmpty()) {
                // 正式版：设备详情「应用」Tab 提供按类别/应用阻断（POST /api/device/actions）
                host.openDeviceDetail(DemoV2Data.realDevices.first().id, 1)
            } else {
                V2.toast(ctx, "还没有绑定设备，无法进行应用管控")
            }
        })
        grid.addView(V2.spacer(ctx, 12f))
        grid.addView(entryRow2(ctx, host, "时段计划", "周计划/自动锁定", R.color.v2_brand) {
            host.selectTab(3)
        })
        grid.addView(V2.spacer(ctx, 12f))
        grid.addView(entryRow2(ctx, host, "网络与访客", "陌生设备/访客", R.color.v2_warning) {
            if (DemoV2Data.isDemoMode) {
                host.openGuest()
            } else {
                exampleDialog(ctx, host, "网络与访客", "需要服务端客户端/访客接口，当前版本尚未接入；可先查看示例。") {
                    host.enterDemoFromReal()
                    host.openGuest()
                }
            }
        })
        grid.addView(V2.spacer(ctx, 12f))
        grid.addView(entryRow2(ctx, host, "答题设置", "题数/解锁时长", R.color.v2_cat_study) {
            if (DemoV2Data.isDemoMode) {
                host.openQuizDashboard()
            } else {
                exampleDialog(ctx, host, "答题设置", "需要服务端答题统计/题库接口，当前版本尚未接入；可先查看示例。") {
                    host.enterDemoFromReal()
                    host.openQuizDashboard()
                }
            }
        })
        wrap.addView(grid)
        return wrap
    }

    private fun entryRow2(
        ctx: Activity,
        host: MainActivity,
        title: String,
        subtitle: String,
        colorRes: Int,
        onClick: () -> Unit,
    ): View {
        val card = V2.card(ctx)
        card.isClickable = true
        card.setOnClickListener { onClick() }
        val row = V2.row(ctx)
        row.addView(V2.logo(ctx, title.take(1), colorRes, 40f))
        val col = V2.column(ctx)
        col.setPadding(V2.dp(ctx, 12f), 0, 0, 0)
        col.addView(V2.text(ctx, title, 16f, V2.color(ctx, R.color.v2_text_1), bold = true))
        col.addView(V2.caption(ctx, subtitle))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.text(ctx, "›", 22f, V2.color(ctx, R.color.v2_text_3)))
        card.addView(row)
        return card
    }

    private fun quickButton(
        ctx: Activity,
        label: String,
        style: V2.BtnStyle,
        onClick: () -> Unit,
    ): View = V2.btn(ctx, label, style).apply {
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            V2.dp(ctx, 40f),
        )
    }

    private fun exampleDialog(
        ctx: Activity,
        host: MainActivity,
        title: String,
        message: String,
        onExample: () -> Unit,
    ) {
        AlertDialog.Builder(ctx)
            .setTitle(title)
            .setMessage(message)
            .setNegativeButton("取消", null)
            .setPositiveButton("查看示例") { _, _ -> onExample() }
            .show()
    }
}
