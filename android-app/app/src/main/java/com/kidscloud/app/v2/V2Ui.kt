package com.kidscloud.app.v2

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.core.content.ContextCompat
import com.kidscloud.app.R

/**
 * 新 UI（docs/12 v1.3）设计系统与通用组件：
 * - 颜色/字号/间距来自 `src/demo/res/values`（青绿 #1FA971、浅灰底 #F6F7F9、白卡 16dp 圆角）；
 * - 系统字体（sans），标题 22sp/600、正文 15sp、数字大卡 30sp；
 * - 全部使用原生 View 组合，不引入图表库/图片库；图表用 Canvas 自绘（见 widgets/）。
 *
 * 仅位于 `src/demo` 源集：非 demo 变体不编译本文件、不打包这些资源。
 */
object V2 {

    enum class BtnStyle { BRAND, DANGER, OUTLINE, SOFT }

    fun dp(ctx: Context, value: Float): Int =
        (value * ctx.resources.displayMetrics.density + 0.5f).toInt()

    fun color(ctx: Context, colorRes: Int): Int = ContextCompat.getColor(ctx, colorRes)

    // ------------------------------------------------------------------
    // 页面骨架
    // ------------------------------------------------------------------
    fun scrollPage(ctx: Context): ScrollView = ScrollView(ctx).apply {
        isFillViewport = true
        setBackgroundColor(color(ctx, R.color.v2_bg))
    }

    fun pageContent(ctx: Context): LinearLayout = column(ctx).apply {
        setPadding(dp(ctx, 16f), dp(ctx, 16f), dp(ctx, 16f), dp(ctx, 32f))
    }

