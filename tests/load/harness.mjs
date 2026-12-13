/**
 * harness.mjs — bind-api 并发/故障演练环境：PGlite 真 schema + 真 HTTP listen + 种子数据。
 *
 * 特点：
 *   - 复用 bind-api/src 的 buildApp（T8 依赖注入版）与真 schema/postgres/init/002_schema.sql；
 *   - 真 TCP HTTP server 监听 127.0.0.1:0（非 fastify.inject），用 node:http keep-alive Agent 打满并发；
 *   - 真 argon2id 凭据（bind-api/src/security/hash.js），/mqtt/auth 校验路径与生产一致；
 *   - PGlite 是单连接嵌入式 Postgres：HTTP 请求并发，但 DB 查询串行（与真 postgres 连接池不同，README 说明）。
 *     适配器内置互斥：事务（BEGIN..COMMIT）独占连接，期间其他 db.query 等待，避免并发事务在单连接上交错。
 *
 * 证书/网络/EMQX 均不需要；不修改 bind-api/ 任何源码。
 */

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

import { buildApp } from '../../bind-api/src/app.js';
import { loadConfig } from '../../bind-api/src/config.js';
import { DbError } from '../../bind-api/src/errors.js';
import { hashSecret } from '../../bind-api/src/security/hash.js';
import { createSilentLogger } from '../../bind-api/test/helpers/harness.js';

export { createSilentLogger };

const SCHEMA_PATH = fileURLToPath(new URL('../../postgres/init/002_schema.sql', import.meta.url));
const HOST = '127.0.0.1';
const CALLBACK_CIDR = '127.0.0.1/32';

/** 并发度（验收要求 50）。 */
export const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 50);
const REQUEST_TIMEOUT_MS = 20000;

const TEST_ENV = Object.freeze({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  API_TOKEN_SECRET: 'load-test-api-token-secret-0123456789abcdef',
  INTERNAL_TOKEN: 'load-test-internal-token-0123456789abcdef',
  DB_APP_PASSWORD: 'load-test-db-password',
  MQTT_CALLBACK_ALLOW_CIDR: CALLBACK_CIDR,
  TRUST_PROXY: 'false',
});

/** 种子定义（device secret / bind code / 密码均用真 argon2id hash 入库）。 */
export const SEED = Object.freeze({
  parents: Object.freeze({
    U1: Object.freeze({ userId: 'u10001', password: 'LoadPass123' }), // D1..D20 + D_UNBIND 的 owner
    U2: Object.freeze({ userId: 'u20002', password: 'LoadPass456' }), // 越权对照
    U_RACE: Object.freeze({ userId: 'u30003', password: 'RacePass123' }), // 登录/token_version 竞态
  }),
  loadDevices: Object.freeze(
    Array.from({ length: 20 }, (_, i) => {
      const n = String(i + 1).padStart(2, '0');
      return Object.freeze({
        deviceId: `KIDS-LD${n}`,
        secret: `load-secret-KIDS-LD${n}`,
        ownerUserId: 'u10001',
      });
    }),
  ),
  lockDevice: Object.freeze({ deviceId: 'KIDS-LOCK1', secret: 'load-secret-KIDS-LOCK1', ownerUserId: 'u10001' }),
  freeDevice: Object.freeze({ deviceId: 'KIDS-FREE1', secret: 'load-secret-KIDS-FREE1', ownerUserId: null }),
  unbindDevice: Object.freeze({ deviceId: 'KIDS-UNBN1', secret: 'load-secret-KIDS-UNBN1', ownerUserId: 'u10001' }),
});

// ---------------------------------------------------------------------------
// PGlite 适配器（实现 bind-api db 门面所需原语；close 幂等，多 app 共享/重复关闭安全）
// ---------------------------------------------------------------------------
/** 极简异步互斥：保证单连接 PGlite 上的事务不被其他查询/事务交错（真 postgres 用连接池隔离）。 */
function createMutex() {
  let tail = Promise.resolve();
  return function acquire() {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const previous = tail;
    tail = tail.then(() => held);
    return previous.then(() => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release();
      };
    });
  };
}

export async function createPgliteAdapter() {
  const pglite = new PGlite();
  await pglite.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  let closed = false;
  const acquire = createMutex();

  /** 直接执行（事务持有者内部使用，不再抢锁）。 */
  async function run(text, params = []) {
    try {
      return await pglite.query(text, params);
    } catch (error) {
      throw new DbError('db_query_failed', { cause: error, causeCode: error && error.code });
    }
  }

  return {
    pglite,
    /** 普通查询：先抢锁（若事务进行中则排队等待），执行完释放。 */
    async query(text, params = []) {
      const release = await acquire();
      try {
        return await run(text, params);
      } finally {
        release();
      }
    },
    /** 事务连接：独占连接直到 release()，期间其他 query 排队，模拟 pg Pool 的租借语义。 */
    async connect() {
      const release = await acquire();
      return { query: (text, params = []) => run(text, params), release };
    },
    async close() {
      if (closed) return;
      closed = true;
      await pglite.close();
    },
  };
}

