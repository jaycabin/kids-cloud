package com.kidscloud.app.lan

import android.content.Context
import com.kidscloud.app.command.CommandResult
import org.json.JSONArray
import org.json.JSONObject

/**
 * 固件本地 API 客户端（T63 B2，docs/22 §2）：
 *  - `POST /cgi-bin/api?op=pair`  {"key":"<pair_key>"}
 *  - `GET  /cgi-bin/api?op=status` Authorization: Bearer <token>
 *  - `POST /cgi-bin/api?op=cmd`   Bearer + {v,id,ts,ttl,action,params}
 *
 * 只允许私网 + Wi-Fi（由 TransportRouter/LanController 前置校验），超时 3s/5s；
 * 不打印 pair_key/token；错误码与 MQTT 完全一致（0/1001/1002/1003/1004/1005/1006）。
 */
class LanApiClient(
    @Suppress("UNUSED_PARAMETER") context: Context,
    private val transport: LanHttpTransport = RawSocketLanHttpTransport(),
) {

    fun pair(baseHost: String, pairKey: String): LanPairResult {
        val body = JSONObject().put("key", pairKey).toString()
        val (status, responseBody) = request("POST", endpoint(baseHost, "pair"), emptyMap(), body)
        ensureHttpOk(status, responseBody)
        val json = parseObject(responseBody)
        if (!json.optBoolean("ok", false)) throw LanApiException(LanErrorKind.FORBIDDEN, "配对失败：路由器拒绝配对")
        val token = json.optString("token").trim()
        val deviceId = json.optString("device_id").trim()
        if (!LanTokenRules.isValidToken(token)) {
            throw LanApiException(LanErrorKind.BAD_RESPONSE, "配对响应 token 非法")
        }
        if (deviceId.isBlank()) throw LanApiException(LanErrorKind.BAD_RESPONSE, "配对响应缺少 device_id")
        return LanPairResult(token, deviceId)
    }

    fun status(baseHost: String, token: String): LanStatus {
        val (status, body) = request("GET", endpoint(baseHost, "status"), authHeaders(token), null)
        ensureHttpOk(status, body)
        val json = parseObject(body)
        if (!json.optBoolean("ok", false)) throw LanApiException(LanErrorKind.UNAUTHORIZED, "局域网令牌无效，请重新配对")
        val deviceId = json.optString("device_id").trim()
        if (deviceId.isBlank()) throw LanApiException(LanErrorKind.BAD_RESPONSE, "status 缺少 device_id")
        val stateJson = json.optJSONObject("state")
        val capabilities = ArrayList<String>()
        val array: JSONArray? = json.optJSONArray("capabilities")
        if (array != null) {
            for (index in 0 until array.length()) {
                val item = array.optString(index).trim()
                if (item.isNotBlank()) capabilities.add(item)
            }
        }
        return LanStatus(
            deviceId = deviceId,
            state = LanDeviceState(
                state = stateJson?.optString("state")?.ifBlank { "unknown" } ?: "unknown",
                quizEnabled = stateJson?.optInt("quiz_enabled", 0) == 1,
                expiresAt = stateJson?.optLong("expires_at", 0L) ?: 0L,
                updatedAt = stateJson?.optLong("updated_at", 0L) ?: 0L,
            ),
            gradeDefault = json.optString("grade_default"),
            fw = json.optString("fw"),
            model = json.optString("model"),
            capabilities = capabilities,
            lanIp = json.optString("lan_ip"),
            portalEnabled = json.optBoolean("portal_enabled", false),
            localApiEnabled = json.optBoolean("local_api_enabled", true),
            serverTime = json.optLong("server_time", 0L),
        )
    }

    fun cmd(
        baseHost: String,
        token: String,
        deviceId: String,
        action: String,
        params: JSONObject?,
        commandId: String,
    ): LanCommandAck {
        val now = System.currentTimeMillis() / 1000L
        val body = JSONObject()
            .put("v", 1)
            .put("id", commandId)
            .put("ts", now)
            .put("ttl", 30)
            .put("action", action)
            .put("params", params ?: JSONObject())
            .toString()
        val (status, responseBody) = request("POST", endpoint(baseHost, "cmd"), authHeaders(token), body)
        ensureHttpOk(status, responseBody)
        val result = CommandResult.parse(responseBody, deviceId)
            ?: throw LanApiException(LanErrorKind.BAD_RESPONSE, "局域网指令回执非法（固件版本可能过旧）")
        return LanCommandAck(
            id = result.id,
            deviceId = result.deviceId ?: deviceId,
            code = result.code,
            msg = result.message,
            tsSeconds = result.tsSeconds,
        )
    }

    private fun endpoint(baseHost: String, op: String): String =
        LanAddressRules.baseUrl(baseHost) + "/cgi-bin/api?op=" + op

    private fun authHeaders(token: String): Map<String, String> = mapOf("Authorization" to "Bearer " + token)

    private fun request(
        method: String,
        url: String,
        headers: Map<String, String>,
        body: String?,
    ): Pair<Int, String> {
        val response = try {
            transport.execute(method, url, headers, body, connectTimeoutMs = 3000, readTimeoutMs = 5000)
        } catch (e: LanApiException) {
            throw e
        } catch (e: Exception) {
            throw LanApiException(LanErrorKind.NETWORK, "局域网请求失败", cause = e)
        }
        return response.statusCode to response.body
    }

    private fun ensureHttpOk(status: Int, body: String) {
        if (status in 200..299) return
        val serverError = runCatching { parseObject(body).optString("error") }.getOrDefault("")
        if (status == 429) {
            throw LanApiException(LanErrorKind.RATE_LIMITED, LanErrorText.describeHttp(status, serverError), retryAfterSeconds = 60)
        }
        val kind = when (status) {
            400 -> LanErrorKind.BAD_REQUEST
            401 -> LanErrorKind.UNAUTHORIZED
            403 -> LanErrorKind.FORBIDDEN
            503 -> LanErrorKind.UNAVAILABLE
            else -> LanErrorKind.BAD_RESPONSE
        }
        throw LanApiException(kind, LanErrorText.describeHttp(status, serverError))
    }

    private fun parseObject(body: String): JSONObject = try {
        JSONObject(body)
    } catch (e: Exception) {
        throw LanApiException(LanErrorKind.BAD_RESPONSE, "局域网响应不是合法 JSON", cause = e)
    }
}
