package com.kidscloud.app.v2.widgets

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.view.View
import androidx.core.content.ContextCompat
import com.kidscloud.app.R

/**
 * 自绘周计划时间轴（docs/12 P5）：7 行（周一~周日）× 00:00–24:00，
 * 每行若干彩色时段块；下方 0/6/12/18/24 时间刻度。
 */
class PlanTimelineView(context: Context) : View(context) {

    data class Segment(val startMinute: Int, val endMinute: Int, val colorRes: Int)

    data class DayPlan(val label: String, val segments: List<Segment>)

    var days: List<DayPlan> = emptyList()
        set(value) {
            field = value
            invalidate()
        }

    private val rowLabelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = color(R.color.v2_text_2)
        textSize = sp(11f)
        textAlign = Paint.Align.LEFT
    }
    private val axisPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = color(R.color.v2_text_3)
        strokeWidth = dp(0.8f).coerceAtLeast(1f)
        style = Paint.Style.STROKE
    }
    private val axisTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = color(R.color.v2_text_3)
        textSize = sp(9f)
        textAlign = Paint.Align.CENTER
    }
    private val segmentPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        val rowHeight = dp(24f)
        setMeasuredDimension(width, (dp(14f) + rowHeight * 7 + dp(18f)).toInt())
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (days.isEmpty()) return

        val leftLabelWidth = dp(22f)
        val chartLeft = leftLabelWidth + dp(6f)
        val chartRight = width.toFloat() - dp(4f)
        val chartWidth = (chartRight - chartLeft).coerceAtLeast(1f)
        val rowHeight = dp(24f)
        val top = dp(10f)
        val axisY = top + rowHeight * days.size + dp(4f)

        for (index in 0..4) {
            val minute = index * 6 * 60
            val x = chartLeft + chartWidth * minute / (24f * 60f)
            canvas.drawLine(x, top, x, axisY, axisPaint)
            val label = if (minute == 0) "0" else "${minute / 60}"
            canvas.drawText(label, x, axisY + dp(12f), axisTextPaint)
        }

        days.forEachIndexed { dayIndex, day ->
            val rowTop = top + rowHeight * dayIndex + dp(2f)
            val rowBottom = rowTop + rowHeight - dp(4f)
            canvas.drawText(day.label, 0f, rowBottom - dp(4f), rowLabelPaint)
            day.segments.forEach { segment ->
                val startRatio = segment.startMinute / (24f * 60f)
                val endRatio = segment.endMinute / (24f * 60f)
                val startX = chartLeft + chartWidth * startRatio
                val endX = chartLeft + chartWidth * endRatio
                segmentPaint.color = color(segment.colorRes)
                canvas.drawRoundRect(
                    startX, rowTop, endX.coerceAtLeast(startX + dp(2f)), rowBottom,
                    dp(3f), dp(3f), segmentPaint,
                )
            }
        }
    }

    private fun dp(value: Float): Float = value * resources.displayMetrics.density

    private fun sp(value: Float): Float = value * resources.displayMetrics.scaledDensity

    private fun color(resId: Int): Int = ContextCompat.getColor(context, resId)
}
