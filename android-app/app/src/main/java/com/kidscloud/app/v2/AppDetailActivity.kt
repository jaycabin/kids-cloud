package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.widget.SwitchCompat
import com.kidscloud.app.R
import com.kidscloud.app.v2.widgets.LineChartView

/**
 * 应用详情页（docs/12 P4b）：Logo/分类/识别精度、今日/本周、管控项（开关/限额/时段/范围/白名单）、
 * 立即放行 30 分钟、识别详情（域名级）与黑名单。
 */
class AppDetailActivity : DemoBaseActivity() {

    private lateinit var appId: String

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!com.kidscloud.app.BuildConfig.DEMO_MODE) return
        if (!DemoV2Data.isDemoMode) {
            renderDemoOnlyEmpty("应用详情", "需要服务端应用分类/规则接口", "应用管控")
            return
        }
        appId = intent.getStringExtra(EXTRA_APP_ID).orEmpty()
        if (DemoV2Data.app(appId) == null) {
            finish()
            return
        }
        render()
    }

    private fun render() {
        val app = DemoV2Data.app(appId) ?: return
        val content = pageContent()
        content.addView(demoBanner())
        content.addView(headerCard(app))
        content.addView(statsCard(app))
        content.addView(controlCard(app))
        content.addView(actionsCard(app))
        content.addView(recognitionCard(app))
        showPage(app.name, "应用详情 · ${app.category}", content)
    }

    private fun headerCard(app: DemoV2Data.AppItem): View {
        val card = V2.card(this)
        val row = V2.row(this)
        row.addView(V2.logo(this, app.letter, app.colorRes, 56f))
        val col = V2.column(this)
        col.setPadding(V2.dp(this, 14f), 0, 0, 0)
        col.addView(V2.h2(this, app.name))
        col.addView(V2.caption(this, "${app.category} · 已识别（域名级，${app.domains.size} 个域名）"))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(
            V2.pill(
                this,
                if (app.blocked) "已禁止" else "允许中",
                if (app.blocked) R.color.v2_danger else R.color.v2_success,
                if (app.blocked) R.color.v2_danger_soft else R.color.v2_success_soft,
            ),
        )
        card.addView(row)
        return card
    }

    private fun statsCard(app: DemoV2Data.AppItem): View {
        val card = V2.card(this)
        card.addView(V2.h2(this, "使用时长"))
        val row = V2.row(this)
        row.addView(tile("今日", DemoV2Data.formatMinutes(app.todayMinutes), R.color.v2_brand))
        row.addView(tile("本周", DemoV2Data.formatMinutes(app.weekMinutes), R.color.v2_info))
        card.addView(row)
        val trend = LineChartView(this).apply {
            series = listOf(
                LineChartView.Series(
                    java.util.Locale.getDefault().let {
                        listOf(20f, 35f, 25f, 50f, 40f, 70f, app.todayMinutes.toFloat())
                    },
                    R.color.v2_brand,
                ),
            )
            xLabels = listOf("一", "二", "三", "四", "五", "六", "日")
            yMax = 90f
            ySuffix = "m"
            ySteps = 3
        }
        card.addView(trend)
        card.addView(V2.caption(this, "口径：网络使用时长（路由器统计），与手机屏幕时间可能不同。"))
        return card
    }

    private fun controlCard(app: DemoV2Data.AppItem): View {
        val card = V2.card(this)
        card.addView(V2.h2(this, "管控"))
        card.addView(switchRow("允许使用", !app.blocked) { checked ->
            if (checked == app.blocked) {
                DemoV2Data.toggleAppBlocked(app.id)
                render()
            }
        })
        card.addView(V2.divider(this))
        card.addView(V2.labelledRow(this, "每日限额", "${app.dailyLimitMinutes} 分钟"))
        card.addView(V2.divider(this))
        card.addView(V2.labelledRow(this, "允许时段", "${app.allowStart}–${app.allowEnd}"))
        card.addView(V2.divider(this))
        card.addView(V2.labelledRow(this, "生效范围", "小明（跨设备）"))
        card.addView(V2.divider(this))
        card.addView(switchRow("加入白名单（常驻允许）", app.whitelist) {
            DemoV2Data.toggleWhitelist(app.id)
            render()
        })
        return card
    }

    private fun actionsCard(app: DemoV2Data.AppItem): View {
        val card = V2.card(this)
        val row = V2.row(this)
        row.addView(actionButton("立即放行 30 分钟", V2.BtnStyle.BRAND) {
            DemoV2Data.allowApp30(app.id)
            V2.toast(this, "${app.name} 已放行 30 分钟（演示）")
            render()
        })
        row.addView(V2.space(this, 8f))
        row.addView(actionButton("加入黑名单", V2.BtnStyle.DANGER) {
            AlertDialog.Builder(this)
                .setTitle("加入黑名单")
                .setMessage("将始终阻断「${app.name}」的访问（演示模拟）。")
                .setNegativeButton("取消", null)
                .setPositiveButton("加入") { _, _ ->
                    if (!DemoV2Data.app(app.id)!!.blocked) DemoV2Data.toggleAppBlocked(app.id)
                    V2.toast(this, "${app.name} 已加入黑名单（演示）")
                    render()
                }
                .show()
        })
        card.addView(row)
        return card
    }

    private fun recognitionCard(app: DemoV2Data.AppItem): View {
        val card = V2.card(this)
        card.addView(V2.h2(this, "识别详情"))
        card.addView(V2.caption(this, "域名级识别，可能误判；以下为演示域名（非真实地址）："))
        app.domains.forEach { domain ->
            val dot = V2.text(this, "·  $domain", 13f, V2.color(this, R.color.v2_text_2))
            dot.setPadding(0, V2.dp(this, 4f), 0, 0)
            card.addView(dot)
        }
        val feedback = V2.text(this, "识别错误？反馈给题库维护 ›", 13f, V2.color(this, R.color.v2_info), bold = true)
        feedback.setPadding(0, V2.dp(this, 10f), 0, 0)
        feedback.setOnClickListener { V2.toast(this, "演示：已记录识别反馈（正式版进入消息中心）") }
        card.addView(feedback)
        return card
    }

    private fun switchRow(label: String, checked: Boolean, onChange: (Boolean) -> Unit): View {
        val row = V2.row(this)
        row.addView(V2.body(this, label), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        val toggle = SwitchCompat(this).apply {
            isChecked = checked
            contentDescription = label
            setOnCheckedChangeListener { _, value -> onChange(value) }
        }
        row.addView(toggle)
        row.setPadding(0, V2.dp(this, 10f), 0, V2.dp(this, 10f))
        return row
    }

    private fun tile(label: String, value: String, colorRes: Int): View =
        V2.statTile(this, label, value, colorRes).also {
            it.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

    private fun actionButton(
        label: String,
        style: V2.BtnStyle,
        onClick: () -> Unit,
    ): View = V2.btn(this, label, style).apply {
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            V2.dp(this@AppDetailActivity, 40f),
        )
    }

    companion object {
        private const val EXTRA_APP_ID = "extra_app_id"

        fun intent(context: Context, appId: String): Intent =
            Intent(context, AppDetailActivity::class.java).putExtra(EXTRA_APP_ID, appId)
    }
}
