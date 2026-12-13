package com.kidscloud.app.util

import android.util.Log
import com.kidscloud.app.BuildConfig

/**
 * 统一日志与脱敏（契约 §6.1：日志禁止出现密码/token 明文；§8 密钥不出现在日志）。
 *
 * 约定：
 *  - 凭据、JWT、MQTT 密码、绑定码一律不打印；
 *  - user_id/device_id 需要排障时用 [maskId]；主题用固定后缀描述；
 *  - release 构建（BuildConfig.MQTT_DIAGNOSTIC_LOGS=false）只保留 warn/error。
 */
object Logx {
    private const val TAG = "KidsCloud"

    fun d(message: String) {
        if (BuildConfig.MQTT_DIAGNOSTIC_LOGS) Log.d(TAG, message)
    }

    fun i(message: String) {
        if (BuildConfig.MQTT_DIAGNOSTIC_LOGS) Log.i(TAG, message)
    }

    fun w(message: String, throwable: Throwable? = null) {
        if (throwable == null) Log.w(TAG, message) else Log.w(TAG, message, throwable)
    }

    fun e(message: String, throwable: Throwable? = null) {
        if (throwable == null) Log.e(TAG, message) else Log.e(TAG, message, throwable)
    }

    /** JWT / 密码等敏感串：只暴露长度，便于判断「是否为空」。 */
    fun redactSecret(secret: String?): String =
        if (secret.isNullOrEmpty()) "<empty>" else "<redacted:${secret.length}>"

    /** user_id / device_id：保留首部字符 + 长度，避免完整标识落入日志。 */
    fun maskId(id: String?): String {
        if (id.isNullOrEmpty()) return "<empty>"
        return if (id.length <= 4) "***" else "${id.take(2)}***${id.takeLast(1)}(${id.length})"
    }
}
