package com.kidscloud.app.v2

/**
 * 告警事件模型（契约 docs/02 v1.8 `usr/{uid}/events`，payload 与设备 `kids/{id}/event` 同构）。
 *
 * 纯逻辑模型 + 规则（JVM 单测：AlertRulesTest）；JSON 解析见 AlertParser（Android org.json）。
 */
data class AlertEvent(
    val eventId: String,
    val deviceId: String,
    val type: String,
    val severity: String,
    val tsSeconds: Long,
    val title: String,
    val body: String,
    val childName: String? = null,
    val read: Boolean = false,
)

/** 通知/免打扰/去重/筛选规则（纯函数）。 */
object AlertRules {

    const val TYPE_WIFI_CONNECT = "wifi.connect"
    const val TYPE_NIGHT_CONNECT = "night.connect"
    const val TYPE_PORTAL_ENTER = "portal.enter"
    const val TYPE_EXAM_START = "exam.start"
    const val TYPE_EXAM_PASS = "exam.pass"
    const val TYPE_EXAM_FAIL = "exam.fail"
    const val TYPE_UNLOCK_EXPIRE = "unlock.expire"
    const val TYPE_DEVICE_OFFLINE = "device.offline"
    const val TYPE_DEVICE_ONLINE = "device.online"
    const val TYPE_NET_BLOCK = "net.block"
    const val TYPE_APP_BLOCK = "app_block"

    const val SEVERITY_HIGH = "high"
    const val SEVERITY_NORMAL = "normal"
    const val SEVERITY_LOW = "low"

    const val FILTER_ALL = "全部"
    const val FILTER_NIGHT = "夜间"
    const val FILTER_PORTAL = "门户"
    const val FILTER_EXAM = "答题"
    const val FILTER_OFFLINE = "离线"

    val FILTERS: List<String> = listOf(FILTER_ALL, FILTER_NIGHT, FILTER_PORTAL, FILTER_EXAM, FILTER_OFFLINE)

    /**
     * S15：服务端缺 event_id 时的本地兜底 id。
     * 不能用 device|type|ts/600（10 分钟桶会让同设备同类型的不同事件被去重丢弃）；
     * 这里用精确秒 + data 指纹（由调用方对 data 做规范化哈希）；指纹为空时退化为精确秒。
     */
    fun fallbackEventId(deviceId: String, type: String, tsSeconds: Long, dataFingerprint: String = ""): String {
        val base = deviceId + "|" + type + "|" + tsSeconds
        return if (dataFingerprint.isBlank()) base else base + "|" + dataFingerprint
    }

    fun titleFor(type: String): String = when (type) {
        TYPE_NIGHT_CONNECT -> "深夜连接 WiFi"
        TYPE_WIFI_CONNECT -> "设备连接 WiFi"
        TYPE_PORTAL_ENTER -> "进入上网认证门户"
        TYPE_EXAM_START -> "开始答题"
        TYPE_EXAM_PASS -> "答题通过"
        TYPE_EXAM_FAIL -> "答题未通过"
        TYPE_UNLOCK_EXPIRE -> "答题解锁到期"
        TYPE_DEVICE_OFFLINE -> "设备离线"
        TYPE_DEVICE_ONLINE -> "设备上线"
        TYPE_NET_BLOCK -> "执行断网"
        TYPE_APP_BLOCK -> "应用被阻断"
        else -> "家庭网络提醒"
    }

