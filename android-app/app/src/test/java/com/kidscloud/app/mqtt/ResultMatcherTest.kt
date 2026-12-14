package com.kidscloud.app.mqtt

import com.kidscloud.app.command.CommandBuilder
import com.kidscloud.app.command.CommandResult
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 指令/回执配对契约单测（契约 §3.2；docs/06 §4.6）：
 * 按 id 配对、8s 超时、迟到回执丢弃、跨设备回执拒绝、同 id 重试替换等待者。
 *
 * 运行：`./gradlew testDebugUnitTest`（本仓库开发机无 JDK，未执行）。
 */
class ResultMatcherTest {

    private val deviceId = "KIDS-TEST01"
    private val commandId = "8f3c2a1b9d4e4c0f"

    private fun result(
        id: String = commandId,
        deviceId: String = this.deviceId,
        code: Int = CommandResult.CODE_OK,
    ) = CommandResult(
        id = id,
        deviceId = deviceId,
        code = code,
        message = "ok",
        tsSeconds = 0L,
    )

    @Test
    fun `按 id 配对并唤醒等待者`() = runBlocking {
        val matcher = ResultMatcher(timeoutMs = 1_000L)
        matcher.register(deviceId, commandId, "net.block")
        val waiting = async(start = CoroutineStart.UNDISPATCHED) {
            matcher.awaitResult(deviceId, commandId)
        }
        assertTrue(matcher.complete(result()))
        assertEquals(CommandResult.CODE_OK, waiting.await()?.code)
        assertEquals(0, matcher.pendingCount())
    }

    /**
     * 回归：回执先于 awaitResult 到达（QoS1 下 publish 返回 PUBACK 后设备回执可能立即到）时，
     * 不能因 complete() 提前删除 pending 而让 awaitResult 误报超时。
     */
    @Test
    fun `回执早于 awaitResult 到达时不丢失`() = runBlocking {
        val matcher = ResultMatcher(timeoutMs = 1_000L)
        matcher.register(deviceId, commandId, "net.block")
        // 模拟 messageArrived 在 executeCommand 进入 awaitResult 之前执行
        assertTrue(matcher.complete(result(code = CommandResult.CODE_BUSY)))
        val got = matcher.awaitResult(deviceId, commandId)
        assertEquals(CommandResult.CODE_BUSY, got?.code)
        assertEquals(0, matcher.pendingCount())
        // 重复回执（QoS1 重投）不重复消费
        assertFalse(matcher.complete(result(code = CommandResult.CODE_BUSY)))
    }

    @Test
    fun `超时返回 null 并清理登记`() = runBlocking {
        val matcher = ResultMatcher(timeoutMs = 30L)
        val waiting = async(start = CoroutineStart.UNDISPATCHED) {
            matcher.awaitResult(deviceId, commandId)
        }
        assertNull(waiting.await())
        assertEquals(0, matcher.pendingCount())
        // 超时后才到的回执必须丢弃
        assertFalse(matcher.complete(result()))
    }

    @Test
    fun `跨设备回执不可配对（防御 ACL 之外的误配）`() {
        val matcher = ResultMatcher(timeoutMs = 1_000L)
        matcher.register(deviceId, commandId, "net.block")
        assertFalse(matcher.complete(result(deviceId = "KIDS-OTHER")))
        matcher.cancelAll()
        assertEquals(0, matcher.pendingCount())
    }

    @Test
    fun `同 id 重试替换旧等待者（路由器按 id 去重）`() {
        val matcher = ResultMatcher(timeoutMs = 1_000L)
        val first = matcher.register(deviceId, commandId, "net.block")
        val second = matcher.register(deviceId, commandId, "net.block")
        assertTrue(first.isCancelled)
        assertFalse(second.isCancelled)
        matcher.cancelAll()
    }

    @Test
    fun `S12 重试时旧等待的 finally 不删除新 deferred`() = runBlocking {
        val matcher = ResultMatcher(timeoutMs = 1_000L)
        matcher.register(deviceId, commandId, "net.block")
        val firstWait = async(start = CoroutineStart.UNDISPATCHED) {
            matcher.awaitResult(deviceId, commandId)
        }
        // 同 id 重试：替换等待者（旧 deferred 被取消）
        matcher.register(deviceId, commandId, "net.block")
        assertNull(firstWait.await())
        assertEquals(1, matcher.pendingCount())
        // 旧等待 finally 若误删新登记，这里 complete 会返回 false
        assertTrue(matcher.complete(result(code = CommandResult.CODE_BUSY)))
        assertEquals(CommandResult.CODE_BUSY, matcher.awaitResult(deviceId, commandId)?.code)
        assertEquals(0, matcher.pendingCount())
    }

    @Test
    fun `S13 cancel 返回 null 而非抛取消`() = runBlocking {
        val matcher = ResultMatcher(timeoutMs = 1_000L)
        matcher.register(deviceId, commandId, "net.block")
        val waiting = async(start = CoroutineStart.UNDISPATCHED) {
            matcher.awaitResult(deviceId, commandId)
        }
        matcher.cancel(deviceId, commandId)
        assertNull(waiting.await())
        assertEquals(0, matcher.pendingCount())
        assertFalse(matcher.complete(result()))
    }

    @Test
    fun `S13 cancelAll 与 expireOverdue 返回 null`() = runBlocking {
        var now = 0L
        val matcher = ResultMatcher(timeoutMs = 100L, clock = { now })
        matcher.register(deviceId, commandId, "net.block")
        val cancelAllWait = async(start = CoroutineStart.UNDISPATCHED) {
            matcher.awaitResult(deviceId, commandId)
        }
        matcher.cancelAll()
        assertNull(cancelAllWait.await())
        assertEquals(0, matcher.pendingCount())

        matcher.register(deviceId, commandId, "net.block")
        val expireWait = async(start = CoroutineStart.UNDISPATCHED) {
            matcher.awaitResult(deviceId, commandId)
        }
        now = 101L
        assertEquals(1, matcher.expireOverdue())
        assertNull(expireWait.await())
        assertEquals(0, matcher.pendingCount())
    }

    @Test
    fun `未登记的回执不会被接受`() {
        val matcher = ResultMatcher(timeoutMs = 1_000L)
        assertFalse(matcher.complete(result(id = "0123456789abcdef")))
    }

    @Test
    fun `指令 id 为 8-64 位小写 hex`() {
        repeat(50) {
            val id = CommandBuilder.newCommandId()
            assertTrue("id=$id", id.matches(Regex("^[a-f0-9]{16}$")))
        }
    }
}
