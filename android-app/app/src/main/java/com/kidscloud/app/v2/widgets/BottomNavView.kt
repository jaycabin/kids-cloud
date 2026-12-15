package com.kidscloud.app.v2.widgets

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.view.MotionEvent
import android.view.View
import com.kidscloud.app.R
import androidx.core.content.ContextCompat

/**
 * 自绘底部导航（批次11：5 Tab 首页/设备/管控/动态/我的，高 58dp）。
 * 不依赖 Material BottomNavigationView，避免额外样式依赖。
 */
class BottomNavView(context: Context) : View(context) {

    private val labels = listOf("首页", "设备", "管控", "动态", "我的")
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val iconPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        strokeWidth = dp(2f)
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
    }
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        textSize = sp(11f)
        textAlign = Paint.Align.CENTER
        typeface = Typeface.DEFAULT
    }
    private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = color(R.color.v2_border)
        strokeWidth = dp(0.6f).coerceAtLeast(1f)
        style = Paint.Style.STROKE
    }

    var selectedIndex: Int = 0
        set(value) {
            field = value.coerceIn(0, labels.size - 1)
            invalidate()
        }

    var onSelect: ((Int) -> Unit)? = null

    init {
        isClickable = true
        isFocusable = true
        contentDescription = "底部导航"
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        setMeasuredDimension(width, dp(58f).toInt())
    }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        canvas.drawLine(0f, 0.5f, w, 0.5f, borderPaint)
        val itemWidth = w / labels.size
        val iconCenterY = dp(20f)
        val labelBaseline = h - dp(10f)
        for (index in labels.indices) {
            val cx = itemWidth * index + itemWidth / 2f
            val selected = index == selectedIndex
            val mainColor = color(if (selected) R.color.v2_brand else R.color.v2_text_3)
            iconPaint.color = mainColor
            fillPaint.color = mainColor
            textPaint.color = mainColor
            drawIcon(canvas, index, cx, iconCenterY, selected)
            canvas.drawText(labels[index], cx, labelBaseline, textPaint)
        }
    }

    private fun drawIcon(canvas: Canvas, index: Int, cx: Float, cy: Float, selected: Boolean) {
        // 批次11：5 Tab（首页/设备/管控/动态/我的）
        when (index) {
            0 -> drawHome(canvas, cx, cy, selected)
            1 -> drawDevice(canvas, cx, cy, selected)
            2 -> drawControl(canvas, cx, cy, selected)
            3 -> drawActivity(canvas, cx, cy, selected)
            else -> drawProfile(canvas, cx, cy, selected)
        }
    }

    /** 设备图标：圆角机身 + 底部圆点。 */
    private fun drawDevice(canvas: Canvas, cx: Float, cy: Float, selected: Boolean) {
        val paintObj = if (selected) fillPaint else iconPaint
        val left = cx - dp(6f)
        val right = cx + dp(6f)
        val top = cy - dp(9f)
        val bottom = cy + dp(9f)
        if (selected) {
            canvas.drawRoundRect(left, top, right, bottom, dp(3f), dp(3f), fillPaint)
            fillPaint.color = Color.WHITE
            canvas.drawCircle(cx, cy + dp(5.5f), dp(1.2f), fillPaint)
        } else {
            canvas.drawRoundRect(left, top, right, bottom, dp(3f), dp(3f), iconPaint)
            canvas.drawLine(cx - dp(3f), cy - dp(5f), cx + dp(3f), cy - dp(5f), iconPaint)
            canvas.drawCircle(cx, cy + dp(5.5f), dp(1.2f), iconPaint)
        }
    }

    /** 动态图标：三条事件流（圆点 + 横线）。 */
    private fun drawActivity(canvas: Canvas, cx: Float, cy: Float, selected: Boolean) {
        val paintObj = if (selected) fillPaint else iconPaint
        val ys = floatArrayOf(cy - dp(5f), cy, cy + dp(5f))
        ys.forEach { y ->
            canvas.drawCircle(cx - dp(7f), y, dp(1.4f), paintObj)
            canvas.drawRoundRect(cx - dp(3.5f), y - dp(0.8f), cx + dp(8f), y + dp(0.8f), dp(0.8f), dp(0.8f), paintObj)
        }
    }

    /** 管控中心图标：盾牌 + 勾（表示家长管控）。 */
    private fun drawControl(canvas: Canvas, cx: Float, cy: Float, selected: Boolean) {
        val paintObj = if (selected) fillPaint else iconPaint
        val path = Path()
        path.moveTo(cx, cy - dp(9f))
        path.lineTo(cx + dp(8f), cy - dp(5.5f))
        path.lineTo(cx + dp(8f), cy + dp(2f))
        path.quadTo(cx + dp(8f), cy + dp(7f), cx, cy + dp(9f))
        path.quadTo(cx - dp(8f), cy + dp(7f), cx - dp(8f), cy + dp(2f))
        path.lineTo(cx - dp(8f), cy - dp(5.5f))
        path.close()
        if (selected) {
            canvas.drawPath(path, fillPaint)
            val checkPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                strokeWidth = dp(1.8f)
                style = Paint.Style.STROKE
                strokeCap = Paint.Cap.ROUND
                strokeJoin = Paint.Join.ROUND
            }
            val check = Path()
            check.moveTo(cx - dp(3.5f), cy)
            check.lineTo(cx - dp(1f), cy + dp(2.5f))
            check.lineTo(cx + dp(4f), cy - dp(2.5f))
            canvas.drawPath(check, checkPaint)
        } else {
            canvas.drawPath(path, paintObj)
            val check = Path()
            check.moveTo(cx - dp(3.5f), cy)
            check.lineTo(cx - dp(1f), cy + dp(2.5f))
            check.lineTo(cx + dp(4f), cy - dp(2.5f))
            canvas.drawPath(check, iconPaint)
        }
    }

    private fun drawHome(canvas: Canvas, cx: Float, cy: Float, selected: Boolean) {
        val path = Path()
        path.moveTo(cx - dp(9f), cy + dp(1f))
        path.lineTo(cx, cy - dp(8f))
        path.lineTo(cx + dp(9f), cy + dp(1f))
        canvas.drawPath(path, iconPaint)
        if (selected) {
            val body = Path()
            body.moveTo(cx - dp(6f), cy + dp(2f))
            body.lineTo(cx + dp(6f), cy + dp(2f))
            body.lineTo(cx + dp(6f), cy + dp(9f))
            body.lineTo(cx + dp(2f), cy + dp(9f))
            body.lineTo(cx + dp(2f), cy + dp(5f))
            body.lineTo(cx - dp(2f), cy + dp(5f))
            body.lineTo(cx - dp(2f), cy + dp(9f))
            body.lineTo(cx - dp(6f), cy + dp(9f))
            body.close()
            canvas.drawPath(body, fillPaint)
        } else {
            val body = Path()
            body.moveTo(cx - dp(6f), cy + dp(2f))
            body.lineTo(cx - dp(6f), cy + dp(9f))
            body.lineTo(cx - dp(2f), cy + dp(9f))
            body.lineTo(cx - dp(2f), cy + dp(5f))
            body.lineTo(cx + dp(2f), cy + dp(5f))
            body.lineTo(cx + dp(2f), cy + dp(9f))
            body.lineTo(cx + dp(6f), cy + dp(9f))
            body.lineTo(cx + dp(6f), cy + dp(2f))
            canvas.drawPath(body, iconPaint)
        }
    }

    private fun drawStats(canvas: Canvas, cx: Float, cy: Float, selected: Boolean) {
        val barWidth = dp(4.5f)
        val heights = listOf(6f, 12f, 9f)
        val gap = dp(4f)
        val startX = cx - (barWidth * 3 + gap * 2) / 2f
        heights.forEachIndexed { index, heightDp ->
            val left = startX + index * (barWidth + gap)
            val bottom = cy + dp(9f)
            val top = bottom - dp(heightDp)
            val paintObj = if (selected) fillPaint else iconPaint
            if (selected) {
                canvas.drawRoundRect(left, top, left + barWidth, bottom, dp(2f), dp(2f), paintObj)
            } else {
                canvas.drawRect(left, top, left + barWidth, bottom, paintObj)
            }
        }
    }

    private fun drawPlan(canvas: Canvas, cx: Float, cy: Float, selected: Boolean) {
        val left = cx - dp(9f)
        val right = cx + dp(9f)
        val top = cy - dp(7f)
        val bottom = cy + dp(9f)
        val paintObj = if (selected) fillPaint else iconPaint
        if (selected) {
            canvas.drawRoundRect(left, top, right, bottom, dp(3f), dp(3f), paintObj)
            fillPaint.color = Color.WHITE
            val dayPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                strokeWidth = dp(1.4f)
                style = Paint.Style.STROKE
            }
            canvas.drawLine(left + dp(2f), top + dp(5f), right - dp(2f), top + dp(5f), dayPaint)
            canvas.drawLine(left + dp(5f), top + dp(2f), left + dp(5f), top + dp(4f), dayPaint)
            canvas.drawLine(right - dp(5f), top + dp(2f), right - dp(5f), top + dp(4f), dayPaint)
        } else {
            canvas.drawRoundRect(left, top, right, bottom, dp(3f), dp(3f), paintObj)
            canvas.drawLine(left + dp(2f), top + dp(5f), right - dp(2f), top + dp(5f), iconPaint)
            canvas.drawLine(left + dp(5f), top + dp(2f), left + dp(5f), top + dp(4f), iconPaint)
            canvas.drawLine(right - dp(5f), top + dp(2f), right - dp(5f), top + dp(4f), iconPaint)
        }
    }

    private fun drawProfile(canvas: Canvas, cx: Float, cy: Float, selected: Boolean) {
        val paintObj = if (selected) fillPaint else iconPaint
        canvas.drawCircle(cx, cy - dp(4f), dp(4f), paintObj)
        if (selected) {
            val body = Path()
            body.moveTo(cx - dp(8f), cy + dp(9f))
            body.quadTo(cx, cy - dp(1f), cx + dp(8f), cy + dp(9f))
            body.close()
            canvas.drawPath(body, fillPaint)
        } else {
            canvas.drawArc(
                cx - dp(8f), cy - dp(1f), cx + dp(8f), cy + dp(14f),
                180f, 180f, false, iconPaint,
            )
        }
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> return true
            MotionEvent.ACTION_UP -> {
                val index = (event.x / (width / labels.size.toFloat())).toInt()
                    .coerceIn(0, labels.size - 1)
                if (index != selectedIndex) {
                    selectedIndex = index
                    onSelect?.invoke(index)
                }
                performClick()
                return true
            }
        }
        return super.onTouchEvent(event)
    }

    override fun performClick(): Boolean {
        super.performClick()
        return true
    }

    private fun dp(value: Float): Float = value * resources.displayMetrics.density

    private fun sp(value: Float): Float = value * resources.displayMetrics.scaledDensity

    private fun color(resId: Int): Int = ContextCompat.getColor(context, resId)
}
