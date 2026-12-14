package com.kidscloud.app.lan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

class RawLanTransportTest {

    private fun withMockServer(
        status: Int,
        body: String,
        block: (port: Int, transport: RawSocketLanHttpTransport, capture: AtomicReference<String>) -> Unit,
    ) {
        val captured = AtomicReference("")
        val server = ServerSocket(0)
        val thread = thread(isDaemon = true) {
            try {
                server.accept().use { socket ->
                    val input = BufferedInputStream(socket.getInputStream())
                    val request = StringBuilder()
                    while (true) {
                        val value = input.read()
                        if (value < 0) break
                        request.append(value.toChar())
                        if (request.endsWith("\r\n\r\n")) break
                    }
                    captured.set(request.toString())
                    val payload = body.toByteArray(Charsets.UTF_8)
                    val header = "HTTP/1.1 " + status + " OK\r\n" +
                        "Content-Type: application/json\r\n" +
                        "Content-Length: " + payload.size + "\r\n" +
                        "Connection: close\r\n\r\n"
                    socket.getOutputStream().write(header.toByteArray(Charsets.UTF_8))
                    socket.getOutputStream().write(payload)
                    socket.getOutputStream().flush()
                }
            } catch (_: Exception) {
                // test main thread asserts transport result
            }
        }
        try {
            block(server.localPort, RawSocketLanHttpTransport(), captured)
        } finally {
            runCatching { server.close() }
            runCatching { thread.join(1000) }
        }
    }

    @Test
    fun pairRequestReturnsTokenAndSendsJson() {
        val body = "{\"ok\":true,\"token\":\"" + "a".repeat(32) + "\",\"device_id\":\"KIDS-TEST01\"}"
        withMockServer(200, body) { port, transport, captured ->
            val response = transport.execute(
                "POST",
                "http://127.0.0.1:" + port + "/cgi-bin/api?op=pair",
                emptyMap(),
                "{\"key\":\"TESTKEY123\"}",
                3000,
                5000,
            )
            assertEquals(200, response.statusCode)
            assertTrue(response.body.contains("KIDS-TEST01"))
            assertTrue(captured.get().startsWith("POST /cgi-bin/api?op=pair"))
            assertTrue(captured.get().contains("Content-Type: application/json"))
        }
    }

    @Test
    fun non200BodyIsReturnedForErrorMapping() {
        withMockServer(403, "{\"ok\":false,\"error\":\"pair_denied\"}") { port, transport, _ ->
            val response = transport.execute(
                "POST",
                "http://127.0.0.1:" + port + "/cgi-bin/api?op=pair",
                emptyMap(),
                "{\"key\":\"BAD\"}",
                3000,
                5000,
            )
            assertEquals(403, response.statusCode)
            assertTrue(response.body.contains("pair_denied"))
        }
    }

    @Test(expected = LanApiException::class)
    fun publicAddressRejectedBeforeConnecting() {
        RawSocketLanHttpTransport().execute(
            "GET",
            "http://8.8.8.8:8080/cgi-bin/api?op=status",
            emptyMap(),
            null,
            3000,
            5000,
        )
    }
}
