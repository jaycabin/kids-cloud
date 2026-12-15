/**
 * test/helpers/harness.js — 集成测试装配：真配置（loadConfig）+ silent pino +
 * buildApp({ config, db, emqxClient, logger }) + fastify.inject 公共常量。
 *
 * 不依赖 docker/postgres/psql/网络：db 由 test/helpers/pglite.js 提供（devDependency）。
 */

import { pino } from 'pino';

import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';

import { createPgliteDb } from './pglite.js';

/** /mqtt/* 来源白名单内地址（契约 §5.1 第 1 条默认 172.29.0.0/24）。 */
export const ALLOWED_REMOTE_ADDRESS = '172.29.0.10';
/** 白名单外地址（应 403 fail-closed）。 */
export const DENIED_REMOTE_ADDRESS = '10.9.9.9';

/** 仅测试用环境变量；所有值为测试常量，与生产密钥无关（不提交真实密钥）。 */
export const TEST_ENV = Object.freeze({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  // 长度 ≥32 且两者不同（config.js 启动期校验）
  API_TOKEN_SECRET: 'test-only-api-token-secret-0123456789abcdef0123456789abcdef',
  INTERNAL_TOKEN: 'test-only-internal-token-0123456789abcdef0123456789abcdef',
  DB_APP_PASSWORD: 'test-only-db-password',
  MQTT_CALLBACK_ALLOW_CIDR: '172.29.0.0/24',
  TRUST_PROXY: 'false',
});

/** 用真 loadConfig 解析测试环境变量，可 override 具体变量（如 STRICT_DEVICE_CLIENTID）。 */
export function testConfig(overrides = {}) {
  return loadConfig({ ...TEST_ENV, ...overrides });
}

/** silent logger：测试不输出业务日志噪音，但仍是合法 pino 实例（Fastify loggerInstance）。 */
export function createSilentLogger() {
  return pino({ level: 'silent' });
}

/**
 * EMQX REST 存根：记录 kickUsername 调用，不发起任何网络请求。
 * 断言契约 §6.3/§6.4「写库 → 踢会话 → 清缓存」中的调用点。
 */
export function createStubEmqx() {
  const calls = [];
  return {
    enabled: true,
    calls,
    async kickUsername(username) {
      calls.push(username);
      return { ok: true, skipped: false, kicked: 0, cacheCleared: true };
    },
  };
}

/**
 * 构建注入式测试应用：PGlite 数据库 + 真配置 + sil/db 存根。
 * 返回 { app, db, config, emqx, logger }；app.close() 会顺带关闭 db（onClose）。
 */
export async function createTestApp({ config = testConfig(), db, emqxClient, commandPublisher, emailService, logger } = {}) {
  const appDb = db ?? (await createPgliteDb());
  const emqx = emqxClient ?? createStubEmqx();
  const appLogger = logger ?? createSilentLogger();
  const app = await buildApp({ config, db: appDb, emqxClient: emqx, commandPublisher, emailService, logger: appLogger });
  return { app, db: appDb, config, emqx, logger: appLogger };
}

/** 命令发布存根：记录 publish(topic,payload,opts)，不触网。 */
export function createStubCommandPublisher() {
  const published = [];
  return {
    published,
    async publish(topic, payload, options = {}) {
      published.push({ topic, payload, options });
      return { ok: true, skipped: false };
    },
  };
}

/** 轮询直到 fn() 返回 truthy（用于 audit.writeBestEffort 等异步副作用断言）。 */
export async function waitFor(fn, { timeoutMs = 2000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** 等待并返回最新一条指定 action 的 audit_log 行（best-effort 异步写入）。 */
export function waitForAudit(db, action, { timeoutMs = 2000 } = {}) {
  return waitFor(
    async () => {
      const { rows } = await db.query(
        'SELECT id, actor_type, actor_id, action, device_id, result, ip FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1',
        [action],
      );
      return rows[0] ?? null;
    },
    { timeoutMs },
  );
}

/** 统计指定 action 的 audit_log 条数（异步写入前先 waitForAudit 再统计）。 */
export async function countAudit(db, action) {
  const { rows } = await db.query('SELECT count(*)::int AS c FROM audit_log WHERE action = $1', [action]);
  return rows[0].c;
}
