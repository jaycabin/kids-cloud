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
import com.kidscloud.app.lan.LanController
import com.kidscloud.app.lan.LanPairActivity
import com.kidscloud.app.lan.LanTransport
import com.kidscloud.app.lan.RoutedCommandResult
import com.kidscloud.app.lan.TransportRouter
import com.kidscloud.app.mqtt.DeviceConnection
import com.kidscloud.app.mqtt.DeviceStatusEvent
import com.kidscloud.app.mqtt.MqttForegroundService
import com.kidscloud.app.mqtt.MqttManager
import com.kidscloud.app.mqtt.describeForUi
import com.kidscloud.app.mqtt.toConnection
import com.kidscloud.app.net.ApiErrorKind
import com.kidscloud.app.net.ApiException
import com.kidscloud.app.v2.widgets.BottomNavView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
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

    /** 告警变化时刷新首页/动态页（仅当前在这两个 Tab 时重建，避免打断其他 Tab 操作）。 */
    private val alertListener: () -> Unit = {
        runOnUiThread {
            if (::content.isInitialized && (tabIndex == 0 || tabIndex == 3)) switchTab(tabIndex)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        LanController.init(this)
        // 进入任何页面先按持久化开关校正演示状态，避免旧内存状态/异常退出后卡在演示模式。
        DemoV2Data.bind(this)
        val lanOnly = !BuildConfig.DEMO_MODE && !DemoV2Data.demoSession &&
            LanController.isEnabled(this) && !V2RealRepository.hasSession(this)
        if (BuildConfig.DEMO_MODE) {
            // demo：直接使用本地示例数据（不联网、不读凭据）。
            DemoV2Data.demoSession = true
        } else if (!DemoV2Data.demoSession && !V2RealRepository.hasSession(this) && !lanOnly) {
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
        if (!DemoV2Data.isDemoMode) {
            if (lanOnly) initLanOnly() else initReal()
        }
        switchTab(0)
        startReleaseTicker()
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
            // S02：LAN-only 无云端登录时不得触发云端设备刷新（否则无 token 401 被踢登录）
            if (V2RealRepository.hasSession(this)) {
                refreshRealDevices()
            } else if (LanController.isEnabled(this)) {
                refreshLanStatus()
            }
        }
        syncEventsFromCloud()
        if (!DemoV2Data.isDemoMode && DemoV2Data.realSummary == null && !DemoV2Data.realSummaryLoading && V2RealRepository.hasSession(this)) {
            refreshTelemetry()
        }
        if (!DemoV2Data.isDemoMode) {
            DemoV2Data.realMqttLabel = TransportRouter.label(this)
            if (LanController.isEnabled(this)) refreshLanIfPaired()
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
                applyMqttStatuses(statuses)
                if (::content.isInitialized) switchTab(tabIndex)
            }
        }
        // S16：retained status 有 TTL（2 分钟无更新降级 UNKNOWN）；定时重算，避免 LWT 丢失时永久显示在线。
        lifecycleScope.launch {
            while (isActive) {
                delay(STATUS_TICKER_MS)
                if (!DemoV2Data.isDemoMode && V2RealRepository.hasSession(this@MainActivity)) {
                    applyMqttStatuses(MqttManager.deviceStatuses.value)
                    if (::content.isInitialized) switchTab(tabIndex)
                }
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
        refreshLanIfPaired()
    }

    /** S16：retained status → 三态（online/offline/unknown）统一映射；收到推送与 30s ticker 共用。 */
    private fun applyMqttStatuses(statuses: Map<String, DeviceStatusEvent>) {
        val now = System.currentTimeMillis()
        DemoV2Data.realDevices = DemoV2Data.realDevices.map { device ->
            val status = statuses[device.id] ?: return@map device
            val connection = status.toConnection(now)
            if (connection == DeviceConnection.UNKNOWN) {
                // 过期 status 不覆盖后端 online 兜底。
                device.copy(statusLabel = if (device.online) "在线" else "暂时无法确认")
            } else {
                device.copy(
                    online = connection == DeviceConnection.ONLINE,
                    statusLabel = if (connection == DeviceConnection.ONLINE) "在线" else "离线",
                )
            }
        }
    }

    /** 仅局域网模式：无云端登录，设备来自 pair/status；云端数据页为空态。 */
    private fun initLanOnly() {
        DemoV2Data.realMqttLabel = "已连接"
        DemoV2Data.realSummary = null
        DemoV2Data.realSummaryError = "局域网模式：无云端统计/事件（云端数据页显示空态）"
        refreshLanStatus()
    }

    /** S02/M3：LAN-only 刷新只走本地 status（多台逐台刷新，单台失败不影响其他），不触碰云端 API。 */
    fun refreshLanStatus() {
        if (!LanController.isEnabled(this)) return
        lifecycleScope.launch {
            val statuses = withContext(Dispatchers.IO) { LanController.refreshAllStatuses(this@MainActivity) }
            applyLanStatuses(statuses)
            DemoV2Data.realMqttLabel = TransportRouter.label(this@MainActivity)
            DemoV2Data.realLoading = false
            if (::content.isInitialized) switchTab(tabIndex)
        }
    }

    /** 首页/设备页刷新按钮：按当前模式选择云端或 LAN-only 刷新（S02）。 */
    fun refreshDevicesForCurrentMode() {
        if (V2RealRepository.hasSession(this)) {
            refreshRealDevices()
            refreshTelemetry()
        } else {
            refreshLanStatus()
        }
    }

    /** M3：LAN-only 设备列表来自全部已配对设备（current 优先），status 缺失显示“不可达”。 */
    private fun applyLanStatuses(statuses: Map<String, com.kidscloud.app.lan.LanStatus>) {
        val pairings = LanController.pairings(this)
        val activeId = LanController.activeDeviceId(this)
        val ordered = pairings.sortedBy { if (it.deviceId == activeId) 0 else 1 }
        DemoV2Data.realDevices = ordered.map { pairing ->
            val status = statuses[pairing.deviceId]
            val stateText = when {
                !pairing.enabled -> "离线"
                status == null -> "离线"
                status.state.state == "locked" -> "已锁定"
                status.state.state == "unlocked" -> "已放行"
                status.state.state == "answering" -> "答题中"
                else -> status.state.state
            }
            DemoV2Data.RealDevice(
                id = pairing.deviceId,
                name = if (ordered.size > 1) "家庭路由器 · " + pairing.deviceId.takeLast(4) else "家庭路由器",
                model = "已绑定",
                online = pairing.enabled && status != null,
                statusLabel = stateText,
                restricted = status?.state?.state == "locked" || status?.state?.state == "answering",
            )
        }
    }

    /** 云端模式也可能已配对 LAN：刷新状态/标签（不覆盖云端设备列表；云端多设备不受影响）。 */
    private fun refreshLanIfPaired() {
        if (!LanController.isEnabled(this)) return
        lifecycleScope.launch {
            val statuses = withContext(Dispatchers.IO) { LanController.refreshAllStatuses(this@MainActivity) }
            if (DemoV2Data.realDevices.isEmpty() && statuses.isNotEmpty()) applyLanStatuses(statuses)
            DemoV2Data.realMqttLabel = TransportRouter.label(this@MainActivity)
            if (::content.isInitialized) switchTab(tabIndex)
        }
    }

    /** T50b：拉取 30 天遥测汇总（页面按日/周/月切片）；失败保留旧缓存并展示错误。 */
    fun refreshTelemetry() {
        if (DemoV2Data.isDemoMode) return
        if (!V2RealRepository.hasSession(this)) {
            DemoV2Data.realSummaryLoading = false
            if (!LanController.isEnabled(this)) {
                DemoV2Data.realSummaryError = "未登录云端：无法加载云端统计"
            } else {
                DemoV2Data.realSummaryError = "局域网模式：无云端统计/事件（云端数据页显示空态）"
            }
            if (::content.isInitialized) switchTab(tabIndex)
            return
        }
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
                if (e.kind == ApiErrorKind.UNAUTHORIZED) {
                    handleUnauthorized()
                    return@launch
                }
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
        // S02/S03：无云端会话（LAN-only 或 token 已清）不得请求云端；交由登录/LAN 流程处理
        if (!V2RealRepository.hasSession(this)) {
            DemoV2Data.realLoading = false
            if (LanController.isEnabled(this)) refreshLanStatus()
            return
        }
        DemoV2Data.realLoading = true
        DemoV2Data.realError = null
        if (::content.isInitialized) switchTab(tabIndex)
        lifecycleScope.launch {
            try {
                val devices = V2RealRepository.loadDevices()
                val statuses = MqttManager.deviceStatuses.value
                // S04：设备列表成功后同步 MQTT 订阅集合（status/cmd/result），绑定/解绑/刷新一致
                MqttManager.setDevices(devices.map { it.deviceId })
                if (devices.isNotEmpty()) OnboardingPrefs.markDone(this@MainActivity)
                val previousRestricted = DemoV2Data.realDevices.associate { it.id to it.restricted }
                val now = System.currentTimeMillis()
                DemoV2Data.realDevices = devices.map { info ->
                    val status = statuses[info.deviceId]
                    val connection = status?.toConnection(now)
                    // 在线兜底：MQTT 明确在线/离线优先；没有 MQTT 状态或状态过期时用后端 REST online。
                    val online = when (connection) {
                        DeviceConnection.ONLINE -> true
                        DeviceConnection.OFFLINE -> false
                        else -> info.online
                    }
                    DemoV2Data.RealDevice(
                        id = info.deviceId,
                        name = info.displayName ?: info.deviceId,
                        model = "已绑定 · " + (if (info.role == "owner") "所有者" else "成员"),
                        online = online,
                        statusLabel = when {
                            connection == DeviceConnection.ONLINE -> "在线"
                            connection == DeviceConnection.OFFLINE -> "离线"
                            online -> "在线"
                            else -> "暂时无法确认"
                        },
                        restricted = previousRestricted[info.deviceId] ?: false,
                    )
                }
                DemoV2Data.realLoading = false
            } catch (e: ApiException) {
                DemoV2Data.realLoading = false
                if (e.kind == ApiErrorKind.UNAUTHORIZED) {
                    // S03：先清 token/MQTT 再跳登录（避免 LoginActivity 自动 goMain 死循环）
                    handleUnauthorized()
                    return@launch
                }
                DemoV2Data.realError = e.userMessage
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                DemoV2Data.realLoading = false
                DemoV2Data.realError = "设备列表没能加载出来，请检查网络后重试"
            }
            if (::content.isInitialized) switchTab(tabIndex)
        }
    }

    /**
     * 首页/管控/设备详情快捷动作（产品化 C/D）：
     * - 本地演示数据时直接改内存示例；
     * - 真实模式统一走 TransportRouter（LAN 优先；云端口令经 bind-api 动作接口），UI 用家长能懂的话反馈。
     */
    fun quickAction(deviceId: String, action: String, minutes: Int? = null) {
        if (DemoV2Data.isDemoMode) {
            when (action) {
                "net.block" -> DemoV2Data.blockDevice(deviceId)
                "net.allow" -> DemoV2Data.allowDevice30(deviceId)
                "quiz.unlock" -> DemoV2Data.allowDevice30(deviceId)
                "quiz.enable" -> DemoV2Data.allowDevice30(deviceId)
                "quiz.disable" -> DemoV2Data.blockDevice(deviceId)
                "quiz.extend" -> DemoV2Data.allowDevice30(deviceId)
                "restore" -> DemoV2Data.restoreDevice(deviceId)
            }
            switchTab(tabIndex)
            Toast.makeText(this, "已处理", Toast.LENGTH_SHORT).show()
            return
        }
        lifecycleScope.launch {
            Toast.makeText(this@MainActivity, "正在处理…", Toast.LENGTH_SHORT).show()
            val effectiveMinutes = when (action) {
                "net.allow", "quiz.unlock", "quiz.extend" -> minutes ?: 30
                else -> null
            }
            val params = effectiveMinutes?.let { JSONObject().put("minutes", it) }
            val routed = TransportRouter.execute(this@MainActivity, deviceId, action, params)
            val text = humanResult(action, routed)
            if (routed.succeeded && (action == "net.block" || action == "net.allow")) {
                DemoV2Data.realDevices = DemoV2Data.realDevices.map { device ->
                    if (device.id == deviceId) device.copy(restricted = action == "net.block") else device
                }
            }
            DemoV2Data.realRecords.add(0, DemoV2Data.Record("刚刚", text, routed.succeeded))
            Toast.makeText(this@MainActivity, text, Toast.LENGTH_LONG).show()
            if (V2RealRepository.hasSession(this@MainActivity)) refreshRealDevices()
            if (::content.isInitialized) switchTab(tabIndex)
        }
    }

    /** 产品化：家长主流程只显示人话结果，不暴露 MQTT/云端/局域网/固件版本号等术语。 */
    private fun humanResult(action: String, routed: RoutedCommandResult): String = when {
        routed.succeeded -> when (action) {
            "net.block" -> "已断网"
            "net.allow" -> "已恢复上网"
            "quiz.enable" -> "已开启答题"
            "quiz.disable" -> "已关闭答题"
            "quiz.unlock" -> "已临时放行"
            "quiz.extend" -> "已延长答题时间"
            else -> "操作成功"
        }
        routed.firmwareUnsupported -> "设备版本较旧，暂不支持此操作，请升级设备后再试"
        routed.via == LanTransport.NONE -> "操作失败，请检查网络后重试"
        else -> "操作失败，请稍后重试"
    }

    /** 退出登录：清账号级缓存 + token/MQTT/前台服务，再回登录页（force 防止自动回主界面）。 */
    fun logout() {
        clearAccountScopedCaches()
        V2RealRepository.logout(this)
        goLogin(force = true)
    }

    /**
     * N27：修改密码成功（旧 token 已失效）→ 清本地会话/MQTT/告警等账号缓存，提示并强制回登录页。
     */
    fun onPasswordChanged() {
        clearAccountScopedCaches()
        V2RealRepository.logout(this)
        Toast.makeText(this, PasswordChangeRules.SUCCESS_MESSAGE, Toast.LENGTH_LONG).show()
        goLogin(force = true)
    }

    /**
     * S03/S06：401/认证失效统一处理——先清 token/会话/MQTT（停止旧账号身份），再强制回登录页。
     * 在刷新设备/遥测捕获 UNAUTHORIZED 时调用，避免 LoginActivity 依据残留 token 自动 goMain 造成循环。
     */
    fun handleUnauthorized() {
        if (isFinishing || isDestroyed) return
        clearAccountScopedCaches()
        V2RealRepository.logout(this)
        goLogin(force = true)
    }

    /** S05：清账号级内存/事件缓存，防止换账号仍显示旧账号数据。 */
    private fun clearAccountScopedCaches() {
        DemoV2Data.exitDemo()
        DemoV2Data.realDevices = emptyList()
        DemoV2Data.realLoading = false
        DemoV2Data.realError = null
        DemoV2Data.realSummary = null
        DemoV2Data.realSummaryLoading = false
        DemoV2Data.realSummaryError = null
        DemoV2Data.realRecords.clear()
        DemoV2Data.realMqttLabel = "未连接"
        lastEventSyncMs = 0L
        AlertStore.clear()
        AlertPrefs.resetEventCursor(this)
        AckQueue.clear(this)
        DemoV2Data.tempReleaseUntilMs.clear()
    }

    /** 正式版中「查看示例」：切到本地示例数据（明确标注），不伪装成真实数据。 */
    fun enterDemoFromReal() {
        DemoV2Data.enterDemo()
        switchTab(tabIndex)
    }

    fun exitDemoToReal() {
        DemoV2Data.exitDemo()
        DemoV2Data.demoSession = false
        DemoV2Data.tempReleaseUntilMs.clear()
        refreshRealDevices()
        switchTab(tabIndex)
    }

    // ------------------------------------------------------------------
    // Tab / 导航
    // ------------------------------------------------------------------
    private fun switchTab(index: Int) {
        // 批次11：5 Tab = 首页(0) / 设备(1) / 管控(2) / 动态(3) / 我的(4)。
        val safeIndex = index.coerceIn(0, 4)
        tabIndex = safeIndex
        content.removeAllViews()
        val page = when (safeIndex) {
            0 -> HomePage.build(this)
            1 -> DevicePage.build(this)
            2 -> ControlPage.build(this)
            3 -> ActivityPage.build(this)
            else -> ProfilePage.build(this)
        }
        content.addView(page, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        nav.selectedIndex = safeIndex
    }

    fun refreshCurrentTab() = switchTab(tabIndex)

    /** 供页面内入口切换 Tab（首页最近动态 → 动态等）。 */
    fun selectTab(index: Int) = switchTab(index.coerceIn(0, 4))

    // ------------------------------------------------------------------
    // 批次11：5 Tab 家庭/设备动作（临时放行倒计时、恢复/封锁）、动态与事件已读
    // ------------------------------------------------------------------

    /** 当前列表里的设备 id（真实/本地演示数据）。 */
    private fun currentDeviceIds(): List<String> =
        if (DemoV2Data.isDemoMode) DemoV2Data.devices.map { it.id } else DemoV2Data.realDevices.map { it.id }

    /** 临时全放行：对全部在线/已绑定设备执行 net.allow（minutes=null 表示直到手动恢复）。 */
    fun tempAllowAllDevices(minutes: Int?) {
        runBatchDevices(currentDeviceIds(), "net.allow", minutes, releaseMinutes = minutes)
    }

    /** 单台/多台临时放行（首页/设备页快捷）；minutes=null 表示直到手动恢复。 */
    fun tempAllowDevices(deviceIds: List<String>, minutes: Int?) {
        runBatchDevices(deviceIds, "net.allow", minutes, releaseMinutes = minutes)
    }

    /** 恢复全部限制：对全部设备执行 net.block 并确认（首页主按钮）。 */
    fun blockAllDevices() {
        runBatchDevices(currentDeviceIds(), "net.block", null, releaseMinutes = null)
    }

    /** 单台/多台单独封锁。 */
    fun blockDevices(deviceIds: List<String>) {
        runBatchDevices(deviceIds, "net.block", null, releaseMinutes = null)
    }

    /**
     * 串行下发（LAN 优先，云端动作仍走统一动作接口）；成功后才更新本地倒计时/受限状态。
     * 显示“正在处理…”与最终结果；失败不伪造成功。
     */
    private fun runBatchDevices(
        deviceIds: List<String>,
        action: String,
        minutes: Int?,
        releaseMinutes: Int?,
    ) {
        val ids = deviceIds.distinct()
        if (ids.isEmpty()) {
            Toast.makeText(this, "还没有可操作的设备", Toast.LENGTH_SHORT).show()
            return
        }
        lifecycleScope.launch {
            Toast.makeText(this@MainActivity, "正在处理…", Toast.LENGTH_SHORT).show()
            val success = ArrayList<String>()
            var unsupported = 0
            var failed = 0
            if (DemoV2Data.isDemoMode) {
                ids.forEach { id ->
                    when (action) {
                        "net.block" -> DemoV2Data.blockDevice(id)
                        "net.allow" -> DemoV2Data.allowDevice30(id)
                    }
                    success.add(id)
                }
            } else {
                val params = if (minutes != null) JSONObject().put("minutes", minutes) else null
                for (id in ids) {
                    val routed = TransportRouter.execute(this@MainActivity, id, action, params)
                    when {
                        routed.succeeded -> success.add(id)
                        routed.firmwareUnsupported -> unsupported++
                        else -> failed++
                    }
                }
            }
            val now = System.currentTimeMillis()
            if (success.isNotEmpty()) {
                if (action == "net.allow") {
                    val until = ReleaseRules.untilMs(now, releaseMinutes)
                    success.forEach { id -> DemoV2Data.tempReleaseUntilMs[id] = until }
                    DemoV2Data.realDevices = DemoV2Data.realDevices.map { device ->
                        if (device.id in success) device.copy(restricted = false) else device
                    }
                } else {
                    success.forEach { id -> DemoV2Data.tempReleaseUntilMs.remove(id) }
                    DemoV2Data.realDevices = DemoV2Data.realDevices.map { device ->
                        if (device.id in success) device.copy(restricted = true) else device
                    }
                }
            }
            val summary = ReleaseRules.releaseSummary(
                DemoV2Data.tempReleaseUntilMs.filterKeys { it in success }.values,
                now,
            )
            val text = when {
                success.isEmpty() && unsupported > 0 -> "设备版本较旧，暂不支持此操作，请升级设备后再试"
                success.isEmpty() -> "操作失败，请稍后重试"
                failed > 0 || unsupported > 0 -> "已处理 " + success.size + " 台，另有 " + (failed + unsupported) + " 台未成功"
                action == "net.allow" -> "已临时放行 " + success.size + " 台设备" + (summary?.let { "（" + it + "）" } ?: "")
                else -> "已限制 " + success.size + " 台设备"
            }
            DemoV2Data.realRecords.add(0, DemoV2Data.Record("刚刚", text, success.isNotEmpty()))
            Toast.makeText(this@MainActivity, text, Toast.LENGTH_LONG).show()
            if (V2RealRepository.hasSession(this@MainActivity)) refreshRealDevices()
            if (::content.isInitialized) switchTab(tabIndex)
        }
    }

    /** 动态页：复用现有事件补齐（EventSyncClient，401 上交会话层）。 */
    fun refreshEventsFromCloud() {
        if (DemoV2Data.isDemoMode || DemoV2Data.demoSession) return
        if (!V2RealRepository.hasSession(this)) return
        lastEventSyncMs = 0L
        syncEventsFromCloud()
    }

    /** 动态页点击事件：本地已读 + 入 ack 队列并尽力同步（失败由队列重试，不丢）。 */
    fun markEventRead(eventId: String) {
        AlertStore.markRead(eventId)
        if (DemoV2Data.isDemoMode || DemoV2Data.demoSession) return
        if (!V2RealRepository.hasSession(this)) return
        AckQueue.enqueue(this, listOf(eventId))
        lifecycleScope.launch {
            val ok = runCatching { V2RealRepository.ackEvent(eventId) }.isSuccess
            if (ok) AckQueue.remove(this@MainActivity, eventId)
        }
    }

    /** 临时放行倒计时 ticker：到期自动从本地状态移除；首页/设备页每 15s 刷新剩余时间。 */
    private fun startReleaseTicker() {
        lifecycleScope.launch {
            while (isActive) {
                delay(15_000L)
                val now = System.currentTimeMillis()
                val expired = DemoV2Data.tempReleaseUntilMs
                    .filterValues { it != ReleaseRules.UNTIL_MANUAL && it <= now }
                    .keys.toList()
                if (expired.isNotEmpty()) {
                    expired.forEach { DemoV2Data.tempReleaseUntilMs.remove(it) }
                }
                val hasActive = DemoV2Data.tempReleaseUntilMs.values.any { ReleaseRules.isActive(it, now) }
                if (::content.isInitialized && (tabIndex == 0 || tabIndex == 1) && (expired.isNotEmpty() || hasActive)) {
                    switchTab(tabIndex)
                }
            }
        }
    }

    /** 产品化：添加设备（登录后走 6 位绑定码；主流程不出现局域网/演示入口）。 */
    fun openAddDevice() {
        if (!V2RealRepository.hasSession(this)) {
            Toast.makeText(this, "请先登录账号后再添加设备", Toast.LENGTH_SHORT).show()
            return
        }
        startActivity(OnboardingActivity.bindOnlyIntent(this))
    }

    /** 隐藏入口：关于/版本号连点 7 次后打开开发者设置。 */
    fun openDeveloperSettings() {
        startActivity(Intent(this, DeveloperSettingsActivity::class.java))
    }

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
        if (!V2RealRepository.hasSession(this)) return
        val now = System.currentTimeMillis()
        if (now - lastEventSyncMs < 60_000L) return
        lastEventSyncMs = now
        lifecycleScope.launch {
            // S14：区分 401/429/5xx/网络；401 上交会话层，其余提示并保留 cursor 以便重试。
            val outcome = EventSyncClient(this@MainActivity).fetchOutcome(AlertPrefs.lastEventSinceIso(this@MainActivity))
            val page = outcome.page
            if (page.events.isNotEmpty()) {
                page.events.forEach { event -> AlertStore.add(event) }
            }
            AlertPrefs.setLastEventSinceIso(this@MainActivity, page.nextSince)
            if (outcome.error == EventSyncRules.EventSyncError.UNAUTHORIZED) {
                handleUnauthorized()
                return@launch
            }
            if (outcome.error != null) {
                // 429 保持 60s 节流；其他瞬时错误允许下次 onResume/重试更快再试
                if (outcome.error != EventSyncRules.EventSyncError.RATE_LIMITED) lastEventSyncMs = 0L
                EventSyncRules.notice(outcome.error)?.let {
                    Toast.makeText(this@MainActivity, it, Toast.LENGTH_SHORT).show()
                }
            }
            if (::content.isInitialized && (tabIndex == 0 || tabIndex == 3)) switchTab(tabIndex)
        }
    }

    fun transportLabel(): String {
        val count = LanController.enabledCount(this)
        return if (count > 0 && LanController.anyCanAttempt(this)) {
            "已连接" + if (count > 1) " · " + count + " 台" else ""
        } else {
            TransportRouter.label(this)
        }
    }

    /** M3：当前可用的 LAN 设备数（首页/详情提示用）。 */
    fun lanDeviceCount(): Int = LanController.enabledCount(this)

    fun openLanPairing() {
        startActivity(LanPairActivity.intent(this))
    }

    private fun goLogin(force: Boolean = false) {
        startActivity(
            Intent(this, LoginActivity::class.java).apply {
                putExtra(EXTRA_FORCE_LOGIN, force)
                addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        finish()
    }

    companion object {
        /** S03：401/退出登录后置 true，LoginActivity 不得再依据残留 token 自动进入主界面。 */
        const val EXTRA_FORCE_LOGIN = "extra_force_login"
        /** S16：在线状态 TTL 重算周期（与 MqttManager.STATUS_STALE_AFTER_MS=2min 配合）。 */
        const val STATUS_TICKER_MS = 30_000L
    }
}
