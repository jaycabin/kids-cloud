package com.kidscloud.app.v2.widgets

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.view.View
import androidx.core.content.ContextCompat
import com.kidscloud.app.R

/** 自绘横向进度条（设备今日额度/答题进度）：圆角轨道 + 品牌色进度。 */
class ProgressView(context: Context) : View(context) {

    var progress: Float = 0f
        set(value) {
            field = value.coerceIn(0f, 1f)
            invalidate()
        }

    var barColorRes: Int = R.color.v2_brand
        set(value) {
            field = value
            invalidate()
        }

    var trackColorRes: Int = R.color.v2_border
        set(value) {
            field = value
            invalidate()
        }

    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        setMeasuredDimension(width, dp(8f).toInt())
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val radius = height / 2f
        val rect = RectF(0f, 0f, width.toFloat(), height.toFloat())
        trackPaint.color = color(trackColorRes)
        canvas.drawRoundRect(rect, radius, radius, trackPaint)
        if (progress > 0f) {
            val progressWidth = width * progress
            paint.color = color(barColorRes)
            canvas.drawRoundRect(
                RectF(0f, 0f, progressWidth.coerceAtLeast(height.toFloat()), height.toFloat()),
                radius,
                radius,
                paint,
            )
        }
    }

    private fun dp(value: Float): Float = value * resources.displayMetrics.density

    private fun color(resId: Int): Int = ContextCompat.getColor(context, resId)
}
