package com.kidscloud.app.mqtt

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.kidscloud.app.R
import com.kidscloud.app.auth.TokenStore
import com.kidscloud.app.ui.DeviceListActivity
import com.kidscloud.app.util.Logx
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * MQTT 前台服务（契约 §9 / docs/06 §4.5）。
 *
 * - Android 8+ 必须有 notification channel；targetSdk 34 需在 Manifest 声明
 *   `foregroundServiceType="dataSync"` + FOREGROUND_SERVICE_DATA_SYNC 权限；
 * - 连接本身由 [MqttManager] 单例管理；服务只负责「保活 + 常驻通知 + 生命周期收敛」；
 * - 凭据从 TokenStore 读取，**不通过 Intent 传递**（避免明文进入系统日志/Bundle）；
 * - 不实现 IMqttService/IBinder：页面通过 MqttManager.state/deviceStatuses 观察状态。
 */
class MqttForegroundService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var observeJob: Job? = null
    private var notificationManager: NotificationManager? = null

    override fun onCreate() {
        super.onCreate()
        notificationManager = getSystemService(NOTIFICATION_SERVICE) as? NotificationManager
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // 走到这里必定是「用户已登录 → 需要 MQTT 长连接」；未登录直接退出前台服务。
        val tokenStore = try {
            TokenStore.get(this)
        } catch (e: Exception) {
            Logx.e("凭据存储不可用，停止前台服务", e)
            stopSelf()
            return START_NOT_STICKY
        }
        val hasUsableCredentials = runCatching {
            tokenStore.hasUsableSession() && tokenStore.hasMqttCredentials()
        }.getOrDefault(false)
        if (!hasUsableCredentials) {
            Logx.w("前台服务启动被忽略：未登录或缺少 MQTT 凭据")
            stopSelf()
            return START_NOT_STICKY
        }

        MqttManager.init(applicationContext)
        startForeground(NOTIFICATION_ID, buildNotification(getString(R.string.notif_connecting)))
        MqttManager.start()
        observeMqttState()

        // START_NOT_STICKY：进程被杀后不自动拉起（避免 Android 12+ 后台启动前台服务限制），
        // 家长重新打开 APP 时再建立连接；retained 状态在重连后自动刷新（docs/06 §4.5-5）。
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        observeJob?.cancel()
        observeJob = null
        scope.cancel()
        // 服务销毁（用户退出登录/系统回收）时断开连接，避免线程与连接泄漏。
        MqttManager.stop()
        Logx.i("MqttForegroundService 销毁，MQTT 已断开")
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun observeMqttState() {
        if (observeJob?.isActive == true) return
        observeJob = scope.launch {
            MqttManager.state.collect { state ->
                val text = when (state) {
                    MqttState.Disconnected -> getString(R.string.notif_connecting)
                    MqttState.Connecting -> getString(R.string.notif_connecting)
                    MqttState.Connected -> getString(R.string.notif_connected)
                    is MqttState.Reconnecting -> getString(R.string.notif_reconnecting)
                    is MqttState.AuthFailed -> getString(R.string.notif_auth_failed)
                    is MqttState.SessionRevoked -> getString(R.string.notif_session_revoked)
                    is MqttState.Error -> getString(R.string.notif_error, state.message)
                }
                notificationManager?.notify(NOTIFICATION_ID, buildNotification(text))
            }
        }
    }

    private fun buildNotification(text: String): Notification {
        val openAppIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, DeviceListActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_kids)
            .setContentTitle(getString(R.string.notif_title))
            .setContentText(text)
            .setContentIntent(openAppIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.notif_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.notif_channel_desc)
            setShowBadge(false)
        }
        notificationManager?.createNotificationChannel(channel)
    }

    companion object {
        private const val CHANNEL_ID = "kids_mqtt_connection"
        private const val NOTIFICATION_ID = 1001

        /** 登录并进入设备列表后启动（幂等）。 */
        fun start(context: Context) {
            val intent = Intent(context, MqttForegroundService::class.java)
            ContextCompat.startForegroundService(context, intent)
        }

        /** 退出登录时停止（同时 MqttManager.stop()）。 */
        fun stop(context: Context) {
            context.stopService(Intent(context, MqttForegroundService::class.java))
        }
    }
}
