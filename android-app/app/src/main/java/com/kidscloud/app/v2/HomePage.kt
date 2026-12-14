package com.kidscloud.app.v2

import android.app.Activity
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import com.kidscloud.app.R
import com.kidscloud.app.lan.LanController
import com.kidscloud.app.v2.widgets.ProgressView

/**
 * 首页（正式版 + demo 共用）：孩子切换（仅示例数据有多个孩子）、设备卡（4 个快捷动作：
 * 断网 / 放行30分 / 应用 / 详情）、陌生设备提示、今日概览、一键全断。
 *
 * 正式版设备来自 ApiClient 设备列表 + MQTT retained 状态；快捷动作走真实 MQTT 指令（回执/超时）。
 * 排版：16dp 页面边距、12dp 卡间距、22/15/13sp 字号、首屏克制（1–2 张设备卡 + 快捷区）。
 */
object HomePage {

    fun build(host: MainActivity): View {
        val ctx = host
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        if (DemoV2Data.isDemoMode) {
            root.addView(
                V2.banner(
                    ctx,
                    "演示模式 · 本地演示数据，不联网、不连接真实设备",
                    R.color.v2_brand_soft,
                    R.color.v2_brand_dark,
                ),
            )
        } else {
            root.addView(V2.sampleTopBanner(ctx))
        }

        root.addView(header(ctx, host))
        if (DemoV2Data.isDemoMode) root.addView(childSwitch(ctx, host))
        if (DemoV2Data.isDemoMode && DemoV2Data.strangers().isNotEmpty()) {
            val count = DemoV2Data.strangers().size
            root.addView(
                V2.banner(ctx, "发现 $count 台陌生设备正在尝试上网 · 点击处理 ›", R.color.v2_warning_soft, R.color.v2_warning) {
                    host.openGuest()
                },
            )
        }

        if (DemoV2Data.isDemoMode) demoDevices(ctx, host, root) else realDevices(ctx, host, root)
        root.addView(todaySummary(ctx, host))
        root.addView(blockAllButton(ctx, host))
        return page
    }

