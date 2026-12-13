/**
 * routes/device-token.js — POST /api/device/token（docs/02 v1.8 §6.5、A30）。
 * 设备凭据 device_id+secret → 短时设备 JWT（30–120min）：
 *   claims {sub:device_id, aud:'exam-api'|'telemetry'|'ota', scope:'device', sec_ver, iat, exp}
 * sec_ver = devices.secret_version（005 迁移；rotate-secret 由 I2 递增 → 旧 token 失效）。
 * 失败计数/锁定按 device_id+ip（15min 窗口 5 次→锁 15min，环境变量可调）；不区分"设备不存在/密码错"。
 */

import { randomBytes } from 'node:crypto';

import jwt from 'jsonwebtoken';
import { z } from 'zod';

import { AppError } from '../errors.js';
import { verifyDummy, verifySecret } from '../security/hash.js';

const AUDIENCES = ['exam-api', 'telemetry', 'ota'];
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;

const bodySchema = z.object({
  device_id: z.string().min(3).max(64),
  secret: z.string().min(1).max(256),
  aud: z.enum(AUDIENCES).default('exam-api'),
  ttl_minutes: z.number().int().min(30).max(120).optional(),
});

export function registerDeviceTokenRoutes(app, deps) {
  const { config, db, audit, logger } = deps;
  /** 失败计数（单实例内存；多实例部署需换共享存储，见 README/风险）。 */
  const failures = new Map();
  const ipHits = new Map();
  const MAX_TRACKED_FAILURES = 5000;
  const IP_LIMIT = { windowMs: 60_000, max: 120 };

  function pruneFailures(nowMs) {
    for (const [key, record] of failures) {
      if (record.lockedUntil <= nowMs && nowMs - record.firstFailedAt > config.deviceToken.windowSeconds * 1000) failures.delete(key);
    }
    while (failures.size > MAX_TRACKED_FAILURES) {
      const oldest = failures.keys().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
  }

  function allowIp(ip, nowMs) {
    const bucket = ipHits.get(ip);
    if (!bucket || nowMs - bucket.start > IP_LIMIT.windowMs) {
      ipHits.set(ip, { start: nowMs, count: 1 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= IP_LIMIT.max;
  }

  function lockStatus(key, nowMs) {
    const record = failures.get(key);
    if (!record) return { locked: false };
    if (record.lockedUntil > nowMs) return { locked: true, retryAfter: Math.ceil((record.lockedUntil - nowMs) / 1000) };
    if (nowMs - record.firstFailedAt > config.deviceToken.windowSeconds * 1000) {
      failures.delete(key);
      return { locked: false };
    }
    return { locked: false };
  }

  function recordFailure(key, nowMs) {
    pruneFailures(nowMs);
    const policy = config.deviceToken;
    const record = failures.get(key) ?? { failCount: 0, firstFailedAt: nowMs, lockedUntil: 0 };
    if (nowMs - record.firstFailedAt > policy.windowSeconds * 1000) {
      record.failCount = 0;
      record.firstFailedAt = nowMs;
      record.lockedUntil = 0;
    }
    record.failCount += 1;
    if (record.failCount >= policy.maxFails) record.lockedUntil = nowMs + policy.lockSeconds * 1000;
    failures.set(key, record);
    return record;
  }

  app.post('/api/device/token', async (request, reply) => {
    const parsed = bodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'invalid_request', {
        message: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      });
    }
    const body = parsed.data;
    if (!DEVICE_ID_RE.test(body.device_id)) throw new AppError(400, 'invalid_request', { message: 'invalid_device_id' });
    const ip = typeof request.ip === 'string' ? request.ip : 'unknown';
    if (!allowIp(ip, Date.now())) {
      return reply.header('retry-after', '60').code(429).send({ error: 'rate_limited', message: 'too many requests', request_id: request.id });
    }
    const key = `${body.device_id}|${ip}`;
    const lock = lockStatus(key, Date.now());
    if (lock.locked) {
      return reply
        .header('retry-after', String(Math.max(1, lock.retryAfter)))
        .code(429)
        .send({ error: 'locked', message: 'too many failed attempts', request_id: request.id });
    }

    const { rows } = await db.query(
      'SELECT device_id, secret_hash, status, secret_version FROM devices WHERE device_id = $1',
      [body.device_id],
    );
    const device = rows[0] ?? null;
    const verified = device ? await verifySecret(device.secret_hash, body.secret) : await verifyDummy(body.secret);
    const allowed = Boolean(device && device.status === 'active' && verified);
    if (!allowed) {
      const record = recordFailure(key, Date.now());
      audit.writeBestEffort({
        actorType: 'device',
        actorId: device ? device.device_id : body.device_id,
        action: 'device.token',
        deviceId: device ? device.device_id : body.device_id,
        result: 'deny',
        ip,
        detail: { reason: !device ? 'unknown_device' : device.status !== 'active' ? 'disabled' : 'bad_secret', fail_count: record.failCount },
      });
      logger.info({ event: 'device.token', result: 'deny', device_id: body.device_id, ip }, 'device token denied');
      throw new AppError(401, 'invalid_credentials');
    }

    failures.delete(key);
    const ttlMinutes = body.ttl_minutes ?? config.deviceToken.ttlMinutes;
    const token = jwt.sign(
      { sub: device.device_id, aud: body.aud, scope: 'device', sec_ver: device.secret_version },
      config.deviceJwtSecret,
      { algorithm: 'HS256', expiresIn: ttlMinutes * 60 },
    );
    const decoded = jwt.decode(token);
    audit.writeBestEffort({
      actorType: 'device',
      actorId: device.device_id,
      action: 'device.token',
      deviceId: device.device_id,
      result: 'allow',
      ip,
      detail: { aud: body.aud, sec_ver: device.secret_version, ttl_minutes: ttlMinutes },
    });
    logger.info({ event: 'device.token', result: 'allow', device_id: device.device_id, aud: body.aud }, 'device token issued');
    return reply.send({
      token,
      token_type: 'Bearer',
      token_expires_at: new Date(decoded.exp * 1000).toISOString(),
      device_id: device.device_id,
      aud: body.aud,
      scope: 'device',
      sec_ver: device.secret_version,
      request_id: request.id,
    });
  });
}
