package com.kidscloud.app.v2

/**
 * 云端家长动作模型（产品化 D：`POST /api/device/actions`，云端 command_jobs/audit_log 商家可见）。
 *
 * 家长动作：net.block/net.allow/quiz.enable/quiz.disable/quiz.unlock/quiz.extend +
 * app.block/app.allow/category.block/category.allow 全部经 REST；LAN 直连动作保持走本地。
 * 参数约束：apps[]/categories[] 非空且 ≤20、元素 ≤64 字符；minutes 可选 1–240（quiz.unlock/extend 必填）；
 * 纯逻辑（JVM 测试：CloudActionCatalogTest）：不依赖 Android/org.json；API 层负责转 JSON。
 */
data class CloudActionRequest(
    val action: String,
    val apps: List<String> = emptyList(),
    val categories: List<String> = emptyList(),
    val minutes: Int? = null,
    val mode: String? = null,
)

object CloudActionCatalog {

    const val NET_BLOCK = "net.block"
    const val NET_ALLOW = "net.allow"
    const val QUIZ_ENABLE = "quiz.enable"
    const val QUIZ_DISABLE = "quiz.disable"
    const val QUIZ_UNLOCK = "quiz.unlock"
    const val QUIZ_EXTEND = "quiz.extend"
    const val QUIZ_POLICY_SET = "quiz.policy.set"
    const val APP_BLOCK = "app.block"
    const val APP_ALLOW = "app.allow"
    const val CATEGORY_BLOCK = "category.block"
    const val CATEGORY_ALLOW = "category.allow"
    const val APPS_SET = "apps.set"

    /**
     * 家长可用动作（产品化 D）：断网/恢复/答题/应用/类别全部经 POST /api/device/actions 下发，
     * 由服务端写 command_jobs/audit_log（商家可见），不再由 APP 直接 MQTT 下发家长动作。
     */
    val PARENT_CLOUD_ACTIONS: Set<String> = setOf(
        NET_BLOCK,
        NET_ALLOW,
        QUIZ_ENABLE,
        QUIZ_DISABLE,
        QUIZ_UNLOCK,
        QUIZ_EXTEND,
        QUIZ_POLICY_SET,
        APP_BLOCK,
        APP_ALLOW,
        CATEGORY_BLOCK,
        CATEGORY_ALLOW,
    )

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

    fun netBlock(minutes: Int? = null): CloudActionRequest =
        CloudActionRequest(NET_BLOCK, minutes = normalizeMinutes(minutes))

    fun netAllow(minutes: Int? = null): CloudActionRequest =
        CloudActionRequest(NET_ALLOW, minutes = normalizeMinutes(minutes))

    fun quizEnable(): CloudActionRequest = CloudActionRequest(QUIZ_ENABLE)

    fun quizDisable(): CloudActionRequest = CloudActionRequest(QUIZ_DISABLE)

    fun quizUnlock(minutes: Int? = 30): CloudActionRequest =
        CloudActionRequest(QUIZ_UNLOCK, minutes = normalizeMinutes(minutes ?: 30))

    fun quizExtend(minutes: Int? = 30): CloudActionRequest =
        CloudActionRequest(QUIZ_EXTEND, minutes = normalizeMinutes(minutes ?: 30))

    fun quizPolicy(mode: String, minutes: Int? = 30): CloudActionRequest =
        CloudActionRequest(QUIZ_POLICY_SET, minutes = normalizeMinutes(minutes ?: 30), mode = mode)