    fun column(ctx: Context): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
    }

    fun row(ctx: Context): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
    }

    fun horizontalScroll(ctx: Context): HorizontalScrollView = HorizontalScrollView(ctx).apply {
        isHorizontalScrollBarEnabled = false
        clipToPadding = false
    }

    // ------------------------------------------------------------------
    // 文本
    // ------------------------------------------------------------------
    fun text(ctx: Context, value: String, sizeSp: Float, color: Int, bold: Boolean = false): TextView =
        TextView(ctx).apply {
            text = value
            textSize = sizeSp
            setTextColor(color)
            includeFontPadding = false
            if (bold) setTypeface(Typeface.DEFAULT_BOLD)
        }

    fun h1(ctx: Context, value: String): TextView =
        text(ctx, value, 22f, color(ctx, R.color.v2_text_1), bold = true)

    fun h2(ctx: Context, value: String): TextView =
        text(ctx, value, 18f, color(ctx, R.color.v2_text_1), bold = true)

    fun body(ctx: Context, value: String): TextView =
        text(ctx, value, 15f, color(ctx, R.color.v2_text_2))

    fun caption(ctx: Context, value: String): TextView =
        text(ctx, value, 13f, color(ctx, R.color.v2_text_3))

    fun number(ctx: Context, value: String, colorRes: Int = R.color.v2_text_1): TextView =
        text(ctx, value, 30f, color(ctx, colorRes), bold = true)

    fun titleRow(ctx: Context, title: String, subtitle: String? = null): LinearLayout {
        val wrap = column(ctx)
        wrap.addView(h1(ctx, title))
        if (subtitle != null) {
            val sub = caption(ctx, subtitle)
            sub.setPadding(0, dp(ctx, 4f), 0, 0)
            wrap.addView(sub)
        }
        return wrap
    }

    // ------------------------------------------------------------------
    // 卡片 / 分割线 / 间距
    // ------------------------------------------------------------------
    fun card(ctx: Context, vararg children: View): LinearLayout {
        val card = column(ctx)
        card.setPadding(dp(ctx, 16f), dp(ctx, 16f), dp(ctx, 16f), dp(ctx, 16f))
        card.background = rounded(ctx, R.color.v2_surface, 16f, strokeColorRes = R.color.v2_border)
        card.elevation = dp(ctx, 1f).toFloat()
        val lp = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        )
        lp.bottomMargin = dp(ctx, 12f)
        card.layoutParams = lp
        children.forEach { card.addView(it) }
        return card
    }

    fun softCard(ctx: Context, bgColorRes: Int, vararg children: View): LinearLayout {
        val card = column(ctx)
        card.setPadding(dp(ctx, 16f), dp(ctx, 12f), dp(ctx, 16f), dp(ctx, 12f))
        card.background = rounded(ctx, bgColorRes, 12f)
        val lp = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        )
        lp.bottomMargin = dp(ctx, 12f)
        card.layoutParams = lp
        children.forEach { card.addView(it) }
        return card
    }

    fun rounded(ctx: Context, colorRes: Int, radiusDp: Float, strokeColorRes: Int? = null): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(ctx, radiusDp).toFloat()
            setColor(color(ctx, colorRes))
            if (strokeColorRes != null) {
                setStroke(dp(ctx, 0.5f).coerceAtLeast(1), color(ctx, strokeColorRes))
            }
        }

    fun pillDrawable(ctx: Context, colorRes: Int): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(ctx, 999f).toFloat()
            setColor(color(ctx, colorRes))
        }

    fun divider(ctx: Context): View = View(ctx).apply {
        setBackgroundColor(color(ctx, R.color.v2_border))
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            dp(ctx, 1f).coerceAtLeast(1),
        )
    }

    fun spacer(ctx: Context, heightDp: Float): View = View(ctx).apply {
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            dp(ctx, heightDp),
        )
    }

    fun space(ctx: Context, widthDp: Float): View = View(ctx).apply {
        layoutParams = LinearLayout.LayoutParams(dp(ctx, widthDp), 1)
    }

    // ------------------------------------------------------------------
    // 按钮 / 标签 / Logo
    // ------------------------------------------------------------------
    fun btn(ctx: Context, label: String, style: BtnStyle = BtnStyle.BRAND): TextView {
        val (bg, fg) = when (style) {
            BtnStyle.BRAND -> R.color.v2_brand to R.color.v2_surface
            BtnStyle.DANGER -> R.color.v2_danger to R.color.v2_surface
            BtnStyle.OUTLINE -> R.color.v2_surface to R.color.v2_brand
            BtnStyle.SOFT -> R.color.v2_brand_soft to R.color.v2_brand_dark
        }
        return text(ctx, label, 15f, color(ctx, fg), bold = true).apply {
            gravity = Gravity.CENTER
            setPadding(dp(ctx, 14f), 0, dp(ctx, 14f), 0)
            background = rounded(
                ctx,
                bg,
                12f,
                strokeColorRes = if (style == BtnStyle.OUTLINE) R.color.v2_brand else null,
            )
            minHeight = dp(ctx, 44f)
            isClickable = true
            isFocusable = true
        }
    }

    fun chip(ctx: Context, label: String, selected: Boolean, onClick: () -> Unit): TextView =
        text(
            ctx,
            label,
            14f,
            color(ctx, if (selected) R.color.v2_surface else R.color.v2_text_2),
            bold = selected,
        ).apply {
            gravity = Gravity.CENTER
            setPadding(dp(ctx, 16f), dp(ctx, 8f), dp(ctx, 16f), dp(ctx, 8f))
            background = pillDrawable(ctx, if (selected) R.color.v2_brand else R.color.v2_surface)
            if (!selected) {
                background = rounded(ctx, R.color.v2_surface, 999f, strokeColorRes = R.color.v2_border)
            }
            isClickable = true
            isFocusable = true
            setOnClickListener { onClick() }
        }

    fun pill(ctx: Context, label: String, fgColorRes: Int, bgColorRes: Int): TextView =
        text(ctx, label, 12f, color(ctx, fgColorRes), bold = true).apply {
            setPadding(dp(ctx, 8f), dp(ctx, 3f), dp(ctx, 8f), dp(ctx, 3f))
            background = pillDrawable(ctx, bgColorRes)
            includeFontPadding = false
        }

    /** 内置应用 Logo 占位：分类色圆角方块 + 应用首字（不引入第三方商标资产）。 */
    fun logo(ctx: Context, letter: String, colorRes: Int, sizeDp: Float = 40f): TextView =
        text(ctx, letter, sizeDp * 0.42f, color(ctx, R.color.v2_surface), bold = true).apply {
            gravity = Gravity.CENTER
            background = rounded(ctx, colorRes, 11f)
            val size = dp(ctx, sizeDp)
            layoutParams = LinearLayout.LayoutParams(size, size)
        }

    fun avatar(ctx: Context, letter: String, colorRes: Int, sizeDp: Float = 36f): TextView =
        text(ctx, letter, sizeDp * 0.4f, color(ctx, R.color.v2_surface), bold = true).apply {
            gravity = Gravity.CENTER
            background = pillDrawable(ctx, colorRes)
            val size = dp(ctx, sizeDp)
            layoutParams = LinearLayout.LayoutParams(size, size)
        }

    // ------------------------------------------------------------------
    // 组合组件
    // ------------------------------------------------------------------
    fun labelledRow(ctx: Context, label: String, value: String): LinearLayout = row(ctx).apply {
        addView(body(ctx, label), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        addView(text(ctx, value, 15f, color(ctx, R.color.v2_text_1), bold = true))
        setPadding(0, dp(ctx, 10f), 0, dp(ctx, 10f))
    }

    fun statTile(
        ctx: Context,
        label: String,
        value: String,
        valueColorRes: Int = R.color.v2_text_1,
        sub: String? = null,
    ): LinearLayout = column(ctx).apply {
        gravity = Gravity.CENTER
        addView(text(ctx, value, 26f, color(ctx, valueColorRes), bold = true))
        addView(caption(ctx, label))
        if (sub != null) addView(caption(ctx, sub))
        setPadding(dp(ctx, 8f), dp(ctx, 8f), dp(ctx, 8f), dp(ctx, 8f))
    }

    fun sectionHeader(ctx: Context, title: String, action: String? = null, onAction: (() -> Unit)? = null): LinearLayout =
        row(ctx).apply {
            addView(h2(ctx, title), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            if (action != null) {
                val more = text(ctx, "$action ›", 13f, color(ctx, R.color.v2_brand), bold = true)
                more.isClickable = true
                more.setPadding(dp(ctx, 8f), dp(ctx, 4f), 0, dp(ctx, 4f))
                more.setOnClickListener { onAction?.invoke() }
                addView(more)
            }
            setPadding(0, dp(ctx, 8f), 0, dp(ctx, 8f))
        }

    fun banner(ctx: Context, message: String, bgColorRes: Int, fgColorRes: Int, onClick: (() -> Unit)? = null): TextView =
        text(ctx, message, 14f, color(ctx, fgColorRes), bold = true).apply {
            setPadding(dp(ctx, 14f), dp(ctx, 12f), dp(ctx, 14f), dp(ctx, 12f))
            background = rounded(ctx, bgColorRes, 12f)
            if (onClick != null) {
                isClickable = true
                isFocusable = true
                setOnClickListener { onClick() }
            }
            val lp = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
            lp.bottomMargin = dp(ctx, 12f)
            layoutParams = lp
        }

    fun layoutWrap(
        view: View,
        width: Int = LinearLayout.LayoutParams.MATCH_PARENT,
        height: Int = LinearLayout.LayoutParams.WRAP_CONTENT,
    ): LinearLayout.LayoutParams = LinearLayout.LayoutParams(width, height)

    fun weightParams(view: View, weight: Float = 1f): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, weight).also {
            view.layoutParams = it
        }

    /** 页首示例标注：仅当正式版用户主动「查看示例」时显示；demo 变体不重复显示。 */
    fun sampleTopBanner(ctx: Context): View {
        return if (DemoV2Data.demoSession && !com.kidscloud.app.BuildConfig.DEMO_MODE) {
            sampleBanner(ctx)
        } else {
            View(ctx).apply { layoutParams = LinearLayout.LayoutParams(0, 0) }
        }
    }

    /** 正式版「示例数据」标注（用户点了「查看示例」后显示，避免伪装真实数据）。 */
    fun sampleBanner(ctx: Context): View =
        banner(
            ctx,
            "示例数据 · 仅用于预览界面（不代表真实设备/账号数据）",
            R.color.v2_warning_soft,
            R.color.v2_warning,
        )

    /** 正式版后端未就绪的空态：说明 + 「查看示例」按钮（可操作，不伪装）。 */
    fun backendEmptyState(
        ctx: Context,
        title: String,
        message: String,
        onExample: () -> Unit,
    ): View {
        val card = card(ctx)
        card.addView(h2(ctx, title))
        card.addView(body(ctx, message))
        card.addView(
            text(
                ctx,
                "该功能需要服务端统计/规则接口，当前版本尚未接入。可先查看示例了解界面。",
                13f,
                color(ctx, R.color.v2_text_3),
            ),
        )
        val button = btn(ctx, "查看示例", BtnStyle.SOFT)
        button.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            dp(ctx, 44f),
        )
        button.setOnClickListener { onExample() }
        card.addView(button)
        return card
    }

    /** 正式版功能未接后端时的整页空态（带「查看示例」）。 */
    fun realEmptyPage(
        ctx: android.app.Activity,
        title: String,
        subtitle: String,
        feature: String,
        onExample: () -> Unit,
    ): View {
        val page = scrollPage(ctx)
        val root = pageContent(ctx)
        page.addView(root)
        root.addView(sampleTopBanner(ctx))
        root.addView(titleRow(ctx, title, subtitle))
        root.addView(
            backendEmptyState(
                ctx,
                "$feature 暂未接入",
                "该功能需要服务端统计/规则接口，当前正式版尚未接入；不影响设备列表与远程管控。",
                onExample,
            ),
        )
        return page
    }

    fun toast(ctx: Context, message: String) {
        Toast.makeText(ctx, message, Toast.LENGTH_SHORT).show()
    }
}
