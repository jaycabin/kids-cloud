/**
 * routes/auth.js — 登录 / 退出 / 当前用户（docs/14 §3.1、§5.1）。
 * - 登录成功：HttpOnly cookie JWT + body {ok,csrf,profile}；失败统一 401 invalid_credentials。
 * - 连续 5 次失败（username+ip）锁 15 分钟 → 429 locked + Retry-After。
 * - 登录成功/失败均写 admin_audit（best effort）。
 */

import { z } from 'zod';

import { AppError, lockedError } from '../errors.js';
import { generateCsrf, clearSessionCookie, sessionCookie, verifyTotp } from '../auth.js';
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
      `SELECT id, username, password_hash, display_name, role, status, token_version, totp_secret
         FROM admins WHERE username = $1`,
      [body.username],
    );
    const admin = rows[0] ?? null;

    // 不存在用户也执行一次等耗时 argon2，防账号枚举
    const passwordOk = admin ? await verifyPassword(admin.password_hash, body.password) : await verifyDummyPassword(body.password);
    const totpOk = admin ? verifyTotp(admin.totp_secret, body.totp ?? '') : true;
    const allowed = Boolean(admin && admin.status === 'active' && passwordOk && totpOk);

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
      profile: { id: Number(admin.id), username: admin.username, role: admin.role, display_name: admin.display_name },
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
    return reply.send({
      ok: true,
      profile: {
        id: request.admin.id,
        username: request.admin.username,
        role: request.admin.role,
        display_name: request.admin.displayName,
      },
      csrf: request.session.csrf,
    });
  });
}
