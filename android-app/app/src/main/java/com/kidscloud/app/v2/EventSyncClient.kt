package com.kidscloud.app.v2

import android.content.Context
import com.kidscloud.app.net.ApiException
import kotlinx.coroutines.CancellationException

/**
 * 告警事件补齐客户端（T50b/T58：GET /api/events?since=ISO&limit=，家长 JWT）。
 *
 * S14：不再把所有异常吞成空页——按类型返回 [EventSyncRules.EventSyncOutcome]：
 *  - 401 → UNAUTHORIZED（由 MainActivity 上交会话层 handleUnauthorized，清 token/回登录）；
 *  - 429 → RATE_LIMITED；5xx → SERVER；网络/超时 → NETWORK；TLS/解析异常分别归类；
 *  - 分页中后续页失败时保留已成功页（cursor 可前进），同时带上错误供 UI 提示/重试。
 *
 * 离线/无 token 时返回空页+错误（页面空态，不伪造）；AlertStore 按 eventId 去重，
 * read 取云端 acked（本地已读优先）。
 */
class EventSyncClient(private val context: Context) {

    suspend fun fetch(sinceIso: String?): EventPage = fetchOutcome(sinceIso).page

    suspend fun fetchOutcome(sinceIso: String?): EventSyncRules.EventSyncOutcome {
        V2RealRepository.init(context)
        val pages = ArrayList<EventPage>()
        var since = sinceIso
        for (pageIndex in 0 until 5) {
            val page = try {
                V2RealRepository.events(since, limit = 100)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                return failure(pages, EventSyncRules.errorFor(e.kind.name), e.userMessage)
            } catch (e: Exception) {
                return failure(pages, EventSyncRules.EventSyncError.OTHER, e.message ?: "网络异常")
            }
            pages.add(page)
            if (!EventSyncRules.shouldRequestNext(page.hasMore, pageIndex, maxPages = 5)) break
            val next = page.nextSince
            if (next.isNullOrBlank()) break
            since = next
        }
        if (pages.isEmpty()) return EventSyncRules.EventSyncOutcome(EventPage(emptyList(), null, false))
        return EventSyncRules.EventSyncOutcome(EventSyncRules.mergePages(pages))
    }

    private fun failure(
        pages: List<EventPage>,
        error: EventSyncRules.EventSyncError,
        message: String?,
    ): EventSyncRules.EventSyncOutcome {
        val page = if (pages.isEmpty()) EventPage(emptyList(), null, false) else EventSyncRules.mergePages(pages)
        return EventSyncRules.EventSyncOutcome(page, error, message)
    }
}
