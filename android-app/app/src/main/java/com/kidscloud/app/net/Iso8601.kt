package com.kidscloud.app.net

import java.util.GregorianCalendar
import java.util.TimeZone

/**
 * ISO8601 时间解析（S10）：必须带显式时区（Z 或 ±HH:MM/±HHMM）。
 *
 * 旧实现忽略时区、固定按 UTC，`+08:00` 会偏差 8 小时导致 token 过期判断错误。
 * 这里按偏移换算 UTC：epoch = UTC(local fields) - offset；无时区/非法输入 fail-closed 返回 0。
 * 纯 JVM 实现（不依赖 Android/java.time desugar），JVM 单测覆盖。
 */
object Iso8601 {

    private val REGEX = Regex(
        "^(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d{1,9}))?(Z|z|[+-]\\d{2}:?\\d{2})$",
    )

    fun parseEpochMs(iso: String?): Long {
        if (iso.isNullOrBlank()) return 0L
        val match = REGEX.matchEntire(iso.trim()) ?: return 0L
        return try {
            val groups = match.groupValues
            val year = groups[1].toInt()
            val month = groups[2].toInt()
            val day = groups[3].toInt()
            val hour = groups[4].toInt()
            val minute = groups[5].toInt()
            val second = groups[6].toInt()
            val fraction = groups[7]
            val zone = groups[8]
            if (month !in 1..12 || day !in 1..31 || hour !in 0..23 || minute !in 0..59 || second !in 0..59) {
                return 0L
            }
            val offsetMinutes = when {
                zone == "Z" || zone == "z" -> 0
                else -> {
                    val sign = if (zone.startsWith("-")) -1 else 1
                    val digits = zone.substring(1).replace(":", "")
                    if (digits.length != 4 || digits.any { !it.isDigit() }) return 0L
                    val offHours = digits.substring(0, 2).toInt()
                    val offMinutes = digits.substring(2, 4).toInt()
                    if (offHours !in 0..14 || offMinutes !in 0..59) return 0L
                    sign * (offHours * 60 + offMinutes)
                }
            }
            val calendar = GregorianCalendar(TimeZone.getTimeZone("UTC")).apply {
                isLenient = false
                clear()
                set(year, month - 1, day, hour, minute, second)
            }
            val millis = when {
                fraction.isEmpty() -> 0
                else -> fraction.take(3).padEnd(3, '0').toInt()
            }
            calendar.timeInMillis + millis - offsetMinutes * 60_000L
        } catch (_: Exception) {
            0L
        }
    }
}
