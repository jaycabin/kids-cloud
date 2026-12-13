package com.kidscloud.app.v2

import android.app.Activity
import android.view.View
import android.widget.LinearLayout
import com.kidscloud.app.R
import com.kidscloud.app.v2.widgets.PlanTimelineView

/**
 * 计划页（docs/12 P5）：模板卡 + 本周时间轴（Canvas 自绘彩色时段）+ 规则列表 + 模板切换。
 * 演示数据静态；操作仅本地提示。
 */
object PlanPage {

    fun build(host: MainActivity): View {
        val ctx = host
        if (!DemoV2Data.isDemoMode) {
            return V2.realEmptyPage(
                host, "计划", "周时段计划 / 自动锁定规则", "时段计划",
            ) { host.enterDemoFromReal() }
        }
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(
            V2.banner(
                ctx,
                "演示模式 · 周计划为演示模板，不会下发到路由器",
                R.color.v2_brand_soft,
                R.color.v2_brand_dark,
            ),
        )
        root.addView(V2.titleRow(ctx, "计划", "规则自动执行 · 演示模板"))
        root.addView(templateChips(ctx, host))
        root.addView(currentTemplateCard(ctx))
        root.addView(weekTimelineCard(ctx))
        root.addView(rulesCard(ctx))
        root.addView(temporaryAdjustCard(ctx))
        return page
    }

    private fun templateChips(ctx: Activity, host: MainActivity): View {
        val scroller = V2.horizontalScroll(ctx)
        val row = V2.row(ctx)
        row.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 8f))
        DemoV2Data.planTemplates.forEach { template ->
            row.addView(V2.chip(ctx, template, DemoV2Data.currentTemplate == template) {
                DemoV2Data.currentTemplate = template
                host.refreshCurrentTab()
                V2.toast(ctx, "已切换演示模板：$template")
            })
            row.addView(V2.space(ctx, 8f))
        }
        scroller.addView(row)
        return scroller
    }

    private fun currentTemplateCard(ctx: Activity): View {
        val card = V2.card(ctx)
        val row = V2.row(ctx)
        row.addView(
            V2.column(ctx).apply {
                addView(V2.h2(ctx, "当前模板：${DemoV2Data.currentTemplate}"))
                addView(V2.caption(ctx, if (DemoV2Data.currentTemplate == "上学日") "工作日 15:30–18:00 作业时段 · 21:00 夜间锁定" else "按模板自动执行 · 节假日可临时调整"))
            },
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
        )
        row.addView(V2.pill(ctx, "已生效", R.color.v2_success, R.color.v2_success_soft))
        card.addView(row)
        return card
    }

    private fun weekTimelineCard(ctx: Activity): View {
        val card = V2.card(ctx)
        card.addView(V2.h2(ctx, "本周时间轴"))
        card.addView(V2.caption(ctx, "00:00 – 24:00 · 15 分钟粒度（演示）"))
        val timeline = PlanTimelineView(ctx).apply {
            days = DemoV2Data.weekDayLabels.map { day ->
                PlanTimelineView.DayPlan(day, DemoV2Data.planFor(day).map {
                    PlanTimelineView.Segment(it.startMinute, it.endMinute, it.colorRes)
                })
            }
        }
        card.addView(timeline)
        val legend = V2.row(ctx)
        legend.setPadding(0, V2.dp(ctx, 8f), 0, 0)
        listOf(
            "学习" to R.color.v2_info,
            "自由" to R.color.v2_brand,
            "锁定" to R.color.v2_danger,
        ).forEach { (label, colorRes) ->
            val dot = V2.text(ctx, "●", 10f, V2.color(ctx, colorRes))
            legend.addView(dot)
            val text = V2.caption(ctx, label)
            text.setPadding(0, 0, V2.dp(ctx, 14f), 0)
            legend.addView(text)
        }
        card.addView(legend)
        return card
    }

    private fun rulesCard(ctx: Activity): View {
        val wrap = V2.column(ctx)
        wrap.addView(V2.sectionHeader(ctx, "规则列表"))
        val card = V2.card(ctx)
        DemoV2Data.planRules.forEachIndexed { index, rule ->
            val row = V2.row(ctx)
            val dot = View(ctx).apply {
                setBackgroundColor(V2.color(ctx, rule.colorRes))
                layoutParams = LinearLayout.LayoutParams(V2.dp(ctx, 8f), V2.dp(ctx, 8f))
            }
            row.addView(dot)
            val col = V2.column(ctx)
            col.setPadding(V2.dp(ctx, 10f), 0, 0, 0)
            col.addView(V2.text(ctx, rule.title, 15f, V2.color(ctx, R.color.v2_text_1), bold = true))
            col.addView(V2.caption(ctx, rule.detail))
            row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(V2.pill(ctx, "生效中", R.color.v2_success, R.color.v2_success_soft))
            row.setPadding(0, V2.dp(ctx, 8f), 0, V2.dp(ctx, 8f))
            card.addView(row)
            if (index < DemoV2Data.planRules.lastIndex) card.addView(V2.divider(ctx))
        }
        wrap.addView(card)
        return wrap
    }

    private fun temporaryAdjustCard(ctx: Activity): View {
        val card = V2.softCard(ctx, R.color.v2_info_soft)
        card.addView(V2.text(ctx, "今天临时调整（仅生效一次，次日恢复计划）", 14f, V2.color(ctx, R.color.v2_info), bold = true))
        card.addView(V2.caption(ctx, "演示版仅提示；正式版将弹出时长/原因选择并写审计。"))
        val button = V2.btn(ctx, "临时放宽 60 分钟", V2.BtnStyle.OUTLINE)
        button.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            V2.dp(ctx, 44f),
        )
        button.setOnClickListener { V2.toast(ctx, "已模拟临时放宽 60 分钟（演示，仅本次）") }
        card.addView(button)
        return card
    }
}
