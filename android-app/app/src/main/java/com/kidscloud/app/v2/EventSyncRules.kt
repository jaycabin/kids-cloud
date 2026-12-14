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

    // ------------------------------------------------------------------
    // S14：事件同步错误分类（不再吞 401/429/5xx/网络）
    // ------------------------------------------------------------------
    enum class EventSyncError {
        UNAUTHORIZED,
        RATE_LIMITED,
        SERVER,
        NETWORK,
        TLS,
        BAD_RESPONSE,
        OTHER,
    }

    data class EventSyncOutcome(
        val page: EventPage,
        val error: EventSyncError? = null,
        val message: String? = null,
    )

    /** 由 ApiException.kind.name 映射（保持纯逻辑可单测；401 需上交会话层）。 */
    fun errorFor(kindName: String?): EventSyncError = when (kindName?.uppercase()) {
        "UNAUTHORIZED" -> EventSyncError.UNAUTHORIZED
        "RATE_LIMITED" -> EventSyncError.RATE_LIMITED
        "SERVER_ERROR" -> EventSyncError.SERVER
        "NETWORK", "TIMEOUT" -> EventSyncError.NETWORK
        "TLS" -> EventSyncError.TLS
        "BAD_RESPONSE" -> EventSyncError.BAD_RESPONSE
        else -> EventSyncError.OTHER
    }

    /** 给家长的同步失败提示（null=成功，不提示）。 */
    fun notice(error: EventSyncError?): String? = when (error) {
        null -> null
        EventSyncError.UNAUTHORIZED -> "登录已失效，请重新登录"
        EventSyncError.RATE_LIMITED -> "告警同步过于频繁，请稍后重试"
        EventSyncError.SERVER -> "告警服务暂时不可用，稍后自动重试"
        EventSyncError.NETWORK -> "网络不可用，告警同步稍后重试"
        EventSyncError.TLS -> "TLS 证书校验失败，无法同步告警"
        EventSyncError.BAD_RESPONSE -> "告警响应异常，稍后重试"
        EventSyncError.OTHER -> "告警同步失败，稍后重试"
    }

    /** S20：持久化 ack 队列的合并/分批纯逻辑（去重、保序、上限）。 */
    object AckQueueRules {
        const val MAX_QUEUE = 500

        fun merge(existing: List<String>, incoming: List<String>): List<String> =
            (existing + incoming)
                .map { it.trim() }
                .filter { it.isNotBlank() }
                .distinct()
                .take(MAX_QUEUE)

        /** 取一批处理；返回 (本批, 剩余待重试)。 */
        fun takeBatch(queue: List<String>, limit: Int = 50): Pair<List<String>, List<String>> {
            val safeLimit = limit.coerceAtLeast(1)
            return queue.take(safeLimit) to queue.drop(safeLimit)
        }
    }
}
