package com.kidscloud.app.lan

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.nio.charset.StandardCharsets

/**
 * 极简 HTTP/1.1 客户端（T63）：用于 **仅私网 LAN** 的固件本地 API。
 *
 * 为什么不用 OkHttp：Android `network_security_config` 全局禁止 cleartext（云端安全要求），
 * 而局域网网关 IP 动态无法在 XML 中枚举。这里用原始 Socket 实现 HTTP，由
 * [LanAddressRules.isAllowedTarget] 在运行时强制“Wi-Fi + 私网 + 用户开启”三重校验；
 * 云端 API/MQTT 仍走 OkHttp/TLS，不受影响。绝不允许把本类用于公网地址。
 *
 * 纯 JVM 实现（不依赖 Android），JVM 单测用本地 ServerSocket 做 mock 端到端。
 */
interface LanHttpTransport {
    fun execute(
        method: String,
        url: String,
        headers: Map<String, String>,
        body: String?,
        connectTimeoutMs: Int = 3000,
        readTimeoutMs: Int = 5000,
    ): LanHttpResponse
}

data class LanHttpResponse(
    val statusCode: Int,
    val body: String,
    val headers: Map<String, String>,
)

class RawSocketLanHttpTransport : LanHttpTransport {

    override fun execute(
        method: String,
        url: String,
        headers: Map<String, String>,
        body: String?,
        connectTimeoutMs: Int,
        readTimeoutMs: Int,
    ): LanHttpResponse {
        val uri = try {
            URI(url)
        } catch (e: Exception) {
            throw IOException("LAN URL 非法", e)
        }
        if (uri.scheme != "http") throw IOException("LAN 仅允许 http 私网")
        val host = uri.host ?: throw IOException("LAN URL 缺少 host")
        if (!LanAddressRules.isPrivateHost(host)) {
            throw LanApiException(LanErrorKind.INVALID_TARGET, "拒绝非私网地址的局域网请求")
        }
        val port = if (uri.port > 0) uri.port else 8080
        val path = buildString {
            append(uri.rawPath?.ifBlank { "/cgi-bin/api" } ?: "/cgi-bin/api")
            uri.rawQuery?.let { append('?').append(it) }
        }
        val payload = body?.toByteArray(StandardCharsets.UTF_8)
        val request = buildString {
            append(method).append(' ').append(path).append(" HTTP/1.1\r\n")
            append("Host: ").append(host).append(':').append(port).append("\r\n")
            append("Connection: close\r\n")
            append("Accept: application/json\r\n")
            if (payload != null) append("Content-Type: application/json\r\n")
            headers.forEach { (key, value) -> append(key).append(": ").append(value).append("\r\n") }
            if (payload != null) append("Content-Length: ").append(payload.size).append("\r\n")
            append("\r\n")
        }.toByteArray(StandardCharsets.UTF_8)

        Socket().use { socket ->
            try {
                socket.connect(InetSocketAddress(host, port), connectTimeoutMs)
                socket.soTimeout = readTimeoutMs
            } catch (e: java.net.SocketTimeoutException) {
                throw LanApiException(LanErrorKind.TIMEOUT, "连接路由器超时（请确认与路由器同一 Wi-Fi）", cause = e)
            } catch (e: IOException) {
                throw LanApiException(LanErrorKind.NETWORK, "无法连接路由器局域网地址", cause = e)
            }
            val out = BufferedOutputStream(socket.getOutputStream())
            out.write(request)
            if (payload != null) out.write(payload)
            out.flush()
            val raw = readAllSafely(BufferedInputStream(socket.getInputStream()))
            return parseResponse(raw)
        }
    }

    private fun readAllSafely(input: BufferedInputStream): ByteArray {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val read = try {
                input.read(buffer)
            } catch (e: java.net.SocketTimeoutException) {
                throw LanApiException(LanErrorKind.TIMEOUT, "读取路由器响应超时", cause = e)
            }
            if (read <= 0) break
            output.write(buffer, 0, read)
            if (output.size() > MAX_RESPONSE_BYTES) break
        }
        return output.toByteArray()
    }

    private fun parseResponse(raw: ByteArray): LanHttpResponse {
        val text = String(raw, StandardCharsets.UTF_8)
        val headerEnd = text.indexOf("\r\n\r\n")
        val head = if (headerEnd >= 0) text.substring(0, headerEnd) else text
        val bodyPart = if (headerEnd >= 0) text.substring(headerEnd + 4) else ""
        val lines = head.split("\r\n")
        val statusLine = lines.firstOrNull() ?: throw LanApiException(LanErrorKind.BAD_RESPONSE, "局域网响应为空")
        val status = Regex("^HTTP/\\d\\.\\d\\s+(\\d{3})").find(statusLine)?.groupValues?.get(1)?.toIntOrNull()
            ?: throw LanApiException(LanErrorKind.BAD_RESPONSE, "局域网响应状态行非法")
        val headers = LinkedHashMap<String, String>()
        lines.drop(1).forEach { line ->
            val index = line.indexOf(':')
            if (index > 0) headers[line.substring(0, index).trim().lowercase()] = line.substring(index + 1).trim()
        }
        val body = if (headers["transfer-encoding"]?.contains("chunked", ignoreCase = true) == true) {
            decodeChunked(bodyPart)
        } else {
            bodyPart
        }
        return LanHttpResponse(status, body, headers)
    }

    private fun decodeChunked(raw: String): String {
        val output = StringBuilder()
        var index = 0
        while (index < raw.length) {
            val lineEnd = raw.indexOf("\r\n", index)
            if (lineEnd < 0) break
            val size = raw.substring(index, lineEnd).trim().toIntOrNull(16) ?: break
            index = lineEnd + 2
            if (size == 0) break
            if (index + size > raw.length) break
            output.append(raw, index, index + size)
            index += size + 2
        }
        return output.toString()
    }

    companion object {
        private const val MAX_RESPONSE_BYTES = 64 * 1024
    }
}
