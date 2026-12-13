package com.kidscloud.app.v2.widgets

import android.content.Context
import android.graphics.Canvas
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.Path
import android.view.View
import androidx.core.content.ContextCompat
import com.kidscloud.app.R

/**
 * 自绘折线图（统计趋势 / 答题看板双线）：不引入 MPAndroidChart 等图表库。
 * 支持单线/双线（虚线）、横向网格、Y 轴刻度标签、X 轴标签、数据点。
 */
class LineChartView(context: Context) : View(context) {

    data class Series(
        val values: List<Float>,
        val colorRes: Int,
        val dashed: Boolean = false,
    )

    var series: List<Series> = emptyList()
        set(value) {
            field = value
            invalidate()
        }
    var xLabels: List<String> = emptyList()
        set(value) {
            field = value
            invalidate()
        }

    /** Y 轴最大值与刻度数；每个值映射到 0..yMax。 */
    var yMax: Float = 100f
    var ySteps: Int = 4
    var ySuffix: String = "%"
        set(value) {
            field = value
            invalidate()
        }

    private val axisPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = color(R.color.v2_border)
        strokeWidth = dp(0.8f).coerceAtLeast(1f)
    }
    private val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = color(R.color.v2_text_3)
        textSize = sp(10f)
        textAlign = Paint.Align.RIGHT
    }
    private val xLabelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = color(R.color.v2_text_3)
        textSize = sp(10f)
        textAlign = Paint.Align.CENTER
    }
    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = dp(2.4f)
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
    }

    init {
        setPadding(0, 0, 0, 0)
        contentDescription = "趋势图"
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        setMeasuredDimension(width, dp(170f).toInt())
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val data = series.filter { it.values.isNotEmpty() }
        if (data.isEmpty()) return

        val left = dp(34f)
        val right = width.toFloat() - dp(8f)
        val top = dp(10f)
        val bottom = height.toFloat() - dp(22f)
        val chartWidth = (right - left).coerceAtLeast(1f)
        val chartHeight = (bottom - top).coerceAtLeast(1f)
        val maxValue = yMax.coerceAtLeast(1f)

        // 横向网格 + Y 轴标签
        val steps = ySteps.coerceAtLeast(2)
        for (step in 0..steps) {
            val ratio = step / steps.toFloat()
            val y = bottom - chartHeight * ratio
            canvas.drawLine(left, y, right, y, axisPaint)
            val value = maxValue * ratio
            val label = if (maxValue >= 60f) {
                "${value.toInt()}$ySuffix"
            } else {
                "${value.toInt()}$ySuffix"
            }
            canvas.drawText(label, left - dp(6f), y + dp(3.5f), labelPaint)
        }

        data.forEach { line ->
            linePaint.color = color(line.colorRes)
            linePaint.pathEffect = if (line.dashed) DashPathEffect(floatArrayOf(dp(5f), dp(4f)), 0f) else null
            val path = Path()
            line.values.forEachIndexed { index, value ->
                val x = if (line.values.size == 1) {
                    left + chartWidth / 2f
                } else {
                    left + chartWidth * index / (line.values.size - 1).toFloat()
                }
                val ratio = (value / maxValue).coerceIn(0f, 1f)
                val y = bottom - chartHeight * ratio
                if (index == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
            canvas.drawPath(path, linePaint)

            linePaint.pathEffect = null
            dotPaint.color = color(line.colorRes)
            line.values.forEachIndexed { index, value ->
                val x = if (line.values.size == 1) {
                    left + chartWidth / 2f
                } else {
                    left + chartWidth * index / (line.values.size - 1).toFloat()
                }
                val ratio = (value / maxValue).coerceIn(0f, 1f)
                val y = bottom - chartHeight * ratio
                canvas.drawCircle(x, y, dp(3.2f), dotPaint)
            }
        }

        // X 轴标签
        val labelsToDraw = xLabels
        if (labelsToDraw.isNotEmpty()) {
            labelsToDraw.forEachIndexed { index, label ->
                val x = if (labelsToDraw.size == 1) {
                    left + chartWidth / 2f
                } else {
                    left + chartWidth * index / (labelsToDraw.size - 1).toFloat()
                }
                canvas.drawText(label, x, height.toFloat() - dp(6f), xLabelPaint)
            }
        }
    }

    private fun dp(value: Float): Float = value * resources.displayMetrics.density

    private fun sp(value: Float): Float = value * resources.displayMetrics.scaledDensity

    private fun color(resId: Int): Int = ContextCompat.getColor(context, resId)
}
