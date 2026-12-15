package com.kidscloud.app.v2

import android.app.Activity
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.net.ApiException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * 产品化 C：「我的」只保留家长需要的入口——
 * 账号、添加设备、切换设备、帮助、关于（版本号连点 7 次进入隐藏的开发者设置）。
 * 服务器地址/连接方式/演示/示例等均不出现在本页。
 */
object ProfilePage {

    private var versionTaps = 0

    fun build(host: MainActivity): View {
        val ctx = host
        val page = V2.scrollPage(ctx)
        val root = V2.pageContent(ctx)
        page.addView(root)

        root.addView(V2.titleRow(ctx, "我的", ""))
        root.addView(accountCard(ctx, host))

        val card = V2.card(ctx)
        card.addView(entryRow(ctx, "添加设备", "输入设备标签上的 6 位绑定码") { host.openAddDevice() })
        card.addView(V2.divider(ctx))
        card.addView(entryRow(ctx, "切换设备", "查看并切换家里的设备") { showDeviceSwitch(ctx, host) })
        card.addView(V2.divider(ctx))
        if (!DemoV2Data.isDemoMode) {
            card.addView(entryRow(ctx, "修改密码", "更换登录密码") { showChangePassword(ctx, host) })
            card.addView(V2.divider(ctx))
        }
        card.addView(entryRow(ctx, "家庭与成员", "家人共同管理说明") { showFamily(ctx) })
        card.addView(V2.divider(ctx))
        card.addView(entryRow(ctx, "隐私与日志保留", "我们统计什么、保留多久") { showPrivacy(ctx) })
        card.addView(V2.divider(ctx))
        card.addView(entryRow(ctx, "帮助", "添加设备、断网、答题使用说明") { showHelp(ctx) })
        card.addView(V2.divider(ctx))
        card.addView(
            entryRow(
                ctx,
                "关于小树守护",
                "版本 " + BuildConfig.VERSION_NAME,
            ) { onVersionTap(host) },
        )
        root.addView(card)

        val footer = V2.caption(ctx, "小树守护 · 让上网有规矩，也有温度")
        footer.setPadding(0, V2.dp(ctx, 24f), 0, 0)
        footer.gravity = android.view.Gravity.CENTER_HORIZONTAL
        root.addView(footer)
        return page
    }

