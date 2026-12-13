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
        assertFalse(CloudActionCatalog.PARENT_CLOUD_ACTIONS.contains("ota.update"))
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
