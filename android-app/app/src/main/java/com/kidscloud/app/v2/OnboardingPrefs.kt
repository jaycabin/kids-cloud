package com.kidscloud.app.v2

import android.content.Context

/**
 * 产品化 B：新手引导完成标记（仅本地 SharedPreferences，不含敏感数据）。
 * 首次安装/首次进入且未完成时展示；跳过后不再自动弹出；已有会话/已有设备不重复弹。
 */
object OnboardingPrefs {

    private const val PREFS = "kids_onboarding"
    private const val KEY_DONE = "done"

    private fun prefs(ctx: Context) = ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun isDone(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_DONE, false)

    fun markDone(ctx: Context) {
        prefs(ctx).edit().putBoolean(KEY_DONE, true).apply()
    }

    fun reset(ctx: Context) {
        prefs(ctx).edit().remove(KEY_DONE).apply()
    }
}
