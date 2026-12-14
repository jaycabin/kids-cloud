package com.kidscloud.app.command

import com.kidscloud.app.util.Validators
import org.json.JSONObject
import java.security.SecureRandom

/**
 * 构造契约 §3.2 的 cmd payload：
 *
 * ```json
 * {"v":1,"id":"8f3c2a1b9d4e4c0f","ts":1765500000,
 *  "action":"quiz.unlock","params":{"minutes":30},"ttl":30}
 * ```
 *
 * action/params 的具体 schema 以 `CommandCatalog`（对齐 router-agent validate.sh）为准；
 * 本类只负责 v/id/ts/ttl/大小上限等契约通用字段。
 *
 * 约束（静态检查 tests/android/contract-check.mjs 会校验）：
 *  - v 固定 1；id 8–64 位 [a-f0-9]（APP 生成，用于去重与 result 配对），默认 16 hex；
 *  - ts 为 Unix 秒（契约 §3.2：路由器拒绝偏差 >120s 的指令，端侧依赖系统 NTP）；
 *  - ttl 默认 30s；params ≤2048 字节；整条 payload ≤4096 字节（契约 §3.1）。
 *
 * 纯函数（不依赖 Android framework），便于 JVM 单测。
 */
object CommandBuilder {

    const val PAYLOAD_VERSION: Int = 1
    const val DEFAULT_TTL_SECONDS: Int = 30
    const val MIN_TTL_SECONDS: Int = 1
    const val MAX_TTL_SECONDS: Int = 300
    const val MAX_PAYLOAD_BYTES: Int = 4096

    /** 契约 §3.2：id 为 8–64 位 [a-f0-9]。 */
    private val COMMAND_ID_REGEX = Regex("^[a-f0-9]{8,64}$")
    private val secureRandom = SecureRandom()

    /** 生成 16 位小写 hex 指令 id（8 字节随机）。 */
    fun newCommandId(): String {
        val bytes = ByteArray(8)
        secureRandom.nextBytes(bytes)
        return buildString(bytes.size * 2) {
            for (byte in bytes) {
                append(HEX[(byte.toInt() shr 4) and 0x0F])
                append(HEX[byte.toInt() and 0x0F])
            }
        }
    }

    /**
     * 生成一条新指令（每次调用新 id）。
     *
     * @param action 契约 §3.2：≤32 字符 `[a-z][a-z0-9._-]*`
     * @param params 可为 null（部分动作无参数）
     * @param ttlSeconds 默认 30
     * @param nowSeconds Unix 秒；默认取系统时间（要求手机自动时间/NTP 正确）
     */
    fun build(
        action: String,
        params: JSONObject? = null,
        ttlSeconds: Int = DEFAULT_TTL_SECONDS,
        nowSeconds: Long = System.currentTimeMillis() / 1000L,
        commandId: String? = null,
    ): CommandPayload {
        require(Validators.isValidAction(action)) { "非法 action（契约 §3.2）：$action" }
        require(ttlSeconds in MIN_TTL_SECONDS..MAX_TTL_SECONDS) {
            "ttl 必须在 ${MIN_TTL_SECONDS}–${MAX_TTL_SECONDS} 秒之间"
        }
        require(nowSeconds > 0L) { "ts 必须为 Unix 秒" }
        val id = commandId?.also { require(isValidCommandId(it)) { "非法指令 id" } } ?: newCommandId()
        return CommandPayload(
            id = id,
            timestampSeconds = nowSeconds,
            action = action,
            params = params ?: JSONObject(),
            ttlSeconds = ttlSeconds,
        )
    }

    fun isValidCommandId(id: String): Boolean = COMMAND_ID_REGEX.matches(id)

    private val HEX = charArrayOf('0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f')
}

/**
 * 一条待发布的控制指令；[toJson] 严格按契约 §3.2 字段输出（v/id/ts/action/params/ttl）。
 */
data class CommandPayload(
    val id: String,
    val timestampSeconds: Long,
    val action: String,
    val params: JSONObject,
    val ttlSeconds: Int,
) {

    fun toJson(): JSONObject = JSONObject()
        .put("v", CommandBuilder.PAYLOAD_VERSION)
        .put("id", id)
        .put("ts", timestampSeconds)
        .put("action", action)
        .put("params", params)
        .put("ttl", ttlSeconds)

    fun toJsonString(): String = toJson().toString()

    /** 发布用 UTF-8 字节；超过 4096 字节时 fail-closed（契约 §3.1 单条 payload 上限）。 */
    fun toPayloadBytes(): ByteArray {
        val bytes = toJsonString().toByteArray(Charsets.UTF_8)
        require(bytes.size <= CommandBuilder.MAX_PAYLOAD_BYTES) {
            "cmd payload 超过 ${CommandBuilder.MAX_PAYLOAD_BYTES} 字节（契约 §3.1）"
        }
        return bytes
    }
}
