package com.kidscloud.app.mqtt

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.SystemClock
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R
import com.kidscloud.app.auth.TokenStore
import com.kidscloud.app.command.CommandBuilder
import com.kidscloud.app.command.CommandPayload
import com.kidscloud.app.command.CommandResult
import com.kidscloud.app.util.Logx
import com.kidscloud.app.v2.AlertNotifications
import com.kidscloud.app.v2.AlertParser
import com.kidscloud.app.v2.AlertStore
import com.kidscloud.app.v2.ServerSettings
import com.kidscloud.app.util.Validators
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.eclipse.paho.client.mqttv3.IMqttDeliveryToken
import org.eclipse.paho.client.mqttv3.MqttAsyncClient
import org.eclipse.paho.client.mqttv3.MqttCallbackExtended
import org.eclipse.paho.client.mqttv3.MqttConnectOptions
import org.eclipse.paho.client.mqttv3.MqttException
import org.eclipse.paho.client.mqttv3.MqttMessage
import org.eclipse.paho.client.mqttv3.persist.MemoryPersistence
import org.json.JSONObject
import java.net.InetAddress
import java.net.Socket
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import kotlin.random.Random

/** MQTT 连接状态（UI 只读；服务端拒绝类状态会停止重连，见 docs/06 §4.5-7）。 */
sealed class MqttState {
    data object Disconnected : MqttState()
    data object Connecting : MqttState()
    data object Connected : MqttState()
    data class Reconnecting(val attempt: Int, val delayMs: Long) : MqttState()
    data class AuthFailed(val message: String) : MqttState()
    data class SessionRevoked(val message: String) : MqttState()
    data class Error(val message: String) : MqttState()
}

/** 设备在线状态（来自 retained `kids/{id}/status`；receivedAtMs 用于本地新鲜度判断）。 */
data class DeviceStatusEvent(
    val deviceId: String,
    val online: Boolean,
    val firmware: String?,
    val deviceTsSeconds: Long,
    val receivedAtMs: Long,
)

/** 在线状态三态：retained 显示在线但长时间无更新时降级为 UNKNOWN（docs/06 §4.5-5）。 */
enum class DeviceConnection { ONLINE, OFFLINE, UNKNOWN }

/** 一次指令下发的结果（供控制页展示）。 */
data class CommandExecution(
    val command: CommandPayload?,
    val result: CommandResult?,
    val timedOut: Boolean = false,
    val offline: Boolean = false,
    val errorMessage: String? = null,
)

/** 连接内部异常分类（不导出）。 */
private class MqttAuthException(message: String, cause: Throwable? = null) : Exception(message, cause)
private class MqttAclException(message: String, cause: Throwable? = null) : Exception(message, cause)
private class MqttTlsException(message: String, cause: Throwable? = null) : Exception(message, cause)
private class ConfigurationException(message: String) : Exception(message)

/**
 * MQTT 单例（Paho `MqttAsyncClient`）——契约 §2.1/§3.1/§9 + docs/06 §4.5/§4.6。
 *
 * 连接参数（与契约逐项对应）：
 *  - broker：`ssl://{MQTT_HOST}:8883`（BuildConfig.MQTT_BROKER_URL，TLS 终端在 EMQX）；
 *  - username：`usr:{user_id}`；password：家长登录密码（加密存储于 TokenStore）；
 *  - clientid：`app:{user_id}:{8–32 位随机}`（同一账号多端不互相踢线）；
 *  - MQTT 3.1.1、keepalive 45s（30–60 允许范围）、cleanSession=true；
 *  - automaticReconnect=false：自己实现指数退避 + 抖动（1/2/4/…/60s）；
 *  - 订阅：仅 `kids/{id}/status` 与 `kids/{id}/cmd/result` 两条**精确**主题，禁止通配符；
 *  - 发布：`kids/{id}/cmd` QoS1、retain=false；以 id 配对 result（ResultMatcher，8s 超时）；
 *  - retained status 判断在线；收到 `online:false`（LWT）立即置离线。
 *
 * TLS：CertificateFactory + KeyStore + TrustManagerFactory 加载内置 CA 链（res/raw/kids_ca），
 * 并通过自定义 SSLSocketFactory 强制 endpointIdentificationAlgorithm=HTTPS 做主机名校验；
 * 不实现/不使用「信任所有证书」的 TrustManager（fail-closed）。
 */
object MqttManager {

    // ---- 契约参数（修改需同步 docs/02 契约与静态检查） ----
    const val USERNAME_PREFIX = "usr:"
    const val CLIENT_ID_PREFIX = "app:"
    const val KEEP_ALIVE_SECONDS = 45
    const val COMMAND_TIMEOUT_MS = ResultMatcher.DEFAULT_TIMEOUT_MS
    const val STATUS_STALE_AFTER_MS = 150_000L

