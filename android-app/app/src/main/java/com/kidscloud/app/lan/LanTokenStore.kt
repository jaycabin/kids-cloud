package com.kidscloud.app.lan

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * 局域网配对凭据存储（T63）：token/device_id/网关地址 → EncryptedSharedPreferences（Keystore MasterKey）。
 *
 * 安全：不保存 pair_key（配对后即丢弃）；不写日志；allowBackup=false；Keystore 不可用时 fail-closed
 * （重建文件并要求重新配对，绝不回退明文 SharedPreferences）。
 */
object LanTokenStore {

    private const val PREFS_FILE = "kids_lan_pair"
    private const val KEY_TOKEN = "lan_token"
    private const val KEY_DEVICE_ID = "lan_device_id"
    private const val KEY_BASE_HOST = "lan_base_host"
    private const val KEY_ENABLED = "lan_enabled"

    data class Pairing(
        val token: String,
        val deviceId: String,
        val baseHost: String,
        val enabled: Boolean,
    )

    private var cached: SharedPreferences? = null
    private var cachedContext: Context? = null

    private fun prefs(context: Context): SharedPreferences {
        val app = context.applicationContext
        cached?.let { if (cachedContext === app) return it }
        synchronized(this) {
            cached?.let { if (cachedContext === app) return it }
            val created = try {
                build(app)
            } catch (_: Exception) {
                app.deleteSharedPreferences(PREFS_FILE)
                build(app)
            }
            cached = created
            cachedContext = app
            return created
        }
    }

    private fun build(context: Context): SharedPreferences {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            context,
            PREFS_FILE,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    fun load(context: Context): Pairing? = runCatching {
        val p = prefs(context)
        val token = p.getString(KEY_TOKEN, null)?.takeIf { LanTokenRules.isValidToken(it) } ?: return null
        val deviceId = p.getString(KEY_DEVICE_ID, null)?.takeIf { it.isNotBlank() } ?: return null
        val host = p.getString(KEY_BASE_HOST, null)?.takeIf { it.isNotBlank() } ?: return null
        Pairing(token, deviceId, host, p.getBoolean(KEY_ENABLED, true))
    }.getOrNull()

    fun save(context: Context, pairing: Pairing) {
        prefs(context).edit()
            .putString(KEY_TOKEN, pairing.token)
            .putString(KEY_DEVICE_ID, pairing.deviceId)
            .putString(KEY_BASE_HOST, pairing.baseHost)
            .putBoolean(KEY_ENABLED, pairing.enabled)
            .apply()
    }

    fun setEnabled(context: Context, enabled: Boolean) {
        val current = load(context) ?: return
        save(context, current.copy(enabled = enabled))
    }

    fun clear(context: Context) {
        prefs(context).edit().clear().apply()
    }
}
