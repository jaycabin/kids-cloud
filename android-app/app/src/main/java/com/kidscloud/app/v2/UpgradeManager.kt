package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.View
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.core.content.FileProvider
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * APP 升级（docs/16 §4.5 / docs/plan-sections/16-android.md §6）：
 * 启动/手动检查 → 强更/可选弹窗 → 下载 APK → sha256 校验 → FileProvider 安装 intent。
 *
 * 边界：仅 release 变体启用（debug/staging/demo 不检查、不弹强更）；
 * 无 GMS，不做静默安装；正式签名的 APK 才能覆盖安装（测试签名包仅内测侧载）。
 */
object UpgradeManager {

    private const val PREFS = "kids_update_prefs"
    private const val KEY_LAST_CHECK = "last_check_ms"
    private const val KEY_IGNORED = "ignored_version_code"
    private const val CHECK_INTERVAL_MS = 24L * 60 * 60 * 1000

    private var checking = false

    fun maybeCheck(activity: MainActivity, manual: Boolean = false) {
        if (!UpgradePolicy.upgradeEnabled(BuildConfig.UPGRADE_ENABLED, BuildConfig.DEMO_MODE)) {
            if (manual) V2.toast(activity, "当前构建不检查升级（仅 release 正式版检查）")
            return
        }
        if (checking) return
        val prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val last = prefs.getLong(KEY_LAST_CHECK, 0L)
        if (!manual && System.currentTimeMillis() - last < CHECK_INTERVAL_MS) return
        checking = true
        activity.lifecycleScope.launch {
            val info = AppUpdateClient(activity).fetch(BuildConfig.VERSION_CODE)
            checking = false
            prefs.edit().putLong(KEY_LAST_CHECK, System.currentTimeMillis()).apply()
            if (info == null) {
                if (manual) V2.toast(activity, "检查更新失败：请检查网络/服务器设置后重试")
                return@launch
            }
            val ignored = prefs.getInt(KEY_IGNORED, 0)
            when (UpgradePolicy.decide(BuildConfig.VERSION_CODE, info, ignored)) {
                UpgradeAction.NONE -> if (manual) V2.toast(activity, "已是最新版本（${BuildConfig.VERSION_NAME}）")
                UpgradeAction.FORCE -> showDialog(activity, info, force = true)
                UpgradeAction.OPTIONAL -> showDialog(activity, info, force = false)
            }
        }
    }

    private fun showDialog(activity: MainActivity, info: AppVersionInfo, force: Boolean) {
        val message = buildString {
            append("新版本：").append(info.versionName).append("（versionCode ").append(info.versionCode).append("）\n\n")
            if (info.changelog.isNotBlank()) append(info.changelog.take(500))
            else append("包含稳定性与体验优化。")
            if (force) append("\n\n此版本为必须更新版本，更新后才能继续使用。")
            append("\n\n下载后需校验 sha256，并使用系统安装器安装（无 GMS 环境同样可用）。")
        }
        val builder = AlertDialog.Builder(activity)
            .setTitle(if (force) "必须更新" else "发现新版本")
            .setMessage(message)
            .setPositiveButton("立即更新") { _, _ -> downloadAndInstall(activity, info) }
        if (!force) {
            builder.setNegativeButton("稍后", null)
            builder.setNeutralButton("本次忽略") { _, _ ->
                activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putInt(KEY_IGNORED, info.versionCode).apply()
                V2.toast(activity, "已忽略该版本，可在「我的 → 检查更新」重新检查")
            }
        }
        builder.setCancelable(!force)
        builder.show()
    }

    private fun downloadAndInstall(activity: MainActivity, info: AppVersionInfo) {
        val container = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(V2.dp(activity, 20f), V2.dp(activity, 12f), V2.dp(activity, 20f), 0)
        }
        val status = TextView(activity).apply {
            text = "准备下载…"
            textSize = 13f
            setTextColor(V2.color(activity, R.color.v2_text_2))
        }
        val progress = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
        }
        container.addView(progress, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(activity, 6f)))
        container.addView(status, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        val dialog = AlertDialog.Builder(activity)
            .setTitle("正在下载更新")
            .setView(container)
            .setCancelable(false)
            .setNegativeButton("取消", null)
            .create()
        dialog.show()

        activity.lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                download(activity, info) { percent ->
                    activity.runOnUiThread {
                        progress.progress = percent
                        status.text = "已下载 $percent%（" + formatSize(info.sizeBytes) + "）"
                    }
                }
            }
            dialog.dismiss()
            result.fold(
                onSuccess = { file ->
                    status.text = "校验通过，正在打开安装器…"
                    installApk(activity, file)
                },
                onFailure = { error ->
                    val message = when (error) {
                        is UpgradeError -> error.userMessage
                        else -> "下载失败：" + (error.message ?: "网络异常")
                    }
                    AlertDialog.Builder(activity)
                        .setTitle("更新失败")
                        .setMessage(message)
                        .setPositiveButton("重试") { _, _ -> downloadAndInstall(activity, info) }
                        .setNegativeButton("稍后", null)
                        .show()
                },
            )
        }
    }

    private class UpgradeError(val userMessage: String) : Exception(userMessage)

    private fun download(activity: MainActivity, info: AppVersionInfo, onProgress: (Int) -> Unit): Result<File> {
        return runCatching {
            val dir = File(activity.cacheDir, "updates").apply { mkdirs() }
            val target = File(dir, "kidscloud-app-update.apk")
            if (target.exists()) target.delete()
            val client = OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .build()
            val request = Request.Builder().url(info.url).header("Accept", "application/vnd.android.package-archive").build()
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) throw UpgradeError("下载失败：HTTP " + response.code)
                val body = response.body ?: throw UpgradeError("下载失败：响应为空")
                val total = body.contentLength().takeIf { it > 0 } ?: info.sizeBytes
                val digest = MessageDigest.getInstance("SHA-256")
                var downloaded = 0L
                var lastPercent = -1
                FileOutputStream(target).use { output ->
                    body.byteStream().use { input ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                            digest.update(buffer, 0, read)
                            downloaded += read
                            if (total > 0) {
                                val percent = ((downloaded * 100) / total).toInt().coerceIn(0, 100)
                                if (percent != lastPercent) {
                                    lastPercent = percent
                                    onProgress(percent)
                                }
                            }
                        }
                    }
                }
                val actualSha = digest.digest().joinToString("") { byte -> "%02x".format(byte) }
                if (!UpgradePolicy.downloadValid(info.sha256, actualSha, info.sizeBytes, downloaded)) {
                    target.delete()
                    throw UpgradeError("安装包校验失败（sha256/大小不匹配），已删除下载文件")
                }
                target
            }
        }
    }

    private fun installApk(activity: MainActivity, file: File) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        ) {
            V2.toast(activity, "请允许「安装未知应用」后重试")
            runCatching {
                activity.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)
                        .setData(Uri.parse("package:" + activity.packageName)),
                )
            }
            return
        }
        runCatching {
            val uri = FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(intent)
        }.onFailure {
            V2.toast(activity, "打开安装器失败：" + (it.message ?: "未知错误"))
        }
    }

    private fun formatSize(bytes: Long): String = when {
        bytes <= 0L -> "大小未知"
        bytes >= 1024 * 1024 -> String.format("%.1f MiB", bytes / 1024.0 / 1024.0)
        else -> (bytes / 1024) .toString() + " KiB"
    }
}
