/**
 * routes/auth.js — 家长 HTTP 认证：邮箱验证码注册/找回、登录（email|user_id）、改密、我的信息。
 * 契约：docs/31-邮箱认证与SMTP.md、docs/02 §6.2。
 * 安全要点：
 *   - 登录不区分「用户不存在/密码错」；不存在用户也执行 verifyDummy，失败计数/锁定沿用 auth_failures；
 *   - 邮箱验证码只存 HMAC-SHA256，常量时间比较；10 分钟有效、最多 5 次、一次消费；
 *   - 邮件发送失败返回 502（码保留）、SMTP 未配置 503；日志禁止密码/token/验证码。
 */

import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import {
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_TTL_SECONDS,
  DEFAULT_FROM_NAME,
  constantTimeEqual,
  generateEmailCode,
  hashEmailCode,
  isValidEmail,
  normalizeEmail,
} from '../email.js';
import { AppError, lockedError } from '../errors.js';
import { SCOPE } from '../lockout.js';
import { checkPasswordStrength, decideAuth, ID_RE } from '../policy.js';
import { hashSecret, verifyDummy, verifySecret } from '../security/hash.js';

const emailField = z.string().min(3).max(254);
const codeField = z.string().regex(/^[0-9]{6}$/);
const passwordField = z.string().min(1).max(256);

const emailCodeSchema = z.object({ email: emailField, purpose: z.enum(['register', 'reset']) });
const registerSchema = z.object({
  email: emailField,
  code: codeField,
  password: passwordField,
  nickname: z.string().max(32).optional(),
});
const loginSchema = z
  .object({ email: emailField.optional(), user_id: z.string().min(1).max(64).optional(), password: passwordField })
  .refine((value) => Boolean(value.email || value.user_id), { message: 'email_or_user_id_required' });
const resetPasswordSchema = z.object({ email: emailField, code: codeField, new_password: passwordField });
const changePasswordSchema = z.object({ old_password: passwordField, new_password: passwordField });

/** 注册 endpoint 的 IP 限流（保留 N28 持久化表；邮箱验证码另有 email_codes 计数限流）。 */
const REGISTER_WINDOW_MS = 10 * 60 * 1000;
const REGISTER_MAX_PER_IP = 20;

function parseOrThrow(request, schema, statusCode, code) {
  const parsed = schema.safeParse(request.body ?? {});
  if (!parsed.success) throw new AppError(statusCode, code);
  return parsed.data;
}

function normalizeNickname(value) {
  const nickname = typeof value === 'string' ? value.trim() : '';
  return nickname.length > 0 ? nickname : null;
}

