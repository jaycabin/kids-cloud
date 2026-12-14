package com.kidscloud.app.mqtt

import com.kidscloud.app.command.CommandResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/**
 * 指令 ↔ 回执配对器（契约 §3.2 / docs/06 §4.6）。
 *
 * 设计要点：
 *  - **按 `id` 配对**：APP 生成的 16 hex id 是唯一键；result 丢失/重复/迟到不得误配给新指令；
 *  - **超时**：默认等待 8s（≈ttl 30s 的 1/3），超时后提示"设备可能离线/未响应"，可重试；
 *  - **重试沿用同一 id**：同 id 重复 register 会取消旧等待者（路由器按 id 去重，不会重复执行）；
 *  - 迟到（超时之后）的 result 只记录、不投递（complete 返回 false）。
 *
 * 纯 Kotlin + 协程（不依赖 Android），便于 JVM 单测。
 */
class ResultMatcher(
    private val timeoutMs: Long = DEFAULT_TIMEOUT_MS,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {

    data class Pending(
        val deviceId: String,
        val commandId: String,
        val action: String,
        val registeredAtMs: Long,
        val deferred: CompletableDeferred<CommandResult>,
    )

    /** key = command id（16 hex，全局唯一）。 */
    private val pending = LinkedHashMap<String, Pending>()
    private val lock = Any()

    /** 登记一条已发布指令，返回回执等待句柄。 */
    fun register(deviceId: String, commandId: String, action: String): CompletableDeferred<CommandResult> {
        synchronized(lock) {
            pending.remove(commandId)?.deferred?.cancel()
            val deferred = CompletableDeferred<CommandResult>()
            pending[commandId] = Pending(
                deviceId = deviceId,
                commandId = commandId,
                action = action,
                registeredAtMs = clock(),
                deferred = deferred,
            )
            return deferred
        }
    }

    /**
     * 收到 cmd/result 时调用：按 id 匹配并唤醒等待者。
     *
     * 注意：这里**不删除** pending 记录——QoS1 下 result 可能早于 `awaitResult()` 到达
     * （`publish().waitForCompletion()` 返回 PUBACK 后设备回执立刻到达）。若在 complete 时删除，
     * 随后 `awaitResult` 会查不到记录而误报“超时”。记录由 `awaitResult` 的 finally / cancel /
     * expireOverdue 清理。
     *
     * @return true 表示成功配对；false 表示无等待者 / device_id 不匹配 / 重复回执（丢弃）。
     */
    fun complete(result: CommandResult): Boolean {
        synchronized(lock) {
            val entry = pending[result.id] ?: return false
            if (result.deviceId != null && entry.deviceId != result.deviceId) {
                // 防止跨设备误配（理论上 ACL 已保证，但端侧仍做防御）
                return false
            }
            if (entry.deferred.isCompleted) return false
            return entry.deferred.complete(result)
        }
    }

    /** 等待回执；超时返回 null（超时清理登记，迟到的 result 会被丢弃）。 */
    suspend fun awaitResult(deviceId: String, commandId: String): CommandResult? {
        val deferred = synchronized(lock) {
            val entry = pending[commandId] ?: return null
            if (entry.deviceId != deviceId) return null
            entry.deferred
        }
        return try {
            withTimeoutOrNull(timeoutMs) { deferred.await() }
        } catch (e: CancellationException) {
            // S13：cancel/cancelAll/expireOverdue/同 id 重试会取消 deferred —— 按“无回执”返回 null；
            // 仅当调用方协程自身被取消（deferred 未被取消）时才继续抛出，不吞外部取消。
            if (deferred.isCancelled) null else throw e
        } finally {
            // S12：同 id 重试可能已注册新 deferred；旧等待的 finally 不得误删新登记。
            synchronized(lock) {
                if (pending[commandId]?.deferred === deferred) pending.remove(commandId)
            }
        }
    }

    fun cancel(deviceId: String, commandId: String) {
        synchronized(lock) {
            val entry = pending[commandId] ?: return
            if (entry.deviceId != deviceId) return
            pending.remove(commandId)
            entry.deferred.cancel()
        }
    }

    /** 断开连接/退出登录时清空；挂起的 await 按“无回执”返回 null（S13），不向调用方抛取消。 */
    fun cancelAll() {
        synchronized(lock) {
            pending.values.forEach { it.deferred.cancel() }
            pending.clear()
        }
    }

    fun pendingCount(): Int = synchronized(lock) { pending.size }

    /** 清理超时未完成的登记（供后台巡检/单测），返回清理数量。 */
    fun expireOverdue(): Int {
        synchronized(lock) {
            val now = clock()
            val expired = pending.values.filter { now - it.registeredAtMs > timeoutMs }
            expired.forEach {
                pending.remove(it.commandId)
                it.deferred.cancel()
            }
            return expired.size
        }
    }

    companion object {
        /** 契约/docs 建议默认 8s（≈ttl/3）。 */
        const val DEFAULT_TIMEOUT_MS: Long = 8_000L
    }
}
