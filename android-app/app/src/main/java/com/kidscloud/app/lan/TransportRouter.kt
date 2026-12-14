package com.kidscloud.app.lan

import android.content.Context
import com.kidscloud.app.mqtt.MqttManager
import com.kidscloud.app.v2.CloudActionCatalog
import com.kidscloud.app.v2.CloudActionRequest
import com.kidscloud.app.v2.V2RealRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/**
 * 双模式传输路由器（T63 B4）：**局域网直连优先，传输失败/不在家庭 Wi-Fi 时回退云端**。
 *
 * 规则：
 *  - LAN：已配对 + 开关开启 + 已在家庭 Wi-Fi + 私网网关 → 发本地 `/cgi-bin/api?op=cmd`；
 *  - 回退：仅 *传输层/不可用* 失败才回退云端（业务错误 1001/1002/1003/1004/1006 不回退，避免重复执行）；
 *  - 同一指令 **commandId 同时用于 LAN 与云端 MQTT**（回执按 id 配对，复用去重语义）；
 *  - 固件本地 API 当前仅分发 8 个旧动作：新动作返回 1002 → UI 显示“固件版本不支持”，不崩溃、不重复下发；
 *  - 云端路径：应用/类别等云端动作走 `POST /api/device/actions`，其余走现有 MQTT `kids/{id}/cmd`。
 */
object TransportRouter {

    suspend fun execute(
        context: Context,
        deviceId: String,
        action: String,
        params: JSONObject? = null,
        cloudRequest: CloudActionRequest? = null,
    ): RoutedCommandResult = withContext(Dispatchers.IO) {
        val commandId = LanCommandIds.newId()
        val lanParams = params ?: cloudRequest?.let { cloudRequestToParams(it) }
        if (LanController.canAttempt(context, deviceId)) {
            try {
                val ack = LanController.execute(context, action, lanParams, commandId)
                when {
                    ack.code == 0 -> return@withContext RoutedCommandResult(
                        via = LanTransport.LAN,
                        succeeded = true,
                        code = 0,
                        commandId = ack.id,
                        message = "局域网直连：执行成功",
                    )
                    ack.code == 1002 -> return@withContext RoutedCommandResult(
                        via = LanTransport.LAN,
                        succeeded = false,
                        code = 1002,
                        commandId = ack.id,
                        message = LanErrorText.describeCode(1002),
                        firmwareUnsupported = true,
                    )
                    else -> return@withContext RoutedCommandResult(
                        via = LanTransport.LAN,
                        succeeded = false,
                        code = ack.code,
                        commandId = ack.id,
                        message = "局域网直连：" + LanErrorText.describeCode(ack.code),
                    )
                }
            } catch (e: LanApiException) {
                if (e.kind == LanErrorKind.UNAUTHORIZED) {
                    LanController.onTokenInvalid(context)
                }
                if (!LanFallbackPolicy.shouldFallback(e.kind)) {
                    return@withContext RoutedCommandResult(
                        via = LanTransport.LAN,
                        succeeded = false,
                        code = 0,
                        commandId = commandId,
                        message = "局域网直连失败：" + e.message,
                    )
                }
                val cloud = executeCloud(context, deviceId, action, params, cloudRequest, commandId)
                return@withContext cloud?.copy(
                    fallbackFromLan = true,
                    message = "局域网不可用，已回退云端：" + cloud.message,
                ) ?: RoutedCommandResult(
                    via = LanTransport.LAN,
                    succeeded = false,
                    code = 0,
                    commandId = commandId,
                    message = "局域网不可用，且未登录云端：" + e.message,
                    fallbackFromLan = true,
                )
            } catch (e: Exception) {
                val cloud = executeCloud(context, deviceId, action, params, cloudRequest, commandId)
                return@withContext cloud?.copy(
                    fallbackFromLan = true,
                    message = "局域网不可用，已回退云端：" + cloud.message,
                ) ?: RoutedCommandResult(
                    via = LanTransport.LAN,
                    succeeded = false,
                    code = 0,
                    commandId = commandId,
                    message = "局域网请求失败：" + (e.message ?: "未知错误") + "；且未登录云端",
                    fallbackFromLan = true,
                )
            }
        }
        executeCloud(context, deviceId, action, params, cloudRequest, commandId)
            ?: RoutedCommandResult(
                via = LanTransport.NONE,
                succeeded = false,
                code = 0,
                commandId = commandId,
                message = "未连接：请登录云端，或在登录页选择「局域网直连」并配对",
            )
    }

    /** 固件 OTA（ota.update）：manifest_id/version 由云端下发，统一经 Router（LAN 优先，失败回退云端）。 */
    suspend fun otaUpdate(context: Context, deviceId: String, manifestId: String, version: String): RoutedCommandResult {
        val params = JSONObject()
            .put("manifest_id", manifestId)
            .put("version", version)
        return execute(context, deviceId, "ota.update", params)
    }

    /** 仅云端动作路径（应用/类别阻断）：LAN 支持时先本地，业务 1002 直接显示固件不支持。 */
    suspend fun executeCloudAction(context: Context, deviceId: String, request: CloudActionRequest): RoutedCommandResult =
        execute(context, deviceId, request.action, cloudRequestToParams(request), request)

    private suspend fun executeCloud(
        context: Context,
        deviceId: String,
        action: String,
        params: JSONObject?,
        cloudRequest: CloudActionRequest?,
        commandId: String,
    ): RoutedCommandResult? {
        if (!V2RealRepository.hasSession(context)) return null
        return try {
            if (cloudRequest != null && cloudRequest.action in CloudActionCatalog.PARENT_CLOUD_ACTIONS) {
                val ack = V2RealRepository.deviceAction(deviceId, cloudRequest)
                RoutedCommandResult(
                    via = LanTransport.CLOUD,
                    succeeded = ack.ok,
                    code = 0,
                    commandId = ack.commandId.ifBlank { commandId },
                    message = if (ack.ok) "云端已受理（" + ack.status + "）" else "云端拒绝该动作",
                )
            } else {
                val execution = MqttManager.executeCommand(deviceId, action, params, commandId = commandId)
                val result = execution.result
                val message = when {
                    result != null -> "云端回执：" + result.describe()
                    execution.timedOut -> "云端等待设备回执超时（约 8s），请检查设备在线/网络"
                    execution.offline -> "设备离线或 MQTT 未连接，无法下发"
                    else -> execution.errorMessage ?: "云端下发失败，请重试"
                }
                RoutedCommandResult(
                    via = LanTransport.CLOUD,
                    succeeded = result?.succeeded == true,
                    code = result?.code ?: 0,
                    commandId = result?.id ?: commandId,
                    message = message,
                )
            }
        } catch (e: Exception) {
            RoutedCommandResult(
                via = LanTransport.CLOUD,
                succeeded = false,
                code = 0,
                commandId = commandId,
                message = "云端下发失败：" + (e.message ?: "网络异常"),
            )
        }
    }

    private fun cloudRequestToParams(request: CloudActionRequest): JSONObject {
        val params = JSONObject()
        if (request.apps.isNotEmpty()) params.put("apps", JSONArray(request.apps))
        if (request.categories.isNotEmpty()) params.put("categories", JSONArray(request.categories))
        request.minutes?.let { params.put("minutes", it) }
        return params
    }

    fun label(context: Context): String = when {
        LanController.canAttempt(context, LanController.cachedStatus()?.deviceId ?: LanController.currentPairing(context)?.deviceId ?: "") ->
            "局域网直连"
        V2RealRepository.hasSession(context) -> "云端"
        else -> "未连接"
    }
}
