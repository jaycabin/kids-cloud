package com.kidscloud.app.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CloudActionCatalogTest {

    @Test
    fun whitelistContainsAppAndCategoryActions() {
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.APP_BLOCK))
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.APP_ALLOW))
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.CATEGORY_BLOCK))
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.CATEGORY_ALLOW))
        // 产品化 D：net/quiz 家长动作也走 /api/device/actions（商家可见）
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.NET_BLOCK))
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.NET_ALLOW))
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.QUIZ_ENABLE))
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.QUIZ_DISABLE))
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.QUIZ_UNLOCK))
        assertTrue(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains(CloudActionCatalog.QUIZ_EXTEND))
        assertFalse(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains("ota.update"))
    }

    @Test
    fun dNetAndQuizActionsKeepMinutes() {
        val block = CloudActionCatalog.fromAction("net.block")!!
        assertEquals("net.block", block.action)
        assertNull(block.minutes)
        assertNull(CloudActionCatalog.validate(block))
        val allow = CloudActionCatalog.fromAction("net.allow", 30)!!
        assertEquals(30, allow.minutes)
        assertEquals("恢复上网 30 分钟", CloudActionCatalog.describe(allow))
        assertNull(CloudActionCatalog.validate(allow))
        val unlock = CloudActionCatalog.fromAction("quiz.unlock", 45)!!
        assertEquals(45, unlock.minutes)
        assertEquals("quiz.unlock", unlock.action)
        assertNull(CloudActionCatalog.validate(unlock))
        assertEquals("开启答题", CloudActionCatalog.describe(CloudActionCatalog.quizEnable()))
        assertEquals("关闭答题", CloudActionCatalog.describe(CloudActionCatalog.quizDisable()))
        assertEquals("延长答题 20 分钟", CloudActionCatalog.describe(CloudActionCatalog.quizExtend(20)))
    }

    @Test
    fun dQuizUnlockRequiresMinutesAndNetRejectsTargets() {
        assertTrue(CloudActionCatalog.validate(CloudActionRequest(CloudActionCatalog.QUIZ_UNLOCK, minutes = null))!!.contains("时长"))
        assertTrue(CloudActionCatalog.validate(CloudActionRequest(CloudActionCatalog.NET_BLOCK, apps = listOf("a")))!!.contains("不需要选择应用"))
        assertNull(CloudActionCatalog.fromAction("ota.update"))
        assertNull(CloudActionCatalog.fromAction("unknown.action"))
    }

    @Test
    fun categoryBlockParamsValid() {
        val request = CloudActionCatalog.categoryBlock(listOf("game", "video"), 30)
        assertEquals("category.block", request.action)
        assertEquals(listOf("game", "video"), request.categories)
        assertEquals(30, request.minutes)
        assertNull(CloudActionCatalog.validate(request))
    }

    @Test
    fun appBlockNormalizesAndValidates() {
        val request = CloudActionCatalog.appBlock(listOf(" com.tencent.mm ", "com.tencent.mm", "game.xxx"), 30)
        assertEquals(listOf("com.tencent.mm", "game.xxx"), request.apps)
        assertNull(CloudActionCatalog.validate(request))
    }

    @Test
    fun emptyTargetsRejected() {
        val request = CloudActionRequest(CloudActionCatalog.APP_BLOCK, apps = emptyList(), minutes = 30)
        assertEquals("至少选择一个应用或类别", CloudActionCatalog.validate(request))
    }

    @Test
    fun unknownCategoryRejected() {
        val request = CloudActionCatalog.categoryBlock(listOf("crypto"), 30)
        assertTrue(CloudActionCatalog.validate(request)!!.contains("未知类别"))
    }

    @Test
    fun minutesOutOfRangeRejected() {
        val request = CloudActionRequest(CloudActionCatalog.APP_ALLOW, apps = listOf("a"), minutes = 500)
        assertTrue(CloudActionCatalog.validate(request)!!.contains("1–240"))
    }

    @Test
    fun descriptionContainsVerbAndCategory() {
        assertEquals("阻断 游戏 30 分钟", CloudActionCatalog.describe(CloudActionCatalog.categoryBlock(listOf("game"), 30)))
        assertEquals("放行 com.tencent.mm", CloudActionCatalog.describe(CloudActionCatalog.appAllow(listOf("com.tencent.mm"))))
    }

    @Test
    fun normalizeMinutesClamps() {
        assertEquals(1, CloudActionCatalog.appBlock(listOf("a"), 0).minutes)
        assertEquals(240, CloudActionCatalog.appBlock(listOf("a"), 999).minutes)
    }
}
