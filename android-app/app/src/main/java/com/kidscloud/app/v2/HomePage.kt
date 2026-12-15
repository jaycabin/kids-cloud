package com.kidscloud.app.v2

import android.app.Activity
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import com.kidscloud.app.R
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/**
 * 批次11：首页只放「态势 + 最紧急按钮」，不堆开关：
 *  - 家庭状态卡：在线/受限设备数、当前模式（正常/临时放行/全封锁/部分受限）、临时放行倒计时与「立即恢复」；
 *  - 快捷操作：临时全放行（确认→15/30/60 分钟或直到手动恢复）、恢复全部限制（确认）、一键全封锁（弱化+二次确认）；
 *  - 设备卡片：名称、在线、当前策略/剩余时间、临时放行/单独封锁/查看详情；
 *  - 今日摘要（真实数据，没有就显示“暂无数据”）与最近 5 条动态（点击切到动态 Tab）。
 * 不出现技术术语；不伪造实时网址/应用请求。
 */
object HomePage {

    fun build(host: MainActivity): View {
        val ctx = host
        val now = System.currentTimeMillis()
        val devices = displayDevices(now)
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(header(ctx, host))
        if (devices.isEmpty()) {
            root.addView(addDeviceCard(ctx, host))
        } else {
            root.addView(familyCard(ctx, host, devices, now))
            root.addView(urgentCard(ctx, host, devices))
            devices.forEach { device -> root.addView(deviceCard(ctx, host, device, now)) }
        }
        root.addView(todayCard(ctx, devices))
        root.addView(recentCard(ctx, host))
        return page
    }

    /** 真实设备或本地体验设备；临时放行生效时 restricted=false（不伪造在线/受限）。 */
    /** 供设备/动态页复用：当前真实或本地体验设备（含临时放行生效后的受限状态）。 */
    fun displayDevices(now: Long): List<DemoV2Data.RealDevice> {
        val releases = DemoV2Data.tempReleaseUntilMs
        if (DemoV2Data.isDemoMode) {
            return DemoV2Data.devices.map { device ->
                val until = releases[device.id]
                val baseRestricted = device.mode == DemoV2Data.DeviceMode.ONLINE_BLOCKED
                DemoV2Data.RealDevice(
                    id = device.id,
                    name = device.name,
                    model = "",
                    online = device.online,
                    statusLabel = if (device.online) "在线" else "离线",
                    restricted = ReleaseRules.effectiveRestricted(baseRestricted, until, now),
                )
            }
        }
        return DemoV2Data.realDevices.map { device ->
            device.copy(restricted = ReleaseRules.effectiveRestricted(device.restricted, releases[device.id], now))
        }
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

    private fun header(ctx: Activity, host: MainActivity): View {
        val row = V2.row(ctx)
        val col = V2.column(ctx)
        col.addView(V2.text(ctx, greeting(), 12f, V2.color(ctx, R.color.v2_text_2)))
        col.addView(V2.h1(ctx, "我家网络"))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        val unread = AlertStore.unreadCount()
        val chipLabel = if (unread > 0) "提醒 " + unread else "提醒"
        val chip = V2.text(
            ctx,
            chipLabel,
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
        chip.setPadding(V2.dp(ctx, 12f), V2.dp(ctx, 7f), V2.dp(ctx, 12f), V2.dp(ctx, 7f))
        chip.isClickable = true
        chip.setOnClickListener { host.selectTab(3) }
        row.addView(chip)
        row.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 12f))
        return row
    }

    private fun greeting(): String {
        val hour = Calendar.getInstance().get(Calendar.HOUR_OF_DAY)
        return when (hour) {
            in 5..10 -> "早上好"
            in 11..13 -> "中午好"
            in 14..17 -> "下午好"
            else -> "晚上好"
        }
    }

