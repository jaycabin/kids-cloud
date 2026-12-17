package com.kidscloud.app.v2

import android.app.Activity
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import com.kidscloud.app.R

/**
 * 产品化 C：管控页只保留家长最常用的骨干——
 * 断网 / 限时放行 / 答题开启与关闭（简单时长选择）/ 应用与分类入口；不暴露内部动作名与技术说明。
 */
object ControlPage {

    fun build(host: MainActivity): View {
        val ctx = host
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(V2.titleRow(ctx, "管控", "选一台设备，直接管"))

        val devices = currentDevices()
        if (devices.isEmpty()) {
            val empty = V2.card(ctx)
            empty.addView(V2.h2(ctx, "还没有设备"))
            empty.addView(V2.body(ctx, "先添加家里的设备，就可以在这里管理上网和答题。"))
            val add = V2.btn(ctx, "添加设备", V2.BtnStyle.BRAND)
            add.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(ctx, 48f))
            add.setOnClickListener { host.openAddDevice() }
            empty.addView(add)
            root.addView(empty)
            return page
        }

        val selectedId = DemoV2Data.controlDeviceId?.takeIf { id -> devices.any { it.id == id } } ?: devices.first().id
        DemoV2Data.controlDeviceId = selectedId
        val selected = devices.first { it.id == selectedId }

        if (devices.size > 1) {
            val chips = V2.horizontalScroll(ctx)
            val row = V2.row(ctx)
            devices.forEach { device ->
                row.addView(V2.chip(ctx, device.name, device.id == selectedId) {
                    DemoV2Data.controlDeviceId = device.id
                    host.refreshCurrentTab()
                })
                row.addView(V2.space(ctx, 8f))
            }
            chips.addView(row)
            root.addView(chips)
        }

