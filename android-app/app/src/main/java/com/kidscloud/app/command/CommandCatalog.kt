package com.kidscloud.app.command

import com.kidscloud.app.util.Validators
import org.json.JSONObject

/**
 * 控制动作清单与参数 schema —— **以 router-agent 的 `validate.sh` / `actions.d` 为准**
 * （`router-agent/files/usr/lib/kids-remote/validate.sh` 的 params_schema_ok 分支）：
 *
 * | action | params（严格白名单，未知 key 会被路由器回 1001） |
 * |---|---|
 * | `quiz.enable` / `quiz.disable` | 无 |
 * | `quiz.unlock` / `quiz.extend` | `{"minutes": <int 1..240>}` |
 * | `net.block` | 无（语义 = 立即断网，回到 locked） |
 * | `net.allow` | `{"minutes"?: <int 1..240>}`；缺省/0 = 不限时放行（直到 net.block） |
 * | `net.whitelist.set` | `{"cidr": "<IPv4/IPv6 地址或 CIDR>"}`（nftables 只匹配 IP/CIDR，不支持域名；每次替换整条白名单） |
 *
 * APP 侧只做「格式 + 范围」预校验（枚举/整数/纯函数 CIDR），非法输入直接提示、不发出指令；
 * 路由器仍会做二次严格校验（未知 key/越界 → result code 1001）。
 * 参数不会拼接进任何 shell/nft 命令，只作为 JSON 标量传输。
 */
enum class ParamKind {
    NONE,              // 无参数：quiz.enable / quiz.disable / net.block
    MINUTES,           // 必填整数分钟 1..240：quiz.unlock / quiz.extend
    OPTIONAL_MINUTES,  // 可选整数分钟 1..240（留空/0 = 不限时）：net.allow
    CIDR,              // IPv4/IPv6 地址或 CIDR：net.whitelist.set
}

data class ActionSpec(
    val action: String,
    val label: String,
    val paramKind: ParamKind,
    val paramHint: String,
    val ttlSeconds: Int = CommandBuilder.DEFAULT_TTL_SECONDS,
)

object CommandCatalog {

    /** 契约 §3.2 action 正则；动作名以 router-agent lib.sh 的 KIDS_KNOWN_ACTIONS 为准。 */
    val actions: List<ActionSpec> = listOf(
        ActionSpec("quiz.enable", "开启答题模式（锁定）", ParamKind.NONE, ""),
        ActionSpec("quiz.disable", "关闭答题模式", ParamKind.NONE, ""),
        ActionSpec("quiz.unlock", "临时解锁（分钟）", ParamKind.MINUTES, "1–240 分钟，如 30"),
        ActionSpec("quiz.extend", "延长答题时间（分钟）", ParamKind.MINUTES, "1–240 分钟，如 15"),
        ActionSpec("net.block", "立即断网（回到锁定）", ParamKind.NONE, ""),
        ActionSpec("net.allow", "限时放行（留空=不限时）", ParamKind.OPTIONAL_MINUTES, "1–240 分钟（留空 = 不限时放行）"),
        ActionSpec(
            "net.whitelist.set",
            "设置 IP/CIDR 白名单",
            ParamKind.CIDR,
            "IPv4/IPv6 地址或 CIDR，如 203.0.113.7 或 2001:db8::/32",
        ),
    )

    fun byAction(action: String): ActionSpec? = actions.firstOrNull { it.action == action }

    fun labels(): List<String> = actions.map { "${it.action} · ${it.label}" }

    /**
     * 把用户在参数框里的输入转成与 router-agent 对齐的 `params` JSON。
     * 非法输入抛 IllegalArgumentException（UI 直接展示 message），不会发出指令。
     *
     * @throws IllegalArgumentException 参数格式/范围不合法
     */
    fun buildParams(spec: ActionSpec, rawInput: String): JSONObject = when (spec.paramKind) {
        ParamKind.NONE -> JSONObject()

        ParamKind.MINUTES -> {
            val minutes = parseMinutes(rawInput, allowEmpty = false)
            JSONObject().put("minutes", minutes)
        }

        ParamKind.OPTIONAL_MINUTES -> {
            // router-agent：params 缺省 minutes = 0 = 不限时放行；显式 0 在路由器侧非法，
            // 因此 APP 对「留空 / 0」统一省略 minutes 字段（而不是发送 0）。
            val trimmed = rawInput.trim()
            if (trimmed.isEmpty() || trimmed == "0") {
                JSONObject()
            } else {
                JSONObject().put("minutes", parseMinutes(trimmed, allowEmpty = false))
            }
        }

        ParamKind.CIDR -> {
            val cidr = rawInput.trim()
            require(cidr.isNotEmpty()) { "请输入 IPv4/IPv6 地址或 CIDR（nftables 白名单只支持 IP/CIDR，不支持域名）" }
            require(Validators.isValidCidr(cidr)) {
                "CIDR 格式不正确：$cidr（仅支持 IPv4/IPv6 地址或带前缀的 CIDR，IPv4 前缀 ≤32、IPv6 前缀 ≤128）"
            }
            JSONObject().put("cidr", cidr)
        }
    }

    private fun parseMinutes(rawInput: String, allowEmpty: Boolean): Int {
        val raw = rawInput.trim()
        if (raw.isEmpty() && allowEmpty) return 0
        require(raw.isNotEmpty()) { "请输入整数分钟数（1–240）" }
        val minutes = raw.toIntOrNull() ?: throw IllegalArgumentException("分钟数必须是整数（1–240）")
        require(minutes in MIN_MINUTES..MAX_MINUTES) {
            "分钟数需在 ${MIN_MINUTES}–${MAX_MINUTES} 之间"
        }
        return minutes
    }

    /** router-agent lib.sh 的 MAX_UNLOCK_MINUTES 默认 240。 */
    private const val MIN_MINUTES = 1
    private const val MAX_MINUTES = 240
}
