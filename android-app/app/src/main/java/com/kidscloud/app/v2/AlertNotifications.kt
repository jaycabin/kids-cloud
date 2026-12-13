package com.kidscloud.app.v2

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import com.kidscloud.app.R
import java.util.Calendar

/**
 * 告警通知（docs/16 §4.4；无 GMS 场景 V1 主通道）。
 *
 * 渠道：`alerts` = IMPORTANCE_HIGH（告警），`service` = IMPORTANCE_LOW（MQTT 前台服务常驻通知）。
 * 限制：Android 13+ 需 POST_NOTIFICATIONS 运行时权限；进程被杀/厂商省电策略下可能延迟或收不到，
 * 页面与设置中明示；未授权时告警仍进入本地告警中心（红点），只是不弹系统通知。
 */
object AlertNotifications {

    const val CHANNEL_ALERTS = "kids_alerts"
    const val CHANNEL_SERVICE = "kids_mqtt_connection"

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val alerts = NotificationChannel(
            CHANNEL_ALERTS,
            "家庭告警",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "深夜连接 WiFi、进入认证门户、答题结果、设备离线等提醒"
            enableVibration(true)
            setShowBadge(true)
        }
        val service = NotificationChannel(
            CHANNEL_SERVICE,
            "连接服务",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "保持与家庭路由器的安全连接（常驻低优先级通知）"
            setShowBadge(false)
        }
        manager.createNotificationChannel(alerts)
        manager.createNotificationChannel(service)
    }

    fun canPost(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    fun permissionRequired(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU

    /** 返回 true 表示已发系统通知（未授权/免打扰/类型关闭时返回 false，但告警仍入库）。 */
    fun show(context: Context, event: AlertEvent): Boolean {
        if (!canPost(context)) return false
        if (!shouldNotify(context, event)) return false
        ensureChannels(context)
        val manager = context.getSystemService(NotificationManager::class.java) ?: return false
        val openIntent = Intent(context, AlertCenterActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val pending = PendingIntent.getActivity(
            context,
            event.eventId.hashCode(),
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_stat_kids)
            .setContentTitle(event.title)
            .setContentText(event.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(event.body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setContentIntent(pending)
            .build()
        manager.notify(event.eventId.hashCode(), notification)
        return true
    }

    private fun shouldNotify(context: Context, event: AlertEvent): Boolean {
        val calendar = Calendar.getInstance()
        val nowMinute = calendar.get(Calendar.HOUR_OF_DAY) * 60 + calendar.get(Calendar.MINUTE)
        return AlertRules.shouldNotify(
            event = event,
            nowMinute = nowMinute,
            dndEnabled = AlertPrefs.dndEnabled(context),
            dndStartMinute = AlertPrefs.dndStartMinute(context),
            dndEndMinute = AlertPrefs.dndEndMinute(context),
            notifyNight = AlertPrefs.notifyNight(context),
            notifyPortal = AlertPrefs.notifyPortal(context),
            notifyExam = AlertPrefs.notifyExam(context),
            notifyOffline = AlertPrefs.notifyOffline(context),
            notifyOther = AlertPrefs.notifyOther(context),
        )
    }
}
