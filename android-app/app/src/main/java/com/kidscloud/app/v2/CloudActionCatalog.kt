package com.kidscloud.app.v2

/**
 * 云端家长动作模型（T50b：`POST /api/device/actions`）。
 *
 * 契约 docs/02 v1.8 §3.2 家长白名单动作：app.block/app.allow/category.block/category.allow
 * 参数约束：`apps[]`/`categories[]` 非空且 ≤20、元素 ≤64 字符；`minutes` 可选 1–240。
 *
 * 纯逻辑（JVM 测试：CloudActionCatalogTest）：不依赖 Android/org.json；API 层负责转 JSON。
 */
data class CloudActionRequest(
    val action: String,
    val apps: List<String> = emptyList(),
    val categories: List<String> = emptyList(),
    val minutes: Int? = null,
)

object CloudActionCatalog {

    const val APP_BLOCK = "app.block"
    const val APP_ALLOW = "app.allow"
    const val CATEGORY_BLOCK = "category.block"
    const val CATEGORY_ALLOW = "category.allow"
    const val APPS_SET = "apps.set"

    /** 家长可用动作（parent 12 动作的子集：本包 UI 覆盖应用/类别 4 个 + 原有 net/quiz 经 MQTT）。 */
    val PARENT_CLOUD_ACTIONS: Set<String> = setOf(APP_BLOCK, APP_ALLOW, CATEGORY_BLOCK, CATEGORY_ALLOW)

    val CATEGORIES: List<String> = listOf("game", "video", "social", "study", "other")

    private const val MAX_ITEMS = 20
    private const val MAX_ITEM_LENGTH = 64

    fun appBlock(apps: List<String>, minutes: Int? = null): CloudActionRequest =
        CloudActionRequest(APP_BLOCK, apps = normalize(apps), minutes = normalizeMinutes(minutes))

    fun appAllow(apps: List<String>, minutes: Int? = null): CloudActionRequest =
        CloudActionRequest(APP_ALLOW, apps = normalize(apps), minutes = normalizeMinutes(minutes))

    fun categoryBlock(categories: List<String>, minutes: Int? = null): CloudActionRequest =
        CloudActionRequest(CATEGORY_BLOCK, categories = normalize(categories), minutes = normalizeMinutes(minutes))

    fun categoryAllow(categories: List<String>, minutes: Int? = null): CloudActionRequest =
        CloudActionRequest(CATEGORY_ALLOW, categories = normalize(categories), minutes = normalizeMinutes(minutes))

    /** 返回错误文案（null=合法）；用于 UI 二次确认前校验，避免无效请求。 */
    fun validate(request: CloudActionRequest): String? {
        if (request.action !in PARENT_CLOUD_ACTIONS) return "不支持的动作：" + request.action
        if (request.apps.isEmpty() && request.categories.isEmpty()) return "至少选择一个应用或类别"
        if (request.apps.size > MAX_ITEMS) return "单次最多 20 个应用"
        if (request.categories.size > MAX_ITEMS) return "单次最多 20 个类别"
        if (request.apps.any { it.isBlank() || it.length > MAX_ITEM_LENGTH }) return "应用 key 非法"
        if (request.categories.any { it !in CATEGORIES }) return "未知类别：" + request.categories.first { it !in CATEGORIES }
        if (request.minutes != null && request.minutes !in 1..240) return "时长需为 1–240 分钟"
        return null
    }

    /** 动作对 UI 回显文案（用于成功提示/记录）。 */
    fun describe(request: CloudActionRequest): String {
        val target = when {
            request.apps.isNotEmpty() -> request.apps.joinToString("、")
            request.categories.isNotEmpty() -> request.categories.joinToString("、") { TelemetryRules.categoryName(it) }
            else -> ""
        }
        val verb = when (request.action) {
            APP_BLOCK, CATEGORY_BLOCK -> "阻断"
            else -> "放行"
        }
        val duration = request.minutes?.let { " " + it + " 分钟" } ?: ""
        return verb + " " + target + duration
    }

    private fun normalize(items: List<String>): List<String> =
        items.map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(MAX_ITEMS)

    private fun normalizeMinutes(minutes: Int?): Int? =
        if (minutes == null) null else minutes.coerceIn(1, 240)
}
