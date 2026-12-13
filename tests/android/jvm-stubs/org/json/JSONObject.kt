package org.json

/**
 * 测试专用最小 org.json 桩（**仅** `tests/android/run-jvm-tests.sh` 编译/运行使用，不进 APK、不改 app 依赖）。
 *
 * 目的：`CommandBuilder` / `CommandCatalog` / `CommandResult` 依赖 Android 自带的 `org.json`，
 * 在本机无 Android SDK 时无法直接编译这些纯逻辑文件；这里提供只含被测子集的最小编译/运行实现，
 * 让不依赖 Android framework 的 JVM 单测可以真实执行。
 *
 * 边界（刻意 fail-loud，避免“桩造成的假通过”）：
 * - 只实现被测代码实际调用的方法：构造、`put`、`has`/`length`、`opt*`、`toString`；
 * - **不实现真实 JSON 解析**：`JSONObject(String)` 直接抛 UnsupportedOperationException；
 *   因此 `CommandResult.parse()` 等网络解析路径不为本桩覆盖（真机/Android 环境另有覆盖）；
 * - 值以 LinkedHashMap 保存，仅用于断言字段是否存在/取值。
 */
class JSONObject {

    private val values = LinkedHashMap<String, Any?>()

    constructor()

    constructor(source: String) : this() {
        throw UnsupportedOperationException(
            "test stub: JSONObject(String) 未实现（本桩不解析 JSON，只用于编译/运行纯逻辑单测）",
        )
    }

    fun put(key: String, value: Any?): JSONObject {
        values[key] = value
        return this
    }

    fun has(key: String): Boolean = values.containsKey(key)

    fun length(): Int = values.size

    fun optInt(key: String, fallback: Int): Int = (values[key] as? Number)?.toInt() ?: fallback

    fun optLong(key: String, fallback: Long): Long = (values[key] as? Number)?.toLong() ?: fallback

    fun optBoolean(key: String, fallback: Boolean): Boolean = (values[key] as? Boolean) ?: fallback

    fun optString(key: String): String = optString(key, "")

    fun optString(key: String, fallback: String): String = values[key]?.toString() ?: fallback

    fun optJSONObject(key: String): JSONObject? = values[key] as? JSONObject

    override fun toString(): String =
        values.entries.joinToString(prefix = "{", postfix = "}") { (key, value) -> "\"$key\":$value" }
}