export function registerAuthRoutes(app, deps) {
  const { db, audit, tokens, lockout, lockoutPolicies, emqx, emailService, config } = deps;

  // ---------------- 注册 IP 限流（register_rate_limits，跨实例持久化） ----------------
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
    if (Math.random() < 0.02) {
      await db.query("DELETE FROM register_rate_limits WHERE ts < now() - interval '1 hour'").catch(() => {});
    }
    return 0;
  }

  // ---------------- 邮箱验证码限流（email_codes 计数） ----------------
  async function emailCodeRateLimit(email, purpose, ip) {
    const { rows } = await db.query(
      `SELECT
         (SELECT count(*)::int FROM email_codes WHERE lower(email) = lower($1) AND purpose = $3 AND created_at > now() - interval '60 seconds') AS email_60s,
         (SELECT count(*)::int FROM email_codes WHERE lower(email) = lower($1) AND created_at > now() - interval '1 hour') AS email_hour,
         (SELECT count(*)::int FROM email_codes WHERE ip = $2 AND created_at > now() - interval '1 hour') AS ip_hour,
         (SELECT min(created_at) FROM email_codes WHERE lower(email) = lower($1) AND created_at > now() - interval '1 hour') AS email_first,
         (SELECT min(created_at) FROM email_codes WHERE ip = $2 AND created_at > now() - interval '1 hour') AS ip_first`,
      [email, ip, purpose],
    );
    const row = rows[0] ?? {};
    if (row.email_60s > 0) return 60;
    if (row.email_hour >= 10) {
      const first = row.email_first ? new Date(row.email_first).getTime() : Date.now();
      return Math.max(1, Math.ceil((first + 3600_000 - Date.now()) / 1000));
    }
    if (row.ip_hour >= 30) {
      const first = row.ip_first ? new Date(row.ip_first).getTime() : Date.now();
      return Math.max(1, Math.ceil((first + 3600_000 - Date.now()) / 1000));
    }
    return 0;
  }

  /** 在事务内校验并消费邮箱验证码（FOR UPDATE，防并发重复消费）。 */
  async function consumeEmailCode(tx, { email, purpose, code }) {
    const { rows } = await tx.query(
      `SELECT * FROM email_codes
        WHERE lower(email) = lower($1) AND purpose = $2 AND consumed_at IS NULL
        ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
      [email, purpose],
    );
    const record = rows[0];
    if (!record) return { ok: false, reason: 'missing' };
    if (new Date(record.expires_at).getTime() <= Date.now()) {
      await tx.query('UPDATE email_codes SET consumed_at = now() WHERE id = $1', [record.id]);
      return { ok: false, reason: 'expired' };
    }
    if (Number(record.attempts) >= EMAIL_CODE_MAX_ATTEMPTS) return { ok: false, reason: 'attempts_exceeded' };
    const expected = hashEmailCode(config.apiTokenSecret, email, purpose, code);
    if (!constantTimeEqual(expected, record.code_hash)) {
      const attempts = Number(record.attempts) + 1;
      await tx.query(
        'UPDATE email_codes SET attempts = $2::int, consumed_at = CASE WHEN $2::int >= $3::int THEN now() ELSE consumed_at END WHERE id = $1',
        [record.id, attempts, EMAIL_CODE_MAX_ATTEMPTS],
      );
      return { ok: false, reason: 'invalid' };
    }
    await tx.query('UPDATE email_codes SET consumed_at = now() WHERE id = $1', [record.id]);
    return { ok: true };
  }

  // ---------------- P0a POST /api/auth/email-code ----------------
  app.post('/api/auth/email-code', async (request, reply) => {
    const parsed = emailCodeSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError(400, 'invalid_request', { message: 'invalid_email_or_purpose' });
    const email = normalizeEmail(parsed.data.email);
    const purpose = parsed.data.purpose;
    if (!isValidEmail(email)) throw new AppError(400, 'invalid_request', { message: 'invalid_email' });

    if (!(await emailService.isConfigured())) {
      throw new AppError(503, 'email_not_configured', { message: 'smtp_not_configured' });
    }

    const ip = typeof request.ip === 'string' ? request.ip : 'unknown';

    // register：邮箱已存在 409（契约明确）；reset：不泄露存在性，始终 202，仅存在时发信。
    // 存在性判断优先于发送频控，避免“已注册用户再次请求”被 429 掩盖 409 / reset 语义。
    if (purpose === 'register') {
      const existing = await db.query('SELECT 1 FROM parents WHERE lower(email) = lower($1) LIMIT 1', [email]);
      if (existing.rows.length > 0) throw new AppError(409, 'email_exists');
    } else {
      const existing = await db.query('SELECT user_id FROM parents WHERE lower(email) = lower($1) LIMIT 1', [email]);
      if (existing.rows.length === 0) return reply.code(202).send({ ok: true, resend_after: 60, request_id: request.id });
    }

    const retryAfter = await emailCodeRateLimit(email, purpose, ip);
    if (retryAfter > 0) {
      throw new AppError(429, 'too_many_requests', {
        message: 'email_code_rate_limited',
        headers: { 'retry-after': String(retryAfter) },
      });
    }

    const code = generateEmailCode();
    const codeHash = hashEmailCode(config.apiTokenSecret, email, purpose, code);
    const expiresAt = new Date(Date.now() + EMAIL_CODE_TTL_SECONDS * 1000);
    await db.query(
      'INSERT INTO email_codes (email, purpose, code_hash, expires_at, ip) VALUES ($1, $2, $3, $4, $5)',
      [email, purpose, codeHash, expiresAt, ip],
    );

    const subject = purpose === 'register' ? '【小树守护】注册验证码' : '【小树守护】找回密码验证码';
    const text = [
      `${DEFAULT_FROM_NAME} 验证码：${code}`,
      '',
      `用途：${purpose === 'register' ? '注册账号' : '重置密码'}；10 分钟内有效，最多尝试 5 次。`,
      '如非本人操作请忽略本邮件，切勿向他人透露验证码。',
      '',
      '—— 小树守护',
    ].join('\n');
    await emailService.sendMail({ to: email, subject, text });
    return reply.code(202).send({ ok: true, resend_after: 60, request_id: request.id });
  });

  // ---------------- P0b POST /api/auth/register（邮箱+验证码） ----------------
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
    const email = normalizeEmail(parsed.data.email);
    if (!isValidEmail(email)) throw new AppError(400, 'invalid_request', { message: 'invalid_email' });

    const strength = checkPasswordStrength(parsed.data.password);
    if (!strength.ok) throw new AppError(400, 'weak_password', { message: `password_${strength.reason}` });
    const nickname = normalizeNickname(parsed.data.nickname);
    if (nickname !== null && nickname.length > 32) throw new AppError(400, 'invalid_request', { message: 'nickname_too_long' });

    const passwordHash = await hashSecret(parsed.data.password);

    // 生成内部 user_id：u_ + 12 hex（不对外暴露可猜 ID；冲突重试）
    let registered = null;
    for (let attempt = 0; attempt < 5 && !registered; attempt += 1) {
      const userId = `u_${randomBytes(6).toString('hex')}`;
      const clash = await db.query(
        'SELECT 1 FROM parents WHERE user_id = $1 UNION ALL SELECT 1 FROM devices WHERE device_id = $1 LIMIT 1',
        [userId],
      );
      if (clash.rows.length > 0) continue;
      try {
        registered = await db.withTransaction(async (tx) => {
          const existing = await tx.query('SELECT 1 FROM parents WHERE lower(email) = lower($1) LIMIT 1', [email]);
          if (existing.rows.length > 0) throw new AppError(409, 'email_exists');
          const verified = await consumeEmailCode(tx, { email, purpose: 'register', code: parsed.data.code });
          if (!verified.ok) throw new AppError(400, 'invalid_code', { message: `code_${verified.reason}` });
          const { rows } = await tx.query(
            `INSERT INTO parents (user_id, password_hash, nickname, email, email_verified_at, status, token_version)
             VALUES ($1, $2, $3, $4, now(), 'active', 1)
             RETURNING user_id, email, token_version`,
            [userId, passwordHash, nickname, email],
          );
          return rows[0];
        });
      } catch (error) {
        if (error && error.causeCode === '23505') throw new AppError(409, 'email_exists');
        throw error;
      }
    }
    if (!registered) throw new AppError(500, 'register_failed', { message: 'user_id_generation_failed' });

    const issued = tokens.issue({ userId: registered.user_id, tokenVersion: registered.token_version });
    audit.writeBestEffort({
      actorType: 'parent',
      actorId: registered.user_id,
      action: 'auth.register',
      result: 'ok',
      ip,
      detail: { email, nickname },
    });
    request.log.info({ event: 'auth.register', result: 'allow', user_id: registered.user_id }, 'register ok');
    return reply.code(201).send({
      token: issued.token,
      token_expires_at: issued.expiresAt.toISOString(),
      user_id: registered.user_id,
      email: registered.email,
      request_id: request.id,
    });
  });

  // ---------------- P1 POST /api/auth/login（email 或 user_id） ----------------
  app.post('/api/auth/login', async (request, reply) => {
    // 契约 P1 错误仅 401/429：请求体非法也按 invalid_credentials 处理，不泄露格式细节
    const parsed = loginSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError(401, 'invalid_credentials');
    const { password } = parsed.data;
    const email = parsed.data.email ? normalizeEmail(parsed.data.email) : null;
    const userId = parsed.data.user_id ?? null;
    if (email !== null && (!isValidEmail(email) || email.length > 254)) throw new AppError(401, 'invalid_credentials');
    if (userId !== null && !ID_RE.test(userId)) throw new AppError(401, 'invalid_credentials');

    const lockSubject = email ?? userId;
    const lockStatus = await lockout.getStatus(SCOPE.LOGIN, lockSubject);
    if (lockStatus.locked) throw lockedError(lockStatus.retryAfterSeconds);

    const { rows } = email
      ? await db.query('SELECT user_id, password_hash, token_version, status, email FROM parents WHERE lower(email) = lower($1)', [email])
      : await db.query('SELECT user_id, password_hash, token_version, status, email FROM parents WHERE user_id = $1', [userId]);
    const parent = rows[0];
    const passwordVerified = parent ? await verifySecret(parent.password_hash, password) : await verifyDummy(password);

    const decision = decideAuth({
      principalType: parent ? 'parent' : null,
      id: parent ? parent.user_id : null,
      status: parent ? parent.status : null,
      passwordProvided: true,
      passwordVerified,
    });

    if (decision.result !== 'allow') {
      const failure = await lockout.recordFailure({ scope: SCOPE.LOGIN, subject: lockSubject, policy: lockoutPolicies.login });
      request.log.info(
        { event: 'auth.login', result: 'deny', reason: decision.reason, fail_count: failure.failCount, locked: failure.locked },
        'login denied',
      );
      throw new AppError(401, 'invalid_credentials');
    }

    await lockout.reset(SCOPE.LOGIN, lockSubject);
    const issued = tokens.issue({ userId: parent.user_id, tokenVersion: parent.token_version });
    audit.writeBestEffort({ actorType: 'parent', actorId: parent.user_id, action: 'auth.login', result: 'ok', ip: request.ip });
    request.log.info({ event: 'auth.login', result: 'allow', user_id: parent.user_id }, 'login ok');
    return reply.send({
      token: issued.token,
      token_expires_at: issued.expiresAt.toISOString(),
      user_id: parent.user_id,
      email: parent.email ?? null,
      request_id: request.id,
    });
  });

  // ---------------- P0c POST /api/auth/password/reset（reset 验证码 + 新密码） ----------------
  app.post('/api/auth/password/reset', async (request, reply) => {
    const parsed = resetPasswordSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError(400, 'invalid_request', { message: 'invalid_email_code_or_password' });
    const email = normalizeEmail(parsed.data.email);
    if (!isValidEmail(email)) throw new AppError(400, 'invalid_request', { message: 'invalid_email' });
    const strength = checkPasswordStrength(parsed.data.new_password);
    if (!strength.ok) throw new AppError(400, 'weak_password', { message: `password_${strength.reason}` });

    const newHash = await hashSecret(parsed.data.new_password);
    let userId = null;
    await db.withTransaction(async (tx) => {
      const { rows } = await tx.query(
        "SELECT user_id FROM parents WHERE lower(email) = lower($1) AND status = 'active' FOR UPDATE",
        [email],
      );
      if (!rows[0]) throw new AppError(400, 'invalid_code', { message: 'invalid_code' });
      const verified = await consumeEmailCode(tx, { email, purpose: 'reset', code: parsed.data.code });
      if (!verified.ok) throw new AppError(400, 'invalid_code', { message: `code_${verified.reason}` });
      await tx.query(
        'UPDATE parents SET password_hash = $1, token_version = token_version + 1, updated_at = now() WHERE user_id = $2',
        [newHash, rows[0].user_id],
      );
      userId = rows[0].user_id;
    });

    await lockout.reset(SCOPE.LOGIN, userId);
    await lockout.reset(SCOPE.LOGIN, email);
    await emqx.kickUsername(`usr:${userId}`).catch(() => {});
    audit.writeBestEffort({ actorType: 'parent', actorId: userId, action: 'auth.password_reset', result: 'ok', ip: request.ip });
    request.log.info({ event: 'auth.password_reset', result: 'allow', user_id: userId }, 'password reset ok');
    return reply.send({ ok: true, request_id: request.id });
  });

  // ---------------- P2 POST /api/auth/password（旧密码改密，保留） ----------------
  app.post('/api/auth/password', { preHandler: deps.requireParent }, async (request, reply) => {
    const { old_password: oldPassword, new_password: newPassword } = parseOrThrow(request, changePasswordSchema, 400, 'invalid_request');
    const userId = request.parent.userId;

    const lockStatus = await lockout.getStatus(SCOPE.LOGIN, userId);
    if (lockStatus.locked) throw lockedError(lockStatus.retryAfterSeconds);

    const { rows } = await db.query('SELECT password_hash FROM parents WHERE user_id = $1', [userId]);
    const parent = rows[0];
    if (!parent) throw new AppError(401, 'invalid_token');

    if (!(await verifySecret(parent.password_hash, oldPassword))) {
      const failure = await lockout.recordFailure({ scope: SCOPE.LOGIN, subject: userId, policy: lockoutPolicies.login });
      request.log.info({ event: 'auth.password_change', result: 'deny', reason: 'invalid_credentials', user_id: userId, locked: failure.locked }, 'password change denied');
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
    audit.writeBestEffort({ actorType: 'parent', actorId: userId, action: 'auth.password_change', result: 'ok', ip: request.ip });
    await emqx.kickUsername(`usr:${userId}`);
    request.log.info({ event: 'auth.password_change', result: 'allow', user_id: userId }, 'password changed');
    return reply.code(204).send();
  });

  // ---------------- P3 GET /api/me ----------------
  app.get('/api/me', { preHandler: deps.requireParent }, async (request, reply) => {
    const userId = request.parent.userId;
    const { rows } = await db.query('SELECT created_at, email, email_verified_at FROM parents WHERE user_id = $1', [userId]);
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
      email: parent.email ?? null,
      email_verified_at: parent.email_verified_at ? parent.email_verified_at.toISOString() : null,
      created_at: parent.created_at.toISOString(),
      device_count: countResult.rows[0].device_count,
      request_id: request.id,
    });
  });
}
