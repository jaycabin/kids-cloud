package com.kidscloud.app.v2

import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

/**
 * 解析 MQTT `usr/{uid}/events` 与 `GET /api/events?since=` 事件（契约 docs/02 v1.8 §3.2/§6.5）。
 *
 * 信封：`{v,event_id,device_id,ts,type,severity,data:{mac,name}}`；
 * T50b HTTP 返回 `ts` 为 ISO 字符串、`acked` 表示云端已读 → 映射为本地 read。
 * 非法 payload 返回 null（丢弃，不崩溃）。
 */
object AlertParser {

    private val ISO_FORMATS = listOf(
        "yyyy-MM-dd'T'HH:mm:ss.SSSXXX",
        "yyyy-MM-dd'T'HH:mm:ssXXX",
        "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
        "yyyy-MM-dd'T'HH:mm:ss'Z'",
    )

    fun parse(raw: String): AlertEvent? {
        val json = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return null
        }
        val type = json.optString("type", json.optString("event_type", "")).trim()
        if (type.isBlank() || type.length > 64) return null
        val eventId = json.optString("event_id", json.optString("id", "")).trim()
        val deviceId = json.optString("device_id", "").trim()
        val ts = parseTimestamp(json.opt("ts"))
        val severity = normalizeSeverity(json.optString("severity", AlertRules.severityFor(type)))
        val data = json.optJSONObject("data")
        val name = data?.optString("name")?.takeIf { it.isNotBlank() }
        val mac = data?.optString("mac")?.takeIf { it.isNotBlank() }
        val title = json.optString("title", "").trim().ifBlank { AlertRules.titleFor(type) }
        val body = json.optString("body", "").trim().ifBlank { AlertRules.bodyFor(type, name, mac) }
        val acked = json.optBoolean("acked", false)
        // S15：兜底 id 用精确秒 + data 指纹，避免同设备/同类型 10 分钟内不同事件碰撞。
        val fallbackId = AlertRules.fallbackEventId(deviceId, type, ts, dataFingerprint(data))
        return AlertEvent(
            eventId = eventId.ifBlank { fallbackId },
            deviceId = deviceId,
            type = type,
            severity = severity,
            tsSeconds = ts,
            title = title,
            body = body,
            childName = name,
            read = acked,
        )
    }

    /** data 规范化指纹（键排序 + 字符串值；不依赖 JSON 键顺序），用于缺 event_id 时的兜底去重。 */
    private fun dataFingerprint(data: JSONObject?): String {
        if (data == null) return ""
        val keys = data.keys().asSequence().toList().sorted()
        if (keys.isEmpty()) return ""
        val canonical = keys.joinToString("&") { key -> key + "=" + data.opt(key)?.toString().orEmpty() }
        return Integer.toHexString(canonical.hashCode())
    }

    /** critical→high、warning→normal、info→low；未知默认 normal。 */
    fun normalizeSeverity(raw: String): String = when (raw.trim().lowercase()) {
        "critical", "high" -> AlertRules.SEVERITY_HIGH
        "warning", "normal", "warn" -> AlertRules.SEVERITY_NORMAL
        "info", "low" -> AlertRules.SEVERITY_LOW
        else -> AlertRules.SEVERITY_NORMAL
    }

    /** ts 可能是秒/毫秒数字，或 ISO 8601 字符串；解析失败返回 0。 */
    private fun parseTimestamp(value: Any?): Long {
        when (value) {
            is Number -> {
                val raw = value.toLong()
                return if (raw > 1_000_000_000_000L) raw / 1000L else raw
            }
            is String -> {
                val text = value.trim()
                if (text.isBlank()) return 0L
                text.toLongOrNull()?.let { raw -> return if (raw > 1_000_000_000_000L) raw / 1000L else raw }
                for (pattern in ISO_FORMATS) {
                    try {
                        val format = SimpleDateFormat(pattern, Locale.US).apply {
                            timeZone = TimeZone.getTimeZone("UTC")
                        }
                        val date = format.parse(text) ?: continue
                        return date.time / 1000L
                    } catch (_: Exception) {
                        // try next pattern
                    }
                }
            }
        }
        return 0L
    }
}
