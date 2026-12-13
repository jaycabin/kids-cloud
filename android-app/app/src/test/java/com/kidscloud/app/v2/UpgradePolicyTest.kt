package com.kidscloud.app.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpgradePolicyTest {

    private fun info(
        versionCode: Int,
        minVersionCode: Int = 1,
        force: Boolean = false,
    ) = AppVersionInfo(
        versionName = "1.1.$versionCode",
        versionCode = versionCode,
        minVersionCode = minVersionCode,
        url = "https://download.invalid/app-release.apk",
        sha256 = "a".repeat(64),
        sizeBytes = 1024,
        changelog = "test",
        force = force,
    )

    @Test
    fun noUpdateWhenLatestMissing() {
        assertEquals(UpgradeAction.NONE, UpgradePolicy.decide(2, null, null))
    }

    @Test
    fun noUpdateWhenSameOrOlder() {
        assertEquals(UpgradeAction.NONE, UpgradePolicy.decide(3, info(3), null))
        assertEquals(UpgradeAction.NONE, UpgradePolicy.decide(3, info(2), null))
    }

    @Test
    fun optionalWhenNewerAndCurrentAboveMin() {
        assertEquals(UpgradeAction.OPTIONAL, UpgradePolicy.decide(2, info(3, minVersionCode = 2), null))
    }

    @Test
    fun forceWhenServerMarksForce() {
        assertEquals(UpgradeAction.FORCE, UpgradePolicy.decide(2, info(3, force = true), null))
    }

    @Test
    fun forceWhenCurrentBelowMinVersion() {
        assertEquals(UpgradeAction.FORCE, UpgradePolicy.decide(2, info(4, minVersionCode = 3), null))
    }

    @Test
    fun ignoredVersionSuppressesOptionalButNotForce() {
        assertEquals(UpgradeAction.NONE, UpgradePolicy.decide(2, info(3), ignoredVersionCode = 3))
        assertEquals(UpgradeAction.FORCE, UpgradePolicy.decide(2, info(3, force = true), ignoredVersionCode = 3))
    }

    @Test
    fun upgradeEnabledOnlyForRelease() {
        assertFalse(UpgradePolicy.upgradeEnabled(false, false))
        assertFalse(UpgradePolicy.upgradeEnabled(true, true))
        assertTrue(UpgradePolicy.upgradeEnabled(true, false))
    }

    @Test
    fun sha256Validation() {
        assertTrue(UpgradePolicy.isSha256Valid("a".repeat(64)))
        assertTrue(UpgradePolicy.isSha256Valid("A".repeat(64)))
        assertFalse(UpgradePolicy.isSha256Valid("a".repeat(63)))
        assertFalse(UpgradePolicy.isSha256Valid("g".repeat(64)))
        assertTrue(UpgradePolicy.sha256Matches("a".repeat(64), "A".repeat(64)))
        assertFalse(UpgradePolicy.sha256Matches("a".repeat(64), "b".repeat(64)))
    }

    @Test
    fun downloadValidationChecksSize() {
        assertTrue(UpgradePolicy.downloadValid("a".repeat(64), "a".repeat(64), 1024, 1024))
        assertFalse(UpgradePolicy.downloadValid("a".repeat(64), "a".repeat(64), 1024, 1023))
        // size 未知（<=0）时只校验 sha256
        assertTrue(UpgradePolicy.downloadValid("a".repeat(64), "a".repeat(64), -1, 12345))
    }
}