    private const val CONNECT_TIMEOUT_MS = 15_000L
    private const val SUBSCRIBE_TIMEOUT_MS = 10_000L
    private const val PUBLISH_TIMEOUT_MS = 5_000L
    private const val BACKOFF_BASE_MS = 1_000L
    private const val BACKOFF_MAX_MS = 60_000L
    private const val STABLE_CONNECTION_MS = 60_000L
    private const val MAX_QUICK_LOSSES = 3
    private const val MAX_INFLIGHT = 10

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private val secureRandom = SecureRandom()
    private val resultMatcher = ResultMatcher(timeoutMs = COMMAND_TIMEOUT_MS)

    private var appContext: Context? = null
    private var tokenStore: TokenStore? = null

    private var started = false
    private var generation = 0
    private var userId: String? = null
    private var mqttPassword: CharArray? = null
    private var client: MqttAsyncClient? = null
    private var connectionLoopJob: Job? = null
    private var connectionLostSignal: CompletableDeferred<Unit>? = null
    private var connectStartedAtElapsed = 0L
    private var quickLossCount = 0
    private var subscribeSucceededThisConnection = false
    private var observeDevices: List<String> = emptyList()
    private val subscribedDevices = linkedSetOf<String>()
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    /** 网络恢复信号：退避等待可被打断，立即重连（docs/06 §4.5-6）。 */
    private val networkWakeups = MutableSharedFlow<Unit>(
        extraBufferCapacity = 1,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )
    private val sessionHints = MutableSharedFlow<String>(extraBufferCapacity = 4)

    private val _state = MutableStateFlow<MqttState>(MqttState.Disconnected)
    val state: StateFlow<MqttState> = _state.asStateFlow()

    private val _deviceStatuses = MutableStateFlow<Map<String, DeviceStatusEvent>>(emptyMap())
    val deviceStatuses: StateFlow<Map<String, DeviceStatusEvent>> = _deviceStatuses.asStateFlow()

    /** 需要跳登录/刷新列表的会话级事件（认证失败、订阅被 ACL 拒绝等）。 */
    val sessionEvents: SharedFlow<String> = sessionHints.asSharedFlow()

    /** Application/前台服务启动时调用；可重复调用（幂等）。 */
    /**
     * 运行时 broker 地址：正式版「服务器设置」可覆盖（ssl://host:port）；未配置时回退 BuildConfig。
     * TLS 证书必须与 host 匹配（network_security_config 内置 CA + 主机名校验，见 README §5）。
     */
    private fun currentBrokerUrl(): String =
        appContext?.let { ServerSettings.mqttBrokerUrl(it) } ?: BuildConfig.MQTT_BROKER_URL

    fun init(context: Context) {
        if (appContext == null) {
            appContext = context.applicationContext
            tokenStore = TokenStore.get(context.applicationContext)
        }
    }

    /**
     * 建立并保持连接（由前台服务在登录后调用）。
     * 凭据从 TokenStore 读取，不经过 Intent/Bundle（避免凭据出现在系统日志）。
     */
    fun start() {
        if (appContext == null) {
            Logx.w("MqttManager.start 被忽略：未 init(context)")
            return
        }
        synchronized(lock) {
            if (started && connectionLoopJob?.isActive == true) return
        }
        val store = tokenStore ?: return
        // 加密存储理论上可能因 Keystore 失效抛异常：这里按「无凭据/需重新登录」处理，避免服务崩溃。
        val user = runCatching { store.userId() }.getOrNull()
        val password = runCatching { store.mqttPassword() }.getOrNull()
        if (user.isNullOrBlank() || password.isNullOrBlank()) {
            _state.value = MqttState.AuthFailed("缺少 MQTT 凭据，请重新登录")
            return
        }
        synchronized(lock) {
            started = true
            userId = user
            mqttPassword = password.toCharArray()
        }
        registerNetworkCallback()
        ensureConnectionLoop()
    }

    /** 退出登录/退出前台服务：断开连接、清空凭据引用、停止重连。 */
    fun stop() {
        unregisterNetworkCallback()
        val old = synchronized(lock) {
            started = false
            generation += 1
            connectionLoopJob?.cancel()
            connectionLoopJob = null
            val previous = client
            client = null
            connectionLostSignal?.complete(Unit)
            connectionLostSignal = null
            userId = null
            mqttPassword?.fill('\u0000')
            mqttPassword = null
            subscribedDevices.clear()
            observeDevices = emptyList()
            quickLossCount = 0
            subscribeSucceededThisConnection = false
            resultMatcher.cancelAll()
            previous
        }
        _state.value = MqttState.Disconnected
        scope.launch { closeClientQuietly(old) }
    }

    fun isConnected(): Boolean = synchronized(lock) { client?.isConnected == true }

