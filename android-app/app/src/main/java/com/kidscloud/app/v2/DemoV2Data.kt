package com.kidscloud.app.v2

import android.content.Context
import com.kidscloud.app.BuildConfig
import com.kidscloud.app.R

/**
 * 新 UI 演示数据（docs/12 v1.3）：2 个孩子 / 4 台家庭设备 / 5 个应用 / 答题记录 / 访客与陌生设备。
 *
 * 安全约束：全部为本地内存数据，**不访问网络、不读 TokenStore/Keystore、不连 MQTT**；
 * 应用 Logo 使用分类色 + 首字占位（不使用第三方商标图片资产）；不含真实域名/密钥。
 * 仅 `src/demo` 源集参与 demo 构建。
 */
object DemoV2Data {

    const val ALL_CHILDREN = "all"

    // ------------------------------------------------------------------
    // 正式版运行时状态：DEMO_MODE=false 且用户未点「查看示例」时，页面使用真实数据
    // （设备/状态/指令来自 ApiClient + MQTT；统计/计划/应用/访客后端未就绪 → 空态+示例）。
    // ------------------------------------------------------------------
    var demoSession: Boolean = false

    // 演示模式开关持久化：旧版只存在内存，退出按钮只 finishAffinity 未清状态，
    // 进程未死/重建时重开仍是演示模式，且旧退出路径会闪退。现在进入/退出都立即落盘。
    private const val DEMO_PREFS = "kids_demo_mode"
    private const val DEMO_KEY = "active"
    private var appContext: Context? = null

    fun bind(ctx: Context) {
        appContext = ctx.applicationContext
        if (!BuildConfig.DEMO_MODE) {
            demoSession = appContext?.getSharedPreferences(DEMO_PREFS, Context.MODE_PRIVATE)?.getBoolean(DEMO_KEY, false) ?: false
        }
    }

    val isDemoMode: Boolean get() = BuildConfig.DEMO_MODE || demoSession

    data class RealDevice(
        val id: String,
        val name: String,
        val model: String,
        val online: Boolean,
        val statusLabel: String,
        /** 产品化 C：当前是否被断网/限制（首页主按钮显示“恢复上网”）。 */
        val restricted: Boolean = false,
    )

    var realDevices: List<RealDevice> = emptyList()
    /** 产品化 C：管控页当前选中的设备 id（多设备时切换）。 */
    var controlDeviceId: String? = null
    /** 批次11：设备临时放行截止（deviceId → epochMs；UNTIL_MANUAL 表示直到手动恢复）。 */
    val tempReleaseUntilMs: MutableMap<String, Long> = mutableMapOf()
    var realLoading: Boolean = false
    var realError: String? = null
    var realMqttLabel: String = "未连接"
    val realRecords: MutableList<Record> = mutableListOf()

    // T50b 遥测缓存（统计页/首页/设备详情共用；true 网络时长口径）
    var realSummary: TelemetrySummary? = null
    var realSummaryLoading: Boolean = false
    var realSummaryError: String? = null

    fun enterDemo() {
        demoSession = true
        appContext?.getSharedPreferences(DEMO_PREFS, Context.MODE_PRIVATE)?.edit()?.putBoolean(DEMO_KEY, true)?.apply()
    }

    fun exitDemo() {
        demoSession = false
        appContext?.getSharedPreferences(DEMO_PREFS, Context.MODE_PRIVATE)?.edit()?.putBoolean(DEMO_KEY, false)?.apply()
    }

    enum class DeviceMode { ONLINE_FREE, ONLINE_QUIZ, ONLINE_BLOCKED, OFFLINE }

    data class Child(
        val id: String,
        val name: String,
        val grade: String,
        val colorRes: Int,
    )

    data class Device(
        val id: String,
        val name: String,
        val model: String,
        val childId: String?,
        val online: Boolean,
        val mode: DeviceMode,
        val remainMinutes: Int,
        val quotaMinutes: Int,
        val usedMinutes: Int,
    )

    data class AppItem(
        val id: String,
        val name: String,
        val category: String,
        val letter: String,
        val colorRes: Int,
        val todayMinutes: Int,
        val weekMinutes: Int,
        val blocked: Boolean,
        val whitelist: Boolean,
        val dailyLimitMinutes: Int,
        val allowStart: String,
        val allowEnd: String,
        val domains: List<String>,
    )

