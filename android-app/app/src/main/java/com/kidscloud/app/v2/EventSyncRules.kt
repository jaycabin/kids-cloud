package com.kidscloud.app.v2

/**
 * 事件分页/已读映射纯逻辑（T58：GET /api/events 返回 has_more/next_since；POST /api/events/{id}/ack）。
 *
 * 供 EventSyncClient / AlertCenter 复用，JVM 单测覆盖（EventSyncRulesTest）。
 */
object EventSyncRules {

    /** 合并多页事件：按 eventId 去重（保留先出现/已读优先），nextSince 取最后非空，hasMore 取最后一页。 */
    fun mergePages(pages: List<EventPage>): EventPage {
        val seen = LinkedHashMap<String, AlertEvent>()
        pages.forEach { page ->
            page.events.forEach { event ->
                val existing = seen[event.eventId]
                seen[event.eventId] = when {
                    existing == null -> event
                    existing.read || !event.read -> existing
                    else -> event
                }
            }
        }
        val nextSince = pages.asReversed().firstNotNullOfOrNull { it.nextSince }
        return EventPage(
            events = seen.values.toList(),
            nextSince = nextSince,
            hasMore = pages.lastOrNull()?.hasMore == true,
        )
    }

    /** 是否继续拉下一页（最多 maxPages，防止异常服务端无限 has_more）。 */
    fun shouldRequestNext(hasMore: Boolean, pageIndex: Int, maxPages: Int = 5): Boolean =
        hasMore && pageIndex + 1 < maxPages

    /** 本地已读优先；云端 acked 只能把未读升级为已读，不会把已读改回未读。 */
    fun effectiveRead(localRead: Boolean, remoteAcked: Boolean): Boolean = localRead || remoteAcked

    /** 已读同步结果（用于埋点/Toast 降级说明）。 */
    enum class AckMode { CLOUD, LOCAL_FALLBACK }

    fun ackMode(remoteSuccess: Boolean): AckMode =
        if (remoteSuccess) AckMode.CLOUD else AckMode.LOCAL_FALLBACK
}
