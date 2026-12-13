#!/usr/bin/env node
/**
 * scripts/dev.mjs — 本地一键启动（无需 postgres）：PGlite + seed + 监听 127.0.0.1:3001 + 静态托管 admin-web。
 *
 * 用法：
 *   node scripts/dev.mjs                     # 内存 PGlite + 默认种子（admin/123456）
 *   ADMIN_PGLITE_DATA_DIR=./.pglite node scripts/dev.mjs   # 持久化本地库
 *   ADMIN_PORT=3010 node scripts/dev.mjs     # 换端口
 *
 * 仅本地开发：ADMIN_DB_DRIVER=pglite 在 NODE_ENV=production 会被 config 拒绝；
 * 默认 JWT secret 为固定 dev 值（打印警告），生产必须显式 ADMIN_JWT_SECRET。
 */

import { randomBytes } from 'node:crypto';

const env = { ...process.env };

// 本地默认值（均可被环境变量覆盖）
env.ADMIN_DB_DRIVER = env.ADMIN_DB_DRIVER ?? 'pglite';
env.ADMIN_HOST = env.ADMIN_HOST ?? '127.0.0.1';
env.ADMIN_PORT = env.ADMIN_PORT ?? '3001';
env.NODE_ENV = env.NODE_ENV ?? 'development';
if (env.ADMIN_DB_DRIVER === 'pglite') env.ADMIN_SEED = env.ADMIN_SEED ?? '1';

let devSecretGenerated = false;
if (!env.ADMIN_JWT_SECRET) {
  env.ADMIN_JWT_SECRET = `admin-dev-only-${randomBytes(24).toString('hex')}`;
  devSecretGenerated = true;
}
if (!env.ADMIN_SEED_PASSWORD && env.ADMIN_SEED === '1') {
  console.warn('[admin:dev][WARN] 使用本地默认密码 admin/123456（仅限本地开发；生产必须 ADMIN_SEED_PASSWORD）');
}
if (devSecretGenerated) {
  console.warn('[admin:dev][WARN] 未设置 ADMIN_JWT_SECRET：使用本次启动随机 dev secret（重启后旧会话失效）');
}
if (env.ADMIN_DB_DRIVER === 'pglite' && env.NODE_ENV === 'production') {
  console.error('[admin:dev] ADMIN_DB_DRIVER=pglite 不支持 NODE_ENV=production');
  process.exit(1);
}

const { start } = await import('../src/index.js');
const app = await start(env);
const address = app.server.address();
const host = typeof address === 'object' && address ? address.address : env.ADMIN_HOST;
const port = typeof address === 'object' && address ? address.port : env.ADMIN_PORT;

console.log('');
console.log('='.repeat(72));
console.log('商家后台 dev 已启动（本地 PGlite，数据不持久）');
console.log(`  页面    : http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/`);
console.log(`  API     : http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/api/admin/health`);
console.log(`  登录    : admin / ${env.ADMIN_SEED_PASSWORD ? '<ADMIN_SEED_PASSWORD>' : '123456（本地默认）'}`);
console.log(`  数据库  : PGlite ${env.ADMIN_SEED === '1' ? '+ seeds' : ''}（driver=${env.ADMIN_DB_DRIVER}）`);
console.log('  Cookie  : HttpOnly + SameSite=Strict；CSRF 由登录响应返回（内存保存）');
console.log('  Ctrl+C  : 优雅关闭');
console.log('='.repeat(72));