    /**
     * 更新需要关注/订阅的设备集合（设备列表刷新、绑定、解绑后调用）。
     * 会移除已不在列表中的设备状态，并重新订阅以刷新 retained status。
     */
    fun setDevices(deviceIds: List<String>) {
        val cleaned = deviceIds
            .map { it.trim() }
            .filter { Validators.isValidDeviceId(it) }
            .distinct()
        val removed = synchronized(lock) {
            val previous = observeDevices.toSet()
            observeDevices = cleaned
            previous - cleaned.toSet()
        }
        _deviceStatuses.update { current -> current.filterKeys { it in cleaned } }
        if (removed.isNotEmpty()) {
            val activeClient = synchronized(lock) { client }
            if (activeClient?.isConnected == true) {
                scope.launch { unsubscribeQuietly(activeClient, removed) }
            }
        }
        requestStatusRefresh()
    }

    /** 重新订阅精确主题以获取最新 retained status（刷新按钮/绑定后调用）。 */
    fun requestStatusRefresh() {
        val activeClient = synchronized(lock) { client }
        val gen = synchronized(lock) { generation }
        if (activeClient?.isConnected != true) return
        scope.launch {
            try {
                subscribeExactTopics(activeClient, gen)
            } catch (e: Exception) {
                Logx.w("刷新 retained 状态订阅失败", e)
            }
        }
    }

    /**
     * 解绑/换绑后强制重建会话（服务端会踢会话 + 清 ACL 缓存；APP 重新认证并只订阅当前设备）。
     */
    fun reconnectNow() {
        val old = synchronized(lock) {
            if (!started) return
            generation += 1
            val previous = client
            client = null
            connectionLostSignal?.complete(Unit)
            connectionLostSignal = null
            subscribedDevices.clear()
            previous
        }
        scope.launch { closeClientQuietly(old) }
        ensureConnectionLoop()
    }

    /**
     * 下发一条控制指令并等待回执（契约 §3.2 / docs/06 §4.6）。
     *
     * - 设备明确离线（retained online=false）时直接拒绝（docs/06 §4.6）；
     * - 发布 QoS1、retain=false；发布失败返回 errorMessage；
     * - 等待 result ≤8s，超时返回 timedOut=true；重试传入 retryOf 复用同一 id/ts（路由器按 id 去重）。
     */
    suspend fun executeCommand(
        deviceId: String,
        action: String,
        params: JSONObject? = null,
        retryOf: CommandPayload? = null,
        commandId: String? = null,
    ): CommandExecution {
        require(Validators.isValidDeviceId(deviceId)) { "非法 device_id" }

        val status = _deviceStatuses.value[deviceId]
        if (status != null && !status.online) {
            return CommandExecution(null, null, offline = true)
        }

        val activeClient = synchronized(lock) { client }
        if (activeClient == null || !activeClient.isConnected) {
            return CommandExecution(
                command = null,
                result = null,
                offline = true,
                errorMessage = "MQTT 未连接，无法下发指令，请稍后重试",
            )
        }

        val command = retryOf ?: CommandBuilder.build(action = action, params = params, commandId = commandId)
        val topic = TopicBuilder.cmdTopic(deviceId)
        resultMatcher.register(deviceId, command.id, command.action)

        val published = withContext(Dispatchers.IO) {
            try {
                val message = MqttMessage(command.toPayloadBytes()).apply {
                    qos = 1          // 契约 §3.1：QoS1
                    isRetained = false // 契约 §3.1：retain=false（带 retain 会被 ACL 拒绝）
                }
                activeClient.publish(topic, message).waitForCompletion(PUBLISH_TIMEOUT_MS)
                true
            } catch (e: Exception) {
                Logx.w("cmd 发布失败（topic=${topic.substringBeforeLast('/')}…）", e)
                false
            }
        }

        if (!published) {
            resultMatcher.cancel(deviceId, command.id)
            return CommandExecution(
                command = command,
                result = null,
                errorMessage = "指令发布失败，请检查网络/MQTT 连接后重试",
            )
        }

        Logx.i("已发布 cmd：action=${command.action} id=${command.id}（QoS1 retain=false）")
        val result = resultMatcher.awaitResult(deviceId, command.id)
        if (result == null) {
            Logx.i("cmd 回执超时：id=${command.id}（${COMMAND_TIMEOUT_MS}ms）")
        } else {
            Logx.i("cmd 回执：id=${result.id} code=${result.code}")
        }
        return CommandExecution(command = command, result = result, timedOut = result == null)
    }

    // ------------------------------------------------------------------
    // 连接循环：连接 → 订阅 → 等断开 → 退避 → 重连
    // ------------------------------------------------------------------

    private fun ensureConnectionLoop() {
        synchronized(lock) {
            if (!started) return
            if (connectionLoopJob?.isActive == true) return
            connectionLoopJob = scope.launch { runConnectionLoop() }
        }
    }