    private fun accountCard(ctx: Activity, host: MainActivity): View {
        val card = V2.card(ctx)
        val row = V2.row(ctx)
        row.addView(V2.avatar(ctx, "家", R.color.v2_brand, 44f))
        val col = V2.column(ctx)
        col.setPadding(V2.dp(ctx, 12f), 0, 0, 0)
        col.addView(V2.h2(ctx, "家长账号"))
        val userId = V2RealRepository.currentUserId(ctx)
        col.addView(V2.caption(ctx, if (userId != null) "账号：" + userId else "本地账号"))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        card.addView(row)
        if (!DemoV2Data.isDemoMode) {
            val logout = V2.btn(ctx, "退出登录", V2.BtnStyle.OUTLINE)
            logout.layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(ctx, 44f))
            logout.setOnClickListener { host.logout() }
            card.addView(logout)
        }
        return card
    }

    private fun entryRow(ctx: Activity, title: String, subtitle: String, onClick: () -> Unit): View {
        val row = V2.row(ctx)
        val col = V2.column(ctx)
        col.addView(V2.text(ctx, title, 15f, V2.color(ctx, R.color.v2_text_1), bold = true))
        col.addView(V2.caption(ctx, subtitle))
        row.addView(col, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(V2.text(ctx, "›", 20f, V2.color(ctx, R.color.v2_text_3)))
        row.setPadding(0, V2.dp(ctx, 14f), 0, V2.dp(ctx, 14f))
        row.isClickable = true
        row.setOnClickListener { onClick() }
        return row
    }

    /** 隐藏入口：版本号连点 7 次打开开发者设置（主流程无可见入口）。 */
    private fun onVersionTap(host: MainActivity) {
        versionTaps += 1
        if (versionTaps >= 7) {
            versionTaps = 0
            host.openDeveloperSettings()
        }
    }

    private fun devicesForDisplay(): List<Pair<String, Boolean>> {
        if (DemoV2Data.isDemoMode) {
            return DemoV2Data.devices.map { it.id to it.online }
        }
        return DemoV2Data.realDevices.map { it.id to it.online }
    }

    private fun showDeviceSwitch(ctx: Activity, host: MainActivity) {
        val devices = devicesForDisplay()
        if (devices.isEmpty()) {
            V2.toast(ctx, "还没有设备，请先添加")
            return
        }
        val names = devices.map { (id, online) ->
            val label = if (DemoV2Data.isDemoMode) {
                DemoV2Data.devices.firstOrNull { it.id == id }?.name ?: id
            } else {
                DemoV2Data.realDevices.firstOrNull { it.id == id }?.name ?: id
            }
            label + if (online) " · 在线" else " · 离线"
        }.toTypedArray()
        AlertDialog.Builder(ctx)
            .setTitle("切换设备")
            .setItems(names) { _, which ->
                val id = devices[which].first
                DemoV2Data.controlDeviceId = id
                host.openDeviceDetail(id)
            }
            .setNegativeButton("取消", null)
            .show()
    }

    /** N27：修改密码弹窗（旧密码/新密码/确认新密码）；前端校验通过后调接口，成功清会话回登录。 */
    private fun showChangePassword(ctx: Activity, host: MainActivity) {
        val panel = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(V2.dp(ctx, 20f), V2.dp(ctx, 8f), V2.dp(ctx, 20f), 0)
        }
        val oldInput = passwordInput(ctx, "旧密码")
        val newInput = passwordInput(ctx, "新密码（至少 10 位，含字母和数字）")
        val confirmInput = passwordInput(ctx, "确认新密码")
        val errorText = V2.text(ctx, "", 13f, V2.color(ctx, R.color.v2_danger))
        errorText.visibility = View.GONE
        panel.addView(oldInput)
        panel.addView(newInput)
        panel.addView(confirmInput)
        panel.addView(errorText)

        val dialog = AlertDialog.Builder(ctx)
            .setTitle("修改密码")
            .setView(panel)
            .setNegativeButton("取消", null)
            .setPositiveButton("确认修改", null)
            .create()
        dialog.setOnShowListener {
            val positive = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            positive.setOnClickListener {
                val oldPwd = oldInput.text?.toString().orEmpty()
                val newPwd = newInput.text?.toString().orEmpty()
                val confirmPwd = confirmInput.text?.toString().orEmpty()
                val invalid = PasswordChangeRules.validate(oldPwd, newPwd, confirmPwd)
                if (invalid != null) {
                    errorText.visibility = View.VISIBLE
                    errorText.text = invalid
                    return@setOnClickListener
                }
                errorText.visibility = View.GONE
                positive.isEnabled = false
                positive.text = "修改中…"
                host.lifecycleScope.launch {
                    try {
                        V2RealRepository.changePassword(oldPwd, newPwd)
                        dialog.dismiss()
                        host.onPasswordChanged()
                    } catch (e: ApiException) {
                        if (PasswordChangeRules.shouldReauthenticate(e.kind.name, e.serverCode)) {
                            dialog.dismiss()
                            V2.toast(ctx, PasswordChangeRules.errorMessage(e.kind.name, e.serverCode))
                            host.handleUnauthorized()
                        } else {
                            errorText.visibility = View.VISIBLE
                            errorText.text = PasswordChangeRules.errorMessage(e.kind.name, e.serverCode)
                            positive.isEnabled = true
                            positive.text = "确认修改"
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        errorText.visibility = View.VISIBLE
                        errorText.text = "修改失败，请稍后重试"
                        positive.isEnabled = true
                        positive.text = "确认修改"
                    }
                }
            }
        }
        dialog.show()
    }

    private fun passwordInput(ctx: Activity, hint: String): EditText = EditText(ctx).apply {
        this.hint = hint
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        textSize = 15f
        setTextColor(V2.color(ctx, R.color.v2_text_1))
        setHintTextColor(V2.color(ctx, R.color.v2_text_3))
        setBackground(V2.rounded(ctx, R.color.v2_surface, 12f, strokeColorRes = R.color.v2_border))
        setPadding(V2.dp(ctx, 12f), V2.dp(ctx, 12f), V2.dp(ctx, 12f), V2.dp(ctx, 12f))
        minHeight = V2.dp(ctx, 48f)
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.bottomMargin = V2.dp(ctx, 12f)
        layoutParams = lp
    }

    private fun showFamily(ctx: Activity) {
        AlertDialog.Builder(ctx)
            .setTitle("家庭与成员")
            .setMessage(
                "一个账号可以管理家里已绑定的设备；需要家人一起管理时，请使用同一账号登录。\n\n" +
                    "成员邀请与角色设置正在准备中。",
            )
            .setPositiveButton("知道了", null)
            .show()
    }

    private fun showPrivacy(ctx: Activity) {
        AlertDialog.Builder(ctx)
            .setTitle("隐私与日志保留")
            .setMessage(
                "我们只统计上网时长、应用类别和事件记录，不采集聊天内容或浏览内容。\n\n" +
                    "操作记录与事件记录会按服务条款约定的期限自动清理；具体期限以购买时提供的服务说明为准。",
            )
            .setPositiveButton("知道了", null)
            .show()
    }

    private fun showHelp(ctx: Activity) {
        AlertDialog.Builder(ctx)
            .setTitle("帮助")
            .setMessage(
                "添加设备：给设备通电并连好家里的 Wi-Fi，在「我的 → 添加设备」输入设备标签上的 6 位绑定码。\n\n" +
                    "断网 / 恢复上网：在首页点设备卡片上的按钮，或到「管控」里操作。\n\n" +
                    "答题：在「管控」里开启或关闭答题；也可以通过「临时放行」给孩子一段上网时间。\n\n" +
                    "应用与分类：在「管控」点「应用与分类」，按应用或类别限制。\n\n" +
                    "忘记密码：在登录页点“忘记密码”，用注册邮箱接收验证码后重置。",
            )
            .setPositiveButton("知道了", null)
            .show()
    }
}
