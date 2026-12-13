package com.kidscloud.app.v2

import android.content.Context
import com.kidscloud.app.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

/**
 * APP 版本检查客户端（契约 docs/02 v1.8 §6.5：`GET /api/app/version?platform=android&channel=&code=`，公开无鉴权）。
 *
 * 仅 release 变体启用（BuildConfig.UPGRADE_ENABLED）；失败静默（升级检查不得阻塞使用）。
 */
class AppUpdateClient(private val context: Context) {

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .callTimeout(15, TimeUnit.SECONDS)
        .build()

    suspend fun fetch(currentVersionCode: Int): AppVersionInfo? = withContext(Dispatchers.IO) {
        val base = ServerSettings.apiBaseUrl(context).trimEnd('/')
        val channel = if (BuildConfig.UPGRADE_ENABLED) "release" else "internal"
        val url = base + "/api/app/version?platform=android&channel=" + channel +
            "&code=" + currentVersionCode
        val request = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .get()
            .build()
        runCatching {
            httpClient.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                val body = response.body?.string() ?: return@use null
                AppVersionParser.parse(body)
            }
        }.getOrNull()
    }
}