    data class UsagePoint(val label: String, val minutes: Int)

    data class Stats(
        val totalMinutes: Int,
        val deltaMinutes: Int,
        val points: List<UsagePoint>,
        val topApps: List<AppItem>,
    )

    data class QuizQuestion(
        val stem: String,
        val options: List<String>,
        val chosenIndex: Int,
        val correctIndex: Int,
        val elapsedSec: Int,
        val category: String,
    ) {
        val correct: Boolean get() = chosenIndex == correctIndex
    }

    data class QuizSession(
        val id: Int,
        val dateLabel: String,
        val timeLabel: String,
        val total: Int,
        val correct: Int,
        val score: Int,
        val durationSec: Int,
        val passed: Boolean,
        val unlockMinutes: Int,
        val questions: List<QuizQuestion>,
    )

    data class GuestDevice(
        val name: String,
        val ip: String,
        val mac: String,
        val vendor: String,
        val status: GuestStatus,
        val firstSeen: String,
        val remainingSec: Int,
        val note: String,
    )

    enum class GuestStatus { STRANGER, GUEST, FAMILY, BLOCKED }

    data class PlanSegment(val startMinute: Int, val endMinute: Int, val label: String, val colorRes: Int)

    data class Rule(val title: String, val detail: String, val colorRes: Int)

    data class FamilyMember(val name: String, val role: String)

    data class Record(val time: String, val text: String, val success: Boolean)

    data class CategoryAccuracy(val name: String, val percent: Int)

    // ------------------------------------------------------------------
    // 静态/可交互数据
    // ------------------------------------------------------------------
    val children: List<Child> = listOf(
        Child(id = "xiaoming", name = "小明", grade = "五年级", colorRes = R.color.v2_info),
        Child(id = "xiaohong", name = "小红", grade = "二年级", colorRes = R.color.v2_brand),
    )

    var selectedChildId: String = ALL_CHILDREN

    val devices: MutableList<Device> = mutableListOf(
        Device(
            id = "KIDS-DEMO01",
            name = "小明手机",
            model = "Redmi Note 13",
            childId = "xiaoming",
            online = true,
            mode = DeviceMode.ONLINE_QUIZ,
            remainMinutes = 25,
            quotaMinutes = 180,
            usedMinutes = 130,
        ),
        Device(
            id = "KIDS-DEMO02",
            name = "小明学习机",
            model = "小度学习机",
            childId = "xiaoming",
            online = true,
            mode = DeviceMode.ONLINE_FREE,
            remainMinutes = 80,
            quotaMinutes = 120,
            usedMinutes = 45,
        ),
        Device(
            id = "KIDS-DEMO03",
            name = "小红平板",
            model = "iPad (第 9 代)",
            childId = "xiaohong",
            online = true,
            mode = DeviceMode.ONLINE_FREE,
            remainMinutes = 60,
            quotaMinutes = 90,
            usedMinutes = 62,
        ),
        Device(
            id = "KIDS-DEMO04",
            name = "客厅电视",
            model = "小米电视",
            childId = null,
            online = false,
            mode = DeviceMode.OFFLINE,
            remainMinutes = 0,
            quotaMinutes = 240,
            usedMinutes = 90,
        ),
    )

