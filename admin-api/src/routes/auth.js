/**
 * routes/auth.js — 登录 / 退出 / 当前用户（docs/14 §3.1、§5.1）。
 * - 登录成功：HttpOnly cookie JWT + body {ok,csrf,profile}；失败统一 401 invalid_credentials。
 * - 连续 5 次失败（username+ip）锁 15 分钟 → 429 locked + Retry-After。
 * - 登录成功/失败均写 admin_audit（best effort）。
 */

import { z } from 'zod';

import { AppError, lockedError } from '../errors.js';
import {
  buildOtpauthUrl,
  clearSessionCookie,
  generateCsrf,
  generateTotpSecret,
  sessionCookie,
  verifyTotp,
} from '../auth.js';
import { verifyDummyPassword, verifyPassword } from '../security/hash.js';
import { actor, parseBody, requestIp } from './helpers.js';

const loginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
  totp: z.string().max(16).optional(),
});

export function registerAuthRoutes(app, deps) {
  const { config, db, tokens, auth, audit, logger } = deps;
  const { limiter, requireAdmin, requireCsrf } = auth;

  app.post('/api/admin/auth/login', async (request, reply) => {
    const body = parseBody(loginSchema, request.body);
    const ip = requestIp(request);
    const subject = limiter.makeSubject(body.username, ip);

    const lockStatus = await limiter.getStatus(subject);
    if (lockStatus.locked) throw lockedError(lockStatus.retryAfterSeconds);

    const { rows } = await db.query(
      `SELECT id, username, password_hash, display_name, role, status, token_version, totp_secret, totp_enabled
         FROM admins WHERE username = $1`,
      [body.username],
    );
    const admin = rows[0] ?? null;

    // 不存在用户也执行一次等耗时 argon2，防账号枚举
    const passwordOk = admin ? await verifyPassword(admin.password_hash, body.password) : await verifyDummyPassword(body.password);
    const allowed = Boolean(admin && admin.status === 'active' && passwordOk);

    if (!allowed) {
      const failure = await limiter.recordFailure({ subject, policy: config.loginLock });
      audit.writeBestEffort({
        action: 'auth.login',
        targetType: 'admin',
        targetId: admin ? String(admin.id) : body.username,
        result: 'failed',
        ip,
        detail: {
          username: body.username,
          reason: !admin ? 'unknown_user' : admin.status !== 'active' ? 'disabled' : !passwordOk ? 'bad_password' : 'totp_invalid',
          fail_count: failure.failCount,
          locked: failure.locked,
        },
      });
      logger.info({ event: 'admin.login', result: 'deny', username: body.username, ip, locked: failure.locked }, 'admin login denied');
      throw new AppError(401, 'invalid_credentials');
    }

    // 2FA（docs/15 §2.4）：totp_enabled 时强制动态码；缺失 400 totp_required，错误 401 invalid_totp
    if (admin.totp_enabled) {
      const totpCode = typeof body.totp === 'string' ? body.totp.trim() : '';
      if (totpCode.length === 0) {
        audit.writeBestEffort({
          action: 'auth.login',
          targetType: 'admin',
          targetId: String(admin.id),
          result: 'failed',
          ip,
          detail: { username: admin.username, reason: 'totp_required' },
        });
        throw new AppError(400, 'totp_required');
      }
      if (!verifyTotp(admin.totp_secret, totpCode)) {
        const failure = await limiter.recordFailure({ subject, policy: config.loginLock });
        audit.writeBestEffort({
          action: 'auth.login',
          targetType: 'admin',
          targetId: String(admin.id),
          result: 'failed',
          ip,
          detail: { username: admin.username, reason: 'totp_invalid', fail_count: failure.failCount, locked: failure.locked },
        });
        throw new AppError(401, 'invalid_totp');
      }
    }

    await limiter.reset(subject);
    const csrf = generateCsrf();
    const token = tokens.issue({
      adminId: admin.id,
      username: admin.username,
      role: admin.role,
      tokenVersion: admin.token_version,
      csrf,
    });
    await db.query('UPDATE admins SET last_login_at = now() WHERE id = $1', [admin.id]);
    audit.writeBestEffort({
      operatorId: admin.id,
      operatorName: admin.username,
      action: 'auth.login',
      targetType: 'admin',
      targetId: String(admin.id),
      result: 'ok',
      ip,
      detail: { role: admin.role },
    });
    reply.header('set-cookie', sessionCookie(token, config));
    logger.info({ event: 'admin.login', result: 'allow', username: admin.username, role: admin.role, ip }, 'admin login ok');
    return reply.send({
      ok: true,
      csrf,
      profile: {
        id: Number(admin.id),
        username: admin.username,
        role: admin.role,
        display_name: admin.display_name,
        totp_enabled: Boolean(admin.totp_enabled),
      },
    });
  });

  app.post('/api/admin/auth/logout', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    audit.writeBestEffort({
      ...actor(request),
      action: 'auth.logout',
      targetType: 'admin',
      targetId: String(request.admin.id),
    });
    reply.header('set-cookie', clearSessionCookie(config));
    return reply.code(204).send();
  });

  app.get('/api/admin/auth/me', { preHandler: [requireAdmin] }, async (request, reply) => {
    // 额外返回 csrf：前端刷新页面后内存 csrf 丢失，需要用 cookie 会话换回（同源、需已认证，安全等价）
    const { rows } = await db.query('SELECT totp_enabled FROM admins WHERE id = $1', [request.admin.id]);
    return reply.send({
      ok: true,
      profile: {
        id: request.admin.id,
        username: request.admin.username,
        role: request.admin.role,
        display_name: request.admin.displayName,
        totp_enabled: Boolean(rows[0] && rows[0].totp_enabled),
      },
      csrf: request.session.csrf,
    });
  });

  // -------------------------------------------------------------------------
  // 2FA（docs/15 §2.4）：setup → enable → login 强制 code → disable（校验密码）
  // -------------------------------------------------------------------------
  app.post('/api/admin/auth/2fa/setup', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    const { rows } = await db.query('SELECT username, totp_enabled FROM admins WHERE id = $1', [request.admin.id]);
    const admin = rows[0];
    if (!admin) throw new AppError(401, 'unauthorized');
    if (admin.totp_enabled) throw new AppError(400, 'already_enabled');
    const secret = generateTotpSecret();
    await db.query('UPDATE admins SET totp_secret = $1, totp_enabled = false WHERE id = $2', [secret, request.admin.id]);
    audit.writeBestEffort({
      ...actor(request),
      action: 'auth.2fa_setup',
      targetType: 'admin',
      targetId: String(request.admin.id),
      detail: { username: admin.username },
    });
    return reply.send({
      ok: true,
      secret,
      otpauth_url: buildOtpauthUrl({ secret, username: admin.username, issuer: config.totpIssuer }),
      totp_enabled: false,
    });
  });

  app.post('/api/admin/auth/2fa/enable', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    const body = parseBody(z.object({ code: z.string().regex(/^[0-9]{6}$/, 'code must be 6 digits') }), request.body);
    const { rows } = await db.query('SELECT totp_secret, totp_enabled FROM admins WHERE id = $1', [request.admin.id]);
    const admin = rows[0];
    if (!admin || !admin.totp_secret) throw new AppError(400, 'totp_not_setup');
    if (admin.totp_enabled) throw new AppError(400, 'already_enabled');
    if (!verifyTotp(admin.totp_secret, body.code)) throw new AppError(401, 'invalid_totp');
    await db.query('UPDATE admins SET totp_enabled = true WHERE id = $1', [request.admin.id]);
    audit.writeBestEffort({
      ...actor(request),
      action: 'auth.2fa_enable',
      targetType: 'admin',
      targetId: String(request.admin.id),
    });
    return reply.send({ ok: true, totp_enabled: true });
  });

  app.post('/api/admin/auth/2fa/disable', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    const body = parseBody(z.object({ password: z.string().min(1).max(256) }), request.body);
    const { rows } = await db.query('SELECT password_hash, totp_enabled FROM admins WHERE id = $1', [request.admin.id]);
    const admin = rows[0];
    if (!admin) throw new AppError(401, 'unauthorized');
    const passwordOk = await verifyPassword(admin.password_hash, body.password);
    if (!passwordOk) throw new AppError(401, 'invalid_credentials');
    if (!admin.totp_enabled) throw new AppError(400, 'not_enabled');
    await db.query('UPDATE admins SET totp_secret = NULL, totp_enabled = false WHERE id = $1', [request.admin.id]);
    audit.writeBestEffort({
      ...actor(request),
      action: 'auth.2fa_disable',
      targetType: 'admin',
      targetId: String(request.admin.id),
    });
    return reply.send({ ok: true, totp_enabled: false });
  });
}
