package com.kidscloud.app.v2

import android.content.Context

/**
 * S20：已读 ack 的本地持久化重试队列（SharedPreferences，不含敏感数据）。
 *
 * “全部已读/单条已读”先落本地已读并入队；批量 ack 逐条处理，某条失败不丢弃后续，
 * 失败/401 暂停的条目保留在队列，下次打开告警中心或再次操作时重试。
 * 队列内容是服务端 event_id（非凭据）；登录页/登出（S05）时清空。
 */
object AckQueue {

    private const val PREFS = "kids_ack_queue"
    private const val KEY_PENDING = "pending_event_ids"

    private fun prefs(ctx: Context) =
        ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun all(ctx: Context): List<String> =
        prefs(ctx).getString(KEY_PENDING, null).orEmpty()
            .split('\n')
            .map { it.trim() }
            .filter { it.isNotBlank() }
            .distinct()

    fun enqueue(ctx: Context, eventIds: List<String>) {
        val merged = EventSyncRules.AckQueueRules.merge(all(ctx), eventIds)
        save(ctx, merged)
    }

    fun remove(ctx: Context, eventId: String) {
        save(ctx, all(ctx).filterNot { it == eventId })
    }

    fun clear(ctx: Context) {
        prefs(ctx).edit().remove(KEY_PENDING).apply()
    }

    private fun save(ctx: Context, ids: List<String>) {
        prefs(ctx).edit().putString(KEY_PENDING, ids.joinToString("\n")).apply()
    }
}
