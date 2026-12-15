/**
 * routes/settings-email.js — 系统 → 邮件发送（SMTP 配置，docs/31）。
 * 仅 superadmin；GET 不回显密码（password_set）；PUT 加密存储；POST test 发测试邮件。
 * 审计：settings.email.update / settings.email.test（detail 永不包含 password/cipher）。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { actor, parseBody } from './helpers.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const emailSchema = z.string().max(254).refine((value) => EMAIL_RE.test(value.trim()), { message: 'invalid_email' });

const updateSchema = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  security: z.enum(['tls', 'starttls', 'none']),
  username: z.string().max(128).nullable().optional(),
  from_email: emailSchema,
  from_name: z.string().max(64).nullable().optional(),
  /** 空/缺省 = 不修改已保存密码。 */
  password: z.string().max(256).optional(),
});

const testSchema = z.object({ to: emailSchema });

export function registerSettingsEmailRoutes(app, deps) {
  const { auth, audit, smtpService, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  function requireSuperadmin(request) {
    if (request.admin.role !== 'superadmin') throw new AppError(403, 'forbidden');
  }

  app.get('/api/admin/settings/email', { preHandler: [requireAdmin] }, async (request, reply) => {
    requireSuperadmin(request);
    const settings = await smtpService.get();
    return reply.send({
      ok: true,
      email: settings,
      smtp_configured: Boolean(settings.host && settings.port && settings.from_email),
    });
  });

  app.put('/api/admin/settings/email', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    requireSuperadmin(request);
    const body = parseBody(updateSchema, request.body);
    const passwordChanged = typeof body.password === 'string' && body.password.length > 0;
    const email = await smtpService.save(
      {
        host: body.host.trim(),
        port: body.port,
        security: body.security,
        username: typeof body.username === 'string' ? body.username.trim() : body.username ?? '',
        from_email: body.from_email.trim().toLowerCase(),
        from_name: typeof body.from_name === 'string' && body.from_name.trim() ? body.from_name.trim() : '小树守护',
        password: body.password,
      },
      request.admin.id,
    );
    const auditId = await audit.write({
      ...actor(request),
      action: 'settings.email.update',
      targetType: 'system_settings',
      targetId: 'smtp',
      detail: {
        host: email.host,
        port: email.port,
        security: email.security,
        username: email.username || null,
        from_email: email.from_email,
        from_name: email.from_name,
        password_changed: passwordChanged,
      },
    });
    logger.info({ event: 'settings.email.update', operator: request.admin.username, host: email.host, password_changed: passwordChanged }, 'smtp settings updated');
    return reply.send({ ok: true, email, audit_id: auditId });
  });

  app.post('/api/admin/settings/email/test', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    requireSuperadmin(request);
    const body = parseBody(testSchema, request.body);
    const to = body.to.trim().toLowerCase();
    try {
      const result = await smtpService.sendTest({ to });
      const auditId = await audit.write({
        ...actor(request),
        action: 'settings.email.test',
        targetType: 'system_settings',
        targetId: 'smtp',
        result: 'ok',
        detail: { to },
      });
      return reply.send({ ok: true, to: result.to, audit_id: auditId });
    } catch (error) {
      await audit.write({
        ...actor(request),
        action: 'settings.email.test',
        targetType: 'system_settings',
        targetId: 'smtp',
        result: 'failed',
        detail: { to, error: error && error.code ? error.code : 'email_send_failed' },
      }).catch(() => {});
      throw error;
    }
  });
}
