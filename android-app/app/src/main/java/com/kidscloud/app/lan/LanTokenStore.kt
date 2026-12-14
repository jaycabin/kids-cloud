package com.kidscloud.app.lan

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONArray
import org.json.JSONObject

/**
 * 局域网配对凭据存储（T63/M3 多设备）：按 deviceId 保存 token/网关/开关 → EncryptedSharedPreferences
 * （Keystore MasterKey AES256_GCM）。
 *
 * - **多配对**：`lan_pairings` JSON 数组 + `lan_active_device` 当前设备；切换设备不丢其他 token；
 * - **兼容旧单配对**：首次读取若存在旧 `lan_token/lan_device_id/lan_base_host/lan_enabled`，
 *   迁移为 1 条配对记录（token 不清），随后移除旧键；重复迁移按 deviceId 去重幂等；
 * - 安全：不保存 pair_key；不写日志；Keystore 不可用时 fail-closed（重建文件并要求重新配对，绝不回退明文）。
 */
object LanTokenStore {

    private const val PREFS_FILE = "kids_lan_pair"
    // M3 多配对键
    private const val KEY_PAIRINGS = "lan_pairings"
    private const val KEY_ACTIVE_DEVICE = "lan_active_device"
    // 旧单配对键（只读迁移，不新写）
    private const val KEY_TOKEN = "lan_token"
    private const val KEY_DEVICE_ID = "lan_device_id"
    private const val KEY_BASE_HOST = "lan_base_host"
    private const val KEY_ENABLED = "lan_enabled"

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

    private fun decode(prefs: SharedPreferences): LanPairingBook {
        val raw = prefs.getString(KEY_PAIRINGS, null) ?: return LanPairingBook()
        val list = ArrayList<LanPairing>()
        runCatching {
            val array = JSONArray(raw)
            for (index in 0 until array.length()) {
                val obj = array.optJSONObject(index) ?: continue
                val token = obj.optString("token").trim()
                val deviceId = obj.optString("device_id").trim()
                val host = obj.optString("base_host").trim()
                if (token.isBlank() || deviceId.isBlank() || host.isBlank()) continue
                if (list.any { it.deviceId == deviceId }) continue
                list.add(
                    LanPairing(
                        token = token,
                        deviceId = deviceId,
                        baseHost = host,
                        enabled = obj.optBoolean("enabled", true),
                    ),
                )
            }
        }
        val storedActive = prefs.getString(KEY_ACTIVE_DEVICE, null)?.trim().orEmpty()
        val active = storedActive.takeIf { id -> id.isNotBlank() && list.any { it.deviceId == id } }
            ?: list.firstOrNull()?.deviceId
        return LanPairingBook(list, active)
    }

    private fun encode(book: LanPairingBook): String {
        val array = JSONArray()
        book.pairings.forEach { pairing ->
            array.put(
                JSONObject()
                    .put("token", pairing.token)
                    .put("device_id", pairing.deviceId)
                    .put("base_host", pairing.baseHost)
                    .put("enabled", pairing.enabled),
            )
        }
        return array.toString()
    }

    private fun persist(prefs: SharedPreferences, book: LanPairingBook) {
        val normalized = if (book.activeDeviceId != null) book else book.copy(activeDeviceId = book.active()?.deviceId)
        prefs.edit()
            .putString(KEY_PAIRINGS, encode(normalized))
            .putString(KEY_ACTIVE_DEVICE, normalized.activeDeviceId.orEmpty())
            .apply()
    }

    /** 读取全部配对（含旧单配对迁移）。 */
    fun loadBook(context: Context): LanPairingBook {
        val prefs = prefs(context)
        var book = decode(prefs)
        // 兼容迁移：旧单配对 → 多配对；token 不清，按 deviceId 去重幂等。
        val legacyToken = runCatching { prefs.getString(KEY_TOKEN, null) }.getOrNull()?.trim().orEmpty()
        val legacyDevice = runCatching { prefs.getString(KEY_DEVICE_ID, null) }.getOrNull()?.trim().orEmpty()
        val legacyHost = runCatching { prefs.getString(KEY_BASE_HOST, null) }.getOrNull()?.trim().orEmpty()
        if (legacyToken.isNotBlank() && legacyDevice.isNotBlank() && legacyHost.isNotBlank()) {
            val legacy = LanPairing(
                token = legacyToken,
                deviceId = legacyDevice,
                baseHost = legacyHost,
                enabled = runCatching { prefs.getBoolean(KEY_ENABLED, true) }.getOrDefault(true),
            )
            book = book.upsert(legacy, makeActive = book.pairings.none { it.deviceId == legacyDevice })
            persist(prefs, book)
            prefs.edit()
                .remove(KEY_TOKEN)
                .remove(KEY_DEVICE_ID)
                .remove(KEY_BASE_HOST)
                .remove(KEY_ENABLED)
                .apply()
        }
        return book
    }

    fun loadAll(context: Context): List<LanPairing> = loadBook(context).pairings

    fun loadActive(context: Context): LanPairing? = loadBook(context).active()

    /** 兼容旧调用：返回当前选中配对。 */
    fun load(context: Context): LanPairing? = loadActive(context)

    fun saveBook(context: Context, book: LanPairingBook) {
        persist(prefs(context), book)
    }

    /** 新增/更新一条配对（保留其他配对与当前选择；无配对时自动选为当前）。 */
    fun save(context: Context, pairing: LanPairing, makeActive: Boolean = false): LanPairingBook {
        val book = decode(prefs(context)).upsert(pairing, makeActive)
        persist(prefs(context), book)
        return book
    }

    fun setActive(context: Context, deviceId: String): LanPairingBook {
        val book = decode(prefs(context)).select(deviceId)
        persist(prefs(context), book)
        return book
    }

    fun setEnabled(context: Context, deviceId: String, enabled: Boolean): LanPairingBook {
        val book = decode(prefs(context)).setEnabled(deviceId, enabled)
        persist(prefs(context), book)
        return book
    }

    /** 移除指定设备；若移除的是当前设备，自动回退到剩余第一条。 */
    fun remove(context: Context, deviceId: String): LanPairingBook {
        val book = decode(prefs(context)).remove(deviceId)
        persist(prefs(context), book)
        return book
    }

    fun clear(context: Context) {
        prefs(context).edit()
            .remove(KEY_PAIRINGS)
            .remove(KEY_ACTIVE_DEVICE)
            .remove(KEY_TOKEN)
            .remove(KEY_DEVICE_ID)
            .remove(KEY_BASE_HOST)
            .remove(KEY_ENABLED)
            .apply()
    }
}