    val apps: MutableList<AppItem> = mutableListOf(
        AppItem(
            id = "wangzhe",
            name = "王者荣耀",
            category = "游戏",
            letter = "王",
            colorRes = R.color.v2_cat_game,
            todayMinutes = 80,
            weekMinutes = 310,
            blocked = true,
            whitelist = false,
            dailyLimitMinutes = 60,
            allowStart = "18:00",
            allowEnd = "21:00",
            domains = listOf("game.example", "game-cdn.example", "game-login.example"),
        ),
        AppItem(
            id = "douyin",
            name = "抖音",
            category = "短视频",
            letter = "抖",
            colorRes = R.color.v2_cat_video,
            todayMinutes = 50,
            weekMinutes = 220,
            blocked = false,
            whitelist = false,
            dailyLimitMinutes = 30,
            allowStart = "18:00",
            allowEnd = "20:00",
            domains = listOf("video.example", "video-cdn.example"),
        ),
        AppItem(
            id = "kuaishou",
            name = "快手",
            category = "短视频",
            letter = "快",
            colorRes = R.color.v2_cat_video,
            todayMinutes = 10,
            weekMinutes = 60,
            blocked = false,
            whitelist = false,
            dailyLimitMinutes = 20,
            allowStart = "18:00",
            allowEnd = "20:00",
            domains = listOf("kuaishou.example"),
        ),
        AppItem(
            id = "weixin",
            name = "微信",
            category = "社交",
            letter = "微",
            colorRes = R.color.v2_cat_social,
            todayMinutes = 15,
            weekMinutes = 95,
            blocked = false,
            whitelist = true,
            dailyLimitMinutes = 120,
            allowStart = "07:00",
            allowEnd = "22:00",
            domains = listOf("wechat.example", "wechat-cdn.example"),
        ),
        AppItem(
            id = "unknown",
            name = "未知应用",
            category = "其他",
            letter = "?",
            colorRes = R.color.v2_cat_other,
            todayMinutes = 5,
            weekMinutes = 18,
            blocked = false,
            whitelist = false,
            dailyLimitMinutes = 15,
            allowStart = "—",
            allowEnd = "—",
            domains = listOf("unknown.example"),
        ),
    )

    val guests: MutableList<GuestDevice> = mutableListOf(
        GuestDevice(
            name = "Xiaomi-13",
            ip = "192.168.1.23",
            mac = "A4:50:46:XX:XX:01",
            vendor = "Xiaomi",
            status = GuestStatus.STRANGER,
            firstSeen = "10:02",
            remainingSec = 0,
            note = "新设备首次出现，已默认限制上网；答题通过可临时放行",
        ),
        GuestDevice(
            name = "张三的手机",
            ip = "192.168.1.31",
            mac = "8C:1D:96:XX:XX:02",
            vendor = "HUAWEI",
            status = GuestStatus.GUEST,
            firstSeen = "09:40",
            remainingSec = 12 * 60 + 30,
            note = "访客答题通过，限时放行中（限速 10Mbps）",
        ),
        GuestDevice(
            name = "iPad",
            ip = "192.168.1.32",
            mac = "BC:09:1B:XX:XX:03",
            vendor = "Apple",
            status = GuestStatus.GUEST,
            firstSeen = "10:15",
            remainingSec = 28 * 60,
            note = "已由家长放行为访客（30 分钟）",
        ),
        GuestDevice(
            name = "邻居家的电视",
            ip = "192.168.1.40",
            mac = "9C:6B:00:XX:XX:04",
            vendor = "Sony",
            status = GuestStatus.BLOCKED,
            firstSeen = "昨天 21:10",
            remainingSec = 0,
            note = "已拉黑（长期蹭网风险）",
        ),
    )

    val records: MutableList<Record> = mutableListOf(
        Record("今天 10:12", "小明手机 · 手动断网（演示）", true),
        Record("今天 09:58", "小明手机 · 答题解锁 30 分钟", true),
        Record("今天 09:55", "小明手机 · 答题通关 +15 分钟", true),
        Record("昨天 21:00", "小明学习机 · 按计划夜间锁定", true),
        Record("昨天 18:20", "小红平板 · 放行 30 分钟", true),
    )