    // ------------------------------------------------------------------
    // 头部 / 孩子切换
    // ------------------------------------------------------------------
    private fun header(ctx: Activity, host: MainActivity): View {
        val row = V2.row(ctx)
        val titleCol = V2.column(ctx)
        titleCol.addView(V2.h1(ctx, "早上好，妈妈"))
        titleCol.addView(V2.caption(ctx, if (DemoV2Data.isDemoMode) "演示模式 · 示例数据" else "正式版 · " + host.transportLabel() + " · 设备状态"))
        row.addView(titleCol, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(alertEntry(ctx, host))
        row.addView(V2.space(ctx, 8f))
        if (!DemoV2Data.isDemoMode) {
            if (LanController.isPaired(ctx)) {
                val lanCount = LanController.pairings(ctx).size
                val lanChip = V2.chip(ctx, "局域网 " + lanCount + " 台", false) {
                    host.openLanPairing()
                }
                row.addView(lanChip)
                row.addView(V2.space(ctx, 8f))
            }
            val refresh = V2.chip(ctx, "刷新", false) {
                host.refreshDevicesForCurrentMode()
            }
            row.addView(refresh)
        }
        row.setPadding(0, V2.dp(ctx, 4f), 0, V2.dp(ctx, 12f))
        return row
    }

    /** 首页「告警」红点入口：未读数来自本地事件（MQTT usr/{uid}/events / 本地补齐）。 */
    private fun alertEntry(ctx: Activity, host: MainActivity): View {
        val wrap = FrameLayout(ctx)
        val unread = AlertStore.unreadCount()
        val label = if (unread > 0) "告警 " + unread else "告警"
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
        chip.setPadding(V2.dp(ctx, 12f), V2.dp(ctx, 6f), V2.dp(ctx, 12f), V2.dp(ctx, 6f))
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

    private fun childSwitch(ctx: Activity, host: MainActivity): View {
        val scroller = V2.horizontalScroll(ctx)
        val row = V2.row(ctx)
        val items = mutableListOf(DemoV2Data.ALL_CHILDREN to "全部")
        DemoV2Data.children.forEach { items.add(it.id to it.name) }
        items.forEach { (id, label) ->
            row.addView(V2.chip(ctx, label, DemoV2Data.selectedChildId == id) {
                DemoV2Data.selectedChildId = id
                host.refreshCurrentTab()
            })
            row.addView(V2.space(ctx, 8f))
        }
        row.addView(V2.chip(ctx, "+", false) {
            V2.toast(ctx, "演示版：添加孩子为演示占位（正式版需孩子档案接口）")
        })
        scroller.addView(row)
        val wrap = V2.column(ctx)
        wrap.addView(scroller)
        wrap.setPadding(0, 0, 0, V2.dp(ctx, 4f))
        return wrap
    }

    // ------------------------------------------------------------------
    // 设备卡
    // ------------------------------------------------------------------
    private fun demoDevices(ctx: Activity, host: MainActivity, root: LinearLayout) {
        val childId = DemoV2Data.selectedChildId
        if (childId == DemoV2Data.ALL_CHILDREN) {
            DemoV2Data.children.forEach { child ->
                val devices = DemoV2Data.devicesFor(child.id)
                if (devices.isNotEmpty()) {
                    root.addView(sectionLabel(ctx, "${child.name} · ${devices.size} 台设备"))
                    devices.forEach { root.addView(demoDeviceCard(ctx, host, it)) }
                }
            }
        } else {
            val child = DemoV2Data.children.firstOrNull { it.id == childId }
            root.addView(sectionLabel(ctx, "${child?.name ?: "孩子"} · 设备"))
            DemoV2Data.devicesFor(childId).forEach { root.addView(demoDeviceCard(ctx, host, it)) }
        }
    }

    private fun realDevices(ctx: Activity, host: MainActivity, root: LinearLayout) {
        when {
            DemoV2Data.realLoading -> root.addView(V2.body(ctx, "正在加载设备…"))
            DemoV2Data.realError != null -> root.addView(realErrorCard(ctx, host))
            DemoV2Data.realDevices.isEmpty() -> {
                root.addView(V2.body(ctx, "还没有绑定设备。请在网页绑定后点「刷新」，或查看示例了解界面。"))
                val example = V2.btn(ctx, "查看示例", V2.BtnStyle.OUTLINE)
                example.setOnClickListener {
                    host.enterDemoFromReal()
                }
                root.addView(example)
            }
            else -> DemoV2Data.realDevices.forEach { device ->
                root.addView(realDeviceCard(ctx, host, device))
            }
        }
    }

    private fun realErrorCard(ctx: Activity, host: MainActivity): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "设备加载失败"))
        card.addView(V2.body(ctx, DemoV2Data.realError ?: "网络不可用"))
        val row = V2.row(ctx)
        val retry = V2.btn(ctx, "重试", V2.BtnStyle.SOFT)
        retry.setOnClickListener { host.refreshDevicesForCurrentMode() }
        row.addView(retry)
        row.addView(V2.space(ctx, 8f))
        val logout = V2.btn(ctx, "重新登录", V2.BtnStyle.OUTLINE)
        logout.setOnClickListener { host.logout() }
        row.addView(logout)
        card.addView(row)
        return card
    }

    private fun demoDeviceCard(ctx: Activity, host: MainActivity, device: DemoV2Data.Device): View {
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
        nameCol.addView(V2.caption(ctx, DemoV2Data.statusText(device)))
        top.addView(nameCol, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        top.addView(V2.pill(ctx, DemoV2Data.statusText(device), DemoV2Data.statusColorRes(device), R.color.v2_bg))
        card.addView(top)
        val remain = V2.body(ctx, DemoV2Data.remainText(device))
        remain.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 6f))
        card.addView(remain)
        val progress = ProgressView(ctx).apply {
            progress = if (device.quotaMinutes == 0) 0f else device.usedMinutes.toFloat() / device.quotaMinutes
            barColorRes = if (progress > 0.85f) R.color.v2_warning else R.color.v2_brand
        }
        card.addView(progress)
        val quota = V2.caption(
            ctx,
            "今日已用 ${DemoV2Data.formatMinutes(device.usedMinutes)} / ${DemoV2Data.formatMinutes(device.quotaMinutes)}",
        )
        quota.setPadding(0, V2.dp(ctx, 4f), 0, V2.dp(ctx, 8f))
        card.addView(quota)
        card.addView(quickActions(ctx, host, device.id, quizMode = device.mode == DemoV2Data.DeviceMode.ONLINE_QUIZ))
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
        nameCol.addView(V2.caption(ctx, "${device.id} · ${device.model}"))
        top.addView(nameCol, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        top.addView(
            V2.pill(
                ctx,
                device.statusLabel,
                if (device.online) R.color.v2_success else R.color.v2_text_3,
                R.color.v2_bg,
            ),
        )
        card.addView(top)
        val summary = DemoV2Data.realSummary
        val todayMinutes = if (summary != null) TelemetryRules.todayMinutes(summary, device.id) else 0
        val usage = V2.caption(
            ctx,
            if (summary == null) {
                if (!V2RealRepository.hasSession(ctx)) "局域网模式：云端统计不可用（连接云端后显示网络时长）"
                else "今日网络时长：加载中…（网络时长口径）"
            }
            else "今日网络时长 " + TelemetryRules.formatMinutes(todayMinutes) + " · 网络时长口径（非屏幕时间）",
        )
        usage.setPadding(0, V2.dp(ctx, 8f), 0, 0)
        card.addView(usage)
        val hint = V2.caption(
            ctx,
            "状态来自 MQTT retained；断网/放行/答题会下发真实指令并等待回执（约 8s 超时）。",
        )
        hint.setPadding(0, V2.dp(ctx, 4f), 0, V2.dp(ctx, 8f))
        card.addView(hint)
        card.addView(quickActions(ctx, host, device.id, quizMode = false))
        return card
    }

    /** 4 个快捷动作：断网 / 放行30分 / 应用 / 详情（点击区 ≥48dp）。 */
    private fun quickActions(
        ctx: Activity,
        host: MainActivity,
        deviceId: String,
        quizMode: Boolean,
    ): View {
        val actions = V2.row(ctx)
        actions.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        actions.addView(actionButton(ctx, "断网", V2.BtnStyle.DANGER) {
            host.quickAction(deviceId, "net.block")
        })
        actions.addView(V2.space(ctx, 8f))
        actions.addView(actionButton(ctx, "放行30分", V2.BtnStyle.SOFT) {
            host.quickAction(deviceId, "net.allow", 30)
        })
        actions.addView(V2.space(ctx, 8f))
        actions.addView(actionButton(ctx, "应用", V2.BtnStyle.OUTLINE) {
            if (DemoV2Data.isDemoMode) host.openDeviceDetail(deviceId, 1) else host.openDeviceDetail(deviceId, 1)
        })
        actions.addView(V2.space(ctx, 8f))
        actions.addView(actionButton(ctx, "详情", V2.BtnStyle.OUTLINE) {
            host.openDeviceDetail(deviceId)
        })
        return actions
    }

    // ------------------------------------------------------------------
    // 今日概览 / 一键全断
    // ------------------------------------------------------------------
    private fun todaySummary(ctx: Activity, host: MainActivity): View {
        val wrap = V2.column(ctx)
        wrap.addView(V2.sectionHeader(ctx, "今日概览"))
        val card = V2.card(ctx)
        val row = V2.row(ctx)
        if (DemoV2Data.isDemoMode) {
            val online = DemoV2Data.devices.count { it.online }
            row.addView(V2.statTile(ctx, "在线设备", "$online", R.color.v2_success), weight(ctx))
            row.addView(divider(ctx))
            row.addView(V2.statTile(ctx, "答题通关", "${DemoV2Data.quizSessions.count { it.passed }} 次", R.color.v2_info), weight(ctx))
            row.addView(divider(ctx))
            row.addView(V2.statTile(ctx, "安全告警", "1", R.color.v2_warning), weight(ctx))
        } else {
            val online = DemoV2Data.realDevices.count { it.online }
            row.addView(V2.statTile(ctx, "已绑定", "${DemoV2Data.realDevices.size}", R.color.v2_text_1), weight(ctx))
            row.addView(divider(ctx))
            row.addView(V2.statTile(ctx, "在线", "$online", R.color.v2_success), weight(ctx))
            row.addView(divider(ctx))
            row.addView(V2.statTile(ctx, "指令记录", "${DemoV2Data.realRecords.size}", R.color.v2_info), weight(ctx))
        }
        card.addView(row)
        if (!DemoV2Data.isDemoMode && DemoV2Data.realRecords.isNotEmpty()) {
            card.addView(V2.divider(ctx))
            DemoV2Data.realRecords.take(3).forEach { record ->
                card.addView(V2.caption(ctx, "${record.time} · ${record.text}"))
            }
        }
        wrap.addView(card)
        return wrap
    }

    private fun blockAllButton(ctx: Activity, host: MainActivity): View {
        val button = V2.btn(ctx, "一键全断（所有在线设备）", V2.BtnStyle.DANGER)
        button.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            V2.dp(ctx, 48f),
        )
        button.setOnClickListener {
            AlertDialog.Builder(ctx)
                .setTitle("一键全断")
                .setMessage(if (DemoV2Data.isDemoMode) "将对所有在线设备断网（演示模拟）。" else "将向所有在线设备下发断网指令（真实 MQTT，等待回执）。")
                .setNegativeButton("取消", null)
                .setPositiveButton("全部断网") { _, _ ->
                    if (DemoV2Data.isDemoMode) {
                        DemoV2Data.devices.filter { it.online }.forEach { DemoV2Data.blockDevice(it.id) }
                        host.refreshCurrentTab()
                        V2.toast(ctx, "已全部断网（演示）")
                    } else {
                        DemoV2Data.realDevices.filter { it.online }.forEach { device ->
                            host.quickAction(device.id, "net.block")
                        }
                    }
                }
                .show()
        }
        return button
    }

    // ------------------------------------------------------------------
    // 小工具
    // ------------------------------------------------------------------
    private fun sectionLabel(ctx: Activity, text: String): View {
        val view = V2.h2(ctx, text)
        view.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 8f))
        return view
    }

    private fun actionButton(
        ctx: Activity,
        label: String,
        style: V2.BtnStyle,
        onClick: () -> Unit,
    ): TextView = V2.btn(ctx, label, style).apply {
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 48f), 1f)
    }

    private fun weight(ctx: Activity): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)

    private fun divider(ctx: Activity): View = View(ctx).apply {
        setBackgroundColor(V2.color(ctx, R.color.v2_border))
        layoutParams = LinearLayout.LayoutParams(V2.dp(ctx, 1f), V2.dp(ctx, 44f))
    }
}
