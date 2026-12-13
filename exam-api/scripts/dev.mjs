#!/usr/bin/env node
/**
 * scripts/dev.mjs — 本地一键启动 exam-api（PGlite 内存库 + 演示题库/模板/设备 + 监听 127.0.0.1:3002）。
 *
 * 用法：
 *   node scripts/dev.mjs              # 启动服务（并打印本地 dev 设备 JWT，便于 curl）
 *   node scripts/dev.mjs --seed-only  # 只建库+种子后退出（用于验证 schema/seed）
 *
 * 仅本地：EXAM_DB_DRIVER=pglite 在 NODE_ENV=production 会被 config 拒绝；dev secret 为本次随机值。
 */

const seedOnly = process.argv.includes('--seed-only');
const env = { ...process.env };
env.NODE_ENV = env.NODE_ENV ?? 'development';
env.EXAM_DB_DRIVER = env.EXAM_DB_DRIVER ?? 'pglite';
env.EXAM_HOST = env.EXAM_HOST ?? '127.0.0.1';
env.EXAM_PORT = env.EXAM_PORT ?? '3002';
if (!env.DEVICE_JWT_SECRET && !env.API_TOKEN_SECRET) {
  const { randomBytes } = await import('node:crypto');
  env.DEVICE_JWT_SECRET = `exam-dev-only-${randomBytes(24).toString('hex')}`;
  console.warn('[exam:dev][WARN] 未设置 DEVICE_JWT_SECRET/API_TOKEN_SECRET：使用本次随机 dev secret（重启后 token 失效）');
}

const { loadConfig } = await import('../src/config.js');
const { createDatabase } = await import('../src/index.js');
const { seedExamDemo } = await import('../src/seed.js');
const { createLogger } = await import('../src/app.js');

const config = loadConfig(env);
const logger = createLogger(config);

if (seedOnly) {
  const db = await createDatabase(config, logger);
  try {
    const info = await seedExamDemo(db, { logger });
    console.log('[exam:dev] seed-only done:', JSON.stringify(info));
  } finally {
    await db.close();
  }
  process.exit(0);
}

env.EXAM_SEED = env.EXAM_SEED ?? '1';
const { start } = await import('../src/index.js');
const { app, seedInfo } = await start(env);
const { issueDeviceToken } = await import('../src/auth.js');
const deviceId = seedInfo?.deviceId ?? 'KIDS-EXAM01';
const token = issueDeviceToken({ secret: env.DEVICE_JWT_SECRET ?? env.API_TOKEN_SECRET, deviceId, ttlSeconds: 7200 });
const address = app.server.address();
const port = typeof address === 'object' && address ? address.port : env.EXAM_PORT;

console.log('');
console.log('='.repeat(72));
console.log('exam-api dev 已启动（内网；PGlite 内存库 + 演示题库/模板/设备）');
console.log(`  Health : http://127.0.0.1:${port}/api/exam/health`);
console.log(`  Device : ${deviceId}（grade=${seedInfo?.grade ?? 'g5'} subject=${seedInfo?.subject ?? 'math'}）`);
console.log('  JWT    : 见下方 curl 环境变量 EXAM_DEVICE_JWT（本地 dev，2h 有效）');
console.log('  Ctrl+C : 优雅关闭');
console.log('='.repeat(72));
console.log(`export EXAM_DEVICE_JWT='${token}'`);
console.log(`curl -s -H "authorization: Bearer $EXAM_DEVICE_JWT" http://127.0.0.1:${port}/api/exam/papers/current | head -c 400`);