    val quizSessions: MutableList<QuizSession> = mutableListOf(
        quizSession(
            id = 1, dateLabel = "12-13", timeLabel = "18:20",
            questions = listOf(
                QuizQuestion("12 × 8 = ?", listOf("86", "96", "104", "108"), 1, 1, 3, "四则运算"),
                QuizQuestion("\"apple\" 的中文意思是？", listOf("苹果", "香蕉", "橙子", "葡萄"), 0, 0, 4, "英语单词"),
                QuizQuestion("下列哪个是哺乳动物？", listOf("鲨鱼", "鲸鱼", "企鹅", "鳄鱼"), 1, 1, 6, "生活常识"),
                QuizQuestion("48 ÷ 6 = ?", listOf("6", "7", "8", "9"), 2, 2, 5, "四则运算"),
                QuizQuestion("\"library\" 的意思是？", listOf("图书馆", "实验室", "操场", "食堂"), 0, 0, 4, "英语单词"),
            ),
            passed = true, unlockMinutes = 15,
        ),
        quizSession(
            id = 2, dateLabel = "12-12", timeLabel = "19:05",
            questions = listOf(
                QuizQuestion("25 × 4 = ?", listOf("90", "100", "110", "120"), 1, 1, 4, "四则运算"),
                QuizQuestion("\"banana\" 的中文意思是？", listOf("苹果", "香蕉", "橙子", "葡萄"), 1, 1, 5, "英语单词"),
                QuizQuestion("下列哪个不是哺乳动物？", listOf("鲸鱼", "蝙蝠", "企鹅", "海豚"), 2, 2, 7, "生活常识"),
                QuizQuestion("72 ÷ 9 = ?", listOf("6", "7", "8", "9"), 3, 2, 6, "四则运算"),
                QuizQuestion("\"teacher\" 的意思是？", listOf("医生", "老师", "司机", "厨师"), 1, 1, 5, "英语单词"),
            ),
            passed = false, unlockMinutes = 0,
        ),
        quizSession(
            id = 3, dateLabel = "12-11", timeLabel = "19:20",
            questions = listOf(
                QuizQuestion("15 + 27 = ?", listOf("40", "41", "42", "43"), 2, 2, 3, "四则运算"),
                QuizQuestion("\"orange\" 的中文意思是？", listOf("苹果", "香蕉", "橙子", "葡萄"), 2, 2, 4, "英语单词"),
                QuizQuestion("彩虹有几种颜色？", listOf("5", "6", "7", "8"), 2, 2, 5, "生活常识"),
                QuizQuestion("9 × 9 = ?", listOf("72", "81", "90", "99"), 1, 1, 4, "四则运算"),
                QuizQuestion("\"water\" 的意思是？", listOf("火", "水", "土", "风"), 1, 1, 3, "英语单词"),
            ),
            passed = false, unlockMinutes = 0,
        ),
    )

    val familyMembers: List<FamilyMember> = listOf(
        FamilyMember("妈妈", "主家长"),
        FamilyMember("爸爸", "家长"),
        FamilyMember("奶奶", "只读"),
    )

    val planTemplates: List<String> = listOf("上学日", "周末", "假期", "自定义")

    var currentTemplate: String = "上学日"

    val planRules: List<Rule> = listOf(
        Rule("作业时段", "工作日 15:30–18:00 · 仅学习类应用可用", R.color.v2_info),
        Rule("自由活动", "工作日 18:00–21:00 · 完成作业后可上网", R.color.v2_success),
        Rule("夜间锁定", "每日 21:00–次日 07:00 · 全部断网", R.color.v2_danger),
        Rule("游戏限时", "工作日 0 分钟 · 周末每日 60 分钟", R.color.v2_warning),
    )

    val weekdayPlan: List<PlanSegment> = listOf(
        PlanSegment(7 * 60, 8 * 60, "起床", R.color.v2_success),
        PlanSegment(15 * 60 + 30, 18 * 60, "作业", R.color.v2_info),
        PlanSegment(18 * 60, 21 * 60, "自由活动", R.color.v2_brand),
    )

    val weekendPlan: List<PlanSegment> = listOf(
        PlanSegment(8 * 60, 11 * 60, "自由活动", R.color.v2_brand),
        PlanSegment(14 * 60, 17 * 60, "学习", R.color.v2_info),
        PlanSegment(17 * 60, 21 * 60, "自由活动", R.color.v2_brand),
    )

    // ------------------------------------------------------------------
    // 查询
    // ------------------------------------------------------------------
    fun devicesFor(childId: String): List<Device> =
        if (childId == ALL_CHILDREN) devices else devices.filter { it.childId == childId }

    fun device(deviceId: String): Device? = devices.firstOrNull { it.id == deviceId }

    fun app(appId: String): AppItem? = apps.firstOrNull { it.id == appId }

    fun strangers(): List<GuestDevice> = guests.filter { it.status == GuestStatus.STRANGER }

    fun guestList(): List<GuestDevice> = guests.filter { it.status == GuestStatus.GUEST }

    fun blockedList(): List<GuestDevice> = guests.filter { it.status == GuestStatus.BLOCKED }