    private fun familyCard(
        ctx: Activity,
        host: MainActivity,
        devices: List<DemoV2Data.RealDevice>,
        now: Long,
    ): View {
        val hero = AppUi.heroCard(ctx)
        val online = devices.count { it.online }
        val restricted = devices.count { it.restricted }
        val activeReleases = ReleaseRules.activeReleaseIds(DemoV2Data.tempReleaseUntilMs, now)
            .filter { id -> devices.any { it.id == id } }
            .toSet()
        val mode = ReleaseRules.familyMode(
            devices.map { DeviceState(it.online, it.restricted) },
            activeReleases.isNotEmpty(),
        )
        hero.addView(V2.text(ctx, "家庭状态", 12f, 0xCCFFFFFF.toInt()))
        val modeTitle = when (mode) {
            FamilyMode.NORMAL -> "正常守护中"
            FamilyMode.TEMP_RELEASE -> "临时放行中"
            FamilyMode.FULL_BLOCK -> "全封锁中"
            FamilyMode.PARTIAL -> "部分受限"
        }
        hero.addView(V2.text(ctx, modeTitle, 23f, android.graphics.Color.WHITE, bold = true))
        val subtitle = if (devices.isEmpty()) {
            "还没有设备，先添加一台路由器"
        } else {
            "已绑定 " + devices.size + " 台设备 · 在线 " + online + " 台"
        }
        val sub = V2.text(ctx, subtitle, 12f, 0xB3FFFFFF.toInt())
        sub.setPadding(0, V2.dp(ctx, 4f), 0, 0)
        hero.addView(sub)

        val row = V2.row(ctx)
        row.setPadding(0, V2.dp(ctx, 14f), 0, 0)
        row.addView(AppUi.heroStat(ctx, "在线设备", online.toString() + " 台"), AppUi.weight())
        row.addView(V2.space(ctx, 8f))
        row.addView(AppUi.heroStat(ctx, "受限设备", restricted.toString() + " 台"), AppUi.weight())
        row.addView(V2.space(ctx, 8f))
        row.addView(AppUi.heroStat(ctx, "当前模式", mode.label), AppUi.weight())
        hero.addView(row)

        if (activeReleases.isNotEmpty()) {
            val values = activeReleases.mapNotNull { DemoV2Data.tempReleaseUntilMs[it] }
            val summary = ReleaseRules.releaseSummary(values, now)
            val releaseRow = V2.row(ctx)
            releaseRow.setPadding(0, V2.dp(ctx, 12f), 0, 0)
            releaseRow.gravity = android.view.Gravity.CENTER_VERTICAL
            val text = V2.text(ctx, "临时放行中" + (summary?.let { "：" + it } ?: ""), 12f, 0xD9FFFFFF.toInt())
            releaseRow.addView(text, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            val restore = AppUi.heroAction(ctx, "立即恢复", false) {
                confirm(ctx, "立即恢复", "将立即恢复对全部设备的限制，确定吗？", "立即恢复") {
                    host.blockAllDevices()
                }
            }
            releaseRow.addView(restore)
            hero.addView(releaseRow)
        }

        val actions = V2.row(ctx)
        actions.setPadding(0, V2.dp(ctx, 14f), 0, 0)
        val releaseAll = AppUi.heroAction(ctx, "临时全放行", true) { askReleaseAll(ctx, host, devices) }
        releaseAll.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        actions.addView(releaseAll)
        actions.addView(V2.space(ctx, 10f))
        val manage = AppUi.heroAction(ctx, "管理规则", false) { host.selectTab(2) }
        manage.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        actions.addView(manage)
        hero.addView(actions)
        return hero
    }

    private fun statCol(ctx: Activity, label: String, value: String): View {
        val col = V2.column(ctx)
        col.addView(V2.caption(ctx, label))
        col.addView(V2.text(ctx, value, 17f, V2.color(ctx, R.color.v2_text_1), bold = true))
        return col
    }

    private fun urgentCard(ctx: Activity, host: MainActivity, devices: List<DemoV2Data.RealDevice>): View {
        val wrap = V2.column(ctx)
        wrap.setPadding(0, 0, 0, V2.dp(ctx, 4f))
        val head = V2.row(ctx)
        head.addView(V2.h2(ctx, "快捷操作"), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        head.addView(V2.caption(ctx, "全部设备"))
        wrap.addView(head)

        val mainTile = quickTile(ctx, "临时全放行", "全部设备临时上网，可随时恢复", true, R.color.v2_brand_soft) {
            askReleaseAll(ctx, host, devices)
        }
        wrap.addView(mainTile)

        val row = V2.row(ctx)
        row.setPadding(0, V2.dp(ctx, 8f), 0, 0)
        val restoreTile = quickTile(ctx, "恢复全部限制", "让上网规则重新生效", false, R.color.v2_surface) {
            if (devices.isEmpty()) {
                V2.toast(ctx, "还没有可操作的设备")
            } else {
                confirm(ctx, "恢复全部限制", "将对全部设备恢复上网限制，确定吗？", "恢复限制") {
                    host.blockAllDevices()
                }
            }
        }
        restoreTile.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        row.addView(restoreTile)
        row.addView(V2.space(ctx, 8f))
        val blockTile = quickTile(ctx, "一键全封锁", "全部设备立即断网（需二次确认）", false, R.color.v2_surface, weak = true) {
            if (devices.isEmpty()) {
                V2.toast(ctx, "还没有可操作的设备")
            } else {
                confirm(ctx, "一键全封锁", "将立即限制全部设备上网，确定吗？", "继续") {
                    confirm(ctx, "再次确认", "一键全封锁会立即断开所有设备的上网，确定继续吗？", "确认全封锁") {
                        host.blockAllDevices()
                    }
                }
            }
        }
        blockTile.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        row.addView(blockTile)
        wrap.addView(row)
        return wrap
    }

    private fun askReleaseAll(ctx: Activity, host: MainActivity, devices: List<DemoV2Data.RealDevice>) {
        if (devices.isEmpty()) {
            V2.toast(ctx, "还没有可操作的设备")
            return
        }
        chooseReleaseMinutes(ctx, "临时全放行多久？") { minutes ->
            val detail = if (minutes == null) "临时放行（直到手动恢复）" else "临时放行 " + minutes + " 分钟"
            confirm(ctx, "确认临时放行", "将对全部 " + devices.size + " 台设备" + detail + "，确定吗？", "确认放行") {
                host.tempAllowAllDevices(minutes)
            }
        }
    }

    private fun quickTile(
        ctx: Activity,
        title: String,
        subtitle: String,
        primary: Boolean,
        bgRes: Int,
        weak: Boolean = false,
        onClick: () -> Unit,
    ): View {
        val col = V2.column(ctx)
        col.setBackground(V2.rounded(ctx, bgRes, 18f, strokeColorRes = if (primary) null else R.color.v2_border))
        col.setPadding(V2.dp(ctx, 14f), V2.dp(ctx, 14f), V2.dp(ctx, 14f), V2.dp(ctx, 14f))
        col.addView(
            V2.text(
                ctx,
                title,
                16f,
                if (weak) V2.color(ctx, R.color.v2_text_2) else if (primary) V2.color(ctx, R.color.v2_brand_dark) else V2.color(ctx, R.color.v2_text_1),
                bold = true,
            ),
        )
        col.addView(V2.caption(ctx, subtitle))
        col.isClickable = true
        col.setOnClickListener { onClick() }
        return col
    }

    private fun deviceCard(ctx: Activity, host: MainActivity, device: DemoV2Data.RealDevice, now: Long): View {
        val until = DemoV2Data.tempReleaseUntilMs[device.id]
        val remaining = ReleaseRules.remainingLabel(until, now)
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
        val policy = ReleaseRules.policyLabel(device.restricted, until, now)
        val caption = "当前策略：" + policy + (remaining?.let { " · 剩余：" + it } ?: "")
        val policyText = V2.caption(ctx, caption)
        policyText.setPadding(0, V2.dp(ctx, 8f), 0, 0)
        card.addView(policyText)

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

    private fun todayCard(ctx: Activity, devices: List<DemoV2Data.RealDevice>): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "今日摘要"))
        val online = devices.count { it.online }
        val summary = DemoV2Data.realSummary
        val todayMinutes = if (summary != null) {
            DemoV2Data.realDevices.sumOf { TelemetryRules.todayMinutes(summary, it.id) }
        } else {
            0
        }
        val durationText = if (summary != null && todayMinutes > 0) TelemetryRules.formatMinutes(todayMinutes) else "暂无数据"
        val allEvents = AlertStore.list(AlertRules.FILTER_ALL)
        val todayEvents = allEvents.count { it.tsSeconds * 1000L >= startOfTodayMs() }
        val eventText = if (allEvents.isEmpty()) "暂无数据" else todayEvents.toString() + " 条"
        val row = V2.row(ctx)
        row.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        row.addView(AppUi.summaryTile(ctx, "在线设备", online.toString() + " 台", R.color.v2_success), AppUi.weight())
        row.addView(V2.space(ctx, 8f))
        row.addView(AppUi.summaryTile(ctx, "今日上网", durationText, R.color.v2_info), AppUi.weight())
        row.addView(V2.space(ctx, 8f))
        row.addView(AppUi.summaryTile(ctx, "今日事件", eventText, R.color.v2_warning), AppUi.weight())
        card.addView(row)
        return card
    }

