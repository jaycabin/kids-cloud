package com.kidscloud.app.v2

/** 事件补齐响应（T50b：`GET /api/events?since=` → `{events,next_since}`）。 */
data class EventPage(
    val events: List<AlertEvent>,
    val nextSince: String?,
    /** T58：同页还有更多（按 next_since 继续拉取）。 */
    val hasMore: Boolean = false,
)

/** 家长云端动作响应（T50b：`POST /api/device/actions`）。 */
data class DeviceActionAck(
    val ok: Boolean,
    val commandId: String,
    val status: String,
    val published: Boolean,
)
