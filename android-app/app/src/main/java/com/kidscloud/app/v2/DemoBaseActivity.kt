package com.kidscloud.app.v2

import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import android.widget.ScrollView
import androidx.appcompat.app.AppCompatActivity
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R

/**
 * 新 UI 二级页基类：统一浅色状态栏 + 返回栏（‹ 返回 + 标题/副标题）+ 滚动内容区。
 * 仅 demo 变体使用（src/demo 源集），并带 BuildConfig.DEMO_MODE 兜底。
 */
abstract class DemoBaseActivity : AppCompatActivity() {

    protected lateinit var root: LinearLayout
    private var pageTitle: String = ""
    private var pageSubtitle: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BuildConfig.DEMO_MODE) {
            finish()
            return
        }
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(V2.color(this@DemoBaseActivity, R.color.v2_bg))
        }
    }

    /** 设置页面标题并写入根布局（各二级页在 onCreate 末尾调用）。 */
    protected fun showPage(title: String, subtitle: String? = null, content: View, bottomBar: View? = null) {
        pageTitle = title
        pageSubtitle = subtitle
        root.removeAllViews()
        root.addView(topBar())
        val scroll = V2.scrollPage(this)
        scroll.addView(content)
        root.addView(
            scroll,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f,
            ),
        )
        if (bottomBar != null) {
            root.addView(
                bottomBar,
                LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ),
            )
        }
        setContentView(root)
    }

    protected fun pageContent(): LinearLayout = V2.pageContent(this)

    /** 仅示例数据可用的页面（正式版未接后端）：空态 + 「查看示例」。 */
    protected fun renderDemoOnlyEmpty(title: String, subtitle: String, feature: String) {
        val content = pageContent()
        content.addView(V2.sampleTopBanner(this))
        content.addView(V2.titleRow(this, title, subtitle))
        content.addView(
            V2.backendEmptyState(
                this,
                "$feature 暂未接入",
                "该功能需要服务端接口，当前正式版尚未接入；可先查看示例了解界面。",
            ) {
                DemoV2Data.enterDemo()
                recreate()
            },
        )
        showPage(title, subtitle, content)
    }

    protected fun demoBanner(text: String = "演示模式 · 本地演示数据，不联网"): View =
        V2.banner(this, text, R.color.v2_brand_soft, R.color.v2_brand_dark)

    private fun topBar(): View {
        val bar = V2.row(this)
        bar.setPadding(V2.dp(this, 8f), V2.dp(this, 12f), V2.dp(this, 16f), V2.dp(this, 8f))
        val back = V2.text(this, "‹", 30f, V2.color(this, R.color.v2_text_1), bold = true)
        back.setPadding(V2.dp(this, 8f), 0, V2.dp(this, 12f), V2.dp(this, 4f))
        back.contentDescription = "返回"
        back.isClickable = true
        back.setOnClickListener { onBackPressedDispatcher.onBackPressed() }
        bar.addView(back)
        val col = V2.column(this)
        col.addView(V2.h2(this, pageTitle))
        pageSubtitle?.let { col.addView(V2.caption(this, it)) }
        bar.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        return bar
    }
}
