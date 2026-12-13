@file:JvmName("JvmTestRunner")

package jvmtest

import org.junit.runner.JUnitCore
import org.junit.runner.Result
import kotlin.system.exitProcess

/**
 * 极简 JUnit4 运行器（仅 `tests/android/run-jvm-tests.sh` 使用）：
 * - 逐个 class 运行并打印 `[PASS]/[FAIL] 类名 (tests=N, failures=M)`；
 * - 最后打印 `Tests run: N, Failures: F` 与 `JVM TESTS: PASS/FAIL`；
 * - 任一失败/异常 → exit 1（脚本据此非零退出，绝不伪造 PASS）。
 */
fun main(args: Array<String>) {
    if (args.isEmpty()) {
        System.err.println("usage: JvmTestRunner <fully.qualified.TestClass>...")
        exitProcess(2)
    }

    var totalTests = 0
    var totalFailures = 0
    val failureDetails = mutableListOf<String>()

    for (className in args) {
        val result: Result = try {
            JUnitCore().run(Class.forName(className))
        } catch (t: Throwable) {
            println("[ERROR] $className: ${t.javaClass.simpleName}: ${t.message}")
            totalFailures += 1
            failureDetails.add("$className: loader/runner error: ${t.message}")
            continue
        }

        totalTests += result.runCount
        totalFailures += result.failureCount
        result.failures.forEach { failure ->
            val exception = failure.exception
            val reason = if (exception == null) {
                "unknown failure"
            } else {
                "${exception.javaClass.simpleName}: ${exception.message}"
            }
            failureDetails.add("${failure.testHeader} -> $reason")
        }

        val status = if (result.wasSuccessful()) "PASS" else "FAIL"
        println(
            "[$status] $className  (tests=${result.runCount}, failures=${result.failureCount}, " +
                "time=${result.runTime}ms)",
        )
    }

    println("----------------------------------------")
    println("Tests run: $totalTests, Failures: $totalFailures")
    if (totalFailures == 0 && totalTests > 0) {
        println("JVM TESTS: PASS ($totalTests tests)")
    } else {
        if (totalFailures > 0) {
            println("失败详情：")
            failureDetails.forEach { println("  - $it") }
        }
        println("JVM TESTS: FAIL (failures=$totalFailures, tests=$totalTests)")
        exitProcess(1)
    }
}
