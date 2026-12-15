/**
 * test/helpers/harness.js — admin-api 集成测试装配：PGlite 真 schema + buildApp + 种子/HTTP/登录工具。
 */

import { pino } from 'pino';

import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { hashPassword } from '../../src/security/hash.js';

import { createPgliteDb } from './pglite.js';

/** 仅测试用环境变量（与生产隔离；不含真实密钥）。 */
export const TEST_ENV = Object.freeze({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  ADMIN_JWT_SECRET: 'test-admin-jwt-secret-0123456789abcdef0123456789abcdef',
  DB_APP_PASSWORD: 'test-db-password',
  ADMIN_DB_STATEMENT_TIMEOUT_MS: '5000',
  ADMIN_LOGIN_MAX_FAILS: '5',
  ADMIN_LOGIN_LOCK_MINUTES: '15',
});

export function testConfig(overrides = {}) {
  return loadConfig({ ...TEST_ENV, ...overrides });
}

export function silentLogger() {
  return pino({ level: 'silent' });
}

/** 指令发布器 stub：记录 publish/kick 调用，不触网。 */
export function createStubCommandPublisher() {
  const published = [];
  const kicks = [];
  return {
    enabled: false,
    transport: 'stub',
    published,
    kicks,
    async publish(deviceId, action, params = {}) {
      const packet = {
        v: 1,
        id: `test${published.length.toString().padStart(28, '0')}`,
        ts: Math.floor(Date.now() / 1000),
        action,
        params,
        ttl: 30,
      };
      const record = { deviceId, action, params, topic: `kids/${deviceId}/cmd`, packet };
      published.push(record);
      return { submitted: true, transport: 'stub', topic: record.topic, packet };
    },
    async kickUsername(username) {
      kicks.push(username);
      return { ok: true, skipped: false, kicked: 1 };
    },
  };
}

/**
 * 创建测试 app（默认自带 PGlite；可注入 db/publisher/config）。
 */
export async function createTestApp({ config = testConfig(), db, commandPublisher, smtpTransportFactory, logger } = {}) {
  const database = db ?? (await createPgliteDb());
  const publisher = commandPublisher ?? createStubCommandPublisher();
  const appLogger = logger ?? silentLogger();
  const app = await buildApp({ config, db: database, commandPublisher: publisher, smtpTransportFactory, logger: appLogger });
  return { app, db: database, config, publisher, logger: appLogger };
}

/** 统一 inject 调用（cookie/csrf/body）。 */
export function api(app, method, url, { cookie, csrf, body, headers } = {}) {
  const options = {
    method,
    url,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(csrf ? { 'x-admin-csrf': csrf } : {}),
      ...(headers ?? {}),
    },
  };
  if (body !== undefined) options.payload = body;
  return app.inject(options);
}

/** 从响应头取会话 cookie 的 `name=value`。 */
export function setCookieOf(response) {
  const raw = response.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  return value.split(';')[0];
}

/** 登录并返回 {cookie, csrf, profile, response}；失败抛错便于 fixture。 */
export async function loginAs(app, username, password, extra = {}) {
  const response = await api(app, 'POST', '/api/admin/auth/login', { body: { username, password, ...extra } });
  if (response.statusCode !== 200) {
    throw new Error(`login fixture failed (${username}): ${response.statusCode} ${response.body}`);
  }
  const body = response.json();
  return { cookie: setCookieOf(response), csrf: body.csrf, profile: body.profile, response };
}

// ---------------------------------------------------------------------------
// 种子数据
// ---------------------------------------------------------------------------

export async function seedAdmin(
  db,
  { username = 'admin', password = 'AdminPass123', role = 'superadmin', displayName = '', status = 'active', totpSecret = null, totpEnabled = false } = {},
) {
  const passwordHash = await hashPassword(password);
  const { rows } = await db.query(
    `INSERT INTO admins (username, password_hash, display_name, role, status, totp_secret, totp_enabled)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, username, role, status, token_version`,
    [username, passwordHash, displayName, role, status, totpSecret, totpSecret ? totpEnabled : false],
  );
  return { ...rows[0], id: Number(rows[0].id), password };
}

