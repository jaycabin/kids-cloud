package com.kidscloud.app.mqtt

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 主题构造/解析契约单测（契约 §3.1）——纯 Kotlin 函数，无需 Android 运行环境：
 * `./gradlew testDebugUnitTest`（本仓库开发机无 JDK，未执行，见 README「未验证项」）。
 */
class TopicBuilderTest {

    private val deviceId = "KIDS-TEST01"

    @Test
    fun `三条主题与契约逐字一致`() {
        assertEquals("kids/KIDS-TEST01/status", TopicBuilder.statusTopic(deviceId))
        assertEquals("kids/KIDS-TEST01/cmd/result", TopicBuilder.resultTopic(deviceId))
        assertEquals("kids/KIDS-TEST01/cmd", TopicBuilder.cmdTopic(deviceId))
    }

    @Test
    fun `订阅列表只有两条精确主题且无通配符`() {
        val topics = TopicBuilder.subscribedTopics(deviceId)
        assertEquals(
            listOf("kids/KIDS-TEST01/status", "kids/KIDS-TEST01/cmd/result"),
            topics,
        )
        assertTrue(topics.none { topic ->
            topic.contains('+') || topic.contains('#') || topic.contains("\$share") || topic.contains("\$SYS")
        })
    }

    @Test(expected = IllegalArgumentException::class)
    fun `device_id 含加号（通配符）被拒绝`() {
        TopicBuilder.statusTopic("KIDS+")
    }

    @Test(expected = IllegalArgumentException::class)
    fun `device_id 含井号（通配符）被拒绝`() {
        TopicBuilder.cmdTopic("KIDS#")
    }

    @Test(expected = IllegalArgumentException::class)
    fun `device_id 过短被拒绝`() {
        TopicBuilder.cmdTopic("ab")
    }

    @Test(expected = IllegalArgumentException::class)
    fun `device_id 含斜杠（主题注入）被拒绝`() {
        TopicBuilder.cmdTopic("KIDS/OTHER")
    }

    @Test
    fun `解析 status 主题`() {
        val parsed = TopicBuilder.parse("kids/KIDS-TEST01/status")
        assertNotNull(parsed)
        assertEquals(DeviceTopicKind.STATUS, parsed?.kind)
        assertEquals("KIDS-TEST01", parsed?.deviceId)
    }

    @Test
    fun `解析 cmd_result 主题`() {
        val parsed = TopicBuilder.parse("kids/KIDS-TEST01/cmd/result")
        assertNotNull(parsed)
        assertEquals(DeviceTopicKind.CMD_RESULT, parsed?.kind)
    }

    @Test
    fun `解析 cmd 主题（APP 收到应忽略但可识别）`() {
        val parsed = TopicBuilder.parse("kids/KIDS-TEST01/cmd")
        assertNotNull(parsed)
        assertEquals(DeviceTopicKind.CMD, parsed?.kind)
    }

    @Test
    fun `解析拒绝通配符_越界_非契约主题`() {
        assertNull(TopicBuilder.parse("kids/+/status"))
        assertNull(TopicBuilder.parse("kids/#"))
        assertNull(TopicBuilder.parse("kids/KIDS-TEST01/status/extra"))
        assertNull(TopicBuilder.parse("other/KIDS-TEST01/status"))
        assertNull(TopicBuilder.parse("kids/KIDS-TEST01/unknown"))
    }
}
