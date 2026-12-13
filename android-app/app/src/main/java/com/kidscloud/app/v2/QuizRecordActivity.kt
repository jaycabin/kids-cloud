package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import com.kidscloud.app.R

/**
 * 答题记录详情（docs/12 P7b）：本轮得分/正确率/用时/通关/解锁 + 逐题对错。
 * 演示数据包含正确选项（家长端可见）；正式数据链路不在端侧判题。
 */
class QuizRecordActivity : DemoBaseActivity() {

    private var sessionId: Int = -1

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!com.kidscloud.app.BuildConfig.DEMO_MODE) return
        if (!DemoV2Data.isDemoMode) {
            renderDemoOnlyEmpty("答题记录", "需要服务端答题记录接口", "答题记录")
            return
        }
        sessionId = intent.getIntExtra(EXTRA_SESSION_ID, -1)
        if (DemoV2Data.quizSessions.none { it.id == sessionId }) {
            finish()
            return
        }
        render()
    }

    private fun render() {
        val session = DemoV2Data.quizSessions.first { it.id == sessionId }
        val content = pageContent()
        content.addView(demoBanner("演示模式 · 逐题记录为本地演示数据"))
        content.addView(summaryCard(session))
        session.questions.forEachIndexed { index, question ->
            content.addView(questionCard(index + 1, question))
        }
        content.addView(
            V2.softCard(this, R.color.v2_info_soft).apply {
                addView(V2.caption(this@QuizRecordActivity, "题目 id / 对错 / 用时来自路由器本地判题记录；演示版不上传真实数据。"))
            },
        )
        showPage("答题记录", "${session.dateLabel} ${session.timeLabel} · ${session.total} 题", content)
    }

    private fun summaryCard(session: DemoV2Data.QuizSession): View {
        val card = V2.card(this)
        val row = V2.row(this)
        row.addView(tile("得分", "${session.score}", R.color.v2_brand))
        row.addView(tile("正确率", "${session.correct * 100 / session.total}%", R.color.v2_info))
        row.addView(tile("用时", "${session.durationSec}s", R.color.v2_text_1))
        card.addView(row)
        card.addView(
            V2.body(
                this,
                if (session.passed) "通关成功 · 解锁 ${session.unlockMinutes} 分钟上网时长"
                else "未通关 · 本轮未获得解锁时长",
            ),
        )
        return card
    }

    private fun questionCard(number: Int, question: DemoV2Data.QuizQuestion): View {
        val card = V2.card(this)
        val row = V2.row(this)
        row.addView(
            V2.text(this, "$number. ${question.stem}", 15f, V2.color(this, R.color.v2_text_1), bold = true),
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
        )
        row.addView(
            V2.pill(
                this,
                if (question.correct) "正确 ✓" else "错误 ✗",
                if (question.correct) R.color.v2_success else R.color.v2_danger,
                if (question.correct) R.color.v2_success_soft else R.color.v2_danger_soft,
            ),
        )
        card.addView(row)
        val chosen = V2.text(
            this,
            "孩子选：${answerText(question.chosenIndex, question.options)}",
            14f,
            if (question.correct) V2.color(this, R.color.v2_success) else V2.color(this, R.color.v2_danger),
        )
        chosen.setPadding(0, V2.dp(this, 8f), 0, 0)
        card.addView(chosen)
        card.addView(
            V2.caption(
                this,
                "正确答案：${answerText(question.correctIndex, question.options)} · 用时 ${question.elapsedSec}s · ${question.category}",
            ),
        )
        return card
    }

    private fun answerText(index: Int, options: List<String>): String {
        val label = ('A' + index).toString()
        return "$label) ${options.getOrElse(index) { "—" }}"
    }

    private fun tile(label: String, value: String, colorRes: Int): View =
        V2.statTile(this, label, value, colorRes).also {
            it.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

    companion object {
        private const val EXTRA_SESSION_ID = "extra_session_id"

        fun intent(context: Context, sessionId: Int): Intent =
            Intent(context, QuizRecordActivity::class.java).putExtra(EXTRA_SESSION_ID, sessionId)
    }
}
