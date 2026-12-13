package com.kidscloud.app.v2

import android.app.Activity
import android.view.View
import android.widget.LinearLayout
import com.kidscloud.app.R
import com.kidscloud.app.v2.widgets.LineChartView
import com.kidscloud.app.v2.widgets.ProgressView

/**
 * 统计页（docs/12 P6）：日/周/月切换 + 上网时长趋势（Canvas 自绘折线）+
 * 分应用 TOP（横向条）+ 答题卡片（正确率/平均分/最近记录）→ 答题看板。
 */
object StatsPage {

    private var period: String = "日"

    fun build(host: MainActivity): View {
        val ctx = host
        if (!DemoV2Data.isDemoMode) {
            return V2.realEmptyPage(
                host, "统计", "上网时长 / 分应用 / 答题统计", "统计与答题数据",
            ) { host.enterDemoFromReal() }
        }
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(
            V2.banner(
                ctx,
                "演示模式 · 数据为本地演示口径（网络使用时长，与手机屏幕时间可能不同）",
                R.color.v2_brand_soft,
                R.color.v2_brand_dark,
            ),
        )
        root.addView(V2.titleRow(ctx, "统计", "按孩子聚合 · 演示数据"))
        root.addView(childSwitch(ctx, host))
        root.addView(periodSwitch(ctx, host))

        val stats = DemoV2Data.usage(period, DemoV2Data.selectedChildId)
        root.addView(overviewCard(ctx, stats))
        root.addView(trendCard(ctx, stats))
        root.addView(appsCard(ctx, stats))
        root.addView(quizCard(ctx, host))
        return page
    }

    private fun childSwitch(ctx: Activity, host: MainActivity): View {
        val scroller = V2.horizontalScroll(ctx)
        val row = V2.row(ctx)
        row.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 8f))
        val items = mutableListOf(DemoV2Data.ALL_CHILDREN to "全部")
        DemoV2Data.children.forEach { items.add(it.id to it.name) }
        items.forEach { (id, label) ->
            row.addView(V2.chip(ctx, label, DemoV2Data.selectedChildId == id) {
                DemoV2Data.selectedChildId = id
                host.refreshCurrentTab()
            })
            row.addView(V2.space(ctx, 8f))
        }
        scroller.addView(row)
        return scroller
    }

    private fun periodSwitch(ctx: Activity, host: MainActivity): View {
        val row = V2.row(ctx)
        listOf("日", "周", "月").forEach { item ->
            row.addView(V2.chip(ctx, item, period == item) {
                period = item
                host.refreshCurrentTab()
            })
            row.addView(V2.space(ctx, 8f))
        }
        row.setPadding(0, 0, 0, V2.dp(ctx, 8f))
        return row
    }

    private fun overviewCard(ctx: Activity, stats: DemoV2Data.Stats): View {
        val card = V2.card(ctx)
        card.addView(V2.caption(ctx, if (period == "日") "今日上网" else if (period == "周") "本周上网" else "本月上网"))
        val row = V2.row(ctx)
        row.addView(V2.number(ctx, DemoV2Data.formatMinutes(stats.totalMinutes)))
        row.addView(V2.space(ctx, 10f))
        row.addView(
            V2.pill(
                ctx,
                "▲ 比上一${if (period == "日") "天" else if (period == "周") "周" else "月"} +${DemoV2Data.formatMinutes(stats.deltaMinutes)}",
                R.color.v2_success,
                R.color.v2_success_soft,
            ),
        )
        row.setPadding(0, V2.dp(ctx, 6f), 0, 0)
        card.addView(row)
        return card
    }

    private fun trendCard(ctx: Activity, stats: DemoV2Data.Stats): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "上网时长趋势"))
        val chart = LineChartView(ctx).apply {
            series = listOf(
                LineChartView.Series(stats.points.map { it.minutes.toFloat() }, R.color.v2_brand),
            )
            xLabels = stats.points.map { it.label }
            yMax = (stats.points.maxOfOrNull { it.minutes }?.toFloat() ?: 60f).coerceAtLeast(30f)
            ySuffix = "m"
            ySteps = 3
        }
        card.addView(chart)
        return card
    }

    private fun appsCard(ctx: Activity, stats: DemoV2Data.Stats): View {
        val wrap = V2.column(ctx)
        wrap.addView(V2.sectionHeader(ctx, "分应用 TOP"))
        val card = V2.card(ctx)
        val maxMinutes = stats.topApps.maxOfOrNull { it.todayMinutes }?.coerceAtLeast(1) ?: 1
        stats.topApps.forEachIndexed { index, app ->
            val row = V2.row(ctx)
            row.addView(V2.logo(ctx, app.letter, app.colorRes, 32f))
            val name = V2.body(ctx, app.name)
            name.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
            row.addView(name, LinearLayout.LayoutParams(V2.dp(ctx, 64f), LinearLayout.LayoutParams.WRAP_CONTENT))
            val bar = ProgressView(ctx).apply {
                progress = app.todayMinutes.toFloat() / maxMinutes.toFloat()
                barColorRes = app.colorRes
            }
            row.addView(bar, LinearLayout.LayoutParams(0, V2.dp(ctx, 8f), 1f))
            val duration = V2.text(
                ctx,
                DemoV2Data.formatMinutes(app.todayMinutes),
                13f,
                V2.color(ctx, R.color.v2_text_2),
            )
            duration.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
            row.addView(duration)
            row.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 8f))
            row.isClickable = true
            row.setOnClickListener { V2.toast(ctx, "演示：${app.name} 使用 ${DemoV2Data.formatMinutes(app.todayMinutes)}") }
            card.addView(row)
            if (index == stats.topApps.lastIndex - 1) card.addView(V2.divider(ctx))
        }
        wrap.addView(card)
        return wrap
    }

    private fun quizCard(ctx: Activity, host: MainActivity): View {
        val summary = DemoV2Data.quizSummary()
        val card = V2.card(ctx)
        val titleRow = V2.row(ctx)
        titleRow.addView(V2.h2(ctx, "答题看板"))
        titleRow.addView(
            V2.text(ctx, "查看详情 ›", 13f, V2.color(ctx, R.color.v2_brand), bold = true).apply {
                isClickable = true
                setOnClickListener { host.openQuizDashboard() }
            },
        )
        titleRow.addView(View(ctx), LinearLayout.LayoutParams(0, 1, 1f))
        card.addView(titleRow)
        val statsRow = V2.row(ctx)
        statsRow.addView(
            V2.statTile(ctx, "正确率", "${summary.accuracy}%", R.color.v2_brand),
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
        )
        statsRow.addView(
            V2.statTile(ctx, "平均分", "${summary.avgScore}", R.color.v2_info),
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
        )
        statsRow.addView(
            V2.statTile(ctx, "累计解锁", "${summary.unlockMinutes}m", R.color.v2_warning),
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
        )
        card.addView(statsRow)
        card.addView(V2.caption(ctx, "最近记录：12-13 18:20 · 5 题 5 对 · 100 分 · 通关 +15m"))
        card.isClickable = true
        card.setOnClickListener { host.openQuizDashboard() }
        return card
    }
}