    /**
     * D：从旧指令 action/minutes 构造云端动作请求（net/quiz 全部走 REST）。
     * 应用/类别需传 apps/categories；未知动作为 null（保持非家长动作走原通道）。
     */
    fun fromAction(
        action: String,
        minutes: Int? = null,
        apps: List<String> = emptyList(),
        categories: List<String> = emptyList(),
        mode: String? = null,
    ): CloudActionRequest? = when (action) {
        NET_BLOCK -> netBlock(minutes)
        NET_ALLOW -> netAllow(minutes)
        QUIZ_ENABLE -> quizEnable()
        QUIZ_DISABLE -> quizDisable()
        QUIZ_UNLOCK -> quizUnlock(minutes)
        QUIZ_EXTEND -> quizExtend(minutes)
        QUIZ_POLICY_SET -> CloudActionRequest(QUIZ_POLICY_SET, minutes = normalizeMinutes(minutes), mode = mode)
        APP_BLOCK -> CloudActionRequest(APP_BLOCK, apps = normalize(apps), minutes = normalizeMinutes(minutes))
        APP_ALLOW -> CloudActionRequest(APP_ALLOW, apps = normalize(apps), minutes = normalizeMinutes(minutes))
        CATEGORY_BLOCK -> CloudActionRequest(CATEGORY_BLOCK, categories = normalize(categories), minutes = normalizeMinutes(minutes))
        CATEGORY_ALLOW -> CloudActionRequest(CATEGORY_ALLOW, categories = normalize(categories), minutes = normalizeMinutes(minutes))
        else -> null
    }

    /** 返回错误文案（null=合法）；用于 UI 二次确认前校验，避免无效请求。 */
    fun validate(request: CloudActionRequest): String? {
        if (request.action !in PARENT_CLOUD_ACTIONS) return "不支持的动作：" + request.action
        val appOrCategory = request.action in setOf(APP_BLOCK, APP_ALLOW, CATEGORY_BLOCK, CATEGORY_ALLOW)
        if (appOrCategory) {
            if (request.apps.isEmpty() && request.categories.isEmpty()) return "至少选择一个应用或类别"
        } else if (request.apps.isNotEmpty() || request.categories.isNotEmpty()) {
            return "该操作不需要选择应用或类别"
        }
        if (request.apps.size > MAX_ITEMS) return "单次最多 20 个应用"
        if (request.categories.size > MAX_ITEMS) return "单次最多 20 个类别"
        if (request.apps.any { it.isBlank() || it.length > MAX_ITEM_LENGTH }) return "应用 key 非法"
        if (request.categories.any { it !in CATEGORIES }) return "未知类别：" + request.categories.first { it !in CATEGORIES }
        if (request.action in setOf(QUIZ_UNLOCK, QUIZ_EXTEND) && request.minutes == null) return "请选择时长（1–240 分钟）"
        if (request.action == QUIZ_POLICY_SET) {
            if (request.mode !in setOf("block", "halve")) return "请选择奖励规则（禁答/减半）"
            if (request.minutes != null && request.minutes !in 1..240) return "基础时长需在 1–240 分钟"
        }
        if (request.minutes != null && request.minutes !in 1..240) return "时长需为 1–240 分钟"
        return null
    }

    /** 动作对 UI 回显文案（用于成功提示/记录）。 */
    fun describe(request: CloudActionRequest): String {
        val duration = request.minutes?.let { " " + it + " 分钟" } ?: ""
        return when (request.action) {
            NET_BLOCK -> "断网"
            NET_ALLOW -> "恢复上网" + duration
            QUIZ_ENABLE -> "开启答题"
            QUIZ_DISABLE -> "关闭答题"
            QUIZ_UNLOCK -> "答题解锁" + duration
            QUIZ_EXTEND -> "延长答题" + duration
            QUIZ_POLICY_SET -> (if (request.mode == "halve") "放行中可答·奖励减半" else "放行中禁答·到期完整") + duration
            else -> {
                val target = when {
                    request.apps.isNotEmpty() -> request.apps.joinToString("、")
                    request.categories.isNotEmpty() -> request.categories.joinToString("、") { TelemetryRules.categoryName(it) }
                    else -> ""
                }
                val verb = when (request.action) {
                    APP_BLOCK, CATEGORY_BLOCK -> "阻断"
                    else -> "放行"
                }
                verb + " " + target + duration
            }
        }
    }

    private fun normalize(items: List<String>): List<String> =
        items.map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(MAX_ITEMS)

    private fun normalizeMinutes(minutes: Int?): Int? =
        if (minutes == null) null else minutes.coerceIn(1, 240)
}
