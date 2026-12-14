package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.net.ApiErrorKind
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.R
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.launch

/**
 * 告警中心（docs/16 §4.4/4.5；task-52）：未读/已读、类型筛选、空态。
 *
 * 数据来源：MQTT `usr/{uid}/events`（AlertStore 本地持久化）；无服务端接口时展示已收到事件或空态，
 * 不做假数据；demo 变体显示演示说明。
 */
class AlertCenterActivity : AppCompatActivity() {

    private var filter: String = AlertRules.FILTER_ALL
    private val renderLock = Any()

    private var lastSyncMs = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AlertStore.init(this)
        V2RealRepository.init(this)
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        render()
        syncFromCloud()
        flushAckQueue()
    }

    override fun onResume() {
        super.onResume()
        render()
        syncFromCloud()
        flushAckQueue()
    }

    /** T50b：打开告警中心时补齐云端事件（1 分钟节流；read 取 acked，不伪造已读）。 */
    private fun syncFromCloud() {
        if (DemoV2Data.isDemoMode || DemoV2Data.demoSession) return
        val now = System.currentTimeMillis()
        if (now - lastSyncMs < 60_000L) return
        lastSyncMs = now
        lifecycleScope.launch {
            // S14：不再吞 401/429/5xx；401 清会话回登录，其余提示并保留 cursor。
            val outcome = EventSyncClient(this@AlertCenterActivity).fetchOutcome(AlertPrefs.lastEventSinceIso(this@AlertCenterActivity))
            val page = outcome.page
            if (page.events.isNotEmpty()) {
                page.events.forEach { event -> AlertStore.add(event) }
            }
            AlertPrefs.setLastEventSinceIso(this@AlertCenterActivity, page.nextSince)
            if (outcome.error == EventSyncRules.EventSyncError.UNAUTHORIZED) {
                handleSessionExpired()
                return@launch
            }
            if (outcome.error != null) {
                if (outcome.error != EventSyncRules.EventSyncError.RATE_LIMITED) lastSyncMs = 0L
                EventSyncRules.notice(outcome.error)?.let { V2.toast(this@AlertCenterActivity, it) }
            }
            render()
        }
    }

    private fun render() {
        setContentView(buildUi())
    }

    private fun buildUi(): View {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        root.addView(backBar("告警中心"))
        root.addView(V2.titleRow(this, "告警中心", "未读 " + AlertStore.unreadCount() + " 条 · 本地最近 200 条"))

        if (BuildConfig.DEMO_MODE || DemoV2Data.demoSession) {
            root.addView(
                V2.banner(
                    this,
                    "演示/示例模式 · 无真实事件；正式版接入服务端事件后自动显示",
                    R.color.v2_warning_soft,
                    R.color.v2_warning,
                ),
            )
        }

        // 筛选
        val filterRow = V2.horizontalScroll(this)
        val chips = V2.row(this)
        AlertRules.FILTERS.forEach { item ->
            chips.addView(V2.chip(this, item, filter == item) {
                filter = item
                render()
            })
            chips.addView(V2.space(this, 8f))
        }
        filterRow.addView(chips)
        root.addView(filterRow)

        // 全部已读
        val actionRow = V2.row(this)
        actionRow.setPadding(0, V2.dp(this, 4f), 0, V2.dp(this, 8f))
        actionRow.addView(V2.caption(this, "共 " + AlertStore.list(AlertRules.FILTER_ALL).size + " 条"))
        actionRow.addView(V2.space(this, 12f))
        actionRow.addView(V2.chip(this, "全部已读", false) {
            val unreadIds = AlertStore.list(AlertRules.FILTER_ALL).filter { !it.read }.map { it.eventId }
            AlertStore.markAllRead()
            // S20：先落本地已读 + 持久化入队，再批量 ack（失败保留待重试）
            AckQueue.enqueue(this, unreadIds)
            render()
            flushAckQueue()
        })
        actionRow.addView(V2.space(this, 8f))
        actionRow.addView(V2.chip(this, "通知设置", false) {
            startActivity(NotificationSettingsActivity.intent(this))
        })
        root.addView(actionRow)

        val events = AlertStore.list(filter)
        if (events.isEmpty()) {
            val empty = V2.card(this)
            empty.addView(V2.h2(this, "暂无告警"))
            empty.addView(
                V2.body(
                    this,
                    "夜间连接 WiFi、进入认证门户、答题结果、设备离线等事件会显示在这里。" +
                        "若长时间无告警，请检查通知权限/服务器连接（服务端事件接口接入后自动生效）。",
                ),
            )
            root.addView(empty)
        } else {
            events.forEach { event -> root.addView(eventCard(event)) }
        }
        return page
    }

    private fun eventCard(event: AlertEvent): View {
        val card = V2.card(this)
        val top = V2.row(this)
        if (!event.read) {
            top.addView(V2.text(this, "●", 10f, V2.color(this, R.color.v2_brand)))
            top.addView(V2.space(this, 6f))
        }
        top.addView(
            V2.pill(
                this,
                when (event.severity.lowercase()) {
                    AlertRules.SEVERITY_HIGH -> "高"
                    AlertRules.SEVERITY_LOW -> "低"
                    else -> "中"
                },
                when (event.severity.lowercase()) {
                    AlertRules.SEVERITY_HIGH -> R.color.v2_danger
                    AlertRules.SEVERITY_LOW -> R.color.v2_text_3
                    else -> R.color.v2_warning
                },
                R.color.v2_bg,
            ),
        )
        top.addView(V2.space(this, 8f))
        val title = V2.text(
            this,
            event.title,
            15f,
            V2.color(this, R.color.v2_text_1),
            bold = !event.read,
        )
        top.addView(title, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        top.addView(V2.caption(this, formatTime(event.tsSeconds)))
        card.addView(top)
        card.addView(V2.body(this, event.body))
        if (event.deviceId.isNotBlank()) {
            card.addView(V2.caption(this, "设备：" + event.deviceId))
        }
        card.isClickable = true
        card.setOnClickListener {
            if (!event.read) {
                AlertStore.markRead(event.eventId)
                AckQueue.enqueue(this, listOf(event.eventId))
                render()
                flushAckQueue()
            }
        }
        return card
    }

    /**
     * S20：刷新已读 ack 队列。逐条处理、单条失败继续后续；401 暂停保留队列；本轮最多 50 条，
     * 剩余下次重试；结束时按结果汇总提示（不再首个失败即丢后续/仅 30 条）。
     */
    private fun flushAckQueue() {
        if (DemoV2Data.isDemoMode || DemoV2Data.demoSession) return
        lifecycleScope.launch {
            val pending = AckQueue.all(this@AlertCenterActivity)
            if (pending.isEmpty()) return@launch
            val (batch, _) = EventSyncRules.AckQueueRules.takeBatch(pending, limit = 50)
            var failed = 0
            var unauthorized = false
            for (eventId in batch) {
                try {
                    V2RealRepository.ackEvent(eventId)
                    AckQueue.remove(this@AlertCenterActivity, eventId)
                } catch (e: ApiException) {
                    if (e.kind == ApiErrorKind.UNAUTHORIZED) {
                        unauthorized = true
                        break
                    }
                    failed++
                } catch (_: Exception) {
                    failed++
                }
            }
            val remaining = AckQueue.all(this@AlertCenterActivity)
            if (unauthorized) {
                handleSessionExpired()
                return@launch
            }
            val notice = when {
                remaining.isNotEmpty() && failed > 0 -> "云端已读同步失败 " + failed + " 条，已保留待重试（本地已读）"
                remaining.isNotEmpty() -> "已同步部分已读，剩余 " + remaining.size + " 条待重试"
                failed > 0 -> "云端已读同步失败 " + failed + " 条，已保留待重试（本地已读）"
                else -> null
            }
            if (notice != null) V2.toast(this@AlertCenterActivity, notice)
        }
    }

    /** S14/S20：告警页遇到 401（事件同步或 ack）→ 清账号缓存/会话 → 强制回登录页（不自动 goMain）。 */
    private fun handleSessionExpired() {
        DemoV2Data.demoSession = false
        DemoV2Data.realDevices = emptyList()
        DemoV2Data.realSummary = null
        DemoV2Data.realSummaryError = null
        DemoV2Data.realRecords.clear()
        AlertStore.clear()
        AlertPrefs.resetEventCursor(this)
        AckQueue.clear(this)
        V2RealRepository.logout(this)
        startActivity(
            Intent(this, LoginActivity::class.java).apply {
                putExtra(MainActivity.EXTRA_FORCE_LOGIN, true)
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        finish()
    }

    private fun backBar(title: String): View {
        val row = V2.row(this)
        row.setPadding(0, V2.dp(this, 4f), 0, V2.dp(this, 4f))
        val back = V2.text(this, "‹ 返回", 15f, V2.color(this, R.color.v2_brand), bold = true)
        back.setPadding(0, V2.dp(this, 8f), V2.dp(this, 8f), V2.dp(this, 8f))
        back.isClickable = true
        back.setOnClickListener { finish() }
        row.addView(back)
        row.addView(V2.caption(this, title))
        return row
    }

    private fun formatTime(seconds: Long): String {
        if (seconds <= 0L) return "刚刚"
        val date = Date(seconds * 1000L)
        val pattern = if (System.currentTimeMillis() - date.time < 24L * 3600 * 1000) "HH:mm" else "MM-dd HH:mm"
        return SimpleDateFormat(pattern, Locale.getDefault()).format(date)
    }

    companion object {
        fun intent(context: Context): Intent = Intent(context, AlertCenterActivity::class.java)
    }
}
