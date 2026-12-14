package com.kidscloud.app.v2

import android.content.Context
import android.content.SharedPreferences

/**
 * 告警/通知本地设置（SharedPreferences；不含任何敏感数据）。
 *
 * 默认值：免打扰开启（22:00–07:00），全部告警类型开启；首次申请通知权限记录 asked 标记。
 */
object AlertPrefs {

    private const val PREFS = "kids_alert_prefs"
    private const val KEY_DND_ENABLED = "dnd_enabled"
    private const val KEY_DND_START = "dnd_start_minute"
    private const val KEY_DND_END = "dnd_end_minute"
    private const val KEY_NOTIFY_NIGHT = "notify_night"
    private const val KEY_NOTIFY_PORTAL = "notify_portal"
    private const val KEY_NOTIFY_EXAM = "notify_exam"
    private const val KEY_NOTIFY_OFFLINE = "notify_offline"
    private const val KEY_NOTIFY_OTHER = "notify_other"
    private const val KEY_PERMISSION_ASKED = "notification_permission_asked"
    private const val KEY_LAST_EVENT_SINCE = "last_event_since_iso"

    const val DEFAULT_DND_START = 22 * 60
    const val DEFAULT_DND_END = 7 * 60

    private fun prefs(ctx: Context): SharedPreferences =
        ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun dndEnabled(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_DND_ENABLED, true)
    fun dndStartMinute(ctx: Context): Int = prefs(ctx).getInt(KEY_DND_START, DEFAULT_DND_START)
    fun dndEndMinute(ctx: Context): Int = prefs(ctx).getInt(KEY_DND_END, DEFAULT_DND_END)

    fun setDnd(ctx: Context, enabled: Boolean, startMinute: Int, endMinute: Int) {
        prefs(ctx).edit()
            .putBoolean(KEY_DND_ENABLED, enabled)
            .putInt(KEY_DND_START, normalize(startMinute))
            .putInt(KEY_DND_END, normalize(endMinute))
            .apply()
    }

    fun notifyNight(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_NOTIFY_NIGHT, true)
    fun notifyPortal(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_NOTIFY_PORTAL, true)
    fun notifyExam(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_NOTIFY_EXAM, true)
    fun notifyOffline(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_NOTIFY_OFFLINE, true)
    fun notifyOther(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_NOTIFY_OTHER, true)

    fun setNotifyType(ctx: Context, key: String, value: Boolean) {
        val prefKey = when (key) {
            "night" -> KEY_NOTIFY_NIGHT
            "portal" -> KEY_NOTIFY_PORTAL
            "exam" -> KEY_NOTIFY_EXAM
            "offline" -> KEY_NOTIFY_OFFLINE
            else -> KEY_NOTIFY_OTHER
        }
        prefs(ctx).edit().putBoolean(prefKey, value).apply()
    }

    fun permissionAsked(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_PERMISSION_ASKED, false)

    /** 上次事件补齐的 ISO 时间（T50b next_since）；null=首次（服务端默认 24h）。 */
    fun lastEventSinceIso(ctx: Context): String? =
        prefs(ctx).getString(KEY_LAST_EVENT_SINCE, null)?.takeIf { it.isNotBlank() }

    fun setLastEventSinceIso(ctx: Context, sinceIso: String?) {
        if (!sinceIso.isNullOrBlank()) {
            prefs(ctx).edit().putString(KEY_LAST_EVENT_SINCE, sinceIso).apply()
        }
    }
    fun markPermissionAsked(ctx: Context) = prefs(ctx).edit().putBoolean(KEY_PERMISSION_ASKED, true).apply()

    /** S05：退出/换账号时清事件增量游标，避免把旧账号 last_since 用于新账号。 */
    fun resetEventCursor(ctx: Context) = prefs(ctx).edit().remove(KEY_LAST_EVENT_SINCE).apply()

    fun normalize(minuteOfDay: Int): Int = ((minuteOfDay % 1440) + 1440) % 1440

    fun formatMinute(minuteOfDay: Int): String {
        val m = normalize(minuteOfDay)
        return String.format("%02d:%02d", m / 60, m % 60)
    }
}
