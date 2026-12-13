package com.kidscloud.app.demo

import com.kidscloud.app.command.CommandResult
import com.kidscloud.app.mqtt.DeviceConnection
import com.kidscloud.app.mqtt.DeviceStatusEvent
import com.kidscloud.app.net.DeviceInfo
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 演示数据（仅 `demo` 构建变体使用；由 `BuildConfig.DEMO_MODE` 守卫）。
 *
 * 设计约束（安全）：
 *  - 全部数据在本地构造，**不包含真实域名、密钥、JWT、账号密码**；
 *  - 不访问网络、不读写 TokenStore、不连接 MQTT（见 [DemoRepository]）；
 *  - 指令按与 router-agent 相同的 action schema 在本地模拟成功，并更新内存状态与历史，
 *    便于无服务器/无硬件时演示「登录 → 设备列表 → 控制页 → 指令回执」完整界面。
 *
 * 纯内存单例；进程重启后恢复初始演示数据。
 */
data class DemoHistoryEntry(
    val atMs: Long,
    val action: String,
    val paramSummary: String,
    val code: Int,
    val message: String,
)

data class DemoDevice(
    val deviceId: String,
    val displayName: String,
    val role: String,                 // owner / member（与 bind-api 返回语义一致）
    val boundAtIso: String,
    val online: Boolean,
    val quizMode: Boolean,            // true = 答题模式开启（锁定）
    val quizRemainingMinutes: Int?,   // quiz.unlock / quiz.extend 后的剩余可解锁分钟
    val netBlocked: Boolean,          // true = 已断网（模拟）
    val netAllowedMinutes: Int?,      // net.allow 的分钟数；null = 不限时放行
    val whitelistCidr: String?,
    val history: List<DemoHistoryEntry>,
)

object DemoData {

    private const val ROLE_OWNER = "owner"
    private const val ROLE_MEMBER = "member"
    private const val MAX_HISTORY = 8

    private val lock = Any()

    /** 3 台演示设备：在线（答题模式锁定）/ 离线 / 在线（自由上网 + 限时放行 + 白名单）。 */
    private var devices: List<DemoDevice> = demoSeed()

    fun all(): List<DemoDevice> = synchronized(lock) { devices }

    fun device(deviceId: String): DemoDevice? = synchronized(lock) {
        devices.firstOrNull { it.deviceId == deviceId }
    }

    fun toDeviceInfo(device: DemoDevice): DeviceInfo = DeviceInfo(
        deviceId = device.deviceId,
        displayName = device.displayName,
        boundAtIso = device.boundAtIso,
        role = device.role,
    )

    /** 演示在线状态（retained status 语义；不涉及 MQTT）。 */
    fun statusEvent(deviceId: String, nowMs: Long = System.currentTimeMillis()): DeviceStatusEvent? =
        device(deviceId)?.let { device ->
            DeviceStatusEvent(
                deviceId = device.deviceId,
                online = device.online,
                firmware = "demo-firmware-1.0",
                deviceTsSeconds = nowMs / 1000L,
                receivedAtMs = nowMs,
            )
        }

    fun connection(deviceId: String): DeviceConnection = when {
        device(deviceId) == null -> DeviceConnection.UNKNOWN
        device(deviceId)?.online == true -> DeviceConnection.ONLINE
        else -> DeviceConnection.OFFLINE
    }

    /** 控制页顶部的演示状态摘要（人话，便于演示时讲解）。 */
    fun stateDescription(deviceId: String): String {
        val device = device(deviceId) ?: return "演示设备不存在"
        return buildString {
            append(if (device.online) "在线" else "离线（模拟）")
            append(if (device.quizMode) " · 答题模式开启（锁定）" else " · 答题模式关闭（自由上网）")
            device.quizRemainingMinutes?.let { append(" · 剩余解锁 $it 分钟") }
            if (device.netBlocked) {
                append(" · 网络：已断网（模拟）")
            } else {
                append(" · 网络：已放行（模拟")
                device.netAllowedMinutes?.let { append("，$it 分钟") } ?: append("，不限时")
                append("）")
            }
            device.whitelistCidr?.let { append(" · 白名单 $it") }
        }
    }

    /** 控制页的模拟操作历史（最近 5 条，倒序）。 */
    fun historyText(deviceId: String): String {
        val entries = device(deviceId)?.history.orEmpty().take(5)
        if (entries.isEmpty()) return "（暂无模拟操作）"
        val formatter = SimpleDateFormat("HH:mm:ss", Locale.getDefault())
        return entries.joinToString("\n") { entry ->
            val params = if (entry.paramSummary.isBlank()) "" else "(${entry.paramSummary})"
            "${formatter.format(Date(entry.atMs))} ${entry.action}$params → code=${entry.code} ${entry.message}"
        }
    }

