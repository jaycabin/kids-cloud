/**
 * auth.js — 设备 JWT 校验 + 每设备限速（docs/02 v1.8 §6.5 修订）。
 *
 * 设备 JWT 由 bind-api `POST /api/device/token` 签发（T50b），claims 必须含：
 *   sub=device_id、aud（exam-api/telemetry/ota 之一）、scope=device、
 *   sec_ver（设备 secret/rotation 计数）、iat/exp（30–120min）。
 * exam-api 校验：签名 → aud='exam-api' → scope=device → sec_ver === devices.secret_version
 * → 设备存在且 active 且未解绑（owner_user 非 NULL）。轮换/停用/解绑后旧 token 立即失效。
 * sec_ver 比对 devices.secret_version（005 迁移新增；bind-api rotate-secret 递增 → 旧 token 失效）。
 */

import jwt from 'jsonwebtoken';

import { AppError } from './db.js';

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const MIN_TTL_SECONDS = 30 * 60;
const MAX_TTL_SECONDS = 120 * 60;

export function createDeviceAuth({ secret, db, audience = 'exam-api', rateLimitPerMinute = 60 }) {
  const buckets = new Map();

  function checkRate(deviceId, nowMs) {
    const windowStart = nowMs - 60_000;
    const recent = (buckets.get(deviceId) ?? []).filter((ts) => ts > windowStart);
    if (recent.length >= rateLimitPerMinute) {
      return Math.max(1, Math.ceil((recent[0] + 60_000 - nowMs) / 1000));
    }
    recent.push(nowMs);
    buckets.set(deviceId, recent);
    if (buckets.size > 10_000) {
      for (const [key, timestamps] of buckets) {
        if (timestamps.every((ts) => ts <= windowStart)) buckets.delete(key);
      }
    }
    return 0;
  }

  /** Fastify preHandler：校验 Authorization: Bearer <device JWT>。 */
  async function requireDevice(request) {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw new AppError(401, 'invalid_token', { message: 'device JWT required' });
    }
    const token = header.slice('Bearer '.length).trim();
    let payload;
    try {
      payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
    } catch {
      throw new AppError(401, 'invalid_token', { message: 'invalid or expired device token' });
    }
    if (typeof payload !== 'object' || payload === null) throw new AppError(401, 'invalid_token');
    if (typeof payload.sub !== 'string' || !DEVICE_ID_RE.test(payload.sub)) {
      throw new AppError(401, 'invalid_token', { message: 'token subject invalid' });
    }
    if (payload.scope !== 'device') throw new AppError(401, 'invalid_token', { message: 'token scope invalid' });
    if (payload.aud !== audience) throw new AppError(401, 'invalid_token', { message: 'token audience invalid' });
    if (!Number.isInteger(payload.sec_ver) || payload.sec_ver < 0) {
      throw new AppError(401, 'invalid_token', { message: 'token sec_ver missing' });
    }
    if (!Number.isFinite(payload.iat) || !Number.isFinite(payload.exp)) throw new AppError(401, 'invalid_token');
    const ttl = payload.exp - payload.iat;
    if (ttl < MIN_TTL_SECONDS || ttl > MAX_TTL_SECONDS) {
      throw new AppError(401, 'invalid_token', { message: 'device token ttl must be 30-120min' });
    }

    const { rows } = await db.query(
      'SELECT device_id, status, owner_user, secret_version FROM devices WHERE device_id = $1',
      [payload.sub],
    );
    const device = rows[0];
    if (!device || device.status !== 'active') throw new AppError(403, 'device_forbidden', { message: 'device not found or disabled' });
    if (device.owner_user === null) throw new AppError(403, 'device_forbidden', { message: 'device unbound' });
    if (payload.sec_ver !== device.secret_version) {
      throw new AppError(401, 'token_revoked', { message: 'device secret rotated (sec_ver mismatch)' });
    }

    const retryAfter = checkRate(payload.sub, Date.now());
    if (retryAfter > 0) {
      throw new AppError(429, 'rate_limited', { message: 'too many requests', headers: { 'retry-after': String(retryAfter) } });
    }
    request.deviceId = payload.sub;
    request.device = device;
    request.deviceTokenExpiresAt = new Date(payload.exp * 1000);
  }

  return { requireDevice, audience };
}

/** 测试/本地 dev 用：签发设备 JWT（生产由 bind-api 签发）。 */
export function issueDeviceToken({ secret, deviceId, audience = 'exam-api', scope = 'device', secVer = 1, ttlSeconds = 3600 }) {
  return jwt.sign(
    { sub: deviceId, aud: audience, scope, sec_ver: secVer },
    secret,
    { algorithm: 'HS256', expiresIn: ttlSeconds, noTimestamp: false },
  );
}