    private suspend fun runConnectionLoop() {
        var attempt = 0
        while (currentCoroutineContext().isActive) {
            if (!isStarted()) return
            try {
                connectAndSubscribe()
                attempt = 0
                // 阻塞等待本次连接断开（connectionLost 回调 complete 该 Deferred）。
                synchronized(lock) { connectionLostSignal }?.await()
                if (!isStarted()) return

                val revoked = synchronized(lock) { quickLossCount >= MAX_QUICK_LOSSES }
                if (revoked) {
                    _state.value = MqttState.SessionRevoked(
                        "连接反复被服务器断开（可能已在其他端登录或设备已解绑），请刷新设备列表",
                    )
                    emitSessionHint("MQTT 连接被反复断开：请刷新设备列表或重新登录")
                    synchronized(lock) { started = false }
                    closeCurrentClient()
                    return
                }

                attempt += 1
                val delayMs = nextBackoffDelayMs(attempt)
                _state.value = MqttState.Reconnecting(attempt, delayMs)
                Logx.w("MQTT 连接断开，${delayMs}ms 后第 $attempt 次重连")
                // 退避可被「网络恢复」信号打断，立即重试。
                withTimeoutOrNull(delayMs) { networkWakeups.first() }
            } catch (e: CancellationException) {
                throw e
            } catch (e: MqttAuthException) {
                _state.value = MqttState.AuthFailed(e.message ?: "MQTT 认证失败，请重新登录")
                emitSessionHint("MQTT 认证失败（密码可能已修改），请重新登录")
                synchronized(lock) { started = false }
                closeCurrentClient()
                return
            } catch (e: MqttAclException) {
                _state.value = MqttState.SessionRevoked(e.message ?: "MQTT 订阅被服务器拒绝")
                emitSessionHint("MQTT 订阅被拒绝：设备可能已解绑，请刷新列表或重新登录")
                synchronized(lock) { started = false }
                closeCurrentClient()
                return
            } catch (e: MqttTlsException) {
                // TLS 是配置/时间类问题：停止无意义的重连风暴，提示检查 CA 链与系统时间（docs/06 §6-1/2）。
                _state.value = MqttState.Error(e.message ?: "TLS 证书校验失败")
                emitSessionHint("TLS 证书校验失败：请检查内置 CA 链、MQTT_HOST 与手机系统时间（NTP）")
                synchronized(lock) { started = false }
                closeCurrentClient()
                return
            } catch (e: ConfigurationException) {
                _state.value = MqttState.Error(e.message ?: "客户端配置错误")
                Logx.e("MQTT 配置错误，停止重连", e)
                synchronized(lock) { started = false }
                closeCurrentClient()
                return
            } catch (e: Exception) {
                if (!isStarted()) return
                attempt += 1
                val delayMs = nextBackoffDelayMs(attempt)
                val message = describeConnectFailure(e)
                _state.value = if (isTlsFailure(e)) {
                    MqttState.Error(message)
                } else {
                    MqttState.Reconnecting(attempt, delayMs)
                }
                Logx.w("MQTT 连接失败：$message（${delayMs}ms 后第 $attempt 次重试）")
                closeCurrentClient()
                withTimeoutOrNull(delayMs) { networkWakeups.first() }
            }
        }
    }

    /** 一次连接尝试的装配结果（避免在锁内做网络/TLS 初始化之外的副作用）。 */
    private data class ConnectAttempt(
        val generation: Int,
        val client: MqttAsyncClient,
        val options: MqttConnectOptions,
        /** S17：被本次重连替换的旧 client，需在建立新连接前关闭，避免线程/连接累积。 */
        val previous: MqttAsyncClient? = null,
    )

    /** 在锁内装配新连接并递增 generation（旧连接的回调/消息自动失效）。 */
    private fun prepareConnectAttempt(): ConnectAttempt = synchronized(lock) {
        check(started) { "连接循环已停止" }
        val gen = ++generation
        connectionLostSignal = CompletableDeferred()
        subscribedDevices.clear()
        subscribeSucceededThisConnection = false
        quickLossCount = 0
        val user = userId ?: throw ConfigurationException("缺少 user_id，无法建立 MQTT 连接")
        // 契约 §2.1：clientid = app:{user_id}:{8–32 位随机}，避免同账号多端互踢。
        val clientId = CLIENT_ID_PREFIX + user + ":" + randomClientSuffix()
        Logx.i("MQTT 默认端口=" + BuildConfig.MQTT_PORT + "（可在「服务器设置」覆盖）")
        val previous = client
        val mqttClient = MqttAsyncClient(currentBrokerUrl(), clientId, MemoryPersistence())
        val options = buildConnectOptions(user)
        client = mqttClient
        ConnectAttempt(gen, mqttClient, options, previous)
    }

