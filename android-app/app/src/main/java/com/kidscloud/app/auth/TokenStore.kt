package com.kidscloud.app.auth

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.kidscloud.app.util.Logx

/**
 * 凭据安全存储（契约 §9 / docs/06 §4.4）。
 *
 * - JWT、user_id、MQTT 密码（= 登录密码，契约 §9）统一存 EncryptedSharedPreferences：
 *   密钥由 Android Keystore 中的 MasterKey（AES-256-GCM，不可导出）保护，值为 AES256-GCM 加密；
 * - Manifest 中 allowBackup=false，避免系统备份带走凭据；
 * - 初始化失败（密钥失效/文件损坏）时删除旧文件重建，**绝不回退到明文 SharedPreferences**；
 * - 任何路径都不打印 token/密码（只允许 [Logx.redactSecret]）。
 */
class TokenStore private constructor(context: Context) {

    private val appContext: Context = context.applicationContext
    private val prefs: SharedPreferences = createEncryptedPrefs()

    private fun createEncryptedPrefs(): SharedPreferences {
        return try {
            buildEncryptedPrefs()
        } catch (e: Exception) {
            // Keystore/文件损坏：删掉旧加密文件重建（需要重新登录），fail-closed。
            Logx.w("加密凭据存储不可用，重建（用户需重新登录）", e)
            appContext.deleteSharedPreferences(PREFS_FILE)
            buildEncryptedPrefs()
        }
    }

    private fun buildEncryptedPrefs(): SharedPreferences {
        val masterKey = MasterKey.Builder(appContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            appContext,
            PREFS_FILE,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    fun saveSession(token: String, userId: String, expiresAtEpochMs: Long) {
        synchronized(this) {
            prefs.edit()
                .putString(KEY_TOKEN, token)
                .putString(KEY_USER_ID, userId)
                .putLong(KEY_TOKEN_EXPIRES_AT, expiresAtEpochMs)
                .apply()
        }
    }

    /** MQTT password = 家长登录密码（契约 §9）；改密后旧 token 失效，需要重新登录。 */
    fun saveMqttPassword(password: String) {
        synchronized(this) {
            prefs.edit().putString(KEY_MQTT_PASSWORD, password).apply()
        }
    }

    fun token(): String? = runCatching { prefs.getString(KEY_TOKEN, null) }.getOrNull()

    fun userId(): String? = runCatching { prefs.getString(KEY_USER_ID, null) }.getOrNull()

    fun mqttPassword(): String? = runCatching { prefs.getString(KEY_MQTT_PASSWORD, null) }.getOrNull()

    fun tokenExpiresAtEpochMs(): Long = runCatching { prefs.getLong(KEY_TOKEN_EXPIRES_AT, 0L) }.getOrDefault(0L)

    /**
     * 是否已登录：有 token 且未过期。
     * 过期时间解析失败（0）时按「有效」处理，由服务端 401 兜底（会触发重新登录）。
     */
    fun hasUsableSession(nowEpochMs: Long = System.currentTimeMillis()): Boolean {
        val token = token() ?: return false
        if (token.isBlank()) return false
        val expiresAt = tokenExpiresAtEpochMs()
        return expiresAt <= 0L || expiresAt > nowEpochMs
    }

    /** 建立 MQTT 连接所需凭据（契约 §9：username=usr:{user_id}、password=登录密码）。 */
    fun hasMqttCredentials(): Boolean =
        !userId().isNullOrEmpty() && !mqttPassword().isNullOrEmpty()

    /** 退出登录/换账号：清空全部凭据（调用方还必须断开 MQTT 连接）。 */
    fun clear() {
        synchronized(this) {
            prefs.edit().clear().apply()
        }
    }

    companion object {
        private const val PREFS_FILE = "kids_cloud_secure_store"
        private const val KEY_TOKEN = "jwt_token"
        private const val KEY_USER_ID = "user_id"
        private const val KEY_TOKEN_EXPIRES_AT = "token_expires_at_epoch_ms"
        private const val KEY_MQTT_PASSWORD = "mqtt_password"

        @Volatile
        private var instance: TokenStore? = null

        fun get(context: Context): TokenStore =
            instance ?: synchronized(this) {
                instance ?: TokenStore(context.applicationContext).also { instance = it }
            }
    }
}