    private fun recentCard(ctx: Activity, host: MainActivity): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "最近动态"))
        val events = AlertStore.list(AlertRules.FILTER_ALL).sortedByDescending { it.tsSeconds }.take(5)
        if (events.isEmpty()) {
            card.addView(V2.caption(ctx, "暂无动态"))
        } else {
            events.forEach { event ->
                val row = V2.row(ctx)
                row.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 8f))
                row.addView(V2.caption(ctx, formatEventTime(event.tsSeconds)))
                val text = V2.body(ctx, event.title + " · " + deviceName(event.deviceId))
                text.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
                row.addView(text, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
                row.isClickable = true
                row.setOnClickListener { host.selectTab(3) }
                card.addView(row)
            }
        }
        val all = V2.text(ctx, "查看全部动态 ›", 13f, V2.color(ctx, R.color.v2_brand), bold = true)
        all.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        all.isClickable = true
        all.setOnClickListener { host.selectTab(3) }
        card.addView(all)
        return card
    }

    fun formatEventTime(tsSeconds: Long): String {
        if (tsSeconds <= 0L) return "刚刚"
        return SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(tsSeconds * 1000L))
    }

    fun deviceName(deviceId: String): String {
        if (DemoV2Data.isDemoMode) {
            DemoV2Data.devices.firstOrNull { it.id == deviceId }?.let { return it.name }
        }
        DemoV2Data.realDevices.firstOrNull { it.id == deviceId }?.let { return it.name }
        return deviceId
    }

    private fun startOfTodayMs(): Long {
        val cal = Calendar.getInstance()
        cal.set(Calendar.HOUR_OF_DAY, 0)
        cal.set(Calendar.MINUTE, 0)
        cal.set(Calendar.SECOND, 0)
        cal.set(Calendar.MILLISECOND, 0)
        return cal.timeInMillis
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

    private fun weight(): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
}
