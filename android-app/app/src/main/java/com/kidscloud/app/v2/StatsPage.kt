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
        if (!DemoV2Data.isDemoMode) return buildReal(host)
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

    /** 正式版统计：T50b /api/telemetry/summary?days=30（按日/周/月切片）+ 真实设备时长。 */
    private fun buildReal(host: MainActivity): View {
        val ctx = host
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(V2.sampleTopBanner(ctx))
        root.addView(V2.titleRow(ctx, "统计", "网络使用时长口径 · 域名级识别（非屏幕时间）"))
        root.addView(periodSwitch(ctx, host))

        val summary = DemoV2Data.realSummary
        if (DemoV2Data.realSummaryLoading && summary == null) {
            root.addView(V2.body(ctx, "正在加载统计数据…"))
        }
        DemoV2Data.realSummaryError?.let { error ->
            val card = V2.card(ctx)
            card.addView(V2.h2(ctx, "统计数据加载失败"))
            card.addView(V2.body(ctx, error))
            val retry = V2.btn(ctx, "重试", V2.BtnStyle.SOFT)
            retry.setOnClickListener { host.refreshTelemetry() }
            card.addView(retry)
            root.addView(card)
        }
        if (summary == null) {
            if (!DemoV2Data.realSummaryLoading && DemoV2Data.realSummaryError == null) {
                val empty = V2.card(ctx)
                empty.addView(V2.h2(ctx, "暂无统计数据"))
                empty.addView(V2.body(ctx, "设备上报网络时长后，这里会显示日/周/月时长、趋势与设备明细。"))
                val refresh = V2.btn(ctx, "刷新", V2.BtnStyle.SOFT)
                refresh.setOnClickListener { host.refreshTelemetry() }
                empty.addView(refresh)
                root.addView(empty)
            }
            root.addView(
                V2.caption(ctx, "数据来源：路由器遥测（网络在线时长/流量），非手机屏幕使用时间；应用/类别为域名级识别。"),
            )
            return page
        }

        val days = TelemetryRules.daysForPeriod(period)
        val recent = TelemetryRules.recentDaily(summary.daily, days)
        val totals = TelemetryRules.aggregateTotals(recent)
        root.addView(realOverview(ctx, days, totals))
        root.addView(realTrend(ctx, recent, days))
        root.addView(realDevices(ctx, summary))
        root.addView(realApps(ctx, summary))
        root.addView(
            V2.caption(
                ctx,
                "口径：网络在线时长（分钟）；同一家庭多设备按设备分钟求和，不做重叠去重；应用/类别为域名级识别，可能同域名多应用。",
            ),
        )
        return page
    }

    private fun realOverview(ctx: Activity, days: Int, totals: TelemetryTotals): View {
        val card = V2.card(ctx)
        card.addView(V2.caption(ctx, if (period == "日") "今日网络时长" else "近 " + days + " 天网络时长"))
        val row = V2.row(ctx)
        row.addView(V2.number(ctx, TelemetryRules.formatMinutes(totals.onlineMinutes), R.color.v2_brand))
        card.addView(row)
        card.addView(
            V2.caption(
                ctx,
                "流量 ↓" + TelemetryRules.formatBytes(totals.rxBytes) + " · ↑" + TelemetryRules.formatBytes(totals.txBytes) +
                    " · 事件 " + totals.eventCount + " 条",
            ),
        )
        return card
    }

    private fun realTrend(ctx: Activity, daily: List<TelemetryDaily>, days: Int): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, if (period == "日") "最近 7 天趋势" else "近 " + days + " 天趋势"))
        val points = TelemetryRules.dailyMinutes(if (period == "日") TelemetryRules.recentDaily(daily, 0) else daily)
        val series = if (period == "日") {
            // 日视图数据点太少：展示已有最近若干天（无数据不画假线）
            val recentDays = DemoV2Data.realSummary?.let { TelemetryRules.recentDaily(it.daily, 7) } ?: daily
            TelemetryRules.dailyMinutes(recentDays)
        } else {
            points
        }
        if (series.size < 2) {
            card.addView(V2.caption(ctx, "数据点不足（设备上报 2 天以上后显示趋势）"))
            return card
        }
        val chart = LineChartView(ctx).apply {
            this.series = listOf(
                LineChartView.Series(series.map { it.second.toFloat() }, R.color.v2_brand),
            )
            xLabels = series.map { TelemetryRules.shortDay(it.first) }
            ySuffix = "m"
        }
        card.addView(chart)
        card.addView(V2.caption(ctx, "横轴：日期；纵轴：网络在线分钟（每天多设备求和）"))
        return card
    }

    private fun realDevices(ctx: Activity, summary: TelemetrySummary): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "设备时长排行"))
        val devices = TelemetryRules.topDevices(summary)
        if (devices.isEmpty()) {
            card.addView(V2.caption(ctx, "暂无设备用量数据（设备上报后显示）"))
            return card
        }
        val maxMinutes = devices.maxOf { it.onlineMinutes }.coerceAtLeast(1)
        devices.forEach { device ->
            val row = V2.row(ctx)
            row.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 8f))
            row.addView(V2.text(ctx, device.deviceId, 14f, V2.color(ctx, R.color.v2_text_1), bold = true))
            row.addView(V2.space(ctx, 8f))
            val bar = ProgressView(ctx).apply {
                progress = device.onlineMinutes.toFloat() / maxMinutes
                barColorRes = R.color.v2_brand
            }
            row.addView(bar, LinearLayout.LayoutParams(0, V2.dp(ctx, 8f), 1f))
            row.addView(V2.space(ctx, 8f))
            row.addView(V2.caption(ctx, TelemetryRules.formatMinutes(device.onlineMinutes)))
            card.addView(row)
        }
        return card
    }

    /** T58：summary.apps/categories（key→流量字节）Top 展示；为空则真实空态（不再用示例占位）。 */
    private fun realApps(ctx: Activity, summary: TelemetrySummary): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "分应用 / 类别 TOP（流量）"))
        val categories = TelemetryRules.categoryUsageRows(summary)
        val apps = TelemetryRules.appUsageRows(summary)
        if (categories.isEmpty() && apps.isEmpty()) {
            card.addView(V2.body(ctx, "暂无应用/类别数据：设备上报应用分类后自动显示。"))
            card.addView(V2.caption(ctx, "域名级识别，可能同域名多应用；只展示类别/应用 key 与流量，不展示 URL/聊天内容。"))
            return card
        }
        if (categories.isNotEmpty()) {
            card.addView(V2.caption(ctx, "类别占比（按流量）"))
            categories.forEach { rowData ->
                val row = V2.row(ctx)
                row.setPadding(0, V2.dp(ctx, 6f), 0, V2.dp(ctx, 6f))
                row.addView(V2.text(ctx, rowData.key, 14f, V2.color(ctx, R.color.v2_text_1)))
                val bar = ProgressView(ctx).apply {
                    progress = rowData.ratio
                    barColorRes = R.color.v2_info
                }
                row.addView(bar, LinearLayout.LayoutParams(0, V2.dp(ctx, 8f), 1f))
                row.addView(V2.space(ctx, 8f))
                row.addView(V2.caption(ctx, TelemetryRules.formatBytes(rowData.value)))
                card.addView(row)
            }
        }
        if (apps.isNotEmpty()) {
            card.addView(V2.spacer(ctx, 6f))
            card.addView(V2.caption(ctx, "应用 Top（按流量）"))
            apps.forEach { rowData ->
                val row = V2.row(ctx)
                row.setPadding(0, V2.dp(ctx, 4f), 0, V2.dp(ctx, 4f))
                row.addView(
                    V2.text(ctx, rowData.key, 13f, V2.color(ctx, R.color.v2_text_2)),
                    LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
                )
                row.addView(V2.caption(ctx, TelemetryRules.formatBytes(rowData.value)))
                card.addView(row)
            }
        }
        card.addView(V2.caption(ctx, "口径：域名级识别（可能同域名多应用）；数值为网络流量，非屏幕时间。"))
        return card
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
