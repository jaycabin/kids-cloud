package com.kidscloud.app.command

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * cmd payload 构造契约单测（契约 §3.2）——纯 Kotlin + org.json（JVM 单测用最小桩，
 * 见 `tests/android/jvm-stubs/org/json/JSONObject.kt`）。
 *
 * 运行：`bash tests/android/run-jvm-tests.sh`（无需 Android Studio/SDK）。
 */
class CommandBuilderTest {

    private val idRegex = Regex("^[a-f0-9]{16}$")

    @Test
    fun `payload 包含契约要求的全部字段`() {
        val payload = CommandBuilder.build(
            action = "quiz.unlock",
            params = JSONObject().put("minutes", 30),
            ttlSeconds = 30,
            nowSeconds = 1765500000L,
        )
        val json = payload.toJson()

        assertEquals(1, json.optInt("v", -1))
        assertEquals(payload.id, json.optString("id"))
        assertEquals(1765500000L, json.optLong("ts", -1L))
        assertEquals("quiz.unlock", json.optString("action"))
        assertEquals(30, json.optInt("ttl", -1))

        val params = json.optJSONObject("params")
        assertNotNull(params)
        assertEquals(30, params?.optInt("minutes", -1))
        assertTrue(CommandBuilder.isValidCommandId(payload.id))
    }

    @Test
    fun `command id 为 16 位小写 hex 且随机不重复`() {
        val ids = (1..100).map { CommandBuilder.newCommandId() }
        assertTrue(ids.all { idRegex.matches(it) })
        assertEquals(ids.size, ids.toSet().size)
    }

    @Test
    fun `payload 超过 4096 字节时拒绝发布`() {
        val hugeParams = JSONObject().put("pad", "x".repeat(5000))
        val payload = CommandBuilder.build(action = "net.allow", params = hugeParams)
        assertThrows(IllegalArgumentException::class.java) { payload.toPayloadBytes() }
    }

    @Test
    fun `非法 action 被拒绝`() {
        assertThrows(IllegalArgumentException::class.java) {
            CommandBuilder.build(action = "NET.BLOCK")
        }
    }

    @Test
    fun `ttl 越界被拒绝`() {
        assertThrows(IllegalArgumentException::class.java) {
            CommandBuilder.build(action = "net.allow", ttlSeconds = 0)
        }
        assertThrows(IllegalArgumentException::class.java) {
            CommandBuilder.build(action = "net.allow", ttlSeconds = 301)
        }
    }

    @Test
    fun `ts 必须为正的 Unix 秒`() {
        assertThrows(IllegalArgumentException::class.java) {
            CommandBuilder.build(action = "net.allow", nowSeconds = 0L)
        }
    }

}
