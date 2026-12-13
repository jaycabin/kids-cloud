package com.kidscloud.app.v2

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/**
 * 本地告警存储（SharedPreferences JSON，最多保留 200 条；按 eventId 去重）。
 *
 * 设计：服务端 `GET /api/events?since=` / MQTT `usr/{uid}/events` 均可能补发同一事件，
 * 本地以 eventId 幂等；无服务端接口时仍可展示已收到的事件，空态由页面处理。
 */
object AlertStore {

    private const val PREFS = "kids_alerts"
    private const val KEY_ALERTS = "alerts_json"
    private const val MAX_ALERTS = 200

    private var prefs: SharedPreferences? = null
    private val listeners = linkedSetOf<() -> Unit>()
    private val lock = Any()

    fun init(context: Context) {
        synchronized(lock) {
            if (prefs == null) {
                prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            }
        }
    }

    /** 收到事件：去重后入库；返回 true 表示新事件（用于通知/红点）。 */
    fun add(event: AlertEvent): Boolean = synchronized(lock) {
        val current = loadLocked()
        val existing = current.firstOrNull { it.eventId == event.eventId }
        if (existing != null) {
            // T58：云端 acked 可把本地未读升级为已读（不会把已读改回未读）。
            if (EventSyncRules.effectiveRead(existing.read, event.read) && !existing.read) {
                saveLocked(current.map { if (it.eventId == event.eventId) it.copy(read = true) else it })
                notifyListeners()
            }
            return false
        }
        val next = (listOf(event) + current).take(MAX_ALERTS)
        saveLocked(next)
        notifyListeners()
        true
    }

    fun list(filter: String = AlertRules.FILTER_ALL): List<AlertEvent> = synchronized(lock) {
        loadLocked().filter { AlertRules.matches(filter, it) }
    }

    fun unreadCount(): Int = synchronized(lock) { loadLocked().count { !it.read } }

    fun markRead(eventId: String) {
        synchronized(lock) {
            val current = loadLocked()
            if (current.none { it.eventId == eventId && !it.read }) return
            saveLocked(current.map { if (it.eventId == eventId) it.copy(read = true) else it })
            notifyListeners()
        }
    }

    fun markAllRead() {
        synchronized(lock) {
            val current = loadLocked()
            if (current.none { !it.read }) return
            saveLocked(current.map { it.copy(read = true) })
            notifyListeners()
        }
    }

    fun clear() {
        synchronized(lock) {
            prefs?.edit()?.remove(KEY_ALERTS)?.apply()
            notifyListeners()
        }
    }

    fun addListener(listener: () -> Unit) {
        synchronized(lock) { listeners.add(listener) }
    }

    fun removeListener(listener: () -> Unit) {
        synchronized(lock) { listeners.remove(listener) }
    }

    private fun notifyListeners() {
        val snapshot = listeners.toList()
        snapshot.forEach { runCatching { it() } }
    }

    private fun loadLocked(): List<AlertEvent> {
        val raw = prefs?.getString(KEY_ALERTS, null) ?: return emptyList()
        return try {
            val array = JSONArray(raw)
            (0 until array.length()).mapNotNull { index ->
                val obj = array.optJSONObject(index) ?: return@mapNotNull null
                AlertEvent(
                    eventId = obj.optString("event_id"),
                    deviceId = obj.optString("device_id"),
                    type = obj.optString("type"),
                    severity = obj.optString("severity", AlertRules.SEVERITY_NORMAL),
                    tsSeconds = obj.optLong("ts", 0L),
                    title = obj.optString("title"),
                    body = obj.optString("body"),
                    childName = obj.optString("child_name").ifBlank { null },
                    read = obj.optBoolean("read", false),
                )
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun saveLocked(events: List<AlertEvent>) {
        val array = JSONArray()
        events.forEach { event ->
            array.put(
                JSONObject()
                    .put("event_id", event.eventId)
                    .put("device_id", event.deviceId)
                    .put("type", event.type)
                    .put("severity", event.severity)
                    .put("ts", event.tsSeconds)
                    .put("title", event.title)
                    .put("body", event.body)
                    .put("child_name", event.childName ?: "")
                    .put("read", event.read),
            )
        }
        prefs?.edit()?.putString(KEY_ALERTS, array.toString())?.apply()
    }
}
