package com.kidscloud.app.command

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 控制动作/参数 schema 单测 —— 与 router-agent
 * `files/usr/lib/kids-remote/validate.sh`（params_schema_ok 分支）及 `lib.sh`
 * （KIDS_KNOWN_ACTIONS / valid_cidr）对齐；不一致会被路由器回 1001/1002。
 *
 * org.json 使用 JVM 测试专用最小桩（tests/android/jvm-stubs），仅断言字段存在/取值。
 * 运行：`bash tests/android/run-jvm-tests.sh`（无需 Android Studio/SDK）。
 */
class CommandCatalogTest {

    @Test
    fun `动作清单与 router-agent KIDS_KNOWN_ACTIONS 一致`() {
        assertEquals(
            listOf(
                "quiz.enable",
                "quiz.disable",
                "quiz.unlock",
                "quiz.extend",
                "net.block",
                "net.allow",
                "net.whitelist.set",
            ),
            CommandCatalog.actions.map { it.action },
        )
    }

    @Test
    fun `各动作参数类型与 validate_sh 对齐`() {
        assertEquals(ParamKind.NONE, CommandCatalog.byAction("quiz.enable")?.paramKind)
        assertEquals(ParamKind.NONE, CommandCatalog.byAction("quiz.disable")?.paramKind)
        assertEquals(ParamKind.MINUTES, CommandCatalog.byAction("quiz.unlock")?.paramKind)
        assertEquals(ParamKind.MINUTES, CommandCatalog.byAction("quiz.extend")?.paramKind)
        // net.block 语义 = 立即断网（回到 locked），不是“封禁域名”，无 params
        assertEquals(ParamKind.NONE, CommandCatalog.byAction("net.block")?.paramKind)
        // net.allow 的 minutes 可选；缺省 = 不限时放行
        assertEquals(ParamKind.OPTIONAL_MINUTES, CommandCatalog.byAction("net.allow")?.paramKind)
        // nftables 白名单只匹配 IP/CIDR，不支持域名
        assertEquals(ParamKind.CIDR, CommandCatalog.byAction("net.whitelist.set")?.paramKind)
    }

    @Test
    fun `无参数动作不渲染参数提示`() {
        assertTrue(CommandCatalog.byAction("net.block")?.paramHint?.isEmpty() == true)
        assertTrue(CommandCatalog.byAction("quiz.enable")?.paramHint?.isEmpty() == true)
    }

    @Test
    fun `CIDR 动作提示 IPv4-IPv6 而不是域名`() {
        val hint = CommandCatalog.byAction("net.whitelist.set")?.paramHint.orEmpty()
        assertTrue(hint.contains("IPv4"))
        assertTrue(hint.contains("CIDR"))
        assertTrue(!hint.contains("example.com"))
    }

    @Test
    fun `net-allow 提示留空即不限时`() {
        val hint = CommandCatalog.byAction("net.allow")?.paramHint.orEmpty()
        assertTrue(hint.contains("留空"))
    }

    @Test
    fun `未知动作未登记`() {
        assertNull(CommandCatalog.byAction("net.unblock"))
    }

    // ------------------------------------------------------------------
    // params 生成（与 validate.sh 的 params_schema_ok 分支逐项对齐）
    // ------------------------------------------------------------------

    @Test
    fun `net-block 生成空 params`() {
        val spec = CommandCatalog.byAction("net.block")!!
        val params = CommandCatalog.buildParams(spec, "该动作无参数，输入被忽略")
        assertEquals(0, params.length())
        assertFalse(params.has("minutes"))
        assertFalse(params.has("cidr"))
    }

    @Test
    fun `net-allow 留空或-0-时省略-minutes（不限时）`() {
        val spec = CommandCatalog.byAction("net.allow")!!
        assertEquals(0, CommandCatalog.buildParams(spec, "").length())
        assertEquals(0, CommandCatalog.buildParams(spec, "   ").length())
        assertEquals(0, CommandCatalog.buildParams(spec, "0").length())
        assertFalse(CommandCatalog.buildParams(spec, "").has("minutes"))
    }

    @Test
    fun `net-allow 填分钟时发送-minutes`() {
        val spec = CommandCatalog.byAction("net.allow")!!
        assertEquals(45, CommandCatalog.buildParams(spec, "45").optInt("minutes", -1))
        assertThrows(IllegalArgumentException::class.java) {
            CommandCatalog.buildParams(spec, "241")
        }
        assertThrows(IllegalArgumentException::class.java) {
            CommandCatalog.buildParams(spec, "abc")
        }
    }

    @Test
    fun `quiz-unlock-extend 必须携带-1-240-分钟`() {
        listOf("quiz.unlock", "quiz.extend").forEach { action ->
            val spec = CommandCatalog.byAction(action)!!
            assertEquals(30, CommandCatalog.buildParams(spec, "30").optInt("minutes", -1))
            assertThrows(IllegalArgumentException::class.java) {
                CommandCatalog.buildParams(spec, "")
            }
            assertThrows(IllegalArgumentException::class.java) {
                CommandCatalog.buildParams(spec, "0")
            }
            assertThrows(IllegalArgumentException::class.java) {
                CommandCatalog.buildParams(spec, "241")
            }
        }
    }

    @Test
    fun `net-whitelist-set 使用-cidr-并拒绝域名`() {
        val spec = CommandCatalog.byAction("net.whitelist.set")!!
        assertEquals("203.0.113.7/32", CommandCatalog.buildParams(spec, "203.0.113.7/32").optString("cidr"))
        assertEquals("2001:db8::/32", CommandCatalog.buildParams(spec, " 2001:db8::/32 ").optString("cidr"))
        assertThrows(IllegalArgumentException::class.java) {
            CommandCatalog.buildParams(spec, "example.com")
        }
        assertThrows(IllegalArgumentException::class.java) {
            CommandCatalog.buildParams(spec, "1.2.3.4/33")
        }
        assertThrows(IllegalArgumentException::class.java) {
            CommandCatalog.buildParams(spec, "")
        }
    }
}
