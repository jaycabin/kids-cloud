package com.kidscloud.app.v2

import android.app.Activity
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import com.kidscloud.app.R

/**
 * 批次11：动态 Tab——事件/提醒流（复用现有 AlertStore + EventSync/AckQueue 逻辑）：
 *  - 展示 `/api/events` 补齐后的事件（时间、设备、类型、级别、已读）；
 *  - 支持按设备/类型筛选；点击查看详情并标记已读（入 ack 队列、尽力同步，失败不丢）；
 *  - 实时网址/应用请求流：当前后端没有逐请求上报接口，页面明确说明“暂未接入”，绝不伪造。
 */
object ActivityPage {

    private var selectedDeviceId: String? = null
    private var selectedType: String? = null

    fun build(host: MainActivity): View {
        val ctx = host
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(V2.titleRow(ctx, "动态", "设备事件与提醒"))

        root.addView(V2.sectionHeader(ctx, "实时网址 / 应用请求"))
        val note = V2.softCard(ctx, R.color.v2_info_soft)
        val liveHead = V2.row(ctx)
        liveHead.gravity = android.view.Gravity.CENTER_VERTICAL
        val dot = View(ctx).apply {
            background = V2.rounded(ctx, R.color.v2_warning, 999f)
            layoutParams = LinearLayout.LayoutParams(V2.dp(ctx, 8f), V2.dp(ctx, 8f))
        }
        liveHead.addView(dot)
        val liveTitle = V2.text(ctx, "暂未接入，以事件记录为准", 14f, V2.color(ctx, R.color.v2_text_1), bold = true)
        liveTitle.setPadding(V2.dp(ctx, 8f), 0, 0, 0)
        liveHead.addView(liveTitle)
        note.addView(liveHead)
        val noteBody = V2.body(ctx, "实时网址/应用请求流暂未接入，当前展示设备事件记录。")
        noteBody.setPadding(0, V2.dp(ctx, 6f), 0, 0)
        note.addView(noteBody)
        note.addView(V2.caption(ctx, "设备端逐请求上报接入后，这里会自动显示；当前不展示任何虚构请求。"))
        root.addView(note)
        root.addView(V2.sectionHeader(ctx, "事件记录"))

        val all = AlertStore.list(AlertRules.FILTER_ALL).sortedByDescending { it.tsSeconds }
        val deviceIds = all.map { it.deviceId }.filter { it.isNotBlank() }.distinct()
        val types = all.map { it.type }.filter { it.isNotBlank() }.distinct()
        if (selectedDeviceId != null && selectedDeviceId !in deviceIds) selectedDeviceId = null
        if (selectedType != null && selectedType !in types) selectedType = null

        val actions = V2.row(ctx)
        actions.setPadding(0, V2.dp(ctx, 10f), 0, V2.dp(ctx, 4f))
        actions.addView(
            V2.chip(ctx, "刷新", false) { host.refreshEventsFromCloud() },
        )
        actions.addView(V2.space(ctx, 8f))
        actions.addView(
            V2.chip(ctx, "提醒中心", false) { host.openAlertCenter() },
        )
        actions.addView(V2.space(ctx, 8f))
        actions.addView(V2.caption(ctx, "未读 " + AlertStore.unreadCount() + " 条"))
        root.addView(actions)

        if (all.isNotEmpty()) {
            val deviceChips = V2.horizontalScroll(ctx)
            val deviceRow = V2.row(ctx)
            deviceRow.addView(V2.chip(ctx, "全部设备", selectedDeviceId == null) {
                selectedDeviceId = null
                host.refreshCurrentTab()
            })
            deviceIds.forEach { deviceId ->
                deviceRow.addView(V2.space(ctx, 8f))
                deviceRow.addView(V2.chip(ctx, HomePage.deviceName(deviceId), selectedDeviceId == deviceId) {
                    selectedDeviceId = deviceId
                    host.refreshCurrentTab()
                })
            }
            deviceChips.addView(deviceRow)
            root.addView(deviceChips)

            val typeChips = V2.horizontalScroll(ctx)
            val typeRow = V2.row(ctx)
            typeRow.addView(V2.chip(ctx, "全部类型", selectedType == null) {
                selectedType = null
                host.refreshCurrentTab()
            })
            types.forEach { type ->
                typeRow.addView(V2.space(ctx, 8f))
                typeRow.addView(V2.chip(ctx, AlertRules.titleFor(type), selectedType == type) {
                    selectedType = type
                    host.refreshCurrentTab()
                })
            }
            typeChips.addView(typeRow)
            root.addView(typeChips)
        }

        val filtered = all.filter { event ->
            (selectedDeviceId == null || event.deviceId == selectedDeviceId) &&
                (selectedType == null || event.type == selectedType)
        }

        if (filtered.isEmpty()) {
            val card = V2.card(ctx)
            card.addView(V2.h2(ctx, if (all.isEmpty()) "暂无动态" else "没有符合条件的动态"))
            card.addView(
                V2.body(
                    ctx,
                    if (all.isEmpty()) "设备有事件时会显示在这里。" else "换个设备或类型筛选试试。",
                ),
            )
            root.addView(card)
            return page
        }

        val card = V2.card(ctx)
        filtered.forEach { event ->
            val row = V2.row(ctx)
            row.setPadding(0, V2.dp(ctx, 10f), 0, V2.dp(ctx, 10f))
            row.addView(V2.caption(ctx, HomePage.formatEventTime(event.tsSeconds)))
            val col = V2.column(ctx)
            col.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
            col.addView(V2.text(ctx, event.title, 15f, V2.color(ctx, R.color.v2_text_1), bold = !event.read))
            col.addView(V2.caption(ctx, HomePage.deviceName(event.deviceId) + " · " + AlertRules.titleFor(event.type)))
            row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            val pillColumn = V2.column(ctx)
            pillColumn.addView(V2.pill(ctx, ReleaseRules.severityLabel(event.severity), severityColor(event.severity), R.color.v2_bg))
            ReleaseRules.eventActionLabel(event.type)?.let { action ->
                pillColumn.addView(V2.pill(ctx, action, R.color.v2_text_2, R.color.v2_bg))
            }
            row.addView(pillColumn)
            row.isClickable = true
            row.setOnClickListener {
                host.markEventRead(event.eventId)
                showDetail(ctx, host, event)
            }
            card.addView(row)
            card.addView(V2.divider(ctx))
        }
        root.addView(card)
        return page
    }

    private fun severityColor(severity: String): Int = when (severity.trim().lowercase()) {
        "high", "critical" -> R.color.v2_danger
        "low", "info" -> R.color.v2_text_3
        else -> R.color.v2_warning
    }

    private fun showDetail(ctx: Activity, host: MainActivity, event: AlertEvent) {
        val action = ReleaseRules.eventActionLabel(event.type)
        val message = buildString {
            append("设备：").append(HomePage.deviceName(event.deviceId)).append('\n')
            append("时间：").append(HomePage.formatEventTime(event.tsSeconds)).append('\n')
            append("类型：").append(AlertRules.titleFor(event.type)).append('\n')
            append("级别：").append(ReleaseRules.severityLabel(event.severity)).append('\n')
            if (action != null) append("处理：").append(action).append('\n')
            append('\n').append(event.body)
            append("\n\n已标记为已读")
        }
        AlertDialog.Builder(ctx)
            .setTitle(event.title)
            .setMessage(message)
            .setPositiveButton("知道了", null)
            .setOnDismissListener { host.refreshCurrentTab() }
            .show()
    }
}