    fun bodyFor(type: String, deviceName: String?, mac: String?): String {
        val target = deviceName?.takeIf { it.isNotBlank() }
            ?: mac?.takeIf { it.isNotBlank() }
            ?: "孩子设备"
        return when (type) {
            TYPE_NIGHT_CONNECT -> "$target 在深夜连接了 WiFi，请关注孩子作息"
            TYPE_WIFI_CONNECT -> "$target 已连接 WiFi"
            TYPE_PORTAL_ENTER -> "$target 打开了上网认证页"
            TYPE_EXAM_START -> "$target 开始答题"
            TYPE_EXAM_PASS -> "$target 答题通过，已获得临时上网时间"
            TYPE_EXAM_FAIL -> "$target 答题未通过，可稍后重试"
            TYPE_UNLOCK_EXPIRE -> "$target 的答题解锁已到期"
            TYPE_DEVICE_OFFLINE -> "$target 已离线"
            TYPE_DEVICE_ONLINE -> "$target 已上线"
            TYPE_NET_BLOCK -> "$target 已被断网"
            TYPE_APP_BLOCK -> "$target 的应用访问已被阻断"
            else -> "$target 有新的网络事件"
        }
    }

    fun severityFor(type: String): String = when (type) {
        TYPE_NIGHT_CONNECT -> SEVERITY_HIGH
        TYPE_DEVICE_OFFLINE -> SEVERITY_LOW
        else -> SEVERITY_NORMAL
    }

    fun severityRank(severity: String): Int = when (severity.lowercase()) {
        SEVERITY_HIGH -> 2
        SEVERITY_NORMAL -> 1
        else -> 0
    }

    fun isExamType(type: String): Boolean =
        type == TYPE_EXAM_START || type == TYPE_EXAM_PASS || type == TYPE_EXAM_FAIL || type == TYPE_UNLOCK_EXPIRE

    fun isOfflineType(type: String): Boolean =
        type == TYPE_DEVICE_OFFLINE || type == TYPE_DEVICE_ONLINE

    fun matches(filter: String, event: AlertEvent): Boolean = when (filter) {
        FILTER_ALL -> true
        FILTER_NIGHT -> event.type == TYPE_NIGHT_CONNECT
        FILTER_PORTAL -> event.type == TYPE_PORTAL_ENTER
        FILTER_EXAM -> isExamType(event.type)
        FILTER_OFFLINE -> isOfflineType(event.type)
        else -> true
    }

    /** 去重 key：优先服务端 event_id；缺失时按 设备+类型+10 分钟窗口 兜底。 */
    fun dedupeKey(event: AlertEvent): String =
        event.eventId.ifBlank { event.deviceId + "|" + event.type + "|" + (event.tsSeconds / 600) }

    /** 免打扰：支持跨零点（如 22:00–07:00）；minuteOfDay 为本地时间 0..1439。 */
    fun withinDnd(minuteOfDay: Int, enabled: Boolean, startMinute: Int, endMinute: Int): Boolean {
        if (!enabled) return false
        val m = ((minuteOfDay % 1440) + 1440) % 1440
        val s = ((startMinute % 1440) + 1440) % 1440
        val e = ((endMinute % 1440) + 1440) % 1440
        return when {
            s == e -> true // 起止相同视为全天免打扰（避免误配置静默丢告警时给出可预期行为）
            s < e -> m in s until e
            else -> m >= s || m < e
        }
    }

    /** 是否允许发系统通知（类型订阅 + 免打扰 + 高优先级例外策略由产品决定：默认免打扰全部静默）。 */
    fun shouldNotify(
        event: AlertEvent,
        nowMinute: Int,
        dndEnabled: Boolean,
        dndStartMinute: Int,
        dndEndMinute: Int,
        notifyNight: Boolean,
        notifyPortal: Boolean,
        notifyExam: Boolean,
        notifyOffline: Boolean,
        notifyOther: Boolean,
    ): Boolean {
        val enabledForType = when {
            event.type == TYPE_NIGHT_CONNECT -> notifyNight
            event.type == TYPE_PORTAL_ENTER -> notifyPortal
            isExamType(event.type) -> notifyExam
            isOfflineType(event.type) -> notifyOffline
            else -> notifyOther
        }
        if (!enabledForType) return false
        return !withinDnd(nowMinute, dndEnabled, dndStartMinute, dndEndMinute)
    }
}
