package com.kidscloud.app.v2

import android.app.Activity
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.lan.LanController
import com.kidscloud.app.R

/**
 * 我的 / 家庭（docs/12 P10）：家庭与孩子列表、网络与访客入口、设置项、演示模式说明。
 */
object ProfilePage {

    fun build(host: MainActivity): View {
        val ctx = host
        if (!DemoV2Data.isDemoMode) return buildReal(host)
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(
            V2.banner(
                ctx,
                "演示模式 · 家庭与账号数据为本地演示，不涉及登录/云端",
                R.color.v2_brand_soft,
                R.color.v2_brand_dark,
            ),
        )
        root.addView(V2.titleRow(ctx, "我的", "张家 · 演示家庭"))
        root.addView(familyCard(ctx))
        root.addView(childrenCard(ctx))
        root.addView(alertsCard(ctx, host))
        root.addView(entriesCard(ctx, host))
        root.addView(settingsCard(ctx))
        root.addView(demoNoteCard(ctx))
        root.addView(exitButton(ctx))
        return page
    }

    /** 正式版「我的」：账号/服务器设置/退出登录 + 后端未就绪入口 + 示例切换。 */
    private fun buildReal(host: MainActivity): View {
        val ctx = host
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)
        root.addView(V2.sampleTopBanner(ctx))
        root.addView(V2.titleRow(ctx, "我的", "正式版 · 真实账号"))
        root.addView(accountCard(ctx, host))
        root.addView(serverCard(ctx))
        val entries = V2.card(ctx)
        entries.addView(realEntryRow(ctx, "网络与访客", "需服务端客户端/访客接口") { host.openGuest() })
        entries.addView(V2.divider(ctx))
        entries.addView(realEntryRow(ctx, "消息通知", "新设备/答题/锁定提醒（待接入）") {
            V2.toast(ctx, "消息中心需要服务端接口，当前版本尚未接入")
        })
        entries.addView(V2.divider(ctx))
        entries.addView(realEntryRow(ctx, "隐私与安全", "数据最小化 · 仅统计时长/应用/时段") {
            V2.toast(ctx, "隐私说明：仅统计网络时长/应用/时段，不采集内容")
        })
        root.addView(entries)
        root.addView(alertsCard(ctx, host))
        root.addView(sampleCard(ctx, host))
        return page
    }

    private fun accountCard(ctx: Activity, host: MainActivity): View {
        val card = V2.card(ctx)
        val userId = V2RealRepository.currentUserId(ctx) ?: "未登录"
        val row = V2.row(ctx)
        row.addView(V2.avatar(ctx, "家", R.color.v2_brand, 44f))
        val col = V2.column(ctx)
        col.setPadding(V2.dp(ctx, 12f), 0, 0, 0)
        col.addView(V2.h2(ctx, "家长账号"))
        col.addView(V2.caption(ctx, "user_id：" + userId))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        card.addView(row)
        val logout = V2.btn(ctx, "退出登录", V2.BtnStyle.OUTLINE)
        logout.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            V2.dp(ctx, 44f),
        )
        logout.setOnClickListener { host.logout() }
        card.addView(logout)
        return card
    }

    private fun serverCard(ctx: Activity): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "服务器设置"))
        card.addView(V2.caption(ctx, "可在退出登录后于登录页修改（API 基址 / MQTT host / 端口）"))
        card.addView(V2.labelledRow(ctx, "API 基址", ServerSettings.apiBaseUrl(ctx)))
        card.addView(
            V2.labelledRow(
                ctx,
                "MQTT",
                ServerSettings.mqttHost(ctx) + ":" + ServerSettings.mqttPort(ctx),
            ),
        )
        return card
    }

    private fun realEntryRow(
        ctx: Activity,
        title: String,
        subtitle: String,
        onClick: () -> Unit,
    ): View {
        val row = V2.row(ctx)
        val col = V2.column(ctx)
        col.addView(V2.text(ctx, title, 15f, V2.color(ctx, R.color.v2_text_1), bold = true))
        col.addView(V2.caption(ctx, subtitle))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.text(ctx, "›", 20f, V2.color(ctx, R.color.v2_text_3)))
        row.setPadding(0, V2.dp(ctx, 12f), 0, V2.dp(ctx, 12f))
        row.isClickable = true
        row.setOnClickListener { onClick() }
        return row
    }

    /** 告警中心 / 通知设置 / 检查更新（正式版与 demo 均显示；demo 内对应页面显示演示说明）。 */
    private fun alertsCard(ctx: Activity, host: MainActivity): View {
        val card = V2.card(ctx)
        card.addView(realEntryRow(ctx, "告警中心", "夜间连接 / 进入门户 / 答题 / 离线 · 未读 " + AlertStore.unreadCount() + " 条") {
            host.openAlertCenter()
        })
        card.addView(V2.divider(ctx))
        card.addView(realEntryRow(ctx, "通知设置", "通知权限 · 免打扰 · 告警类型") {
            host.openNotificationSettings()
        })
        card.addView(V2.divider(ctx))
        card.addView(
            realEntryRow(
                ctx,
                "检查更新",
                if (BuildConfig.UPGRADE_ENABLED) "当前 " + BuildConfig.VERSION_NAME + " · 检查新版本" else "当前构建不检查升级（仅 release 正式版）",
            ) { host.checkUpdateManually() },
        )
        card.addView(V2.divider(ctx))
        LanController.init(ctx)
        val pairing = LanController.currentPairing(ctx)
        val lanAll = LanController.pairings(ctx)
        card.addView(
            realEntryRow(
                ctx,
                "局域网直连",
                if (pairing != null) {
                    "已配对 " + lanAll.size + " 台 · 当前 " + pairing.deviceId + " · " + if (pairing.enabled) "已开启" else "已关闭"
                } else {
                    "家庭 Wi-Fi 内直连路由器（无需云端服务器）"
                },
            ) { host.openLanPairing() },
        )
        return card
    }

    private fun sampleCard(ctx: Activity, host: MainActivity): View {
        val card = V2.softCard(
            ctx,
            if (DemoV2Data.demoSession) R.color.v2_warning_soft else R.color.v2_brand_soft,
        )
        card.addView(
            V2.text(
                ctx,
                if (DemoV2Data.demoSession) "当前正在查看示例数据" else "想先看看完整界面？",
                15f,
                V2.color(ctx, if (DemoV2Data.demoSession) R.color.v2_warning else R.color.v2_brand_dark),
                bold = true,
            ),
        )
        card.addView(
            V2.body(
                ctx,
                if (DemoV2Data.demoSession) "示例数据仅用于预览，不代表真实设备/账号数据。" else "统计/计划/应用/访客等页面可加载本地示例数据预览（明确标注示例，不影响真实数据）。",
            ),
        )
        val button = V2.btn(
            ctx,
            if (DemoV2Data.demoSession) "退出示例，返回真实数据" else "查看示例数据",
            if (DemoV2Data.demoSession) V2.BtnStyle.OUTLINE else V2.BtnStyle.SOFT,
        )
        button.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            V2.dp(ctx, 44f),
        )
        button.setOnClickListener {
            if (DemoV2Data.demoSession) host.exitDemoToReal() else host.enterDemoFromReal()
        }
        card.addView(button)
        return card
    }

    private fun familyCard(ctx: Activity): View {
        val card = V2.card(ctx)
        val row = V2.row(ctx)
        row.addView(V2.avatar(ctx, "家", R.color.v2_brand, 44f))
        val col = V2.column(ctx)
        col.setPadding(V2.dp(ctx, 12f), 0, 0, 0)
        col.addView(V2.h2(ctx, "张家"))
        col.addView(V2.caption(ctx, "2 个孩子 · 4 台家庭设备"))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.pill(ctx, "家庭", R.color.v2_info, R.color.v2_info_soft))
        card.addView(row)
        card.addView(V2.divider(ctx))
        DemoV2Data.familyMembers.forEach { member ->
            card.addView(V2.labelledRow(ctx, "${member.name}（${member.role}）", "已加入"))
        }
        return card
    }

    private fun childrenCard(ctx: Activity): View {
        val wrap = V2.column(ctx)
        wrap.addView(V2.sectionHeader(ctx, "孩子", "管理"))
        val card = V2.card(ctx)
        DemoV2Data.children.forEach { child ->
            val row = V2.row(ctx)
            row.addView(V2.avatar(ctx, child.name.take(1), child.colorRes, 36f))
            val col = V2.column(ctx)
            col.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
            col.addView(V2.text(ctx, child.name, 15f, V2.color(ctx, R.color.v2_text_1), bold = true))
            val deviceCount = DemoV2Data.devicesFor(child.id).size
            col.addView(V2.caption(ctx, "${child.grade} · $deviceCount 台设备"))
            row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(V2.text(ctx, "›", 20f, V2.color(ctx, R.color.v2_text_3)))
            row.setPadding(0, V2.dp(ctx, 10f), 0, V2.dp(ctx, 10f))
            row.isClickable = true
            row.setOnClickListener { V2.toast(ctx, "演示：查看 ${child.name} 的孩子档案（正式版）") }
            card.addView(row)
            card.addView(V2.divider(ctx))
        }
        val add = V2.text(ctx, "+ 添加孩子（演示占位）", 14f, V2.color(ctx, R.color.v2_brand), bold = true)
        add.setPadding(0, V2.dp(ctx, 10f), 0, 0)
        add.setOnClickListener { V2.toast(ctx, "演示版：添加孩子为占位入口，正式版支持孩子档案") }
        card.addView(add)
        wrap.addView(card)
        return wrap
    }

    private fun entriesCard(ctx: Activity, host: MainActivity): View {
        val card = V2.card(ctx)
        card.addView(entryRow(ctx, "网络与访客", "1 台陌生设备 · 2 台访客") { host.openGuest() })
        card.addView(V2.divider(ctx))
        card.addView(entryRow(ctx, "消息通知", "新设备 / 答题 / 锁定提醒") {
            V2.toast(ctx, "演示：消息通知设置（正式版）")
        })
        return card
    }

    private fun settingsCard(ctx: Activity): View {
        val card = V2.card(ctx)
        card.addView(entryRow(ctx, "隐私与安全", "数据最小化 · 仅统计时长/应用/时段") {
            V2.toast(ctx, "演示：隐私说明（正式版）")
        })
        card.addView(V2.divider(ctx))
        card.addView(entryRow(ctx, "关于", "Kids Cloud 家长端 · 演示版 0.1.0-demo") {
            V2.toast(ctx, "演示版：占位域名/占位 CA，不联网")
        })
        return card
    }

    private fun demoNoteCard(ctx: Activity): View {
        val card = V2.softCard(ctx, R.color.v2_warning_soft)
        card.addView(V2.text(ctx, "演示模式说明", 15f, V2.color(ctx, R.color.v2_warning), bold = true))
        card.addView(
            V2.body(
                ctx,
                "当前为演示版：登录/绑定/网络/MQTT/答题判题均未连接真实服务；数据仅保存在内存，"
                    + "重启后恢复初始演示数据。不可对外分发或正式使用。",
            ),
        )
        return card
    }

    private fun exitButton(ctx: Activity): View {
        val button = V2.btn(ctx, "退出演示模式", V2.BtnStyle.OUTLINE)
        button.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            V2.dp(ctx, 48f),
        )
        button.setOnClickListener {
            AlertDialog.Builder(ctx)
                .setTitle("退出演示模式")
                .setMessage("演示数据仅保存在内存，退出后不会保留。确定退出吗？")
                .setNegativeButton("取消", null)
                .setPositiveButton("退出") { _, _ -> ctx.finishAffinity() }
                .show()
        }
        return button
    }

    private fun entryRow(
        ctx: Activity,
        title: String,
        subtitle: String,
        onClick: () -> Unit,
    ): View {
        val row = V2.row(ctx)
        val col = V2.column(ctx)
        col.addView(V2.text(ctx, title, 15f, V2.color(ctx, R.color.v2_text_1), bold = true))
        col.addView(V2.caption(ctx, subtitle))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.text(ctx, "›", 20f, V2.color(ctx, R.color.v2_text_3)))
        row.setPadding(0, V2.dp(ctx, 12f), 0, V2.dp(ctx, 12f))
        row.isClickable = true
        row.setOnClickListener { onClick() }
        return row
    }
}
