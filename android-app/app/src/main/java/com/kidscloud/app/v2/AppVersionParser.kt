package com.kidscloud.app.v2

import org.json.JSONObject

/**
 * 解析 `GET /api/app/version` 响应（契约 docs/02 v1.8 §6.5 / docs/16 §5.3）。
 *
 * 兼容云方案字段：`{latest:{version_name,version_code,url,sha256,size,changelog,force},min_version_code}`；
 * 也接受 flat 结构（便于本地 mock）。安全：下载 URL 必须 https、sha256 必须 64 hex，否则丢弃。
 */
object AppVersionParser {

    fun parse(raw: String): AppVersionInfo? {
        val json = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return null
        }
        val latest = json.optJSONObject("latest") ?: json
        val versionCode = latest.optInt("version_code", latest.optInt("versionCode", -1))
        val versionName = latest.optString("version_name", latest.optString("versionName", "")).trim()
        val url = latest.optString("url", latest.optString("download_url", "")).trim()
        val sha256 = latest.optString("sha256", "").trim().lowercase()
        val size = latest.optLong("size", latest.optLong("size_bytes", -1L))
        val changelog = latest.optString("changelog", latest.optString("release_notes", "")).trim()
        val force = latest.optBoolean("force", false)
        val minCode = json.optInt(
            "min_version_code",
            latest.optInt("min_version_code", latest.optInt("minVersionCode", versionCode)),
        )
        if (versionCode <= 0) return null
        if (versionName.isBlank()) return null
        if (!url.startsWith("https://")) return null
        if (!UpgradePolicy.isSha256Valid(sha256)) return null
        if (size < -1L) return null
        return AppVersionInfo(
            versionName = versionName,
            versionCode = versionCode,
            minVersionCode = minCode.coerceAtLeast(0),
            url = url,
            sha256 = sha256,
            sizeBytes = size,
            changelog = changelog,
            force = force,
        )
    }
}
