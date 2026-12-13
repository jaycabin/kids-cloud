package com.kidscloud.app.mqtt

/**
 * MQTT 主题构造/解析（契约 §3.1 主题表）——**唯一**允许生成 kids 主题的地方。
 *
 * 契约硬约束（ACL `no_match = deny` + `deny_action = disconnect`）：
 *  - 只有三条精确主题：
 *      `kids/{device_id}/cmd`        （parent publish / device subscribe，QoS1，retain=false）
 *      `kids/{device_id}/cmd/result` （device publish / parent subscribe，QoS1，retain=false）
 *      `kids/{device_id}/status`     （device publish / parent subscribe，retain=true）
 *  - 禁止任何通配符订阅（`+` / `#`）、共享订阅、`$SYS` 主题；订阅必须是精确主题。
 *  - device_id 必须满足契约 §0 正则 `^[A-Za-z0-9_-]{3,64}$`，非法输入直接拒绝（fail-closed）。
 *
 * 纯函数（不依赖 Android），便于 JVM 单测。
 */
object TopicBuilder {

    const val ROOT: String = "kids"

    /** 云→APP 事件推送根主题（契约 v1.8：usr/{user_id}/events，仅本人可订阅）。 */
    const val USER_ROOT: String = "usr"

    private const val SUFFIX_CMD = "cmd"
    private const val SUFFIX_RESULT = "cmd/result"
    private const val SUFFIX_STATUS = "status"

    /** 与契约 §0 一致：device_id 只允许字母/数字/下划线/连字符，3–64 位。 */
    private val DEVICE_ID_REGEX = Regex("^[A-Za-z0-9_-]{3,64}$")

    private val USER_ID_REGEX = Regex("^[A-Za-z0-9_-]{3,64}$")

    /** APP 发布控制指令的主题（契约 §3.1）。 */
    fun cmdTopic(deviceId: String): String = buildTopic(deviceId, SUFFIX_CMD)

    /** APP 订阅执行回执的主题（契约 §3.1）。 */
    fun resultTopic(deviceId: String): String = buildTopic(deviceId, SUFFIX_RESULT)

    /** APP 订阅在线状态的 retained 主题（契约 §3.1）。 */
    fun statusTopic(deviceId: String): String = buildTopic(deviceId, SUFFIX_STATUS)

    /** APP 需要订阅的全部精确主题（status + cmd/result），顺序稳定便于日志/测试。 */
    fun subscribedTopics(deviceId: String): List<String> =
        listOf(statusTopic(deviceId), resultTopic(deviceId))

    /** APP 订阅云事件推送的主题（契约 v1.8 §3.1；仅允许本人 user_id）。 */
    fun userEventsTopic(userId: String): String {
        require(USER_ID_REGEX.matches(userId)) {
            "非法 user_id，拒绝构造事件主题（契约 §3.1：^[A-Za-z0-9_-]{3,64}$）"
        }
        return "$USER_ROOT/$userId/events"
    }

    /** 解析 usr 事件主题；非契约主题返回 null（调用方丢弃）。 */
    fun parseUserEvent(topic: String): String? {
        if (topic.indexOf('+') >= 0 || topic.indexOf('#') >= 0) return null
        val parts = topic.split('/')
        if (parts.size != 3 || parts[0] != USER_ROOT || parts[2] != "events") return null
        val userId = parts[1]
        return if (USER_ID_REGEX.matches(userId)) userId else null
    }

    private fun buildTopic(deviceId: String, suffix: String): String {
        require(DEVICE_ID_REGEX.matches(deviceId)) {
            "非法 device_id，拒绝构造 MQTT 主题（契约 §0：^[A-Za-z0-9_-]{3,64}$）"
        }
        return "$ROOT/$deviceId/$suffix"
    }

    /**
     * 解析收到的主题（只接受契约下行的 status / cmd/result；cmd 主题仅设备订阅，APP 收到应忽略）。
     * 非契约主题、含通配符、device_id 非法一律返回 null（调用方丢弃）。
     */
    fun parse(topic: String): DeviceTopic? {
        if (topic.indexOf('+') >= 0 || topic.indexOf('#') >= 0) return null
        val parts = topic.split('/')
        if (parts.size < 3 || parts[0] != ROOT) return null

        val deviceId = parts[1]
        if (!DEVICE_ID_REGEX.matches(deviceId)) return null

        return when {
            parts.size == 3 && parts[2] == SUFFIX_STATUS ->
                DeviceTopic(DeviceTopicKind.STATUS, deviceId)
            parts.size == 4 && parts[2] == "cmd" && parts[3] == "result" ->
                DeviceTopic(DeviceTopicKind.CMD_RESULT, deviceId)
            parts.size == 3 && parts[2] == SUFFIX_CMD ->
                DeviceTopic(DeviceTopicKind.CMD, deviceId)
            else -> null
        }
    }
}

enum class DeviceTopicKind {
    STATUS,
    CMD_RESULT,
    CMD,
}

data class DeviceTopic(val kind: DeviceTopicKind, val deviceId: String)