    private suspend fun connectAndSubscribe() {
        val attempt = prepareConnectAttempt()
        val mqttClient = attempt.client
        val gen = attempt.generation
        // S17：正常断线重连路径先关闭被替换的旧 client（原实现直接覆盖 client 导致泄漏）。
        attempt.previous?.let { closeClientQuietly(it) }

        mqttClient.setCallback(createCallback(gen))
        _state.value = MqttState.Connecting
        Logx.i("MQTT 连接中：broker=***（TLS，user=${USERNAME_PREFIX}<masked>）")

        try {
            // 阻塞等待 CONNACK；失败抛 MqttException（错误密码 4/5、TLS 握手失败等）。
            mqttClient.connect(attempt.options).waitForCompletion(CONNECT_TIMEOUT_MS)
        } catch (e: MqttException) {
            closeClientQuietly(mqttClient)
            throw normalizeConnectException(e)
        }

        if (!isCurrent(gen)) {
            closeClientQuietly(mqttClient)
            throw CancellationException("MQTT 连接已被新的连接请求取代")
        }

        synchronized(lock) {
            connectStartedAtElapsed = SystemClock.elapsedRealtime()
            quickLossCount = 0
        }
        _state.value = MqttState.Connected
        Logx.i("MQTT 已连接（CONNACK），开始订阅精确主题")

        subscribeExactTopics(mqttClient, gen)

        synchronized(lock) {
            subscribeSucceededThisConnection = true
            quickLossCount = 0
        }
    }

    /** 构建连接参数（契约 §2.1/§9）；TLS 只信任内置 CA 链。 */
    private fun buildConnectOptions(user: String): MqttConnectOptions {
        val context = appContext ?: throw ConfigurationException("MqttManager 未初始化 Context")
        val password = mqttPassword ?: throw ConfigurationException("缺少 MQTT 密码，请重新登录")
        return MqttConnectOptions().apply {
            isCleanSession = true                    // 契约 §2.1：不做离线指令堆积
            keepAliveInterval = KEEP_ALIVE_SECONDS   // 契约 §2.1：30–60s，取 45
            isAutomaticReconnect = false             // 自己退避重连（可区分 ACL/认证失败）
            connectionTimeout = (CONNECT_TIMEOUT_MS / 1000L).toInt()
            maxInflight = MAX_INFLIGHT
            userName = USERNAME_PREFIX + user        // 契约 §2.1：usr:{user_id}
            this.password = password.copyOf()
            socketFactory = buildSslSocketFactory(context)
        }
    }

    /** 订阅设备精确主题（status/cmd/result）；事件主题 usr/{uid}/events 单独 best-effort，失败不影响设备控制。 */
    private fun subscribeExactTopics(mqttClient: MqttAsyncClient, gen: Int) {
        val deviceIds = synchronized(lock) { observeDevices.toList() }
        if (deviceIds.isNotEmpty()) {
            // 只有 TopicBuilder 能生成 kids 主题；这里不出现任何通配符。
            val topics = deviceIds.flatMap { TopicBuilder.subscribedTopics(it) }.toTypedArray()
            val qosArray = IntArray(topics.size) { 1 }
            try {
                mqttClient.subscribe(topics, qosArray).waitForCompletion(SUBSCRIBE_TIMEOUT_MS)
            } catch (e: MqttException) {
                val reason = e.reasonCode
                // Paho 的 REASON_CODE_* 是 short，reasonCode 是 int：Kotlin 不允许 Int==Short，需显式转换
                val denied = reason == MqttException.REASON_CODE_FAILED_AUTHENTICATION.toInt() ||
                    reason == MqttException.REASON_CODE_NOT_AUTHORIZED.toInt() ||
                    reason == MqttException.REASON_CODE_SUBSCRIBE_FAILED.toInt()
                if (denied) {
                    throw MqttAclException(
                        "订阅被服务器拒绝（reason=$reason）：设备可能已解绑或登录状态失效",
                        e,
                    )
                }
                throw e
            }

            synchronized(lock) {
                if (gen != generation) return
                subscribedDevices.clear()
                subscribedDevices.addAll(deviceIds)
                subscribeSucceededThisConnection = true
                quickLossCount = 0
            }
            Logx.i("已订阅 ${topics.size} 条设备精确主题（status + cmd/result；无通配符）")
        } else {
            Logx.i("暂无设备，跳过设备主题订阅（设备列表加载后自动订阅）")
        }
        subscribeUserEventsQuietly(mqttClient)
    }

    /**
     * 订阅云→APP 事件推送主题 usr/{uid}/events（契约 v1.8 §3.1）。
     * 旧服务端/ACL 未支持时可能订阅失败：仅记日志，不影响设备控制连接与重连。
     */
    private fun subscribeUserEventsQuietly(mqttClient: MqttAsyncClient) {
        val uid = userId ?: return
        try {
            val topic = TopicBuilder.userEventsTopic(uid)
            mqttClient.subscribe(arrayOf(topic), intArrayOf(1)).waitForCompletion(SUBSCRIBE_TIMEOUT_MS)
            Logx.i("已订阅事件推送主题（usr/{uid}/events）")
        } catch (e: Exception) {
            Logx.w("事件推送主题订阅失败（旧服务端/ACL 未支持时忽略）", e)
        }
    }