        root.addView(deviceCard(ctx, host, selected))
        root.addView(netCard(ctx, host, selected))
        root.addView(quizCard(ctx, host, selected))
        root.addView(appsCard(ctx, host, selected))
        return page
    }

    private fun currentDevices(): List<DemoV2Data.RealDevice> {
        if (DemoV2Data.isDemoMode) {
            return DemoV2Data.devices.map { device ->
                DemoV2Data.RealDevice(
                    id = device.id,
                    name = device.name,
                    model = "",
                    online = device.online,
                    statusLabel = if (device.online) "在线" else "离线",
                    restricted = device.mode == DemoV2Data.DeviceMode.ONLINE_BLOCKED,
                )
            }
        }
        return DemoV2Data.realDevices
    }

    private fun deviceCard(ctx: Activity, host: MainActivity, device: DemoV2Data.RealDevice): View {
        val card = V2.card(ctx)
        card.isClickable = true
        card.setOnClickListener { host.openDeviceDetail(device.id) }
        val row = V2.row(ctx)
        row.addView(V2.avatar(ctx, device.name.take(1), R.color.v2_brand, 40f))
        val col = V2.column(ctx)
        col.setPadding(V2.dp(ctx, 12f), 0, 0, 0)
        col.addView(V2.text(ctx, device.name, 16f, V2.color(ctx, R.color.v2_text_1), bold = true))
        col.addView(V2.caption(ctx, if (device.online) "在线" else "离线"))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.text(ctx, "›", 22f, V2.color(ctx, R.color.v2_text_3)))
        card.addView(row)
        return card
    }

    private fun netCard(ctx: Activity, host: MainActivity, device: DemoV2Data.RealDevice): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "上网管理"))
        val row = V2.row(ctx)
        row.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        val block = V2.btn(ctx, "断网", V2.BtnStyle.DANGER)
        block.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 44f), 1f)
        block.setOnClickListener { host.quickAction(device.id, "net.block") }
        row.addView(block)
        row.addView(V2.space(ctx, 8f))
        val allow = V2.btn(ctx, "限时放行", V2.BtnStyle.SOFT)
        allow.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 44f), 1f)
        allow.setOnClickListener { chooseMinutes(ctx, "限时放行多久？") { minutes -> host.quickAction(device.id, "net.allow", minutes) } }
        row.addView(allow)
        card.addView(row)
        return card
    }

    private fun quizCard(ctx: Activity, host: MainActivity, device: DemoV2Data.RealDevice): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "答题管理"))
        val row = V2.row(ctx)
        row.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        val enable = V2.btn(ctx, "开启答题", V2.BtnStyle.BRAND)
        enable.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 44f), 1f)
        enable.setOnClickListener { host.quickAction(device.id, "quiz.enable") }
        row.addView(enable)
        row.addView(V2.space(ctx, 8f))
        val disable = V2.btn(ctx, "关闭答题", V2.BtnStyle.OUTLINE)
        disable.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 44f), 1f)
        disable.setOnClickListener { host.quickAction(device.id, "quiz.disable") }
        row.addView(disable)
        card.addView(row)
        val unlockRow = V2.row(ctx)
        unlockRow.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        val unlock = V2.btn(ctx, "临时放行", V2.BtnStyle.SOFT)
        unlock.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(ctx, 44f))
        unlock.setOnClickListener { chooseMinutes(ctx, "临时放行多久？") { minutes -> host.quickAction(device.id, "quiz.unlock", minutes) } }
        unlockRow.addView(unlock)
        card.addView(unlockRow)
        card.addView(V2.caption(ctx, "奖励规则 · 放行期间（点按钮选首次通过的基础时长）"))
        val ruleRow = V2.row(ctx)
        ruleRow.setPadding(0, V2.dp(ctx, 6f), 0, 0)
        val strict = V2.btn(ctx, "放行中禁答", V2.BtnStyle.SOFT)
        strict.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 42f), 1f)
        strict.setOnClickListener {
            chooseMinutes(ctx, "首次通过奖励时长（禁答模式）") { minutes ->
                host.quickAction(device.id, "quiz.policy.set", minutes, "block")
            }
        }
        ruleRow.addView(strict)
        ruleRow.addView(V2.space(ctx, 8f))
        val halveBtn = V2.btn(ctx, "可答 · 奖励减半", V2.BtnStyle.OUTLINE)
        halveBtn.layoutParams = LinearLayout.LayoutParams(0, V2.dp(ctx, 42f), 1f)
        halveBtn.setOnClickListener {
            chooseMinutes(ctx, "首次通过奖励时长（减半模式）") { minutes ->
                host.quickAction(device.id, "quiz.policy.set", minutes, "halve")
            }
        }
        ruleRow.addView(halveBtn)
        card.addView(ruleRow)
        card.addView(V2.caption(ctx, "禁答：放行期间不能答题，到期后再答恢复完整时长；减半：放行中也可答，奖励 30→15→7.5…（最低 1 分钟，本轮封顶 2 倍基础时长），到期后再答恢复完整时长"))
        return card
    }

    private fun appsCard(ctx: Activity, host: MainActivity, device: DemoV2Data.RealDevice): View {
        val card = V2.card(ctx)
        card.isClickable = true
        card.setOnClickListener { host.openDeviceDetail(device.id, 1) }
        val row = V2.row(ctx)
        row.addView(V2.logo(ctx, "应用", R.color.v2_info, 40f))
        val col = V2.column(ctx)
        col.setPadding(V2.dp(ctx, 12f), 0, 0, 0)
        col.addView(V2.text(ctx, "应用与分类", 16f, V2.color(ctx, R.color.v2_text_1), bold = true))
        col.addView(V2.caption(ctx, "按应用或类别限制"))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.text(ctx, "›", 22f, V2.color(ctx, R.color.v2_text_3)))
        card.addView(row)
        return card
    }

    /** 简单时长选择（15/30/60/120 分钟），不出现复杂时间控件。 */
    private fun chooseMinutes(ctx: Activity, title: String, onPick: (Int) -> Unit) {
        val options = arrayOf("15 分钟", "30 分钟", "1 小时", "2 小时")
        val minutes = intArrayOf(15, 30, 60, 120)
        AlertDialog.Builder(ctx)
            .setTitle(title)
            .setItems(options) { _, which -> onPick(minutes[which]) }
            .setNegativeButton("取消", null)
            .show()
    }
}
