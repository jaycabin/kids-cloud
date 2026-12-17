package com.kidscloud.app.lan

import java.net.URI
import java.net.URLDecoder

/** 机身二维码：kidscloud://pair?v=1&d=<device_id>&k=<pair_key>&i=<lan_ip> */
data class LanQrPair(
    val deviceId: String,
    val pairKey: String,
    val host: String?,
)

object LanQrRules {
    private val ID = Regex("^[A-Za-z0-9._-]{1,64}$")
    private val KEY = Regex("^[0-9a-f]{32}$")

    fun parse(raw: String): LanQrPair? {
        val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return null
        if (!uri.scheme.equals("kidscloud", true)) return null
        if (!uri.authority.orEmpty().equals("pair", true) && !uri.host.orEmpty().equals("pair", true)) return null
        val params = HashMap<String, String>()
        uri.rawQuery.orEmpty().split("&").forEach { kv ->
            val i = kv.indexOf('=')
            if (i > 0) {
                val k = kv.substring(0, i)
                val v = URLDecoder.decode(kv.substring(i + 1), "UTF-8")
                params[k] = v
            }
        }
        if (params["v"] != "1") return null
        val id = params["d"].orEmpty()
        val key = params["k"].orEmpty().lowercase()
        if (!ID.matches(id) || !KEY.matches(key)) return null
        val host = params["i"].orEmpty().ifBlank { null }
        if (host != null && !LanAddressRules.isPrivateHost(host)) return null
        return LanQrPair(id, key, host)
    }
}

/** 云端绑定二维码：kidscloud://bind?v=1&d=<device_id>&c=<6位绑定码> */
data class LanBindQr(
    val deviceId: String,
    val bindCode: String,
)

fun parseBind(raw: String): LanBindQr? {
    val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return null
    if (!uri.scheme.equals("kidscloud", true)) return null
    if (!uri.authority.orEmpty().equals("bind", true) && !uri.host.orEmpty().equals("bind", true)) return null
    val params = HashMap<String, String>()
    uri.rawQuery.orEmpty().split("&").forEach { kv ->
        val i = kv.indexOf('=')
        if (i > 0) params[kv.substring(0, i)] = URLDecoder.decode(kv.substring(i + 1), "UTF-8")
    }
    if (params["v"] != "1") return null
    val id = params["d"].orEmpty()
    val code = params["c"].orEmpty()
    if (!Regex("^[A-Za-z0-9._-]{1,64}$").matches(id) || !Regex("^[0-9]{6}$").matches(code)) return null
    return LanBindQr(id, code)
}