    private fun unsubscribeQuietly(mqttClient: MqttAsyncClient, removedDeviceIds: Set<String>) {
        if (removedDeviceIds.isEmpty()) return
        val topics = removedDeviceIds.flatMap { TopicBuilder.subscribedTopics(it) }.toTypedArray()
        try {
            mqttClient.unsubscribe(topics).waitForCompletion(SUBSCRIBE_TIMEOUT_MS)
            Logx.i("已取消 ${topics.size} 条已移除设备的订阅")
        } catch (e: Exception) {
            Logx.w("取消订阅失败（连接可能已被服务端回收）", e)
        }
    }

    // ------------------------------------------------------------------
    // Paho 回调：连接断开 / 消息到达
    // ------------------------------------------------------------------

    /**
     * 构造 Paho 回调（单例 object 内不能声明 inner class，故用工厂 + 匿名对象；
     * 匿名对象可访问 MqttManager 的私有状态，gen 用于忽略旧连接的回调）。
     */
    private fun createCallback(gen: Int): MqttCallbackExtended = object : MqttCallbackExtended {
        override fun connectComplete(reconnect: Boolean, serverURI: String?) {
            // 禁用自动重连，正常不会走到这里；保留空实现满足接口。
        }

        override fun connectionLost(cause: Throwable?) {
            if (!isCurrent(gen)) return
            Logx.w("MQTT 连接断开：${cause?.javaClass?.simpleName ?: "unknown"}")
            synchronized(lock) {
                quickLossCount += 1
                val stableConnection =
                    SystemClock.elapsedRealtime() - connectStartedAtElapsed >= STABLE_CONNECTION_MS
                // 稳定连接过 / 已订阅成功 → 属于普通断网，重新计数（docs/06 §4.5-6）。
                if (subscribeSucceededThisConnection || stableConnection) {
                    quickLossCount = 1
                }
                connectionLostSignal?.complete(Unit)
            }
        }

        override fun messageArrived(topic: String?, message: MqttMessage?) {
            handleMessage(gen, topic, message)
        }

        override fun deliveryComplete(token: IMqttDeliveryToken?) {
            // QoS1 发送完成由 waitForCompletion 处理，这里无需额外动作。
        }
    }

    private fun handleMessage(gen: Int, topic: String?, message: MqttMessage?) {
        if (!isCurrent(gen) || topic == null || message == null) return
        val payload = try {
            String(message.payload, Charsets.UTF_8)
        } catch (_: Exception) {
            return
        }
        val eventUserId = TopicBuilder.parseUserEvent(topic)
        if (eventUserId != null) {
            handleUserEvent(eventUserId, payload)
            return
        }
        val parsed = TopicBuilder.parse(topic)
        if (parsed == null) {
            Logx.w("收到非契约主题的消息，丢弃（topic 前缀=${topic.take(5)}…）")
            return
        }
        when (parsed.kind) {
            DeviceTopicKind.STATUS -> handleStatus(parsed.deviceId, payload)
            DeviceTopicKind.CMD_RESULT -> handleCommandResult(parsed.deviceId, payload)
            DeviceTopicKind.CMD -> Logx.w("APP 不应收到 cmd 主题，忽略")
        }
    }

    /** 云事件推送（usr/{uid}/events）：解析→本地去重入库→按权限/免打扰决定是否系统通知；不打印 payload。 */
    private fun handleUserEvent(userId: String, payload: String) {
        if (userId != this.userId) {
            Logx.w("忽略非本人 usr 事件主题")
            return
        }
        val event = AlertParser.parse(payload)
        if (event == null) {
            Logx.w("usr events payload 非法，丢弃")
            return
        }
        val context = appContext ?: return
        AlertStore.init(context)
        if (AlertStore.add(event)) {
            AlertNotifications.show(context, event)
            Logx.i("收到事件：type=${event.type} severity=${event.severity}（已入库）")
        }
    }

    /** retained status：`{"v":1,"device_id":...,"online":true,"fw":...,"ts":...}`（契约 §3.2）。 */
    private fun handleStatus(deviceId: String, payload: String) {
        val json = try {
            JSONObject(payload)
        } catch (_: Exception) {
            Logx.w("status payload 非 JSON，丢弃")
            return
        }
        if (json.optInt("v", 0) != 1) {
            Logx.w("status payload v!=1，丢弃")
            return
        }
        val payloadDeviceId = json.optString("device_id").ifBlank { deviceId }
        if (payloadDeviceId != deviceId) {
            Logx.w("status device_id 与主题不一致，丢弃")
            return
        }
        val event = DeviceStatusEvent(
            deviceId = deviceId,
            online = json.optBoolean("online", false),
            firmware = json.optString("fw").ifBlank { null },
            deviceTsSeconds = json.optLong("ts", 0L),
            receivedAtMs = System.currentTimeMillis(),
        )
        _deviceStatuses.update { current -> current + (deviceId to event) }
        Logx.i("设备状态更新：${Logx.maskId(deviceId)} online=${event.online}")
        // 注意：LWT 的 ts 是连接建立时的静态值，不能用于判断新鲜度（docs/06 §3.4）。
    }

