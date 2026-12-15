package com.kidscloud.app.v2

import android.content.Context

/**
 * 批次12：切换账号/注册/找回密码时清理账号级本地缓存（设备/统计/记录/告警/事件游标/ack 队列/临时放行）。
 * 不清理：开发者设置、LAN 配对（设备级）、新手引导状态（由调用方决定）。
 */
object AccountCaches {

    fun clear(context: Context) {
        DemoV2Data.demoSession = false
        DemoV2Data.realDevices = emptyList()
        DemoV2Data.realLoading = false
        DemoV2Data.realError = null
        DemoV2Data.realSummary = null
        DemoV2Data.realSummaryLoading = false
        DemoV2Data.realSummaryError = null
        DemoV2Data.realRecords.clear()
        DemoV2Data.realMqttLabel = "未连接"
        DemoV2Data.controlDeviceId = null
        DemoV2Data.tempReleaseUntilMs.clear()
        AlertStore.init(context)
        AlertStore.clear()
        AlertPrefs.resetEventCursor(context)
        AckQueue.clear(context)
    }
}
