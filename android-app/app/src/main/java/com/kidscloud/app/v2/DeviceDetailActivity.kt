package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.widget.SwitchCompat
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.mqtt.MqttForegroundService
import com.kidscloud.app.mqtt.MqttManager
import com.kidscloud.app.v2.widgets.PlanTimelineView
import com.kidscloud.app.v2.widgets.ProgressView
import kotlinx.coroutines.launch

/**
 * 设备详情页（正式版 + demo 共用）：
 * 设备头部 + 5 Tab（状态/应用/时段/记录/答题）+ **底部常驻操作条**（断网/放行30分/答题解锁）。
 *
 * - 正式版：设备/状态来自真实数据；快捷动作走 MQTT 指令并展示回执/超时；应用/时段/记录/答题
 *   后端未就绪时显示空态 + 查看示例（明确标注示例数据）。
 * - demo：全部为本地示例数据。
 */
class DeviceDetailActivity : DemoBaseActivity() {

    private lateinit var deviceId: String
    private var tabIndex = 0
    private var demoDevice: DemoV2Data.Device? = null
    private var realDevice: DemoV2Data.RealDevice? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BuildConfig.DEMO_MODE) return
        deviceId = intent.getStringExtra(EXTRA_DEVICE_ID).orEmpty()
        tabIndex = intent.getIntExtra(EXTRA_TAB, 0).coerceIn(0, 4)
        if (!DemoV2Data.isDemoMode) {
            V2RealRepository.init(this)
            MqttForegroundService.start(this)
            realDevice = DemoV2Data.realDevices.firstOrNull { it.id == deviceId }
            if (realDevice == null) {
                finish()
                return
            }
        } else {
            demoDevice = DemoV2Data.device(deviceId)
            if (demoDevice == null) {
                finish()
                return
            }
        }
        render()
    }

    private fun render() {
        if (!DemoV2Data.isDemoMode && realDevice == null) {
            realDevice = DemoV2Data.realDevices.firstOrNull { it.id == deviceId }
            if (realDevice == null) {
                finish()
                return
            }
        }
        if (DemoV2Data.isDemoMode && demoDevice == null) {
            demoDevice = DemoV2Data.device(deviceId)
            if (demoDevice == null) {
                finish()
                return
            }
        }
        val device = demoDevice
        val real = realDevice
        val content = pageContent()
        content.addView(if (DemoV2Data.isDemoMode) demoBanner() else V2.sampleTopBanner(this))
        if (device != null) {
            content.addView(headerCard(device))
        } else if (real != null) {
            content.addView(realHeaderCard(real))
        }
        content.addView(tabRow())
        when (tabIndex) {
            0 -> if (device != null) statusTab(content, device) else realStatusTab(content, real!!)
            1 -> if (device != null) appsTab(content) else realEmptyTab(content, "应用管控")
            2 -> if (device != null) timeTab(content) else realEmptyTab(content, "上网时段")
            3 -> if (device != null) recordsTab(content) else realRecordsTab(content)
            else -> if (device != null) quizTab(content) else realEmptyTab(content, "答题数据")
        }
        val name = device?.name ?: real?.name ?: deviceId
        val model = device?.model ?: real?.model ?: ""
        showPage(name, "设备详情 · " + model, content, bottomBar = actionBar())
    }

    // ------------------------------------------------------------------
    // 头部
    // ------------------------------------------------------------------
    private fun headerCard(device: DemoV2Data.Device): View {
        val card = V2.card(this)
        val row = V2.row(this)
        row.addView(V2.avatar(this, device.name.take(1), R.color.v2_brand, 44f))
        val col = V2.column(this)
        col.setPadding(V2.dp(this, 12f), 0, 0, 0)
        col.addView(V2.h2(this, device.name))
        col.addView(V2.caption(this, device.model))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.pill(this, DemoV2Data.statusText(device), DemoV2Data.statusColorRes(device), R.color.v2_bg))
        card.addView(row)
        card.addView(V2.spacer(this, 12f))
        val remainRow = V2.row(this)
        remainRow.addView(V2.number(this, "${device.remainMinutes}", R.color.v2_brand))
        remainRow.addView(V2.text(this, " 分钟", 15f, V2.color(this, R.color.v2_text_2)))
        card.addView(remainRow)
        card.addView(V2.caption(this, DemoV2Data.remainText(device)))
        val progress = ProgressView(this).apply {
            progress = if (device.quotaMinutes == 0) 0f else device.usedMinutes.toFloat() / device.quotaMinutes
        }
        card.addView(progress)
        card.addView(
            V2.caption(
                this,
                "今日已用 " + DemoV2Data.formatMinutes(device.usedMinutes) + " / " + DemoV2Data.formatMinutes(device.quotaMinutes),
            ),
        )
        return card
    }

    private fun realHeaderCard(device: DemoV2Data.RealDevice): View {
        val card = V2.card(this)
        val row = V2.row(this)
        row.addView(V2.avatar(this, device.name.take(1), R.color.v2_brand, 44f))
        val col = V2.column(this)
        col.setPadding(V2.dp(this, 12f), 0, 0, 0)
        col.addView(V2.h2(this, device.name))
        col.addView(V2.caption(this, device.id + " · " + device.model))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(
            V2.pill(
                this,
                device.statusLabel,
                if (device.online) R.color.v2_success else R.color.v2_text_3,
                R.color.v2_bg,
            ),
        )
        card.addView(row)
        card.addView(V2.caption(this, "MQTT：" + DemoV2Data.realMqttLabel))
        card.addView(
            V2.caption(this, "真实设备：剩余时长/今日额度由服务端提供（接口未就绪），当前仅展示在线状态与远程指令。"),
        )
        return card
    }

    // ------------------------------------------------------------------
    // Tab
    // ------------------------------------------------------------------
    private fun tabRow(): View {
        val scroller = V2.horizontalScroll(this)
        val row = V2.row(this)
        row.setPadding(0, V2.dp(this, 8f), 0, V2.dp(this, 8f))
        listOf("状态", "应用", "时段", "记录", "答题").forEachIndexed { index, label ->
            row.addView(V2.chip(this, label, tabIndex == index) {
                tabIndex = index
                render()
            })
            row.addView(V2.space(this, 8f))
        }
        scroller.addView(row)
        return scroller
    }

    // ------------------------------------------------------------------
    // demo tabs
    // ------------------------------------------------------------------
    private fun statusTab(content: LinearLayout, device: DemoV2Data.Device) {
        val card = V2.card(this)
        card.addView(V2.h2(this, "当前模式"))
        card.addView(V2.body(this, DemoV2Data.remainText(device)))
        content.addView(card)
        content.addView(
            V2.softCard(this, R.color.v2_info_soft).apply {
                addView(V2.caption(this@DeviceDetailActivity, "今日时间轴：07:00–08:00 自由 · 15:30–18:00 作业 · 18:00–21:00 自由 · 21:00 后锁定（演示）"))
            },
        )
    }

    private fun realStatusTab(content: LinearLayout, device: DemoV2Data.RealDevice) {
        val card = V2.card(this)
        card.addView(V2.h2(this, "当前状态"))
        card.addView(V2.body(this, "在线状态：" + device.statusLabel + "（来自 MQTT retained status）"))
        card.addView(
            V2.caption(this, "远程指令走 MQTT（QoS1，8s 内按 id 配对回执）；设备离线时将提示并保留重试。"),
        )
        content.addView(card)
        val recordCard = V2.card(this)
        recordCard.addView(V2.h2(this, "指令记录"))
        if (DemoV2Data.realRecords.isEmpty()) {
            recordCard.addView(V2.caption(this, "暂无指令记录；使用底部快捷操作下发后会显示回执/超时。"))
        } else {
            DemoV2Data.realRecords.take(6).forEach { record ->
                recordCard.addView(V2.caption(this, record.time + " · " + record.text))
            }
        }
        content.addView(recordCard)
    }

    private fun realRecordsTab(content: LinearLayout) {
        val card = V2.card(this)
        card.addView(V2.h2(this, "指令与告警记录"))
        if (DemoV2Data.realRecords.isEmpty()) {
            card.addView(V2.caption(this, "暂无指令记录；使用底部快捷操作下发后会显示回执/超时。"))
        } else {
            DemoV2Data.realRecords.take(12).forEach { record ->
                card.addView(V2.caption(this, record.time + " · " + record.text))
            }
        }
        content.addView(card)
    }

    private fun realEmptyTab(content: LinearLayout, feature: String) {
        content.addView(
            V2.backendEmptyState(
                this,
                feature + "暂未接入",
                "该功能需要服务端接口，当前正式版尚未接入；可先查看示例了解界面。",
            ) {
                DemoV2Data.enterDemo()
                recreate()
            },
        )
    }

    private fun appsTab(content: LinearLayout) {
        content.addView(V2.sectionHeader(this, "应用管控", "分类筛选"))
        val card = V2.card(this)
        DemoV2Data.apps.forEach { app ->
            val row = V2.row(this)
            row.addView(V2.logo(this, app.letter, app.colorRes, 40f))
            val col = V2.column(this)
            col.setPadding(V2.dp(this, 12f), 0, 0, 0)
            col.addView(V2.text(this, app.name, 15f, V2.color(this, R.color.v2_text_1), bold = true))
            col.addView(V2.caption(this, app.category + " · 今日 " + DemoV2Data.formatMinutes(app.todayMinutes)))
            row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            val toggle = SwitchCompat(this).apply {
                isChecked = !app.blocked
                contentDescription = "允许 ${app.name}"
                setOnCheckedChangeListener { _, checked ->
                    if (checked == app.blocked) {
                        DemoV2Data.toggleAppBlocked(app.id)
                        V2.toast(this@DeviceDetailActivity, app.name + (if (checked) " 已允许" else " 已禁止"))
                        render()
                    }
                }
            }
            row.addView(toggle)
            row.setPadding(0, V2.dp(this, 8f), 0, V2.dp(this, 8f))
            row.setOnClickListener { startActivity(AppDetailActivity.intent(this, app.id)) }
            card.addView(row)
            card.addView(V2.divider(this))
        }
        card.addView(V2.caption(this, "识别精度：域名级（路由器分类）；某个应用可能包含多个域名。"))
        content.addView(card)
    }

    private fun timeTab(content: LinearLayout) {
        val card = V2.card(this)
        card.addView(V2.h2(this, "本周上网时段"))
        val timeline = PlanTimelineView(this).apply {
            days = DemoV2Data.weekDayLabels.map { day ->
                PlanTimelineView.DayPlan(day, DemoV2Data.planFor(day).map {
                    PlanTimelineView.Segment(it.startMinute, it.endMinute, it.colorRes)
                })
            }
        }
        card.addView(timeline)
        card.addView(V2.caption(this, "计划由路由器本地执行，断网也能按时段自动切换。"))
        content.addView(card)
        val rulesCard = V2.card(this)
        rulesCard.addView(V2.h2(this, "规则"))
        DemoV2Data.planRules.forEach { rulesCard.addView(V2.labelledRow(this, it.title, it.detail)) }
        content.addView(rulesCard)
    }

    private fun recordsTab(content: LinearLayout) {
        val card = V2.card(this)
        card.addView(V2.h2(this, "指令与告警记录"))
        DemoV2Data.records.take(12).forEach { record ->
            val row = V2.row(this)
            row.addView(V2.caption(this, record.time))
            val text = V2.body(this, record.text)
            text.setPadding(V2.dp(this, 10f), 0, 0, 0)
            row.addView(text, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            row.addView(V2.pill(this, if (record.success) "成功" else "失败", R.color.v2_success, R.color.v2_success_soft))
            row.setPadding(0, V2.dp(this, 8f), 0, V2.dp(this, 8f))
            card.addView(row)
            card.addView(V2.divider(this))
        }
        content.addView(card)
    }

    private fun quizTab(content: LinearLayout) {
        val summary = DemoV2Data.quizSummary()
        val card = V2.card(this)
        card.addView(V2.h2(this, "答题数据"))
        val row = V2.row(this)
        row.addView(tile("正确率", summary.accuracy.toString() + "%", R.color.v2_brand))
        row.addView(tile("平均分", summary.avgScore.toString(), R.color.v2_info))
        row.addView(tile("累计解锁", summary.unlockMinutes.toString() + "m", R.color.v2_warning))
        card.addView(row)
        val button = V2.btn(this, "查看答题看板", V2.BtnStyle.BRAND)
        button.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            V2.dp(this, 44f),
        )
        button.setOnClickListener { startActivity(QuizDashboardActivity.intent(this)) }
        card.addView(button)
        content.addView(card)
    }

    // ------------------------------------------------------------------
    // 底部常驻操作条：断网 / 放行30分 / 答题解锁
    // ------------------------------------------------------------------
    private fun actionBar(): View {
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(V2.color(this@DeviceDetailActivity, R.color.v2_surface))
            setPadding(V2.dp(this@DeviceDetailActivity, 12f), V2.dp(this@DeviceDetailActivity, 10f), V2.dp(this@DeviceDetailActivity, 12f), V2.dp(this@DeviceDetailActivity, 12f))
        }
        bar.addView(V2.divider(this))
        val row = V2.row(this)
        row.setPadding(0, V2.dp(this, 8f), 0, 0)
        row.addView(bottomButton("断网", V2.BtnStyle.DANGER) { quick("net.block") })
        row.addView(V2.space(this, 8f))
        row.addView(bottomButton("放行30分", V2.BtnStyle.SOFT) { quick("net.allow") })
        row.addView(V2.space(this, 8f))
        row.addView(bottomButton("答题解锁", V2.BtnStyle.BRAND) { quick("quiz.unlock") })
        bar.addView(row)
        return bar
    }

    private fun bottomButton(label: String, style: V2.BtnStyle, onClick: () -> Unit): View =
        V2.btn(this, label, style).apply {
            setOnClickListener { onClick() }
            layoutParams = LinearLayout.LayoutParams(0, V2.dp(this@DeviceDetailActivity, 48f), 1f)
        }

    /** 底部快捷动作：demo 直接改本地示例；正式版走真实 MQTT 指令并展示回执/超时。 */
    private fun quick(action: String) {
        if (DemoV2Data.isDemoMode) {
            when (action) {
                "net.block" -> DemoV2Data.blockDevice(deviceId)
                "net.allow" -> DemoV2Data.allowDevice30(deviceId)
                "quiz.unlock" -> DemoV2Data.allowDevice30(deviceId)
            }
            V2.toast(this, "已更新演示数据")
            render()
            return
        }
        val params = if (action == "net.allow" || action == "quiz.unlock") {
            org.json.JSONObject().put("minutes", 30)
        } else {
            null
        }
        lifecycleScope.launch {
            V2.toast(this@DeviceDetailActivity, "指令发送中…")
            try {
                val execution = V2RealRepository.execute(deviceId, action, params)
                val result = execution.result
                val text = when {
                    result != null -> "回执：code=" + result.code + " · " + result.describe()
                    execution.timedOut -> "等待回执超时（约 " + (MqttManager.COMMAND_TIMEOUT_MS / 1000) + "s）"
                    execution.offline -> "设备离线，无法下发"
                    else -> execution.errorMessage ?: "发送失败，请重试"
                }
                DemoV2Data.realRecords.add(0, DemoV2Data.Record("刚刚", text, result?.succeeded == true))
                V2.toast(this@DeviceDetailActivity, text)
                render()
            } catch (e: Exception) {
                V2.toast(this@DeviceDetailActivity, "指令发送失败：" + (e.message ?: "网络异常"))
            }
        }
    }

    private fun tile(label: String, value: String, colorRes: Int): View =
        V2.statTile(this, label, value, colorRes).also {
            it.layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

    companion object {
        private const val EXTRA_DEVICE_ID = "extra_device_id"
        private const val EXTRA_TAB = "extra_tab"

        fun intent(context: Context, deviceId: String, tab: Int = 0): Intent =
            Intent(context, DeviceDetailActivity::class.java)
                .putExtra(EXTRA_DEVICE_ID, deviceId)
                .putExtra(EXTRA_TAB, tab)
    }
}
