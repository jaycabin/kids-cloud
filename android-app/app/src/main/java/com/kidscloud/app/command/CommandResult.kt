package com.kidscloud.app.command

import org.json.JSONObject

/**
 * 设备回执 `kids/{device_id}/cmd/result`（契约 §3.2）：
 *
 * ```json
 * {"v":1,"id":"8f3c2a1b9d4e4c0f","device_id":"KIDS-TEST01",
 *  "code":0,"msg":"ok","ts":1765500002,"data":{}}
 * ```
 *
 * code 语义（契约 §3.2）：0 成功；1001 参数错误；1002 动作不支持；1003 过期；
 * 1004 忙；1005 设备内部错误；1006 权限拒绝。
 */
data class CommandResult(
    val id: String,
    val deviceId: String?,
    val code: Int,
    val message: String,
    val tsSeconds: Long,
) {

    val succeeded: Boolean get() = code == CommandResult.CODE_OK

    /** 给家长看的中文说明（含联系支持时需要的 code）。 */
    fun describe(): String = describeCode(code)

    companion object {
        const val CODE_OK = 0
        const val CODE_INVALID_PAYLOAD = 1001
        const val CODE_UNSUPPORTED_ACTION = 1002
        const val CODE_EXPIRED = 1003
        const val CODE_BUSY = 1004
        const val CODE_INTERNAL_ERROR = 1005
        const val CODE_PERMISSION_DENIED = 1006

        /**
         * 解析并做基本契约校验；返回 null 表示「非法回执」（调用方丢弃，不误配）：
         * v 必须为 1；id 必须 8–64 位 [a-f0-9]；code 必须存在；device_id 与主题不一致时丢弃。
         */
        fun parse(raw: String, expectedDeviceId: String): CommandResult? {
            return try {
                val json = JSONObject(raw)
                if (json.optInt("v", 0) != 1) return null

                val id = json.optString("id").ifBlank { return null }
                if (!CommandBuilder.isValidCommandId(id)) return null

                val payloadDeviceId = json.optString("device_id").ifBlank { null }
                if (payloadDeviceId != null && payloadDeviceId != expectedDeviceId) return null

                val code = json.optInt("code", Int.MIN_VALUE)
                if (code == Int.MIN_VALUE) return null

                CommandResult(
                    id = id,
                    deviceId = payloadDeviceId ?: expectedDeviceId,
                    code = code,
                    message = json.optString("msg", ""),
                    tsSeconds = json.optLong("ts", 0L),
                )
            } catch (_: Exception) {
                null
            }
        }

        fun describeCode(code: Int): String = when (code) {
            CODE_OK -> "执行成功"
            CODE_INVALID_PAYLOAD -> "参数错误（APP 与路由器版本可能不匹配）"
            CODE_UNSUPPORTED_ACTION -> "设备不支持该动作（请升级 APP 或路由器固件）"
            CODE_EXPIRED -> "指令已过期（请检查两端时间/NTP 是否准确）"
            CODE_BUSY -> "设备正忙，请稍后重试"
            CODE_INTERNAL_ERROR -> "设备内部错误（请重试；持续失败请联系支持）"
            CODE_PERMISSION_DENIED -> "设备本地策略拒绝（无权限执行该动作）"
            else -> "未知结果码 $code（请升级 APP）"
        }
    }
}