    fun statusText(device: Device): String = when {
        !device.online -> "离线"
        device.mode == DeviceMode.ONLINE_QUIZ -> "在线 · 答题模式"
        device.mode == DeviceMode.ONLINE_BLOCKED -> "在线 · 已断网"
        else -> "在线 · 自由上网"
    }

    fun statusColorRes(device: Device): Int = when {
        !device.online -> R.color.v2_text_3
        device.mode == DeviceMode.ONLINE_QUIZ -> R.color.v2_warning
        device.mode == DeviceMode.ONLINE_BLOCKED -> R.color.v2_danger
        else -> R.color.v2_success
    }

    fun remainText(device: Device): String = when {
        !device.online -> "设备离线"
        device.mode == DeviceMode.ONLINE_QUIZ -> "可上网 ${formatMinutes(device.remainMinutes)}（答题解锁）"
        device.mode == DeviceMode.ONLINE_BLOCKED -> "已断网 · 可点「放行 30 分钟」"
        else -> "21:00 自动锁定（剩余 ${formatMinutes(device.remainMinutes)}）"
    }

    fun formatMinutes(minutes: Int): String =
        if (minutes >= 60) "${minutes / 60}h${(minutes % 60).toString().padStart(2, '0')}m"
        else "${minutes}m"

    fun usage(period: String, childId: String = ALL_CHILDREN): Stats {
        val scale = when (childId) {
            "xiaoming" -> 0.66f
            "xiaohong" -> 0.34f
            else -> 1f
        }
        val (labels, values) = when (period) {
            "周" -> listOf("一", "二", "三", "四", "五", "六", "日") to
                listOf(95, 120, 110, 130, 150, 210, 190)
            "月" -> listOf("第1周", "第2周", "第3周", "第4周") to
                listOf(680, 720, 760, 810)
            else -> listOf("0", "6", "9", "12", "15", "18", "21", "24") to
                listOf(0, 0, 35, 40, 25, 50, 70, 35)
        }
        val points = labels.mapIndexed { index, label -> UsagePoint(label, (values[index] * scale).toInt()) }
        val total = points.sumOf { it.minutes }
        val delta = when (period) {
            "周" -> 40
            "月" -> 120
            else -> 40
        }
        return Stats(
            totalMinutes = total,
            deltaMinutes = delta,
            points = points,
            topApps = apps.sortedByDescending { it.todayMinutes }.take(4),
        )
    }

    fun quizAccuracy(): Int = quizSummary().accuracy

    fun quizSummary(): QuizSummary {
        val sessions = quizSessions
        if (sessions.isEmpty()) return QuizSummary(0, 0, 0, 0, 0, emptyList())
        val totalQuestions = sessions.sumOf { it.total }
        val totalCorrect = sessions.sumOf { it.correct }
        val accuracy = if (totalQuestions == 0) 0 else totalCorrect * 100 / totalQuestions
        val avgScore = sessions.map { it.score }.average().toInt()
        val passedCount = sessions.count { it.passed }
        val passRate = passedCount * 100 / sessions.size
        val unlock = sessions.sumOf { it.unlockMinutes }
        val categoryAccuracy = listOf(
            CategoryAccuracy("四则运算", 90),
            CategoryAccuracy("英语单词", 78),
            CategoryAccuracy("生活常识", 84),
        )
        return QuizSummary(accuracy, avgScore, passRate, unlock, sessions[0].durationSec, categoryAccuracy)
    }

    data class QuizSummary(
        val accuracy: Int,
        val avgScore: Int,
        val passRate: Int,
        val unlockMinutes: Int,
        val avgDurationSec: Int,
        val categories: List<CategoryAccuracy>,
    )

    fun quizTrend(): Pair<List<Float>, List<Float>> {
        val accuracies = listOf(76f, 80f, 78f, 84f, 82f, 86f, 82f)
        val scores = listOf(78f, 82f, 80f, 86f, 84f, 88f, 84f)
        return accuracies to scores
    }

    fun quizTrendLabels(): List<String> =
        listOf("12-07", "12-08", "12-09", "12-10", "12-11", "12-12", "12-13")

