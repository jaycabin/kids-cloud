package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.widget.SwitchCompat
import android.text.InputType
import android.widget.EditText
import android.widget.Toast
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.lan.TransportRouter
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
        deviceId = intent.getStringExtra(EXTRA_DEVICE_ID).orEmpty()
        tabIndex = intent.getIntExtra(EXTRA_TAB, 0).coerceIn(0, 4)
        if (!DemoV2Data.isDemoMode) {
            V2RealRepository.init(this)
            // S02 关联：LAN-only 无云端会话时不要启动 MQTT 前台服务（避免无凭据连接/通知）
            if (V2RealRepository.hasSession(this)) MqttForegroundService.start(this)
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
        if (device != null) {
            content.addView(headerCard(device))
        } else if (real != null) {
            content.addView(realHeaderCard(real))
        }
        content.addView(tabRow())
        when (tabIndex) {
            0 -> if (device != null) statusTab(content, device) else realStatusTab(content, real!!)
            1 -> if (device != null) appsTab(content) else realAppsTab(content, real!!)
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
                addView(V2.caption(this@DeviceDetailActivity, "今日时间轴：07:00–08:00 自由 · 15:30–18:00 作业 · 18:00–21:00 自由 · 21:00 后锁定"))
            },
        )
    }

    private fun realStatusTab(content: LinearLayout, device: DemoV2Data.RealDevice) {
        val card = V2.card(this)
        card.addView(V2.h2(this, "当前状态"))
        val summary = DemoV2Data.realSummary
        val todayMinutes = if (summary != null) TelemetryRules.todayMinutes(summary, device.id) else 0
        card.addView(V2.body(this, "当前状态：" + device.statusLabel))
        card.addView(
            V2.caption(
                this,
                if (summary == null) "今日上网时长：加载中…"
                else "今日上网时长 " + TelemetryRules.formatMinutes(todayMinutes),
            ),
        )
        content.addView(card)
        val recordCard = V2.card(this)
        recordCard.addView(V2.h2(this, "操作记录"))
        if (DemoV2Data.realRecords.isEmpty()) {
            recordCard.addView(V2.caption(this, "暂无操作记录；在下方操作后会显示在这里。"))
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
            card.addView(V2.caption(this, "暂无操作记录。"))
        } else {
            DemoV2Data.realRecords.take(12).forEach { record ->
                card.addView(V2.caption(this, record.time + " · " + record.text))
            }
        }
        content.addView(card)
    }

    /** 正式版应用管控：按类别 app/category 阻断走 POST /api/device/actions（云端 command_jobs + MQTT）。 */
    private fun realAppsTab(content: LinearLayout, device: DemoV2Data.RealDevice) {
        val categoryCard = V2.card(this)
        categoryCard.addView(V2.h2(this, "按类别"))
        categoryCard.addView(V2.caption(this, "按使用类别限制上网"))
        CloudActionCatalog.CATEGORIES.forEach { key ->
            val row = V2.row(this)
            row.setPadding(0, V2.dp(this, 8f), 0, V2.dp(this, 8f))
            row.addView(
                V2.text(this, TelemetryRules.categoryName(key), 15f, V2.color(this, R.color.v2_text_1), bold = true),
                LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f),
            )
            val block = V2.btn(this, "阻断30分", V2.BtnStyle.DANGER)
            block.layoutParams = LinearLayout.LayoutParams(V2.dp(this, 92f), V2.dp(this, 40f))
            block.setOnClickListener { confirmCloudAction(device.id, CloudActionCatalog.categoryBlock(listOf(key), 30)) }
            row.addView(block)
            row.addView(V2.space(this, 8f))
            val allow = V2.btn(this, "放行", V2.BtnStyle.SOFT)
            allow.layoutParams = LinearLayout.LayoutParams(V2.dp(this, 64f), V2.dp(this, 40f))
            allow.setOnClickListener { confirmCloudAction(device.id, CloudActionCatalog.categoryAllow(listOf(key), 30)) }
            row.addView(allow)
            categoryCard.addView(row)
        }
        content.addView(categoryCard)

        val appCard = V2.card(this)
        appCard.addView(V2.h2(this, "按应用"))
        appCard.addView(V2.caption(this, "输入应用标识，限制或放行 30 分钟"))
        val appInput = V2.btn(this, "输入应用标识", V2.BtnStyle.OUTLINE)
        appInput.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        appInput.setOnClickListener { showAppKeyDialog(device.id) }
        appCard.addView(appInput)
        content.addView(appCard)
    }

    /** 二次确认后调用云端 action；展示云端受理/排队/失败（错误可操作）。 */
    private fun confirmCloudAction(deviceId: String, request: CloudActionRequest) {
        val error = CloudActionCatalog.validate(request)
        if (error != null) {
            V2.toast(this, error)
            return
        }
        AlertDialog.Builder(this)
            .setTitle(if (request.action.contains("block")) "确认阻断" else "确认放行")
            .setMessage(CloudActionCatalog.describe(request) + "？\n\n确认后会对这台设备生效，可能需要几秒。")
            .setNegativeButton("取消", null)
            .setPositiveButton("确认") { _, _ -> runCloudAction(deviceId, request) }
            .show()
    }

    private fun runCloudAction(deviceId: String, request: CloudActionRequest) {
        lifecycleScope.launch {
            V2.toast(this@DeviceDetailActivity, "正在处理…")
            try {
                val routed = TransportRouter.executeCloudAction(this@DeviceDetailActivity, deviceId, request)
                val text = when {
                    routed.succeeded -> CloudActionCatalog.describe(request) + " · 已完成"
                    routed.firmwareUnsupported -> "设备版本较旧，暂不支持此操作，请升级设备后再试"
                    else -> "操作失败，请稍后重试"
                }
                DemoV2Data.realRecords.add(0, DemoV2Data.Record("刚刚", text, routed.succeeded))
                V2.toast(this@DeviceDetailActivity, text)
                render()
            } catch (e: Exception) {
                val message = "操作失败，请稍后重试"
                DemoV2Data.realRecords.add(0, DemoV2Data.Record("刚刚", message, false))
                V2.toast(this@DeviceDetailActivity, message)
                render()
            }
        }
    }

    private fun showAppKeyDialog(deviceId: String) {
        val input = EditText(this).apply {
            hint = "应用标识（如 com.tencent.mm，逗号分隔，最多 20 个）"
            inputType = InputType.TYPE_CLASS_TEXT
            setPadding(V2.dp(this@DeviceDetailActivity, 16f), V2.dp(this@DeviceDetailActivity, 8f), V2.dp(this@DeviceDetailActivity, 16f), V2.dp(this@DeviceDetailActivity, 8f))
        }
        AlertDialog.Builder(this)
            .setTitle("按应用限制 30 分钟")
            .setMessage("多个应用用英文逗号分隔。")
            .setView(input)
            .setNegativeButton("取消", null)
            .setPositiveButton("提交") { _, _ ->
                val keys = input.text?.toString().orEmpty().split(',').map { it.trim() }.filter { it.isNotEmpty() }
                if (keys.isEmpty()) {
                    V2.toast(this, "请输入至少一个应用标识")
                } else {
                    confirmCloudAction(deviceId, CloudActionCatalog.appBlock(keys, 30))
                }
            }
            .show()
    }

    private fun realEmptyTab(content: LinearLayout, feature: String) {
        val card = V2.card(this)
        card.addView(V2.h2(this, feature))
        card.addView(V2.body(this, "这个功能正在准备中，敬请期待。"))
        content.addView(card)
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

    /** 底部快捷动作：演示数据改内存；真实模式统一经统一通道，反馈用家长能懂的话。 */
    private fun quick(action: String) {
        if (DemoV2Data.isDemoMode) {
            when (action) {
                "net.block" -> DemoV2Data.blockDevice(deviceId)
                "net.allow" -> DemoV2Data.allowDevice30(deviceId)
                "quiz.unlock" -> DemoV2Data.allowDevice30(deviceId)
            }
            V2.toast(this, "已处理")
            render()
            return
        }
        val params = if (action == "net.allow" || action == "quiz.unlock") {
            org.json.JSONObject().put("minutes", 30)
        } else {
            null
        }
        lifecycleScope.launch {
            V2.toast(this@DeviceDetailActivity, "正在处理…")
            try {
                val routed = TransportRouter.execute(this@DeviceDetailActivity, deviceId, action, params)
                val text = when {
                    routed.succeeded -> when (action) {
                        "net.block" -> "已断网"
                        "net.allow" -> "已恢复上网"
                        "quiz.unlock" -> "已临时放行"
                        else -> "操作成功"
                    }
                    routed.firmwareUnsupported -> "设备版本较旧，暂不支持此操作，请升级设备后再试"
                    else -> "操作失败，请稍后重试"
                }
                if (routed.succeeded && (action == "net.block" || action == "net.allow")) {
                    val now = System.currentTimeMillis()
                    if (action == "net.allow") {
                        DemoV2Data.tempReleaseUntilMs[deviceId] = ReleaseRules.untilMs(now, 30)
                    } else {
                        DemoV2Data.tempReleaseUntilMs.remove(deviceId)
                    }
                    DemoV2Data.realDevices = DemoV2Data.realDevices.map { device ->
                        if (device.id == deviceId) device.copy(restricted = action == "net.block") else device
                    }
                }
                DemoV2Data.realRecords.add(0, DemoV2Data.Record("刚刚", text, routed.succeeded))
                V2.toast(this@DeviceDetailActivity, text)
                render()
            } catch (e: Exception) {
                V2.toast(this@DeviceDetailActivity, "操作失败，请稍后重试")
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
