package com.kidscloud.app.v2

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import android.app.TimePickerDialog
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R

/**
 * 通知设置（task-52）：Android 13 通知权限、告警/服务渠道、免打扰时段、告警类型开关。
 *
 * 无 GMS：V1 依赖 MQTT + 前台服务 + 高优先级渠道；页面说明进程被杀/厂商省电可能收不到。
 */
class NotificationSettingsActivity : AppCompatActivity() {

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { _ ->
        AlertPrefs.markPermissionAsked(this)
        render()
        V2.toast(
            this,
            if (AlertNotifications.canPost(this)) "通知权限已开启" else "未获得通知权限：告警仍会出现在告警中心，但不会弹出系统通知",
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BuildConfig.DEMO_MODE) AlertStore.init(this)
        window.statusBarColor = V2.color(this, R.color.v2_bg)
        render()
    }

    private fun render() {
        setContentView(buildUi())
    }

    private fun buildUi(): View {
        val page = V2.scrollPage(this)
        val root = V2.pageContent(this)
        page.addView(root)

        root.addView(backBar())
        root.addView(V2.titleRow(this, "通知设置", "告警提醒 · 免打扰 · 权限"))
        root.addView(permissionCard())
        root.addView(channelCard())
        root.addView(dndCard())
        root.addView(typeCard())
        root.addView(noteCard())
        return page
    }

    private fun permissionCard(): View {
        val card = V2.card(this)
        val granted = AlertNotifications.canPost(this)
        card.addView(V2.h2(this, "系统通知权限"))
        card.addView(
            V2.body(
                this,
                if (granted) "已开启：可收到深夜连接/门户/答题/离线等系统通知。"
                else "未开启：告警仍会出现在「告警中心」并显示红点，但不会弹出系统通知。",
            ),
        )
        if (!granted) {
            val request = V2.btn(this, "申请通知权限", V2.BtnStyle.BRAND)
            request.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
            request.setOnClickListener {
                if (AlertNotifications.permissionRequired()) {
                    AlertPrefs.markPermissionAsked(this)
                    permissionLauncher.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                } else {
                    openSystemNotificationSettings()
                }
            }
            card.addView(request)
        }
        return card
    }

