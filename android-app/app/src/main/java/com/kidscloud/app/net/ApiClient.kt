package com.kidscloud.app.net

import com.kidscloud.app.BuildConfig
import com.kidscloud.app.util.Logx
import com.kidscloud.app.v2.AlertEvent
import com.kidscloud.app.v2.AlertParser
import com.kidscloud.app.v2.CloudActionRequest
import com.kidscloud.app.v2.DeviceActionAck
import com.kidscloud.app.v2.EventPage
import com.kidscloud.app.v2.TelemetryParser
import com.kidscloud.app.v2.TelemetrySummary
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import java.util.GregorianCalendar
import java.util.TimeZone
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

/** 登录成功后落库的信息（契约 §6.2 P1：200 {token, token_expires_at, user_id}）。 */
data class EmailCodeResult(
    val ok: Boolean,
    val resendAfterSeconds: Long,
)

data class SessionToken(
    val token: String,
    val userId: String,
    val expiresAtEpochMs: Long,
)

/** 设备列表项（契约 §6.2 P4：{device_id, display_name, bound_at, role}）。 */
data class DeviceInfo(
    val deviceId: String,
    val displayName: String?,
    val boundAtIso: String?,
    val role: String,
    /** 后端按 meta.online + last_seen 5 分钟窗口计算的在线兜底（APP MQTT 未连上时使用）。 */
    val online: Boolean = false,
    val lastSeenAtIso: String? = null,
)

/** 绑定结果（契约 §6.2 P5：200 {ok:true, device_id, bound_at}）。 */
data class BindResult(
    val deviceId: String,
    val boundAtIso: String?,
)

/**
 * 错误分类：用于 UI 决定提示/跳转（401 → 重新登录；429 → 倒计时；403/409 → 刷新列表）。
 */
enum class ApiErrorKind {
    BAD_REQUEST,        // 400
    UNAUTHORIZED,       // 401（含 token 过期）
    FORBIDDEN,          // 403
    CONFLICT,           // 409
    RATE_LIMITED,       // 429
    SERVER_ERROR,       // 5xx
    BAD_RESPONSE,       // 响应解析失败
    TIMEOUT,            // 连接/读取超时
    TLS,                // 证书/握手失败
    NETWORK,            // 网络不可达/DNS
    UNKNOWN,
}

/**
 * 统一 API 异常：userMessage 可直接展示给家长；serverCode/requestId 用于排障（不含凭据）。
 */
class ApiException(
    val kind: ApiErrorKind,
    val httpStatus: Int = 0,
    val serverCode: String? = null,
    userMessage: String,
    val retryAfterSeconds: Long? = null,
    val requestId: String? = null,
    cause: Throwable? = null,
) : Exception(userMessage, cause) {

    val userMessage: String
        get() = message.orEmpty()

    override fun toString(): String =
        "ApiException(kind=$kind, httpStatus=$httpStatus, serverCode=$serverCode, requestId=$requestId)"
}

/**
 * bind-api HTTP 客户端（契约 §6）：
 *   P1 POST /api/auth/login（无鉴权）
 *   P4 GET  /api/devices（Bearer JWT）
 *   P5 POST /api/bind（Bearer JWT）
 *   P6 POST /api/unbind（Bearer JWT）
 *
 * 安全约束：
 *  - 只允许 https://（BuildConfig.API_BASE_URL 由 API_HOST 生成；仓库不写死真实域名）；
 *  - Authorization 头不写日志（不添加 OkHttp 的请求日志拦截器，避免 JWT 泄漏）；
 *  - 错误响应按契约 §6.1 的 {error,message,request_id} 解析，429 读取 Retry-After。
 */
