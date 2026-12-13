package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import com.kidscloud.app.R
import com.kidscloud.app.v2.widgets.LineChartView
import com.kidscloud.app.v2.widgets.ProgressView

/**
 * 答题看板（docs/12 §15.8 P7）：正确率/平均分/累计解锁三卡 + 近 7 天双线趋势（Canvas 自绘）
 * + 分知识点横向条 + 最近答题记录（点击进入逐题记录）。
 */
class QuizDashboardActivity : DemoBaseActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!com.kidscloud.app.BuildConfig.DEMO_MODE) return
        if (!DemoV2Data.isDemoMode) {
            renderDemoOnlyEmpty("答题看板", "需要服务端答题统计接口", "答题数据看板")
            return
        }
        render()
    }

    private fun render() {
        val content = pageContent()
        content.addView(demoBanner("演示模式 · 答题记录为路由器本地判题的本地演示数据"))
        val summary = DemoV2Data.quizSummary()
        content.addView(V2.titleRow(this, "答题看板", "小明 · 本周 · 演示数据"))
        content.addView(statCards(summary))
        content.addView(trendCard())
        content.addView(categoryCard(summary))
        content.addView(recordsCard())
        showPage("答题看板", "正确率 / 平均分 / 记录", content)
    }

    private fun statCards(summary: DemoV2Data.QuizSummary): View {
        val card = V2.card(this)
        val row = V2.row(this)
        row.addView(tile("正确率", "${summary.accuracy}%", R.color.v2_brand))
        row.addView(tile("平均分", "${summary.avgScore}", R.color.v2_info))
        row.addView(tile("累计解锁", "${summary.unlockMinutes}m", R.color.v2_warning))
        card.addView(row)
        card.addView(
            V2.caption(
                this,
                "通关率 ${summary.passRate}% · 平均用时 ${summary.avgDurationSec}s · 口径：正确率按题计、平均分为百分制",
            ),
        )
        return card
    }

    private fun trendCard(): View {
        val card = V2.card(this)
        card.addView(V2.h2(this, "近 7 天趋势（正确率 / 平均分）"))
        val (accuracies, scores) = DemoV2Data.quizTrend()
        val chart = LineChartView(this).apply {
            series = listOf(
                LineChartView.Series(accuracies, R.color.v2_brand),
                LineChartView.Series(scores, R.color.v2_info, dashed = true),
            )
            xLabels = DemoV2Data.quizTrendLabels()
            yMax = 100f
            ySuffix = "%"
            ySteps = 4
        }
        card.addView(chart)
        val legend = V2.row(this)
        legend.addView(V2.text(this, "● 正确率", 12f, V2.color(this, R.color.v2_brand), bold = true))
        legend.addView(V2.space(this, 12f))
        legend.addView(V2.text(this, "┄ 平均分", 12f, V2.color(this, R.color.v2_info), bold = true))
        card.addView(legend)
        return card
    }

    private fun categoryCard(summary: DemoV2Data.QuizSummary): View {
        val card = V2.card(this)
        card.addView(V2.h2(this, "分知识点正确率"))
        summary.categories.forEach { category ->
            val row = V2.row(this)
            row.addView(V2.body(this, category.name), LinearLayout.LayoutParams(V2.dp(this, 76f), LinearLayout.LayoutParams.WRAP_CONTENT))
            val bar = ProgressView(this).apply {
                progress = category.percent / 100f
                barColorRes = when {
                    category.percent >= 90 -> R.color.v2_success
                    category.percent >= 80 -> R.color.v2_brand
                    else -> R.color.v2_warning
                }
            }
            row.addView(bar, LinearLayout.LayoutParams(0, V2.dp(this, 8f), 1f))
            row.addView(V2.text(this, "${category.percent}%", 13f, V2.color(this, R.color.v2_text_2), bold = true))
            row.setPadding(0, V2.dp(this, 8f), 0, V2.dp(this, 8f))
            card.addView(row)
        }
        card.addView(V2.caption(this, "分类来自题库 category/tags；题库缺分类时显示「未分类」。"))
        return card
    }

    private fun recordsCard(): View {
        val wrap = V2.column(this)
        wrap.addView(V2.sectionHeader(this, "最近答题记录"))
        val card = V2.card(this)
        DemoV2Data.quizSessions.forEach { session ->
            val row = V2.row(this)
            val col = V2.column(this)
            col.addView(
                V2.text(
                    this,
                    "${session.dateLabel} ${session.timeLabel} · ${session.total} 题 ${session.correct} 对",
                    14f,
                    V2.color(this, R.color.v2_text_1),
                    bold = true,
                ),
            )
            col.addView(
                V2.caption(
                    this,
                    "${session.score} 分 · ${session.durationSec}s · ${if (session.passed) "通关 +${session.unlockMinutes}m" else "未通关"}",
                ),
            )
            row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(
                V2.pill(
                    this,
                    if (session.passed) "通关" else "未通关",
                    if (session.passed) R.color.v2_success else R.color.v2_text_2,
                    if (session.passed) R.color.v2_success_soft else R.color.v2_bg,
                ),
            )
            row.addView(V2.text(this, "›", 20f, V2.color(this, R.color.v2_text_3)))
            row.setPadding(0, V2.dp(this, 10f), 0, V2.dp(this, 10f))
            row.isClickable = true
            row.setOnClickListener {
                startActivity(QuizRecordActivity.intent(this, session.id))
            }
            card.addView(row)
            card.addView(V2.divider(this))
        }
        card.addView(V2.caption(this, "记录仅含题目 id/对错/用时（不含孩子姓名与内容）；保留 90 天（演示）。"))
        wrap.addView(card)
        return wrap
    }

    private fun tile(label: String, value: String, colorRes: Int): View =
        V2.statTile(this, label, value, colorRes).also {
            it.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

    companion object {
        fun intent(context: Context): Intent = Intent(context, QuizDashboardActivity::class.java)
    }
}
