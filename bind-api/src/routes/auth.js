/**
 * routes/auth.js — 家长 HTTP 认证：P0 注册、P1 登录、P2 改密、P3 我的信息（契约 §6.2）。
 * 安全要点：
 *   - 不区分「用户不存在/密码错」；不存在用户也执行一次等耗时 argon2（verifyDummy）；
 *   - 失败计数/锁定走 auth_failures（scope=login），429 带 Retry-After；
 *   - 日志只出现 user_id/结果/耗时，禁止出现密码与 token。
 */

import { z } from 'zod';

import { AppError, lockedError } from '../errors.js';
import { SCOPE } from '../lockout.js';
import { checkPasswordStrength, decideAuth, ID_RE } from '../policy.js';
import { hashSecret, verifyDummy, verifySecret } from '../security/hash.js';

const loginSchema = z.object({
  user_id: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
});

const changePasswordSchema = z.object({
  old_password: z.string().min(1).max(256),
  new_password: z.string().min(1).max(256),
});

const registerSchema = z.object({
  user_id: z.string().min(3).max(64),
  password: z.string().min(1).max(256),
  nickname: z.string().max(32).optional(),
});

/** 注册防刷：每 IP 10 分钟最多 20 次（nginx 层另有 IP 限制；成功/失败均计数）。 */
const REGISTER_WINDOW_MS = 10 * 60 * 1000;
const REGISTER_MAX_PER_IP = 20;

function parseOrThrow(request, schema, statusCode, code) {
  const parsed = schema.safeParse(request.body ?? {});
  if (!parsed.success) throw new AppError(statusCode, code);
  return parsed.data;
}