class ApiClient(
    private val tokenProvider: () -> String?,
    /** API 基址提供器：正式版可由「服务器设置」运行时覆盖（默认 BuildConfig.API_BASE_URL）。 */
    private val baseUrlProvider: () -> String = { BuildConfig.API_BASE_URL },
    private val httpClient: OkHttpClient = defaultHttpClient(),
) {

    // ---------------- 公开 API ----------------

    /**
     * 登录（批次12）：字段可填邮箱或老账号 user_id。
     * 含 @ → {"email": lower-case, "password"}；否则 → {"user_id": ..., "password"}（兼容 parenttest）。
     * 响应返回 user_id（MQTT 用 usr:{user_id} + 密码），SessionToken.userId 取响应 user_id。
     */
    suspend fun login(identifier: String, password: String): SessionToken = io {
        val id = identifier.trim()
        val body = JSONObject().put("password", password)
        if (id.contains('@')) body.put("email", id.lowercase()) else body.put("user_id", id)
        val result = callAndRead(newJsonRequest("POST", "/api/auth/login", body, authenticated = false))
        if (!result.isSuccessful) throw toHttpException(result)

        val json = parseJsonObject(result.body)
        val token = json.optString("token")
        if (token.isBlank()) {
            throw ApiException(
                ApiErrorKind.BAD_RESPONSE,
                result.code,
                null,
                "登录响应缺少 token，请稍后重试",
                requestId = result.requestIdHeader,
            )
        }
        val userId = json.optString("user_id").ifBlank { id }
        SessionToken(
            token = token,
            userId = userId,
            expiresAtEpochMs = parseIso8601EpochMs(json.optString("token_expires_at")),
        )
    }

    /** 批次12：获取邮箱验证码（POST /api/auth/email-code，{email,purpose:'register'|'reset'}）。 */
    suspend fun requestEmailCode(email: String, purpose: String): EmailCodeResult = io {
        val body = JSONObject()
            .put("email", email.trim().lowercase())
            .put("purpose", purpose)
        val result = callAndRead(newJsonRequest("POST", "/api/auth/email-code", body, authenticated = false))
        if (!result.isSuccessful) throw toHttpException(result)
        val json = parseJsonObject(result.body)
        EmailCodeResult(
            ok = json.optBoolean("ok"),
            resendAfterSeconds = json.optLong("resend_after", 60L),
        )
    }

    /** 批次12：找回密码（POST /api/auth/password/reset，{email,code,new_password}）；成功后旧 token 全部失效。 */
    suspend fun resetPassword(email: String, code: String, newPassword: String) = io {
        val body = JSONObject()
            .put("email", email.trim().lowercase())
            .put("code", code.trim())
            .put("new_password", newPassword)
        val result = callAndRead(newJsonRequest("POST", "/api/auth/password/reset", body, authenticated = false))
        if (!result.isSuccessful) throw toHttpException(result)
        Unit
    }

    /**
     * N27 修改密码：POST /api/auth/password（Bearer 当前 token；body {old_password,new_password}）。
     * 成功 204；旧密码错误 401 invalid_credentials；弱密码/未变化 400 weak_password；成功后旧 token 失效。
     */
    suspend fun changePassword(oldPassword: String, newPassword: String) = io {
        val body = JSONObject()
            .put("old_password", oldPassword)
            .put("new_password", newPassword)
        val result = callAndRead(newJsonRequest("POST", "/api/auth/password", body, authenticated = true))
        if (!result.isSuccessful) throw toHttpException(result)
        Unit
    }

    /**
     * 批次12：邮箱注册（POST /api/auth/register，{email,code,password,nickname?}）。
     * 成功 201 返回 {token,user_id,email,token_expires_at}；不再接受 {user_id,password} 公开注册。
     */
    suspend fun register(email: String, code: String, password: String, nickname: String? = null): SessionToken = io {
        val body = JSONObject()
            .put("email", email.trim().lowercase())
            .put("code", code.trim())
            .put("password", password)
        if (!nickname.isNullOrBlank()) body.put("nickname", nickname.trim())
        val result = callAndRead(newJsonRequest("POST", "/api/auth/register", body, authenticated = false))
        if (!result.isSuccessful) throw toHttpException(result)
        val json = parseJsonObject(result.body)
        val token = json.optString("token")
        if (token.isBlank()) {
            throw ApiException(
                ApiErrorKind.BAD_RESPONSE,
                result.code,
                null,
                "注册响应缺少 token，请稍后重试",
                requestId = result.requestIdHeader,
            )
        }
        val userId = json.optString("user_id")
        if (userId.isBlank()) {
            throw ApiException(
                ApiErrorKind.BAD_RESPONSE,
                result.code,
                null,
                "注册响应缺少账号信息，请稍后重试",
                requestId = result.requestIdHeader,
            )
        }
        SessionToken(
            token = token,
            userId = userId,
            expiresAtEpochMs = parseIso8601EpochMs(json.optString("token_expires_at")),
        )
    }

    suspend fun devices(): List<DeviceInfo> = io {
        val result = callAndRead(newJsonRequest("GET", "/api/devices", null, authenticated = true))
        if (!result.isSuccessful) throw toHttpException(result)

        val json = parseJsonObject(result.body)
        val array: JSONArray = json.optJSONArray("devices") ?: JSONArray()
        val devices = ArrayList<DeviceInfo>(array.length())
        for (index in 0 until array.length()) {
            val item = array.optJSONObject(index) ?: continue
            val deviceId = item.optString("device_id")
            if (deviceId.isBlank()) continue
            devices.add(
                DeviceInfo(
                    deviceId = deviceId,
                    displayName = item.optString("display_name").ifBlank { null },
                    boundAtIso = item.optString("bound_at").ifBlank { null },
                    role = item.optString("role").ifBlank { "owner" },
                    online = item.optBoolean("online", false),
                    lastSeenAtIso = item.optString("last_seen_at").ifBlank { null },
                ),
            )
        }
        devices
    }

    suspend fun bind(deviceId: String, bindCode: String): BindResult = io {
        val body = JSONObject()
            .put("device_id", deviceId)
            .put("bind_code", bindCode)
        val result = callAndRead(newJsonRequest("POST", "/api/bind", body, authenticated = true))
        if (!result.isSuccessful) throw toHttpException(result)

        val json = parseJsonObject(result.body)
        BindResult(
            deviceId = json.optString("device_id").ifBlank { deviceId },
            boundAtIso = json.optString("bound_at").ifBlank { null },
        )
    }

    suspend fun unbind(deviceId: String): Unit = io {
        val body = JSONObject().put("device_id", deviceId)
        val result = callAndRead(newJsonRequest("POST", "/api/unbind", body, authenticated = true))
        // 契约 P6：成功为 204；兼容代理层把 204 转 200 的情况。
        if (!result.isSuccessful) throw toHttpException(result)
        Logx.i("unbind 成功（device=${Logx.maskId(deviceId)}，HTTP ${result.code}）")
        Unit
    }

    // ---------------- 统计 / 事件 / 云端动作（T50b 家长接口） ----------------

    /** GET /api/telemetry/summary?days=（网络时长/流量聚合；days 1–30）。 */
    suspend fun telemetrySummary(days: Int = 30): TelemetrySummary = io {
        val safeDays = days.coerceIn(1, 30)
        val result = callAndRead(newJsonRequest("GET", "/api/telemetry/summary?days=" + safeDays, null, authenticated = true))
        if (!result.isSuccessful) throw toHttpException(result)
        TelemetryParser.parseSummary(result.body.orEmpty())
            ?: throw ApiException(ApiErrorKind.BAD_RESPONSE, result.code, null, "服务器响应缺少统计数据", requestId = result.requestIdHeader)
    }

    /** GET /api/events?since=ISO&limit=（离线/被杀期间事件补齐；默认 since 服务端 24h）。 */
    suspend fun events(sinceIso: String?, limit: Int = 100): EventPage = io {
        val safeLimit = limit.coerceIn(1, 200)
        val path = buildString {
            append("/api/events?limit=").append(safeLimit)
            if (!sinceIso.isNullOrBlank()) {
                append("&since=").append(java.net.URLEncoder.encode(sinceIso, "UTF-8"))
            }
        }
        val result = callAndRead(newJsonRequest("GET", path, null, authenticated = true))
        if (!result.isSuccessful) throw toHttpException(result)
        val json = parseJsonObject(result.body)
        val array = json.optJSONArray("events")
        val events = ArrayList<AlertEvent>()
        if (array != null) {
            for (index in 0 until array.length()) {
                val item = array.optJSONObject(index) ?: continue
                AlertParser.parse(item.toString())?.let { events.add(it) }
            }
        }
        EventPage(
            events = events,
            nextSince = json.optString("next_since").ifBlank { null },
            hasMore = json.optBoolean("has_more", false),
        )
    }

    /** POST /api/events/{event_id}/ack（家长本人确认已读；幂等；失败由调用方降级本地已读）。 */
    suspend fun ackEvent(eventId: String) = io {
        require(eventId.isNotBlank()) { "event_id 不能为空" }
        val path = "/api/events/" + java.net.URLEncoder.encode(eventId, "UTF-8") + "/ack"
        val result = callAndRead(newJsonRequest("POST", path, JSONObject(), authenticated = true))
        if (!result.isSuccessful) throw toHttpException(result)
        Unit
    }

    /** POST /api/device/actions（家长动作封装：app.block/app.allow/category.block/category.allow）。 */
    suspend fun deviceAction(deviceId: String, request: CloudActionRequest, reason: String? = null): DeviceActionAck = io {
        val params = JSONObject()
        if (request.apps.isNotEmpty()) {
            params.put("apps", org.json.JSONArray(request.apps))
        }
        if (request.categories.isNotEmpty()) {
            params.put("categories", org.json.JSONArray(request.categories))
        }
        request.minutes?.let { params.put("minutes", it) }
        val body = JSONObject()
            .put("device_id", deviceId)
            .put("action", request.action)
            .put("params", params)
        if (!reason.isNullOrBlank()) body.put("reason", reason)
        val result = callAndRead(newJsonRequest("POST", "/api/device/actions", body, authenticated = true))
        if (!result.isSuccessful) throw toHttpException(result)
        val json = parseJsonObject(result.body)
        // S19：ok 必须显式存在且为 true；缺失/非 true 一律视为未成功（异常 200 不默认成功）。
        if (!json.has("ok")) {
            throw ApiException(
                ApiErrorKind.BAD_RESPONSE,
                userMessage = "云端动作响应缺少 ok 字段，无法确认是否受理，请重试",
            )
        }
        val ok = json.optBoolean("ok", false)
        val published = json.optBoolean("published", false)
        DeviceActionAck(
            ok = ok,
            commandId = json.optString("command_id"),
            status = json.optString("status", if (ok) "accepted" else "rejected"),
            published = published,
        )
    }

    // ---------------- 请求构造 ----------------

    private fun newJsonRequest(
        method: String,
        path: String,
        body: JSONObject?,
        authenticated: Boolean,
    ): Request {
        val builder = Request.Builder()
            .url(baseUrlProvider().trimEnd('/') + path)
            .header("Accept", "application/json")

        if (authenticated) {
            builder.header("Authorization", "Bearer ${requireToken()}")
        }
        val requestBody: RequestBody? = body?.toString()?.toRequestBody(JSON_MEDIA_TYPE)
        builder.method(method, requestBody)
        return builder.build()
    }

    private fun requireToken(): String {
        val token = tokenProvider()?.takeIf { it.isNotBlank() }
            ?: throw ApiException(
                ApiErrorKind.UNAUTHORIZED,
                0,
                "invalid_token",
                "登录状态已失效，请重新登录",
            )
        return token
    }

    private fun callAndRead(request: Request): HttpResult {
        val response = try {
            httpClient.newCall(request).execute()
        } catch (e: Exception) {
            throw toNetworkException(e)
        }
        return response.use {
            val body = runCatching { it.body?.string() }.getOrNull()
            HttpResult(
                code = it.code,
                body = body,
                retryAfterHeader = it.header("Retry-After"),
                requestIdHeader = it.header("x-request-id"),
            )
        }
    }

    // ---------------- 错误映射 ----------------

    /**
     * HTTP 错误 → 人话（契约 §6.2；错误码语义见 docs/06 §4.6）。
     * 401 invalid_credentials / 401 过期 / 403 forbidden / 409 already_bound / 429 locked / 400 invalid_bind_code。
     */
    private fun toHttpException(result: HttpResult): ApiException {
        val retryAfter = result.retryAfterHeader?.trim()?.toLongOrNull()
        val envelope = parseErrorEnvelope(result.body)
        val serverCode = envelope.first
        val serverMessage = envelope.second
        val requestId = result.requestIdHeader ?: envelope.third
        val status = result.code

        val kind = when {
            status == 400 -> ApiErrorKind.BAD_REQUEST
            status == 401 -> ApiErrorKind.UNAUTHORIZED
            status == 403 -> ApiErrorKind.FORBIDDEN
            status == 409 -> ApiErrorKind.CONFLICT
            status == 429 -> ApiErrorKind.RATE_LIMITED
            status in 500..599 -> ApiErrorKind.SERVER_ERROR
            else -> ApiErrorKind.UNKNOWN
        }

        val message = when {
            serverCode == "email_exists" -> "这个邮箱已经注册过，请直接登录或找回密码"
            serverCode == "email_not_configured" -> "邮件服务暂时不可用，请稍后再试或联系客服"
            serverCode == "email_send_failed" -> "验证码邮件发送失败，请稍后重试"
            serverCode == "invalid_code" -> "验证码不正确，请重新输入"
            serverCode == "code_expired" -> "验证码已过期，请重新获取"
            status == 401 && serverCode == "invalid_credentials" -> "账号或密码错误"
            status == 401 -> "登录状态已过期，请重新登录"
            status == 429 && serverCode == "locked" -> buildString {
                append("尝试过于频繁，已被临时锁定")
                retryAfter?.let { append("（约 ").append(it).append(" 秒后可重试）") }
            }
            status == 429 -> buildString {
                append("尝试过于频繁，已被临时锁定")
                retryAfter?.let { append("（约 ").append(it).append(" 秒后可重试）") }
            }
            status == 400 && serverCode == "invalid_bind_code" ->
                "绑定码错误或设备不存在（为安全起见服务端不区分，请核对 6 位绑定码）"
            status == 400 && serverCode == "weak_password" && serverMessage == "password_unchanged" ->
                "新密码不能与旧密码相同"
            status == 400 && serverCode == "weak_password" ->
                "新密码不符合要求：至少 10 位，且同时包含字母和数字"
            status == 400 -> "请求参数无效（$serverCode）"
            status == 403 && serverCode == "forbidden" ->
                "无权限：设备可能已绑定到其他家长，或你不是该设备所有者"
            status == 403 -> "无权限：设备可能已绑定到其他家长，或你不是该设备所有者"
            status == 409 && serverCode == "already_bound" -> "设备已绑定到当前账号"
            status == 409 -> "操作冲突：设备状态已变化，请刷新后重试"
            status == 404 -> "接口不存在（请确认 API_HOST 与 bind-api 版本）"
            status in 500..599 -> "服务器暂时不可用（HTTP $status），请稍后重试"
            else -> "请求失败（HTTP $status${serverCode?.let { " / $it" } ?: ""}）"
        }

        // serverMessage 只用于内部日志，不直接展示（避免透出服务端细节/英文文案）。
        if (!serverMessage.isNullOrBlank()) {
            Logx.w("API 返回错误：HTTP $status code=$serverCode")
        }
        return ApiException(kind, status, serverCode, message, retryAfter, requestId)
    }

    /** 网络/TLS 异常 → 可区分的提示（docs/06 §4.6：证书问题 / 时间问题 / 网络不可达）。 */
    private fun toNetworkException(throwable: Throwable): ApiException = when (throwable) {
        is SSLPeerUnverifiedException -> ApiException(
            ApiErrorKind.TLS,
            userMessage = "证书校验失败：服务器域名与证书 SAN 不匹配（检查 MQTT/API 域名与 CA 链）",
            cause = throwable,
        )
        is SSLHandshakeException -> {
            val cause = throwable.cause
            val message = when {
                cause is CertificateExpiredException ->
                    "证书校验失败：服务器证书已过期（请检查服务器证书与系统时间）"
                cause is CertificateNotYetValidException ->
                    "证书校验失败：证书尚未生效（请检查设备时间/NTP）"
                cause is CertPathValidatorException || cause is CertificateException ->
                    "证书校验失败：不是受信任的 CA 链（检查 res/raw/kids_ca.pem 是否为根+中间证书）"
                else -> "TLS 握手失败：请检查系统时间是否准确、网络是否被中间设备拦截"
            }
            ApiException(ApiErrorKind.TLS, userMessage = message, cause = throwable)
        }
        is SocketTimeoutException -> ApiException(
            ApiErrorKind.TIMEOUT,
            userMessage = "请求超时，请检查网络后重试",
            cause = throwable,
        )
        is InterruptedIOException -> ApiException(
            ApiErrorKind.TIMEOUT,
            userMessage = "请求被中断/超时，请重试",
            cause = throwable,
        )
        is UnknownHostException -> ApiException(
            ApiErrorKind.NETWORK,
            userMessage = "无法解析服务器域名，请检查网络与 DNS",
            cause = throwable,
        )
        is ConnectException -> ApiException(
            ApiErrorKind.NETWORK,
            userMessage = "无法连接服务器，请检查网络或稍后重试",
            cause = throwable,
        )
        is IOException -> ApiException(
            ApiErrorKind.NETWORK,
            userMessage = "网络不可用，请检查网络连接",
            cause = throwable,
        )
        else -> ApiException(
            ApiErrorKind.UNKNOWN,
            userMessage = "请求处理失败，请稍后重试",
            cause = throwable,
        )
    }

    // ---------------- 工具 ----------------

    private fun parseJsonObject(raw: String?): JSONObject {
        if (raw.isNullOrBlank()) return JSONObject()
        return try {
            JSONObject(raw)
        } catch (e: Exception) {
            throw ApiException(
                ApiErrorKind.BAD_RESPONSE,
                userMessage = "服务器响应格式异常，请确认 API_HOST 指向正确的 bind-api",
                cause = e,
            )
        }
    }

    /** 解析契约 §6.1 错误响应 {"error","message","request_id"}。 */
    private fun parseErrorEnvelope(raw: String?): Triple<String?, String?, String?> {
        if (raw.isNullOrBlank()) return Triple(null, null, null)
        return try {
            val json = JSONObject(raw)
            val error = json.optString("error").ifBlank { null }
            val message = json.optString("message").ifBlank { null }
            val requestId = json.optString("request_id").ifBlank { null }
            Triple(error, message, requestId)
        } catch (_: Exception) {
            Triple(null, null, null)
        }
    }

    private data class HttpResult(
        val code: Int,
        val body: String?,
        val retryAfterHeader: String?,
        val requestIdHeader: String?,
    ) {
        val isSuccessful: Boolean = code in 200..299
    }

    /** 统一切 IO 线程并把异常收敛为 ApiException（不吞 CancellationException）。 */
    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) {
        try {
            block()
        } catch (e: ApiException) {
            throw e
        } catch (e: IOException) {
            throw toNetworkException(e)
        } catch (e: Exception) {
            throw ApiException(
                ApiErrorKind.UNKNOWN,
                userMessage = "请求失败（${e.javaClass.simpleName}），请稍后重试",
                cause = e,
            )
        }
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

        /**
         * 解析 bind-api 返回的 ISO8601（S10：带时区偏移，如 2026-12-19T12:00:00.000Z /
         * 2026-12-19T20:00:00+08:00）；无时区或非法输入返回 0。
         */
        internal fun parseIso8601EpochMs(iso: String?): Long = Iso8601.parseEpochMs(iso)
    }
}

/**
 * 默认 OkHttp 客户端（不添加任何请求日志拦截器：Authorization 头/JWT 禁止进日志）。
 * 放在 companion 之外，避免构造器默认参数引用 companion 私有成员引发的兼容性问题。
 */
private fun defaultHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(20, TimeUnit.SECONDS)
    .writeTimeout(20, TimeUnit.SECONDS)
    .callTimeout(30, TimeUnit.SECONDS)
    .retryOnConnectionFailure(true)
    .build()

