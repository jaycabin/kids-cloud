package com.kidscloud.app.v2

import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import com.kidscloud.app.R

/**
 * 批次12：参考 design/prototype 的统一视觉组件：
 *  - 深绿状态 hero（渐变卡片、半透明白统计块、浅绿主按钮）；
 *  - 认证页字段/主按钮/链接/错误文案；
 *  - 圆角白卡与状态色沿用 V2 资源（已按原型色系调整）。
 */
object AppUi {

    data class AuthField(val view: View, val input: EditText)

    fun heroCard(ctx: Context): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundResource(R.drawable.v2_hero_green)
        setPadding(V2.dp(ctx, 20f), V2.dp(ctx, 18f), V2.dp(ctx, 20f), V2.dp(ctx, 18f))
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = V2.dp(ctx, 14f) }
    }

    fun heroStat(ctx: Context, label: String, value: String): View {
        val col = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                setColor(0x24FFFFFF)
                cornerRadius = V2.dp(ctx, 14f).toFloat()
            }
            setPadding(V2.dp(ctx, 12f), V2.dp(ctx, 10f), V2.dp(ctx, 12f), V2.dp(ctx, 10f))
        }
        col.addView(TextView(ctx).apply {
            text = label
            textSize = 11f
            setTextColor(0xB3FFFFFF.toInt())
        })
        col.addView(TextView(ctx).apply {
            text = value
            textSize = 16f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setTextColor(Color.WHITE)
            setPadding(0, V2.dp(ctx, 2f), 0, 0)
        })
        return col
    }

    fun heroAction(ctx: Context, text: String, primary: Boolean, onClick: () -> Unit): TextView =
        TextView(ctx).apply {
            this.text = text
            textSize = 14f
            gravity = Gravity.CENTER
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setPadding(V2.dp(ctx, 14f), V2.dp(ctx, 12f), V2.dp(ctx, 14f), V2.dp(ctx, 12f))
            background = GradientDrawable().apply {
                cornerRadius = V2.dp(ctx, 14f).toFloat()
                if (primary) {
                    setColor(Color.parseColor("#DFF3C7"))
                } else {
                    setColor(0x26FFFFFF)
                    setStroke(V2.dp(ctx, 1f).coerceAtLeast(1), 0x66FFFFFF)
                }
            }
            setTextColor(if (primary) Color.parseColor("#143D2E") else Color.WHITE)
            isClickable = true
            setOnClickListener { onClick() }
        }

    fun authBrand(ctx: Context): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        setPadding(0, V2.dp(ctx, 32f), 0, V2.dp(ctx, 18f))
        addView(V2.logo(ctx, "树", R.color.v2_brand, 64f))
        addView(V2.text(ctx, "小树守护", 26f, V2.color(ctx, R.color.v2_text_1), bold = true))
        addView(V2.caption(ctx, "让上网有规矩，也有温度"))
    }

    fun field(ctx: Context, label: String, hint: String, password: Boolean = false, number: Boolean = false): AuthField {
        val col = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        col.addView(V2.text(ctx, label, 13f, V2.color(ctx, R.color.v2_text_2), bold = true))
        val input = EditText(ctx).apply {
            this.hint = hint
            textSize = 15f
            setTextColor(V2.color(ctx, R.color.v2_text_1))
            setHintTextColor(V2.color(ctx, R.color.v2_text_3))
            setBackground(V2.rounded(ctx, R.color.v2_surface, 14f, strokeColorRes = R.color.v2_border))
            setPadding(V2.dp(ctx, 14f), V2.dp(ctx, 13f), V2.dp(ctx, 14f), V2.dp(ctx, 13f))
            minHeight = V2.dp(ctx, 50f)
            inputType = when {
                password -> InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                number -> InputType.TYPE_CLASS_NUMBER
                else -> InputType.TYPE_CLASS_TEXT
            }
        }
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.topMargin = V2.dp(ctx, 7f)
        lp.bottomMargin = V2.dp(ctx, 12f)
        input.layoutParams = lp
        col.addView(input)
        return AuthField(col, input)
    }

    fun errorText(ctx: Context): TextView = V2.text(ctx, "", 13f, V2.color(ctx, R.color.v2_danger)).apply {
        visibility = View.GONE
        setPadding(0, V2.dp(ctx, 2f), 0, V2.dp(ctx, 8f))
    }

    fun primaryButton(ctx: Context, text: String): TextView = V2.btn(ctx, text, V2.BtnStyle.BRAND).apply {
        layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            V2.dp(ctx, 50f),
        )
    }

    fun link(ctx: Context, text: String, onClick: () -> Unit): TextView =
        V2.text(ctx, text, 13f, V2.color(ctx, R.color.v2_brand), bold = true).apply {
            setPadding(V2.dp(ctx, 6f), V2.dp(ctx, 10f), V2.dp(ctx, 6f), V2.dp(ctx, 10f))
            isClickable = true
            setOnClickListener { onClick() }
        }

    /** 今日摘要三宫格（圆角白卡 + 状态色数值）。 */
    fun summaryTile(ctx: Context, label: String, value: String, colorRes: Int): View {
        val col = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            background = V2.rounded(ctx, R.color.v2_surface, 18f, strokeColorRes = R.color.v2_border)
            setPadding(V2.dp(ctx, 12f), V2.dp(ctx, 12f), V2.dp(ctx, 12f), V2.dp(ctx, 12f))
        }
        col.addView(V2.text(ctx, value, 18f, V2.color(ctx, colorRes), bold = true))
        col.addView(V2.caption(ctx, label))
        return col
    }

    fun weight(): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
}