/** 写入种子数据；返回用例需要的实体引用。 */
export async function seedDatabase(db) {
  const parentHashes = await Promise.all(
    Object.values(SEED.parents).map(async (parent) => ({ parent, hash: await hashSecret(parent.password) })),
  );
  for (const { parent, hash } of parentHashes) {
    await db.query(
      `INSERT INTO parents (user_id, password_hash, status, token_version) VALUES ($1, $2, 'active', 0)`,
      [parent.userId, hash],
    );
  }

  const devices = [...SEED.loadDevices, SEED.lockDevice, SEED.freeDevice, SEED.unbindDevice];
  // bind_code 与本次演练无关：所有设备复用同一个 hash，减少 argon2 初始化耗时
  const sharedBindCodeHash = await hashSecret('000000');
  const deviceHashes = await Promise.all(devices.map(async (device) => ({ device, hash: await hashSecret(device.secret) })));
  for (const { device, hash } of deviceHashes) {
    await db.query(
      `INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at, status)
       VALUES ($1, $2, $3, $4, $5, 'active')`,
      [device.deviceId, hash, sharedBindCodeHash, device.ownerUserId, device.ownerUserId ? new Date() : null],
    );
  }

  return {
    ...SEED,
    deviceById: new Map(devices.map((device) => [device.deviceId, device])),
  };
}

// ---------------------------------------------------------------------------
// 并发执行与指标
// ---------------------------------------------------------------------------

/** 并发执行 thunk 列表；返回 { results, wallMs }（results 与 thunks 同序）。 */
export async function runConcurrent(thunks) {
  const startedAt = performance.now();
  const results = await Promise.all(thunks.map((thunk) => thunk()));
  return { results, wallMs: performance.now() - startedAt };
}

/** nearest-rank 百分位（输入未排序 durations）。 */
export function percentile(durations, p) {
  if (durations.length === 0) return 0;
  const sorted = [...durations].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

/** 汇总指标：p50/p95/p99、均值、QPS。 */
export function summarize(durations, wallMs) {
  const total = durations.reduce((sum, value) => sum + value, 0);
  return {
    n: durations.length,
    wallMs: Math.round(wallMs),
    p50: Math.round(percentile(durations, 50)),
    p95: Math.round(percentile(durations, 95)),
    p99: Math.round(percentile(durations, 99)),
    mean: Math.round(total / Math.max(1, durations.length)),
    qps: Math.round((durations.length / Math.max(1, wallMs)) * 1000 * 10) / 10,
  };
}

// ---------------------------------------------------------------------------
// HTTP 工具（node:http + keep-alive，真实并发 socket；不用 fetch 以免连接池限制）
// ---------------------------------------------------------------------------
function createHttpClient(port, { maxSockets = CONCURRENCY + 20 } = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets });

  function request(path, { method = 'GET', headers = {}, body, token } = {}) {
    const payload = body === undefined ? null : JSON.stringify(body);
    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: HOST,
          port,
          path,
          method,
          agent,
          headers: {
            ...(payload !== null
              ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
              : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...headers,
          },
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = text ? JSON.parse(text) : null;
            } catch {
              json = null;
            }
            resolve({
              status: response.statusCode,
              headers: response.headers,
              json,
              text,
              durationMs: performance.now() - startedAt,
            });
          });
        },
      );
      req.on('error', reject);
      req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('http request timeout')));
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  return { request, destroy: () => agent.destroy() };
}

/**
 * 启动演练环境。
 * @returns {Promise<object>} ctx：db/app/config/port/seed/kicks + HTTP 工具 + teardown
 */
export async function startHarness() {
  const db = await createPgliteAdapter();
  const seed = await seedDatabase(db);
  const config = loadConfig({ ...TEST_ENV });

  /** EMQX REST 替身：记录 kickUsername 调用（真实经 T8 依赖注入）。 */
  const kicks = [];
  const emqxClient = {
    enabled: true,
    kicks,
    async kickUsername(username) {
      kicks.push(username);
      return { ok: true, skipped: false, kicked: 0, cacheCleared: true };
    },
  };

  // silent logger：DB 故障注入用例会触发 5xx 错误日志，压测输出保持干净（日志行为不在本演练断言范围）
  const logger = createSilentLogger();
  const app = await buildApp({ config, db, emqxClient, logger });
  await app.listen({ host: HOST, port: 0 });
  const port = app.server.address().port;
  const httpClient = createHttpClient(port);

  function postJson(path, body) {
    return httpClient.request(path, { method: 'POST', body });
  }

  function request(path, options) {
    return httpClient.request(path, options);
  }

  function health() {
    return httpClient.request('/healthz');
  }

  function login(userId, password) {
    return postJson('/api/auth/login', { user_id: userId, password });
  }

  async function teardown() {
    httpClient.destroy();
    await app.close(); // onClose → db.close（幂等）
  }

  return {
    db,
    app,
    config,
    port,
    baseUrl: `http://${HOST}:${port}`,
    seed,
    kicks,
    postJson,
    request,
    health,
    login,
    teardown,
  };
}