    // ------------------------------------------------------------------
    // 操作（全部本地模拟；不联网）
    // ------------------------------------------------------------------
    fun blockDevice(deviceId: String) {
        updateDevice(deviceId) { it.copy(mode = DeviceMode.ONLINE_BLOCKED, remainMinutes = 0) }
        addRecord("${device(deviceId)?.name ?: "设备"} · 手动断网（演示）")
    }

    fun allowDevice30(deviceId: String) {
        updateDevice(deviceId) {
            it.copy(mode = DeviceMode.ONLINE_FREE, remainMinutes = it.remainMinutes + 30)
        }
        addRecord("${device(deviceId)?.name ?: "设备"} · 放行 30 分钟（演示）")
    }

    fun restoreDevice(deviceId: String) {
        updateDevice(deviceId) { it.copy(mode = DeviceMode.ONLINE_FREE) }
        addRecord("${device(deviceId)?.name ?: "设备"} · 恢复上网（演示）")
    }

    fun toggleAppBlocked(appId: String) {
        updateApp(appId) { it.copy(blocked = !it.blocked) }
    }

    fun allowApp30(appId: String) {
        updateApp(appId) { it.copy(blocked = false) }
        addRecord("${app(appId)?.name ?: "应用"} · 立即放行 30 分钟（演示）")
    }

    fun toggleWhitelist(appId: String) {
        updateApp(appId) { it.copy(whitelist = !it.whitelist) }
    }

    fun trustGuest(mac: String) {
        updateGuest(mac) { it.copy(status = GuestStatus.FAMILY, note = "已允许为家庭设备（演示）") }
        addRecord("网络与访客 · 允许陌生设备为家庭")
    }

    fun quizAllowGuest(mac: String) {
        updateGuest(mac) { it.copy(status = GuestStatus.GUEST, remainingSec = 30 * 60, note = "答题放行 30 分钟（演示）") }
        addRecord("网络与访客 · 答题放行陌生设备 30 分钟")
    }

    fun blockGuest(mac: String) {
        updateGuest(mac) { it.copy(status = GuestStatus.BLOCKED, remainingSec = 0, note = "已拉黑（演示）") }
        addRecord("网络与访客 · 拉黑设备")
    }

    fun extendGuest(mac: String) {
        updateGuest(mac) { it.copy(remainingSec = it.remainingSec + 15 * 60) }
        addRecord("网络与访客 · 延长访客 15 分钟")
    }

    fun disconnectGuest(mac: String) {
        updateGuest(mac) { it.copy(status = GuestStatus.BLOCKED, remainingSec = 0, note = "已断开（演示）") }
        addRecord("网络与访客 · 断开访客")
    }

    fun addRecord(text: String) {
        records.add(0, Record("刚刚", text, true))
        if (records.size > 30) records.removeAt(records.lastIndex)
    }

    fun planFor(day: String): List<PlanSegment> =
        if (day == "六" || day == "日") weekendPlan else weekdayPlan

    val weekDayLabels: List<String> = listOf("一", "二", "三", "四", "五", "六", "日")

    private fun updateDevice(deviceId: String, block: (Device) -> Device) {
        val index = devices.indexOfFirst { it.id == deviceId }
        if (index >= 0) devices[index] = block(devices[index])
    }

    private fun updateApp(appId: String, block: (AppItem) -> AppItem) {
        val index = apps.indexOfFirst { it.id == appId }
        if (index >= 0) apps[index] = block(apps[index])
    }

    private fun updateGuest(mac: String, block: (GuestDevice) -> GuestDevice) {
        val index = guests.indexOfFirst { it.mac == mac }
        if (index >= 0) guests[index] = block(guests[index])
    }

    private fun quizSession(
        id: Int,
        dateLabel: String,
        timeLabel: String,
        questions: List<QuizQuestion>,
        passed: Boolean,
        unlockMinutes: Int,
    ): QuizSession {
        val correct = questions.count { it.correct }
        val total = questions.size
        val duration = questions.sumOf { it.elapsedSec }
        return QuizSession(
            id = id,
            dateLabel = dateLabel,
            timeLabel = timeLabel,
            total = total,
            correct = correct,
            score = if (total == 0) 0 else correct * 100 / total,
            durationSec = duration,
            passed = passed,
            unlockMinutes = unlockMinutes,
            questions = questions,
        )
    }
}