    private fun channelCard(): View {
        val card = V2.card(this)
        card.addView(V2.h2(this, "通知渠道"))
        card.addView(V2.labelledRow(this, "家庭告警", "高优先级（可响铃/震动/横幅）"))
        card.addView(V2.labelledRow(this, "连接服务", "低优先级常驻通知（MQTT 前台服务）"))
        val button = V2.btn(this, "打开系统通知设置", V2.BtnStyle.OUTLINE)
        button.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 44f))
        button.setOnClickListener { openSystemNotificationSettings() }
        card.addView(button)
        return card
    }

    private fun dndCard(): View {
        val card = V2.card(this)
        card.addView(V2.h2(this, "免打扰时段"))
        val enabledRow = V2.row(this)
        enabledRow.addView(V2.body(this, "开启免打扰（定时段内不弹系统通知）"), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        val toggle = SwitchCompat(this).apply {
            isChecked = AlertPrefs.dndEnabled(this@NotificationSettingsActivity)
            contentDescription = "免打扰"
            setOnCheckedChangeListener { _, checked ->
                AlertPrefs.setDnd(
                    this@NotificationSettingsActivity,
                    checked,
                    AlertPrefs.dndStartMinute(this@NotificationSettingsActivity),
                    AlertPrefs.dndEndMinute(this@NotificationSettingsActivity),
                )
                render()
            }
        }
        enabledRow.addView(toggle)
        card.addView(enabledRow)
        card.addView(
            pickerRow("开始时间", AlertPrefs.dndStartMinute(this)) { minute ->
                AlertPrefs.setDnd(this, AlertPrefs.dndEnabled(this), minute, AlertPrefs.dndEndMinute(this))
                render()
            },
        )
        card.addView(
            pickerRow("结束时间", AlertPrefs.dndEndMinute(this)) { minute ->
                AlertPrefs.setDnd(this, AlertPrefs.dndEnabled(this), AlertPrefs.dndStartMinute(this), minute)
                render()
            },
        )
        card.addView(V2.caption(this, "免打扰期间告警仍记录在告警中心（红点/未读），只是不弹系统通知。"))
        return card
    }

    private fun typeCard(): View {
        val card = V2.card(this)
        card.addView(V2.h2(this, "接收哪些告警"))
        card.addView(typeRow("夜间连接 WiFi", AlertPrefs.notifyNight(this), "night"))
        card.addView(typeRow("进入认证门户", AlertPrefs.notifyPortal(this), "portal"))
        card.addView(typeRow("答题通过/失败", AlertPrefs.notifyExam(this), "exam"))
        card.addView(typeRow("设备离线/上线", AlertPrefs.notifyOffline(this), "offline"))
        card.addView(typeRow("其他家庭网络事件", AlertPrefs.notifyOther(this), "other"))
        return card
    }

    private fun typeRow(label: String, checked: Boolean, key: String): View {
        val row = V2.row(this)
        row.setPadding(0, V2.dp(this, 6f), 0, V2.dp(this, 6f))
        row.addView(V2.body(this, label), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(
            SwitchCompat(this).apply {
                isChecked = checked
                setOnCheckedChangeListener { _, value ->
                    AlertPrefs.setNotifyType(this@NotificationSettingsActivity, key, value)
                }
            },
        )
        return row
    }

    private fun noteCard(): View {
        val card = V2.softCard(this, R.color.v2_info_soft)
        card.addView(V2.text(this, "无 GMS 环境的推送限制", 15f, V2.color(this, R.color.v2_brand_dark), bold = true))
        card.addView(
            V2.body(
                this,
                "V1 通过 MQTT + 前台服务 + 高优先级渠道接收告警；若系统或厂商省电策略杀掉 APP，通知可能延迟或收不到，" +
                    "重新打开 APP 后会从服务端/本地补齐未读告警。可在系统设置中允许后台运行/关闭省电限制。",
            ),
        )
        return card
    }

    private fun pickerRow(label: String, minute: Int, onPicked: (Int) -> Unit): View {
        val row = V2.row(this)
        row.setPadding(0, V2.dp(this, 6f), 0, V2.dp(this, 6f))
        row.addView(V2.body(this, label), LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        val value = V2.text(this, AlertPrefs.formatMinute(minute), 15f, V2.color(this, R.color.v2_brand), bold = true)
        value.setPadding(V2.dp(this, 8f), V2.dp(this, 4f), V2.dp(this, 8f), V2.dp(this, 4f))
        value.isClickable = true
        value.setOnClickListener {
            TimePickerDialog(
                this,
                { _, hour, selectedMinute -> onPicked(hour * 60 + selectedMinute) },
                minute / 60,
                minute % 60,
                true,
            ).show()
        }
        row.addView(value)
        return row
    }

    private fun backBar(): View {
        val row = V2.row(this)
        row.setPadding(0, V2.dp(this, 4f), 0, V2.dp(this, 4f))
        val back = V2.text(this, "‹ 返回", 15f, V2.color(this, R.color.v2_brand), bold = true)
        back.setPadding(0, V2.dp(this, 8f), V2.dp(this, 8f), V2.dp(this, 8f))
        back.isClickable = true
        back.setOnClickListener { finish() }
        row.addView(back)
        row.addView(V2.caption(this, "通知设置"))
        return row
    }

    private fun openSystemNotificationSettings() {
        runCatching {
            startActivity(
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, packageName),
            )
        }.onFailure {
            runCatching {
                startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(Uri.parse("package:" + packageName)),
                )
            }
        }
    }

    companion object {
        fun intent(context: Context): Intent = Intent(context, NotificationSettingsActivity::class.java)
    }
}