    private fun handleCommandResult(deviceId: String, payload: String) {
        val result = CommandResult.parse(payload, deviceId)
        if (result == null) {
            Logx.w("cmd/result 非法（契约 §3.2），丢弃")
            return
        }
        val matched = resultMatcher.complete(result)
        Logx.i(
            if (matched) "收到配对回执：code=${result.code}"
            else "收到未配对/已超时回执：id=${result.id} code=${result.code}（丢弃）",
        )
    }

    // ------------------------------------------------------------------
    // 连接失败分类 / TLS / 退避
    // ------------------------------------------------------------------

    private fun normalizeConnectException(e: MqttException): Exception {
        val reason = e.reasonCode
        return when {
            reason == MqttException.REASON_CODE_FAILED_AUTHENTICATION.toInt() ||
                reason == MqttException.REASON_CODE_NOT_AUTHORIZED.toInt() ->
                MqttAuthException("MQTT 认证失败：密码错误或账号被拒绝（reason=$reason）", e)
            isTlsFailure(e) ->
                MqttTlsException("MQTT TLS 握手失败（CA 链/域名/系统时间），请检查配置", e)
            else -> e
        }
    }

    private fun describeConnectFailure(e: Throwable): String {
        if (isTlsFailure(e)) {
            return "TLS 证书校验失败：请检查内置 CA 链、MQTT_HOST 与手机系统时间（NTP）"
        }
        return when (e) {
            is MqttException -> "MQTT 连接失败（reason=${e.reasonCode}）"
            else -> "MQTT 连接失败（${e.javaClass.simpleName}）"
        }
    }

    private fun isTlsFailure(e: Throwable): Boolean {
        var current: Throwable? = e
        var depth = 0
        while (current != null && depth < 8) {
            if (current is javax.net.ssl.SSLException || current is java.security.cert.CertificateException) {
                return true
            }
            current = current.cause
            depth += 1
        }
        return false
    }

    /** 指数退避 + 抖动：min(60s, 1s * 2^(attempt-1)) * (0.5 + rand/2)（docs/06 §4.5-6）。 */
    private fun nextBackoffDelayMs(attempt: Int): Long {
        val exponent = (attempt - 1).coerceIn(0, 10)
        val base = (BACKOFF_BASE_MS shl exponent).coerceAtMost(BACKOFF_MAX_MS)
        val jitterFactor = 0.5 + Random.nextDouble() * 0.5
        return (base * jitterFactor).toLong().coerceAtLeast(500L)
    }

    private fun randomClientSuffix(): String {
        val bytes = ByteArray(6)
        secureRandom.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    }

    // ------------------------------------------------------------------
    // TLS：内置 CA 链 + 主机名校验（契约 §9 / docs/06 §4.3 方案 A）
    // ------------------------------------------------------------------

