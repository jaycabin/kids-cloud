package com.kidscloud.app.v2

import android.content.Context
import com.kidscloud.app.BuildConfig

/**
 * 正式版服务器设置（可运行时修改并持久化；默认取 BuildConfig 的占位/构建配置）。
 *
 * 安全说明：
 *  - 只持久化服务器地址（API 基址/MQTT host/port），不保存密码/token；
 *  - 仅允许 https:// / ssl 连接；TLS 证书必须与配置域名匹配（不提供明文 HTTP 选项）；
 *  - 修改后需重新登录/重连（登录页保存时提示）。
 *
 * 仅保存到 app 私有 SharedPreferences；不写入日志。
 */
object ServerSettings {

    private const val PREFS = "kids_server_settings"
    private const val KEY_API_BASE = "api_base_url"
    private const val KEY_MQTT_HOST = "mqtt_host"
    private const val KEY_MQTT_PORT = "mqtt_port"
    const val DEFAULT_MQTT_PORT = 8883

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun apiBaseUrl(context: Context): String =
        prefs(context).getString(KEY_API_BASE, BuildConfig.API_BASE_URL).orEmpty()
            .trim()
            .trimEnd('/')
            .ifBlank { BuildConfig.API_BASE_URL.trimEnd('/') }

    fun mqttHost(context: Context): String =
        prefs(context).getString(KEY_MQTT_HOST, BuildConfig.MQTT_HOST).orEmpty()
            .trim()
            .ifBlank { BuildConfig.MQTT_HOST }

    fun mqttPort(context: Context): Int {
        val port = prefs(context).getInt(KEY_MQTT_PORT, BuildConfig.MQTT_PORT)
        return if (port in 1..65535) port else DEFAULT_MQTT_PORT
    }

    fun mqttBrokerUrl(context: Context): String = "ssl://${mqttHost(context)}:${mqttPort(context)}"

    fun save(context: Context, apiBaseUrl: String, mqttHost: String, mqttPort: Int) {
        prefs(context).edit()
            .putString(KEY_API_BASE, apiBaseUrl.trim().trimEnd('/'))
            .putString(KEY_MQTT_HOST, mqttHost.trim())
            .putInt(KEY_MQTT_PORT, mqttPort.coerceIn(1, 65535))
            .apply()
    }

    fun reset(context: Context) {
        prefs(context).edit().clear().apply()
    }

    fun isCustomized(context: Context): Boolean {
        val p = prefs(context)
        return p.contains(KEY_API_BASE) || p.contains(KEY_MQTT_HOST) || p.contains(KEY_MQTT_PORT)
    }
}