export function registerAuthRoutes(app, deps) {
  const { db, audit, tokens, lockout, lockoutPolicies, emqx } = deps;
  /**
   * 注册限流（N28）：使用 PostgreSQL register_rate_limits 表，跨实例/重启共享。
   * 记录一次请求；超限返回需等待秒数（0=放行）。窗口内只保留最近 REGISTER_MAX 条。
   */
  async function consumeRegister(ip) {
    const { rows } = await db.query(
      "SELECT count(*)::int AS n, min(ts) AS first FROM register_rate_limits WHERE ip = $1 AND ts > now() - ($2::int * interval '1 second')",
      [ip, Math.floor(REGISTER_WINDOW_MS / 1000)],
    );
    const n = rows[0] ? rows[0].n : 0;
    if (n >= REGISTER_MAX_PER_IP) {
      const first = rows[0] && rows[0].first ? new Date(rows[0].first).getTime() : Date.now();
      return Math.max(1, Math.ceil((first + REGISTER_WINDOW_MS - Date.now()) / 1000));
    }
    await db.query('INSERT INTO register_rate_limits (ip) VALUES ($1)', [ip]);
    // 轻量清理：约每 50 次请求删一次 1 小时前的记录，避免表无限增长。
    if (Math.random() < 0.02) {
      await db.query("DELETE FROM register_rate_limits WHERE ts < now() - interval '1 hour'").catch(() => {});
    }
    return 0;
  }

  // P0 POST /api/auth/register — 家长自助注册（契约 §6.2；token_version=1；nickname 可选 ≤32）
  app.post('/api/auth/register', async (request, reply) => {
    const ip = typeof request.ip === 'string' ? request.ip : 'unknown';
    const retryAfter = await consumeRegister(ip);
    if (retryAfter > 0) {
      throw new AppError(429, 'too_many_requests', {
        message: 'too many registration attempts',
        headers: { 'retry-after': String(retryAfter) },
      });
    }

    const parsed = registerSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'invalid_request', {
        message: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      });
    }
    const userId = parsed.data.user_id;
    if (!ID_RE.test(userId)) throw new AppError(400, 'invalid_request', { message: 'invalid_user_id' });

    // 密码策略复用现有 P2 规则（≥10 位且含字母+数字）
    const strength = checkPasswordStrength(parsed.data.password);
    if (!strength.ok) throw new AppError(400, 'weak_password', { message: `password_${strength.reason}` });

    const nickname = typeof parsed.data.nickname === 'string' ? parsed.data.nickname.trim() : '';
    const nick = nickname.length > 0 ? nickname : null;
    if (nick !== null && nick.length > 32) throw new AppError(400, 'invalid_request', { message: 'nickname_too_long' });

    // 唯一性：parent 主键 + devices 主键（避免与设备 ID 同名造成 MQTT 裸 ID 歧义）。
    // 两种冲突统一 409 user_exists，不暴露具体冲突对象。
    const conflict = await db.query(
      'SELECT 1 FROM parents WHERE user_id = $1 UNION ALL SELECT 1 FROM devices WHERE device_id = $1 LIMIT 1',
      [userId],
    );
    if (conflict.rows.length > 0) throw new AppError(409, 'user_exists');

    const passwordHash = await hashSecret(parsed.data.password);
    try {
      await db.query(
        "INSERT INTO parents (user_id, password_hash, nickname, status, token_version) VALUES ($1, $2, $3, 'active', 1)",
        [userId, passwordHash, nick],
      );
    } catch (error) {
      if (error && error.causeCode === '23505') throw new AppError(409, 'user_exists');
      throw error;
    }

    const issued = tokens.issue({ userId, tokenVersion: 1 });
    audit.writeBestEffort({
      actorType: 'parent',
      actorId: userId,
      action: 'auth.register',
      result: 'ok',
      ip,
      detail: { nickname: nick },
    });
    request.log.info({ event: 'auth.register', result: 'allow', user_id: userId }, 'register ok');
    return reply.code(201).send({
      token: issued.token,
      token_expires_at: issued.expiresAt.toISOString(),
      user_id: userId,
      request_id: request.id,
    });
  });

  // P1 POST /api/auth/login
  app.post('/api/auth/login', async (request, reply) => {
    // 契约 P1 错误仅约定 401/429：请求体非法也按 invalid_credentials 处理，不泄露格式细节
    const { user_id: userId, password } = parseOrThrow(request, loginSchema, 401, 'invalid_credentials');
    if (!ID_RE.test(userId)) throw new AppError(401, 'invalid_credentials');

    const lockStatus = await lockout.getStatus(SCOPE.LOGIN, userId);
    if (lockStatus.locked) throw lockedError(lockStatus.retryAfterSeconds);

    const { rows } = await db.query(
      'SELECT user_id, password_hash, token_version, status FROM parents WHERE user_id = $1',
      [userId],
    );
    const parent = rows[0];
    const passwordVerified = parent
      ? await verifySecret(parent.password_hash, password)
      : await verifyDummy(password);

    const decision = decideAuth({
      principalType: parent ? 'parent' : null,
      id: parent ? parent.user_id : null,
      status: parent ? parent.status : null,
      passwordProvided: true,
      passwordVerified,
    });

    if (decision.result !== 'allow') {
      const failure = await lockout.recordFailure({
        scope: SCOPE.LOGIN,
        subject: userId,
        policy: lockoutPolicies.login,
      });
      request.log.info(
        {
          event: 'auth.login',
          result: 'deny',
          reason: decision.reason,
          user_id: userId,
          fail_count: failure.failCount,
          locked: failure.locked,
        },
        'login denied',
      );
      throw new AppError(401, 'invalid_credentials');
    }

    await lockout.reset(SCOPE.LOGIN, userId);
    const issued = tokens.issue({ userId: parent.user_id, tokenVersion: parent.token_version });
    audit.writeBestEffort({
      actorType: 'parent',
      actorId: parent.user_id,
      action: 'auth.login',
      result: 'ok',
      ip: request.ip,
    });
    request.log.info({ event: 'auth.login', result: 'allow', user_id: parent.user_id }, 'login ok');
    return reply.send({
      token: issued.token,
      token_expires_at: issued.expiresAt.toISOString(),
      user_id: parent.user_id,
      request_id: request.id,
    });
  });

  // P2 POST /api/auth/password
  app.post('/api/auth/password', { preHandler: deps.requireParent }, async (request, reply) => {
    const { old_password: oldPassword, new_password: newPassword } = parseOrThrow(
      request,
      changePasswordSchema,
      400,
      'invalid_request',
    );
    const userId = request.parent.userId;

    // 契约 P2 的 429：复用 login 失败计数（实现约定，见 docs/04）
    const lockStatus = await lockout.getStatus(SCOPE.LOGIN, userId);
    if (lockStatus.locked) throw lockedError(lockStatus.retryAfterSeconds);

    const { rows } = await db.query('SELECT password_hash FROM parents WHERE user_id = $1', [userId]);
    const parent = rows[0];
    if (!parent) throw new AppError(401, 'invalid_token');

    if (!(await verifySecret(parent.password_hash, oldPassword))) {
      const failure = await lockout.recordFailure({
        scope: SCOPE.LOGIN,
        subject: userId,
        policy: lockoutPolicies.login,
      });
      request.log.info(
        { event: 'auth.password_change', result: 'deny', reason: 'invalid_credentials', user_id: userId, locked: failure.locked },
        'password change denied',
      );
      throw new AppError(401, 'invalid_credentials');
    }

    const strength = checkPasswordStrength(newPassword);
    if (!strength.ok) throw new AppError(400, 'weak_password', { message: `password_${strength.reason}` });
    if (newPassword === oldPassword) throw new AppError(400, 'weak_password', { message: 'password_unchanged' });

    const newHash = await hashSecret(newPassword);
    await db.query(
      'UPDATE parents SET password_hash = $1, token_version = token_version + 1, updated_at = now() WHERE user_id = $2',
      [newHash, userId],
    );
    await lockout.reset(SCOPE.LOGIN, userId);
    audit.writeBestEffort({
      actorType: 'parent',
      actorId: userId,
      action: 'auth.password_change',
      result: 'ok',
      ip: request.ip,
    });
    // 契约 §6.3：P2 触发踢会话（写库已完成，踢除失败仅告警）
    await emqx.kickUsername(`usr:${userId}`);
    request.log.info({ event: 'auth.password_change', result: 'allow', user_id: userId }, 'password changed');
    return reply.code(204).send();
  });

  // P3 GET /api/me
  app.get('/api/me', { preHandler: deps.requireParent }, async (request, reply) => {
    const userId = request.parent.userId;
    const { rows } = await db.query('SELECT created_at, nickname FROM parents WHERE user_id = $1', [userId]);
    const parent = rows[0];
    if (!parent) throw new AppError(401, 'invalid_token');
    const countResult = await db.query(
      `SELECT count(*)::int AS device_count FROM (
         SELECT device_id FROM devices WHERE owner_user = $1
         UNION
         SELECT device_id FROM device_members WHERE user_id = $1
       ) AS accessible`,
      [userId],
    );
    return reply.send({
      user_id: userId,
      nickname: parent.nickname ?? null,
      created_at: parent.created_at.toISOString(),
      device_count: countResult.rows[0].device_count,
      request_id: request.id,
    });
  });
}
