package com.kidscloud.app.v2

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.mqtt.MqttForegroundService
import com.kidscloud.app.mqtt.MqttManager
import com.kidscloud.app.mqtt.describeForUi
import com.kidscloud.app.net.ApiErrorKind
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.v2.widgets.BottomNavView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * 正式版主界面（docs/12 v1.3 + task-36）：底部 **5 Tab**（首页/管控/统计/计划/我的）。
 *
 * - demo 变体：作为 launcher 直接进入，使用本地示例数据（DemoV2Data，不联网）；
 * - 正式变体：登录后进入；首页/管控/设备详情接真实 ApiClient + MQTT（设备、状态、指令、回执/超时）；
 *   统计/计划/应用/访客后端未就绪 → 页面显示空态 + 「查看示例」（明确标注示例数据）；
 * - 旧 UI（LoginActivity/DeviceListActivity/ControlActivity）保留为非主入口兜底，不再从桌面进入。
 */
class MainActivity : AppCompatActivity() {

    private lateinit var content: FrameLayout
    private lateinit var nav: BottomNavView
    private var tabIndex = 0
    private var realInitialized = false
    private var lastEventSyncMs = 0L

    /** 通知权限（Android 13+）：拒绝也不影响告警入库/红点，只影响系统通知。 */
    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        V2.toast(
            this,
            if (granted) "通知权限已开启" else "未开启通知权限：告警仍会在告警中心显示，但不会弹系统通知",
        )
    }

    /** 告警变化时刷新首页红点（仅当前在首页时重建，避免打断其他 Tab 操作）。 */
    private val alertListener: () -> Unit = {
        runOnUiThread {
            if (::content.isInitialized && tabIndex == 0) switchTab(0)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (BuildConfig.DEMO_MODE) {
            // demo：直接使用本地示例数据（不联网、不读凭据）。
            DemoV2Data.demoSession = true
        } else if (!DemoV2Data.demoSession && !V2RealRepository.hasSession(this)) {
            goLogin()
            return
        }
        window.statusBarColor = V2.color(this, R.color.v2_bg)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(V2.color(this@MainActivity, R.color.v2_bg))
        }
        content = FrameLayout(this)
        root.addView(content, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        nav = BottomNavView(this).apply { onSelect = { index -> switchTab(index) } }
        root.addView(nav, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, V2.dp(this, 58f)))
        setContentView(root)

        AlertStore.init(this)
        AlertNotifications.ensureChannels(this)
        AlertStore.addListener(alertListener)
        requestNotificationPermissionIfNeeded()
        if (!DemoV2Data.isDemoMode) initReal()
        switchTab(0)
        if (!DemoV2Data.isDemoMode) UpgradeManager.maybeCheck(this)
    }

    override fun onDestroy() {
        AlertStore.removeListener(alertListener)
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        if (!::content.isInitialized) return
        if (!DemoV2Data.isDemoMode && !DemoV2Data.realLoading && DemoV2Data.realDevices.isEmpty()) {
            refreshRealDevices()
        }
        syncEventsFromCloud()
        if (!DemoV2Data.isDemoMode && DemoV2Data.realSummary == null && !DemoV2Data.realSummaryLoading) {
            refreshTelemetry()
        }
        switchTab(tabIndex)
    }

    // ------------------------------------------------------------------
    // 真实数据接线（ApiClient + MQTT）
    // ------------------------------------------------------------------
    private fun initReal() {
        if (realInitialized) return
        realInitialized = true
        V2RealRepository.init(this)
        MqttForegroundService.start(this)
        lifecycleScope.launch {
            MqttManager.state.collect { state ->
                DemoV2Data.realMqttLabel = state.describeForUi()
                if (::content.isInitialized) switchTab(tabIndex)
            }
        }
        lifecycleScope.launch {
            MqttManager.deviceStatuses.collect { statuses ->
                DemoV2Data.realDevices = DemoV2Data.realDevices.map { device ->
                    val status = statuses[device.id] ?: return@map device
                    device.copy(
                        online = status.online,
                        statusLabel = if (status.online) "在线" else "离线",
                    )
                }
                if (::content.isInitialized) switchTab(tabIndex)
            }
        }
        lifecycleScope.launch {
            MqttManager.sessionEvents.collect { hint ->
                Toast.makeText(this@MainActivity, hint, Toast.LENGTH_LONG).show()
                refreshRealDevices()
            }
        }
        refreshRealDevices()
        refreshTelemetry()
    }

    /** T50b：拉取 30 天遥测汇总（页面按日/周/月切片）；失败保留旧缓存并展示错误。 */
    fun refreshTelemetry() {
        if (DemoV2Data.isDemoMode) return
        DemoV2Data.realSummaryLoading = true
        DemoV2Data.realSummaryError = null
        if (::content.isInitialized) switchTab(tabIndex)
        lifecycleScope.launch {
            try {
                val summary = V2RealRepository.telemetrySummary(30)
                DemoV2Data.realSummary = summary
                DemoV2Data.realSummaryLoading = false
            } catch (e: ApiException) {
                DemoV2Data.realSummaryLoading = false
                DemoV2Data.realSummaryError = e.userMessage
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                DemoV2Data.realSummaryLoading = false
                DemoV2Data.realSummaryError = "统计数据加载失败：" + (e.message ?: "网络异常")
            }
            if (::content.isInitialized) switchTab(tabIndex)
        }
    }

    /** 重新拉取真实设备列表；失败时展示可操作错误（重试/重新登录）。 */
    fun refreshRealDevices() {
        if (DemoV2Data.isDemoMode) return
        DemoV2Data.realLoading = true
        DemoV2Data.realError = null
        if (::content.isInitialized) switchTab(tabIndex)
        lifecycleScope.launch {
            try {
                val devices = V2RealRepository.loadDevices()
                val statuses = MqttManager.deviceStatuses.value
                DemoV2Data.realDevices = devices.map { info ->
                    val status = statuses[info.deviceId]
                    DemoV2Data.RealDevice(
                        id = info.deviceId,
                        name = info.displayName ?: info.deviceId,
                        model = "已绑定 · " + (if (info.role == "owner") "所有者" else "成员"),
                        online = status?.online == true,
                        statusLabel = when {
                            status == null -> "状态未知"
                            status.online -> "在线"
                            else -> "离线"
                        },
                    )
                }
                DemoV2Data.realLoading = false
            } catch (e: ApiException) {
                DemoV2Data.realLoading = false
                if (e.kind == ApiErrorKind.UNAUTHORIZED) {
                    goLogin()
                    return@launch
                }
                DemoV2Data.realError = e.userMessage
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                DemoV2Data.realLoading = false
                DemoV2Data.realError = "加载设备失败：${e.message ?: e.javaClass.simpleName}；请检查网络/服务器设置后重试"
            }
            if (::content.isInitialized) switchTab(tabIndex)
        }
    }

    /**
     * 首页/管控/设备详情快捷动作：
     * - demo：直接更新本地示例数据；
     * - 正式：MQTT 下发并等待回执（8s 超时），回执/超时通过 Toast 展示并写入记录。
     */
    fun quickAction(deviceId: String, action: String, minutes: Int? = null) {
        if (DemoV2Data.isDemoMode) {
            when (action) {
                "net.block" -> DemoV2Data.blockDevice(deviceId)
                "net.allow" -> DemoV2Data.allowDevice30(deviceId)
                "quiz.unlock" -> DemoV2Data.allowDevice30(deviceId)
                "restore" -> DemoV2Data.restoreDevice(deviceId)
            }
            switchTab(tabIndex)
            Toast.makeText(this, "已更新演示数据", Toast.LENGTH_SHORT).show()
            return
        }
        val params = when (action) {
            "net.allow", "quiz.unlock" -> {
                if (minutes == null) null else JSONObject().put("minutes", minutes)
            }
            else -> null
        }
        lifecycleScope.launch {
            Toast.makeText(this@MainActivity, "指令发送中…", Toast.LENGTH_SHORT).show()
            try {
                val execution = V2RealRepository.execute(deviceId, action, params)
                val result = execution.result
                val text = when {
                    result != null -> "指令回执：code=${result.code} · ${result.describe()}"
                    execution.timedOut -> "等待设备回执超时（约 ${MqttManager.COMMAND_TIMEOUT_MS / 1000}s），请检查设备在线/网络"
                    execution.offline -> "设备离线，无法下发指令"
                    else -> execution.errorMessage ?: "指令发送失败，请重试"
                }
                DemoV2Data.realRecords.add(
                    0,
                    DemoV2Data.Record("刚刚", text, result?.succeeded == true),
                )
                Toast.makeText(this@MainActivity, text, Toast.LENGTH_LONG).show()
                refreshRealDevices()
            } catch (e: Exception) {
                Toast.makeText(this@MainActivity, "指令发送失败：${e.message ?: "网络异常"}", Toast.LENGTH_LONG).show()
            }
        }
    }

    fun logout() {
        V2RealRepository.logout(this)
        DemoV2Data.demoSession = false
        DemoV2Data.realDevices = emptyList()
        goLogin()
    }

    /** 正式版中「查看示例」：切到本地示例数据（明确标注），不伪装成真实数据。 */
    fun enterDemoFromReal() {
        DemoV2Data.enterDemo()
        switchTab(tabIndex)
    }

    fun exitDemoToReal() {
        DemoV2Data.exitDemo()
        DemoV2Data.demoSession = false
        refreshRealDevices()
        switchTab(tabIndex)
    }

    // ------------------------------------------------------------------
    // Tab / 导航
    // ------------------------------------------------------------------
    private fun switchTab(index: Int) {
        tabIndex = index
        content.removeAllViews()
        val page = when (index) {
            0 -> HomePage.build(this)
            1 -> ControlPage.build(this)
            2 -> StatsPage.build(this)
            3 -> PlanPage.build(this)
            else -> ProfilePage.build(this)
        }
        content.addView(page, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        nav.selectedIndex = index
    }

    fun refreshCurrentTab() = switchTab(tabIndex)

    /** 供页面内入口切换 Tab（如管控中心 → 计划）。 */
    fun selectTab(index: Int) = switchTab(index)

    fun openDeviceDetail(deviceId: String, tab: Int = 0) {
        startActivity(DeviceDetailActivity.intent(this, deviceId, tab))
    }

    fun openAppDetail(appId: String) {
        startActivity(AppDetailActivity.intent(this, appId))
    }

    fun openQuizDashboard() {
        startActivity(QuizDashboardActivity.intent(this))
    }

    fun openGuest() {
        startActivity(GuestActivity.intent(this))
    }

    fun openAlertCenter() {
        startActivity(AlertCenterActivity.intent(this))
    }

    fun openNotificationSettings() {
        startActivity(NotificationSettingsActivity.intent(this))
    }

    /** 手动检查更新（「我的」入口；release 才实际请求版本 API）。 */
    fun checkUpdateManually() {
        UpgradeManager.maybeCheck(this, manual = true)
    }

    /** Android 13+ 首次进主界面时解释并申请通知权限（拒绝不阻塞使用）。 */
    private fun requestNotificationPermissionIfNeeded() {
        if (!AlertNotifications.permissionRequired() || AlertNotifications.canPost(this)) return
        if (DemoV2Data.isDemoMode) return
        if (AlertPrefs.permissionAsked(this)) return
        AlertPrefs.markPermissionAsked(this)
        AlertDialog.Builder(this)
            .setTitle("开启通知")
            .setMessage(
                "开启通知后，可及时收到深夜连接 WiFi、进入认证门户、答题结果、设备离线等告警。\n\n" +
                    "即使不开启，告警仍会记录在「告警中心」并显示红点。",
            )
            .setNegativeButton("暂不", null)
            .setPositiveButton("开启") { _, _ ->
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            .show()
    }

    /** 离线/被杀期间事件补齐（GET /api/events?since=ISO，1 分钟节流；read 取云端 acked）。 */
    private fun syncEventsFromCloud() {
        if (DemoV2Data.isDemoMode || DemoV2Data.demoSession) return
        val now = System.currentTimeMillis()
        if (now - lastEventSyncMs < 60_000L) return
        lastEventSyncMs = now
        lifecycleScope.launch {
            val page = EventSyncClient(this@MainActivity).fetch(AlertPrefs.lastEventSinceIso(this@MainActivity))
            if (page.events.isNotEmpty()) {
                page.events.forEach { event -> AlertStore.add(event) }
            }
            AlertPrefs.setLastEventSinceIso(this@MainActivity, page.nextSince)
            if (::content.isInitialized && tabIndex == 0) switchTab(0)
        }
    }

    private fun goLogin() {
        startActivity(
            Intent(this, LoginActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        finish()
    }
}
