package com.kidscloud.app.v2

import org.json.JSONObject

/**
 * 解析 `GET /api/telemetry/summary?days=`（T50b bind-api 字段清单 §3）。
 *
 * 返回不可信/字段缺失 → 使用 0/空列表（页面显示真实空态，不伪造）。
 * 若后端后续在 totals 或根返回 apps/categories（秒数），一并解析用于分应用/类别展示。
 */
object TelemetryParser {

    fun parseSummary(raw: String): TelemetrySummary? {
        val json = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return null
        }
        val days = json.optInt("range_days", json.optInt("rangeDays", 7)).coerceIn(1, 30)
        val totalsJson = json.optJSONObject("totals")
        val totals = TelemetryTotals(
            rxBytes = totalsJson?.optLong("traffic_rx_bytes", 0L) ?: 0L,
            txBytes = totalsJson?.optLong("traffic_tx_bytes", 0L) ?: 0L,
            onlineMinutes = totalsJson?.optInt("online_minutes", 0) ?: 0,
            eventCount = totalsJson?.optInt("event_count", 0) ?: 0,
        )
        val daily = ArrayList<TelemetryDaily>()
        json.optJSONArray("daily")?.let { array ->
            for (index in 0 until array.length()) {
                val item = array.optJSONObject(index) ?: continue
                val day = item.optString("day")
                val deviceId = item.optString("device_id")
                if (day.isBlank() || deviceId.isBlank()) continue
                daily.add(
                    TelemetryDaily(
                        day = day,
                        deviceId = deviceId,
                        rxBytes = item.optLong("traffic_rx_bytes", 0L),
                        txBytes = item.optLong("traffic_tx_bytes", 0L),
                        onlineMinutes = item.optInt("online_minutes", 0),
                        eventCount = item.optInt("event_count", 0),
                    ),
                )
            }
        }
        val devices = ArrayList<TelemetryDevice>()
        json.optJSONArray("devices")?.let { array ->
            for (index in 0 until array.length()) {
                val item = array.optJSONObject(index) ?: continue
                val deviceId = item.optString("device_id")
                if (deviceId.isBlank()) continue
                devices.add(
                    TelemetryDevice(
                        deviceId = deviceId,
                        rxBytes = item.optLong("traffic_rx_bytes", 0L),
                        txBytes = item.optLong("traffic_tx_bytes", 0L),
                        onlineMinutes = item.optInt("online_minutes", 0),
                        eventCount = item.optInt("event_count", 0),
                    ),
                )
            }
        }
        val apps = parseSecondsMap(json.optJSONObject("apps") ?: totalsJson?.optJSONObject("apps"))
        val categories = parseSecondsMap(json.optJSONObject("categories") ?: totalsJson?.optJSONObject("categories"))
        return TelemetrySummary(days, totals, daily, devices, apps, categories)
    }

    /** app/category → 秒；兼容 {key:seconds} 或 {key:{seconds:...}}。 */
    private fun parseSecondsMap(json: JSONObject?): Map<String, Long> {
        if (json == null) return emptyMap()
        val result = LinkedHashMap<String, Long>()
        val keys = json.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val value = json.opt(key)
            val seconds = when (value) {
                is Number -> value.toLong()
                is JSONObject -> value.optLong("seconds", value.optLong("online_seconds", 0L))
                else -> 0L
            }
            if (seconds > 0L) result[key] = seconds
        }
        return result
    }
}
