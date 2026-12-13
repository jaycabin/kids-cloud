package com.kidscloud.app

import android.app.Application
import com.kidscloud.app.mqtt.MqttForegroundService
import com.kidscloud.app.mqtt.MqttManager
import com.kidscloud.app.util.Logx

/**
 * Application 入口：初始化 MQTT 单例所需的 Context 与凭据存储。
 * 不在启动时自动连接 MQTT：只有登录且进入设备列表后才由前台服务建立连接（docs/06 §4.5）。
 */
class KidsCloudApp : Application() {

    override fun onCreate() {
        super.onCreate()
        INSTANCE = this
        if (BuildConfig.DEMO_MODE) {
            // 演示版：不初始化 MQTT、不读取任何网络/凭据配置（demo 变体只展示内置演示数据）。
            Logx.i("KidsCloudApp 启动（演示模式：不联网、不初始化 MQTT）")
        } else {
            MqttManager.init(this)
            Logx.i("KidsCloudApp 启动（API_HOST=${BuildConfig.API_HOST}）")
        }
    }

    companion object {
        @Volatile
        lateinit var INSTANCE: KidsCloudApp
            private set

        /** 前台服务结束/退出登录时统一收敛连接（避免泄漏长连接）。 */
        fun stopMqttService() {
            if (BuildConfig.DEMO_MODE) return
            INSTANCE.stopService(android.content.Intent(INSTANCE, MqttForegroundService::class.java))
            MqttManager.stop()
        }
    }
}
