/**
 * run.mjs — 本地 MQTT 端到端联调台入口（`npm test`）。
 *
 * 流程：startHarness()（PGlite + 种子 + bind-api + aedes）→ 顺序执行 cases.mjs 用例
 *       → 输出 PASS/FAIL 明细与汇总 → teardown → 失败非零退出。
 *
 * 不使用任何测试框架/断言注水：每个用例内的 node:assert 失败即 FAIL；未捕获异常也会终止该用例并计 FAIL。
 */

import { startHarness } from './harness.mjs';
import { CASES } from './cases.mjs';
import { TLS_CASES } from './tls-cases.mjs';

const startedAt = Date.now();
let exitCode = 0;

console.log('='.repeat(78));
console.log('kids-cloud · 本地 MQTT 端到端联调台（bind-api + aedes + mqtt + PGlite）');
console.log('='.repeat(78));

let ctx = null;
try {
  ctx = await startHarness();
  console.log(`bind-api   : ${ctx.bindBaseUrl}（真实 buildApp + PGlite 真 schema；/mqtt/* 来源 CIDR=${ctx.config.mqttAllowCidrs.join(',') || '127.0.0.1'}`);
  console.log(`aedes      : ${ctx.mqttUrl}（MQTT 3.1.1；authenticate/authorizeSubscribe/authorizePublish → bind-api HTTP 回调）`);
  console.log(`aedes TLS  : ${ctx.tlsUrl}（${ctx.tls.opensslVersion} 临时自签 CA；证书 SAN=IP:127.0.0.1,DNS:localhost；`);
  console.log(`             minVersion=${ctx.tls.minVersion} ciphers=${ctx.tls.ciphers}（显式 SECLEVEL=0，使 minVersion 成为唯一闸门；启动时已做配置+行为自检））`);
  console.log(`种子数据   : 家长 U1/U2；设备 D1/D2→U1、D4→U2、D3/D5 未绑定（凭据为真 argon2id hash）`);
  console.log('A4 近似    : 明文连 TLS 端口失败由 TLS-PLAINTEXT 覆盖；真实 1883 明文端口不存在属部署结论（03）');
  console.log('');

  const allCases = [...CASES, ...TLS_CASES];
  let pass = 0;
  const failures = [];
  for (const testCase of allCases) {
    const caseStartedAt = Date.now();
    try {
      await testCase.run(ctx);
      pass += 1;
      console.log(`PASS  ${testCase.id.padEnd(16)} ${testCase.title} (${Date.now() - caseStartedAt}ms)`);
    } catch (error) {
      failures.push({ id: testCase.id, title: testCase.title, error });
      console.log(`FAIL  ${testCase.id.padEnd(16)} ${testCase.title} (${Date.now() - caseStartedAt}ms)`);
    }
  }

  console.log('');
  console.log('-'.repeat(78));
  if (failures.length > 0) {
    console.log('失败明细：');
    for (const failure of failures) {
      console.log(`\nFAIL ${failure.id} · ${failure.title}`);
      console.log(failure.error && failure.error.stack ? failure.error.stack : String(failure.error));
    }
    console.log('');
  }
  console.log('覆盖矩阵：明文 MQTT — A1 A2 A3 A5 A6 A7 A8 A9 A10；A11 A12 A13 A14；消息端到端/retained/HTTP P1/P4/P5；');
  console.log('          TLS（近似 A15/A4）— TLS1.2/TLS1.3 全链路、TLS1.0/1.1 拒绝、客户端版本限制、错误 CA/放松校验、SAN 主机名、明文连 TLS 端口；');
  console.log('          A16–A21 不在本地台范围（真机/真 EMQX/Cloudflare/端侧）');
  console.log('-'.repeat(78));
  console.log(`SUMMARY: PASS ${pass} / FAIL ${failures.length} / TOTAL ${allCases.length}（${Date.now() - startedAt}ms；tls=${TLS_CASES.length}）`);
  console.log('='.repeat(78));
  exitCode = failures.length > 0 ? 1 : 0;
} catch (error) {
  console.error('联调台启动/执行异常：');
  console.error(error && error.stack ? error.stack : error);
  exitCode = 1;
} finally {
  if (ctx) {
    try {
      await ctx.teardown();
    } catch (error) {
      console.error('teardown 异常：', error && error.stack ? error.stack : error);
      exitCode = 1;
    }
  }
}

process.exitCode = exitCode;
// 兜底：若仍有残留句柄（aedes 心跳等）阻止进程自然退出，5s 后强制退出（不影响已输出的结果）
setTimeout(() => process.exit(exitCode), 5000).unref();
