package com.kidscloud.app.v2

import android.content.Context

/**
 * 告警事件补齐客户端（T50b/T58：GET /api/events?since=ISO&limit=，家长 JWT）。
 *
 * 离线/被杀期间事件，重新打开后从云端补齐；支持 has_more/next_since 分页（最多 5 页），
 * 接口未就绪/无 token 时返回空事件（页面空态，不伪造）；本地 AlertStore 按 eventId 去重，
 * read 取云端 acked（本地已读优先）。
 */
class EventSyncClient(private val context: Context) {

    suspend fun fetch(sinceIso: String?): EventPage {
        V2RealRepository.init(context)
        val pages = ArrayList<EventPage>()
        var since = sinceIso
        for (pageIndex in 0 until 5) {
            val page = runCatching {
                V2RealRepository.events(since, limit = 100)
            }.getOrElse { error ->
                return if (pages.isEmpty()) EventPage(emptyList(), null, false) else EventSyncRules.mergePages(pages)
            }
            pages.add(page)
            if (!EventSyncRules.shouldRequestNext(page.hasMore, pageIndex, maxPages = 5)) break
            val next = page.nextSince
            if (next.isNullOrBlank()) break
            since = next
        }
        if (pages.isEmpty()) return EventPage(emptyList(), null, false)
        return EventSyncRules.mergePages(pages)
    }
}
