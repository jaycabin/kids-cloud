/**
 * auth.js — 商家后台认证：HttpOnly cookie JWT + CSRF + token_version + 登录锁定 + TOTP（可选）。
 *
 * 契约 docs/14 §3.1：
 *   - JWT HS256，claims { sub, role, ver, csrf, iat, exp }；cookie admin_session（HttpOnly/SameSite=Strict/Path=/）。
 *   - 写操作额外校验 x-admin-csrf === JWT.csrf（double-submit；登录返回 csrf，不落库）。
 *   - 每请求查 admins：存在、status=active、token_version === claims.ver，否则 401。
 *   - 登录失败按 username+ip 计数：15 分钟窗口 5 次 → 锁 15 分钟；不存在用户与密码错同文案。
 */

import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import jwt from 'jsonwebtoken';

import { AppError, lockedError } from './errors.js';
import { can } from './policy.js';

export const SESSION_COOKIE = 'admin_session';
export const CSRF_HEADER = 'x-admin-csrf';

/** 常数时间字符串比较。 */
export function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** 生成 32 hex CSRF token。 */
export function generateCsrf() {
  return randomBytes(16).toString('hex');
}

/** 解析 Cookie 头为 object（仅取首值；不做 URL 解码以外的复杂处理）。 */
export function parseCookies(headerValue) {
  const cookies = {};
  if (typeof headerValue !== 'string' || headerValue.length === 0) return cookies;
  for (const part of headerValue.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name || Object.hasOwn(cookies, name)) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

/** 会话 cookie 属性（HttpOnly/SameSite=Strict/Path=/；生产 Secure）。 */
export function sessionCookie(token, config) {
  const maxAge = Math.floor(config.sessionTtlHours * 3600);
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

/** 清除会话 cookie。 */
export function clearSessionCookie(config) {
  const parts = [`${SESSION_COOKIE}=`, 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=0'];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

export class TokenError extends Error {
  constructor(reason) {
    super(`token_${reason}`);
    this.name = 'TokenError';
    this.reason = reason;
  }
}

/** JWT 服务：HS256；claims sub/role/ver/csrf。 */
export function createTokenService({ secret, ttlHours }) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('ADMIN_JWT_SECRET must be at least 32 characters');
  }
  const ttlSeconds = Math.floor(ttlHours * 3600);
  return Object.freeze({
    ttlSeconds,
    issue({ adminId, username, role, tokenVersion, csrf }) {
      return jwt.sign(
        { sub: String(adminId), uname: username, role, ver: tokenVersion, csrf },
        secret,
        { algorithm: 'HS256', expiresIn: ttlSeconds },
      );
    },
    verify(token) {
      if (typeof token !== 'string' || token.length === 0) throw new TokenError('invalid');
      let payload;
      try {
        payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
      } catch (error) {
        const expired = error && error.name === 'TokenExpiredError';
        throw new TokenError(expired ? 'expired' : 'invalid');
      }
      if (
        typeof payload !== 'object' ||
        typeof payload.sub !== 'string' ||
        typeof payload.role !== 'string' ||
        !Number.isInteger(payload.ver) ||
        typeof payload.csrf !== 'string' ||
        !Number.isFinite(payload.exp)
      ) {
        throw new TokenError('malformed');
      }
      return {
        adminId: Number(payload.sub),
        username: typeof payload.uname === 'string' ? payload.uname : null,
        role: payload.role,
        tokenVersion: payload.ver,
        csrf: payload.csrf,
        expiresAt: new Date(payload.exp * 1000),
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 登录锁定（同库 auth_failures，scope='login'，subject=`admin:{username}|{ip}`；不改 002_schema）
// ---------------------------------------------------------------------------
function maxFailsForSql(policy) {
  if (!Number.isFinite(policy.maxFails)) return 2147483647;
  return Math.max(1, Math.trunc(policy.maxFails));
}

/** 登录失败计数/锁定（原子 UPSERT，参考 bind-api lockout）。 */
export function createLoginLimiter(db) {
  return {
    makeSubject(username, ip) {
      const name = typeof username === 'string' ? username.slice(0, 96) : '';
      const source = typeof ip === 'string' && ip.length > 0 ? ip.slice(0, 64) : 'unknown';
      return `admin:${name}|${source}`.slice(0, 255);
    },

    async getStatus(subject, nowMs = Date.now()) {
      const { rows } = await db.query(
        'SELECT fail_count, first_failed_at, locked_until FROM auth_failures WHERE scope = $1 AND subject = $2',
        ['login', subject],
      );
      const row = rows[0] ?? null;
      const lockedUntil = row && row.locked_until ? new Date(row.locked_until).getTime() : null;
      const retryAfter =
        Number.isFinite(lockedUntil) && lockedUntil > nowMs ? Math.max(1, Math.ceil((lockedUntil - nowMs) / 1000)) : 0;
      return { locked: retryAfter > 0, retryAfterSeconds: retryAfter, record: row };
    },

    async recordFailure({ subject, policy, nowMs = Date.now() }) {
      const { rows } = await db.query(
        `WITH upserted AS (
           INSERT INTO auth_failures AS af (scope, subject, fail_count, first_failed_at, locked_until, updated_at)
           VALUES ('login', $1, 1, now(),
                   CASE WHEN 1 >= $3::int THEN now() + ($4::int * interval '1 second') ELSE NULL END, now())
           ON CONFLICT (scope, subject) DO UPDATE SET
             fail_count = CASE
               WHEN af.first_failed_at <= now() - ($2::int * interval '1 second') THEN 1
               ELSE af.fail_count + 1 END,
             first_failed_at = CASE
               WHEN af.first_failed_at <= now() - ($2::int * interval '1 second') THEN now()
               ELSE af.first_failed_at END,
             locked_until = CASE
               WHEN (CASE WHEN af.first_failed_at <= now() - ($2::int * interval '1 second')
                          THEN 1 ELSE af.fail_count + 1 END) >= $3::int
                 THEN now() + ($4::int * interval '1 second')
               WHEN af.first_failed_at <= now() - ($2::int * interval '1 second') THEN NULL
               ELSE af.locked_until END,
             updated_at = now()
           RETURNING fail_count, first_failed_at, locked_until
         )
         SELECT fail_count, first_failed_at, locked_until FROM upserted`,
        [subject, Math.max(1, Math.trunc(policy.windowSeconds)), maxFailsForSql(policy), Math.max(0, Math.trunc(policy.lockSeconds))],
      );
      const row = rows[0] ?? null;
      const lockedUntil = row && row.locked_until ? new Date(row.locked_until).getTime() : null;
      const retryAfter =
        Number.isFinite(lockedUntil) && lockedUntil > nowMs ? Math.max(1, Math.ceil((lockedUntil - nowMs) / 1000)) : 0;
      return { failCount: row ? Number(row.fail_count) : 0, locked: retryAfter > 0, retryAfterSeconds: retryAfter };
    },

    async reset(subject) {
      await db.query('DELETE FROM auth_failures WHERE scope = $1 AND subject = $2', ['login', subject]);
    },
  };
}

// ---------------------------------------------------------------------------
// TOTP（RFC 6238，可选 P1；admin.totp_secret 非空时登录校验）
// ---------------------------------------------------------------------------
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(input) {
  const clean = String(input).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const output = [];
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

/** 生成 160bit base32 TOTP secret（32 字符，无填充；RFC 4648）。 */
export function generateTotpSecret() {
  const bytes = randomBytes(20); // 160 bit
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

/** 构建 otpauth:// URL（RFC 6238：SHA1/6 位/30s）。 */
export function buildOtpauthUrl({ secret, username, issuer = 'kids-cloud-admin' }) {
  const label = encodeURIComponent(`${issuer}:${username}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** 计算某个时间步的 6 位 TOTP（测试与登录校验共用）。 */
export function computeTotp(secretBase32, timestampMs = Date.now(), stepSeconds = 30) {
  const counter = Math.floor(timestampMs / 1000 / stepSeconds);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32Decode(secretBase32)).update(buffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

/** 校验 TOTP（允许前后 1 个时间步）。 */
export function verifyTotp(secretBase32, token, timestampMs = Date.now()) {
  if (typeof secretBase32 !== 'string' || secretBase32.length === 0) return true; // 未启用
  if (typeof token !== 'string' || !/^\d{6}$/.test(token)) return false;
  for (const offset of [-1, 0, 1]) {
    const expected = computeTotp(secretBase32, timestampMs + offset * 30_000);
    if (timingSafeStringEqual(expected, token)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// HTTP 守卫
// ---------------------------------------------------------------------------
/**
 * 创建认证上下文：tokens/limiter + Fastify preHandler。
 * @param {{config: object, db: object, tokens: object, limiter: object, logger: object}} deps
 */
export function createAuth({ config, db, tokens, limiter, logger }) {
  /** 要求合法会话；失败 401 unauthorized。设置 request.admin / request.session。 */
  async function requireAdmin(request) {
    const cookieHeader = request.headers.cookie;
    const token = parseCookies(cookieHeader)[SESSION_COOKIE];
    if (!token) throw new AppError(401, 'unauthorized', { message: 'login_required' });
    let claims;
    try {
      claims = tokens.verify(token);
    } catch {
      throw new AppError(401, 'unauthorized', { message: 'invalid_session' });
    }
    const { rows } = await db.query(
      'SELECT id, username, display_name, role, status, token_version FROM admins WHERE id = $1',
      [claims.adminId],
    );
    const admin = rows[0];
    if (!admin || admin.status !== 'active' || admin.token_version !== claims.tokenVersion) {
      throw new AppError(401, 'unauthorized', { message: 'session_revoked' });
    }
    request.admin = {
      id: Number(admin.id),
      username: admin.username,
      displayName: admin.display_name,
      role: admin.role,
    };
    request.session = { csrf: claims.csrf, expiresAt: claims.expiresAt };
  }

  /** 写操作 CSRF 校验（double-submit；constant-time）。 */
  async function requireCsrf(request) {
    const provided = request.headers[CSRF_HEADER];
    const expected = request.session && request.session.csrf;
    if (typeof provided !== 'string' || !expected || !timingSafeStringEqual(provided, expected)) {
      throw new AppError(403, 'csrf_invalid', { message: 'missing or invalid csrf token' });
    }
  }

  function requirePermission(permission) {
    return async function checkPermission(request) {
      if (!can(request.admin.role, permission)) {
        throw new AppError(403, 'forbidden', { message: `role_${request.admin.role}_lacks_${permission}` });
      }
    };
  }

  return { requireAdmin, requireCsrf, requirePermission, limiter, tokens, logger };
}