    /**
     * 本地模拟执行一条指令（不联网），更新内存状态与历史并返回契约形态的 [CommandResult]。
     * 离线设备返回 1005（演示里由控制页禁用下发，正常不会走到）。
     */
    fun applyCommand(
        deviceId: String,
        action: String,
        params: JSONObject,
        commandId: String,
        nowMs: Long = System.currentTimeMillis(),
    ): CommandResult = synchronized(lock) {
        val index = devices.indexOfFirst { it.deviceId == deviceId }
        if (index < 0) {
            return@synchronized CommandResult(commandId, deviceId, CommandResult.CODE_UNSUPPORTED_ACTION, "演示设备不存在", nowMs / 1000L)
        }
        val current = devices[index]
        if (!current.online) {
            return@synchronized CommandResult(commandId, deviceId, CommandResult.CODE_INTERNAL_ERROR, "演示设备离线", nowMs / 1000L)
        }

        val summary = paramSummary(params)
        val updated = when (action) {
            "quiz.enable" -> current.copy(quizMode = true, quizRemainingMinutes = null)
            "quiz.disable" -> current.copy(quizMode = false, quizRemainingMinutes = null)
            "quiz.unlock" -> current.copy(quizMode = false, quizRemainingMinutes = params.optInt("minutes", 0))
            "quiz.extend" ->
                current.copy(quizRemainingMinutes = (current.quizRemainingMinutes ?: 0) + params.optInt("minutes", 0))
            "net.block" -> current.copy(netBlocked = true, netAllowedMinutes = null)
            "net.allow" -> current.copy(
                netBlocked = false,
                netAllowedMinutes = params.optInt("minutes", 0).takeIf { it > 0 },
            )
            "net.whitelist.set" -> current.copy(whitelistCidr = params.optString("cidr").ifBlank { null })
            else -> current.copy()
        }
        val entry = DemoHistoryEntry(
            atMs = nowMs,
            action = action,
            paramSummary = summary,
            code = CommandResult.CODE_OK,
            message = "执行成功",
        )
        val newDevices = devices.toMutableList()
        newDevices[index] = updated.copy(history = (listOf(entry) + current.history).take(MAX_HISTORY))
        devices = newDevices
        CommandResult(
            id = commandId,
            deviceId = deviceId,
            code = CommandResult.CODE_OK,
            message = "ok",
            tsSeconds = nowMs / 1000L,
        )
    }

    /** 重置为初始演示数据（供测试/多次演示复用；不会触碰网络/凭据）。 */
    fun reset() = synchronized(lock) {
        devices = demoSeed()
    }

    private fun paramSummary(params: JSONObject): String = when {
        params.has("minutes") -> "${params.optInt("minutes")} 分钟"
        params.has("cidr") -> params.optString("cidr")
        else -> ""
    }

    private fun demoSeed(): List<DemoDevice> = listOf(
        DemoDevice(
            deviceId = "KIDS-DEMO01",
            displayName = "小明手机",
            role = ROLE_OWNER,
            boundAtIso = "2026-12-01T08:30:00",
            online = true,
            quizMode = true,
            quizRemainingMinutes = 25,
            netBlocked = false,
            netAllowedMinutes = 30,
            whitelistCidr = "203.0.113.0/24",
            history = listOf(
                DemoHistoryEntry(1_765_000_000_000L, "quiz.enable", "", CommandResult.CODE_OK, "执行成功"),
                DemoHistoryEntry(1_765_003_600_000L, "quiz.unlock", "30 分钟", CommandResult.CODE_OK, "执行成功"),
                DemoHistoryEntry(1_765_007_200_000L, "net.allow", "30 分钟", CommandResult.CODE_OK, "执行成功"),
            ),
        ),
        DemoDevice(
            deviceId = "KIDS-DEMO02",
            displayName = "客厅平板",
            role = ROLE_MEMBER,
            boundAtIso = "2026-12-02T19:00:00",
            online = false,
            quizMode = false,
            quizRemainingMinutes = null,
            netBlocked = true,
            netAllowedMinutes = null,
            whitelistCidr = null,
            history = listOf(
                DemoHistoryEntry(1_765_010_000_000L, "net.block", "", CommandResult.CODE_OK, "执行成功"),
                DemoHistoryEntry(1_765_014_000_000L, "quiz.disable", "", CommandResult.CODE_OK, "执行成功"),
            ),
        ),
        DemoDevice(
            deviceId = "KIDS-DEMO03",
            displayName = "学习机",
            role = ROLE_MEMBER,
            boundAtIso = "2026-12-03T20:15:00",
            online = true,
            quizMode = false,
            quizRemainingMinutes = null,
            netBlocked = false,
            netAllowedMinutes = 120,
            whitelistCidr = null,
            history = listOf(
                DemoHistoryEntry(1_765_018_000_000L, "quiz.disable", "", CommandResult.CODE_OK, "执行成功"),
                DemoHistoryEntry(1_765_020_000_000L, "net.allow", "120 分钟", CommandResult.CODE_OK, "执行成功"),
            ),
        ),
    )
}