export async function seedParent(db, userId) {
  const passwordHash = await hashPassword(`parent-local-${userId}`);
  const { rows } = await db.query(
    `INSERT INTO parents (user_id, password_hash, status) VALUES ($1, $2, 'active') RETURNING user_id`,
    [userId, passwordHash],
  );
  return rows[0];
}

export async function seedDevice(
  db,
  { deviceId, ownerUserId = null, model = 'KIDS-R1', fwVersion = '1.0.0', displayName = null, status = 'active' } = {},
) {
  const [secretHash, bindCodeHash] = await Promise.all([hashPassword(`secret-${deviceId}`), hashPassword('123456')]);
  const { rows } = await db.query(
    `INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at, status, model, fw_version, display_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING device_id`,
    [deviceId, secretHash, bindCodeHash, ownerUserId, ownerUserId ? new Date() : null, status, model, fwVersion, displayName],
  );
  return rows[0];
}

export async function seedDeviceMeta(db, { deviceId, online = true, lastSeenAt = null, fingerprint = null } = {}) {
  await db.query(
    `INSERT INTO devices_admin_meta (device_id, online, last_seen_at, first_seen_at, fingerprint)
     VALUES ($1, $2, $3, $3, $4)
     ON CONFLICT (device_id) DO UPDATE SET online = EXCLUDED.online, last_seen_at = EXCLUDED.last_seen_at`,
    [deviceId, online, lastSeenAt ?? new Date(), fingerprint],
  );
}

export function daysFromNow(days) {
  return new Date(Date.now() + days * 86_400_000);
}

export async function seedFamilyService(
  db,
  { familyId, expiresInDays = 100, status = 'active', startDaysAgo = 100, renewalCount = 0 } = {},
) {
  await db.query(
    `INSERT INTO families_service (family_id, service_start_at, service_expires_at, renewal_count, status, last_renewed_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (family_id) DO UPDATE SET service_expires_at = EXCLUDED.service_expires_at, status = EXCLUDED.status`,
    [familyId, daysFromNow(-startDaysAgo), daysFromNow(expiresInDays), renewalCount, status, daysFromNow(-startDaysAgo)],
  );
}

export async function seedOrder(
  db,
  { orderNo, kind = 'hardware', buyerNick = '测试买家', amountCents = 29900, status = 'pending', familyId = null, model = null, phoneTail = null, note = null } = {},
) {
  const { rows } = await db.query(
    `INSERT INTO orders (order_no, kind, buyer_nick, phone_tail, model, amount_cents, status, channel, family_id, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'xianyu', $8, $9)
     RETURNING id, order_no`,
    [orderNo, kind, buyerNick, phoneTail, model, amountCents, status, familyId, note],
  );
  return { ...rows[0], id: Number(rows[0].id) };
}

export async function seedCode(
  db,
  { code, deviceId = null, batch = 'BATCH-01', status = 'unused', model = null, boundFamilyId = null, expiresAt = null } = {},
) {
  await db.query(
    `INSERT INTO activation_codes (code, device_id, batch, model, status, bound_family_id, bound_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [code, deviceId, batch, model, status, boundFamilyId, boundFamilyId ? new Date() : null, expiresAt],
  );
}

export async function seedAlert(
  db,
  { type = 'offline', level = 'warning', deviceId = null, familyId = null, status = 'open', payload = null } = {},
) {
  const { rows } = await db.query(
    `INSERT INTO alerts (type, level, device_id, family_id, payload, status)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [type, level, deviceId, familyId, payload ? JSON.stringify(payload) : null, status],
  );
  return Number(rows[0].id);
}

export async function countAudit(db, action) {
  const { rows } = await db.query('SELECT count(*)::int AS c FROM admin_audit WHERE action = $1', [action]);
  return rows[0].c;
}

export async function lastAudit(db, action) {
  const { rows } = await db.query(
    'SELECT * FROM admin_audit WHERE action = $1 ORDER BY id DESC LIMIT 1',
    [action],
  );
  return rows[0] ?? null;
}