    /**
     * 从 res/raw/kids_ca.pem 加载 CA 链（根+中间）构建 SSLSocketFactory。
     * - 占位文件/空 CA → ConfigurationException（fail-closed，绝不放弃校验）；
     * - 用自定义工厂强制开启 HTTPS 主机名校验（Paho 默认不做 hostname verification）；
     * - 仅允许 TLS1.2/1.3（契约 A15）。
     */
    private fun buildSslSocketFactory(context: Context): SSLSocketFactory {
        val caBytes = try {
            context.resources.openRawResource(R.raw.kids_ca).use { it.readBytes() }
        } catch (e: Exception) {
            throw ConfigurationException("无法读取内置 CA（res/raw/kids_ca.pem）：${e.javaClass.simpleName}")
        }
        if (caBytes.isEmpty()) {
            throw ConfigurationException("内置 CA 为空：请替换 res/raw/kids_ca.pem 为 CA 链（见 README）")
        }
        if (String(caBytes, Charsets.UTF_8).contains("PLACEHOLDER")) {
            throw ConfigurationException(
                "内置 CA 仍是占位文件：请用 scripts/export-ca-chain.sh 导出的 CA 链替换 res/raw/kids_ca.pem（README §CA 配置）",
            )
        }

        val certificates = try {
            CertificateFactory.getInstance("X.509").generateCertificates(caBytes.inputStream())
        } catch (e: Exception) {
            throw ConfigurationException("内置 CA 不是合法 PEM 证书链：${e.javaClass.simpleName}")
        }
        if (certificates.isEmpty()) {
            throw ConfigurationException("内置 CA 链为空：必须是根+中间证书（禁止叶子证书）")
        }

        val keyStore = KeyStore.getInstance(KeyStore.getDefaultType())
        keyStore.load(null, null)
        certificates.forEachIndexed { index, certificate ->
            keyStore.setCertificateEntry("kids-ca-$index", certificate)
        }

        val trustManagerFactory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        trustManagerFactory.init(keyStore)

        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, trustManagerFactory.trustManagers, SecureRandom())
        return HostnameVerifyingSocketFactory(sslContext.socketFactory)
    }

    /**
     * 包装 SSLSocketFactory：为每个 socket 设置 endpointIdentificationAlgorithm=HTTPS，
     * 让 TLS 握手同时完成主机名校验（SNI 由 SSLSocket 以 host 创建时自动发送）。
     */
    private class HostnameVerifyingSocketFactory(
        private val delegate: SSLSocketFactory,
    ) : SSLSocketFactory() {

        override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites

        override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites

        override fun createSocket(s: Socket, host: String, port: Int, autoClose: Boolean): Socket =
            configure(delegate.createSocket(s, host, port, autoClose))

        override fun createSocket(host: String, port: Int): Socket =
            configure(delegate.createSocket(host, port))

        override fun createSocket(
            host: String,
            port: Int,
            localHost: InetAddress,
            localPort: Int,
        ): Socket = configure(delegate.createSocket(host, port, localHost, localPort))

        override fun createSocket(host: InetAddress, port: Int): Socket =
            configure(delegate.createSocket(host, port))

        override fun createSocket(
            address: InetAddress,
            port: Int,
            localAddress: InetAddress,
            localPort: Int,
        ): Socket = configure(delegate.createSocket(address, port, localAddress, localPort))

        override fun createSocket(): Socket = configure(delegate.createSocket())

        private fun configure(socket: Socket): Socket {
            if (socket is SSLSocket) {
                val parameters = socket.sslParameters
                parameters.endpointIdentificationAlgorithm = "HTTPS"
                val allowedProtocols = parameters.protocols.filter { it == "TLSv1.2" || it == "TLSv1.3" }
                if (allowedProtocols.isNotEmpty()) {
                    parameters.protocols = allowedProtocols.toTypedArray()
                }
                socket.sslParameters = parameters
            }
            return socket
        }
    }

    // ------------------------------------------------------------------
    // 网络监听 / 清理
    // ------------------------------------------------------------------

    private fun registerNetworkCallback() {
        if (networkCallback != null) return
        val context = appContext ?: return
        val connectivityManager =
            context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (isStarted()) {
                    Logx.i("网络恢复，唤醒 MQTT 重连")
                    networkWakeups.tryEmit(Unit)
                }
            }
        }
        try {
            connectivityManager.registerDefaultNetworkCallback(callback)
            networkCallback = callback
        } catch (e: Exception) {
            Logx.w("注册网络状态回调失败（不影响手动退避重连）", e)
        }
    }

    private fun unregisterNetworkCallback() {
        val callback = networkCallback ?: return
        networkCallback = null
        val context = appContext ?: return
        try {
            (context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager)
                ?.unregisterNetworkCallback(callback)
        } catch (_: Exception) {
            // 已注销/系统回收，忽略。
        }
    }

    private fun isStarted(): Boolean = synchronized(lock) { started }

    private fun isCurrent(gen: Int): Boolean = synchronized(lock) { started && gen == generation }

    private fun closeCurrentClient() {
        val old = synchronized(lock) {
            val current = client
            client = null
            current
        }
        closeClientQuietly(old)
    }

    private fun closeClientQuietly(target: MqttAsyncClient?) {
        if (target == null) return
        try {
            if (target.isConnected) {
                target.disconnectForcibly(1_000L, 1_000L)
            }
        } catch (_: Exception) {
            // 已断开/被服务端断开，忽略。
        }
        try {
            target.close()
        } catch (_: Exception) {
            // close 失败（例如仍有回调线程），忽略；对象会被 GC。
        }
    }

    private fun emitSessionHint(hint: String) {
        sessionHints.tryEmit(hint)
    }
}

/** UI 展示文案（不含任何凭据）。 */
fun MqttState.describeForUi(): String = when (this) {
    MqttState.Disconnected -> "未连接"
    MqttState.Connecting -> "连接中…"
    MqttState.Connected -> "已连接"
    is MqttState.Reconnecting -> "重连中（第 $attempt 次，约 ${(delayMs / 1000).coerceAtLeast(1)}s 后）"
    is MqttState.AuthFailed -> "认证失败：请重新登录"
    is MqttState.SessionRevoked -> "会话被拒绝：请刷新列表或重新登录"
    is MqttState.Error -> "连接异常：$message"
}

/** retained 状态 + 本地新鲜度 → 三态（docs/06 §4.5：2 分钟内无更新视为未知）。 */
fun DeviceStatusEvent.toConnection(
    nowMs: Long = System.currentTimeMillis(),
    staleAfterMs: Long = MqttManager.STATUS_STALE_AFTER_MS,
): DeviceConnection = when {
    !online -> DeviceConnection.OFFLINE
    nowMs - receivedAtMs <= staleAfterMs -> DeviceConnection.ONLINE
    else -> DeviceConnection.UNKNOWN
}
