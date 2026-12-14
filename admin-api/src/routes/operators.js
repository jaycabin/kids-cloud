/**
 * routes/operators.js — 操作员管理（仅 superadmin；docs/14 §5.9）。
 * 安全：密码只存 argon2id hash；返回体永不含 password_hash/totp_secret；
 * 停用/改密/改角色 → token_version+1（旧会话立即 401）；禁止移除最后一个活跃超管。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { OPERATOR_ROLES, can } from '../policy.js';
import { hashPassword } from '../security/hash.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const listQuerySchema = z.object({
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const usernameSchema = z
  .string()
  .min(3)
  .max(32)
  .regex(/^[A-Za-z0-9_.-]{3,32}$/, 'username must be 3-32 chars [A-Za-z0-9_.-]');

const createSchema = z.object({
  username: usernameSchema,
  password: z.string().min(8).max(128),
  display_name: z.string().max(64).default(''),
  role: z.enum(OPERATOR_ROLES),
});

const patchSchema = z
  .object({
    username: usernameSchema.optional(),
    status: z.enum(['active', 'disabled']).optional(),
    role: z.enum(OPERATOR_ROLES).optional(),
    password: z.string().min(8).max(128).optional(),
    display_name: z.string().max(64).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field required' });

function operatorView(row) {
  return {
    id: Number(row.id),
    username: row.username,
    display_name: row.display_name,
    role: row.role,
    status: row.status,
    token_version: row.token_version,
    totp_enabled: Boolean(row.totp_enabled),
    last_login_at: row.last_login_at,
    created_at: row.created_at,
  };
}

export function registerOperatorRoutes(app, deps) {
  const { db, auth, audit } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/operators', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'operators:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const totalResult = await db.query('SELECT count(*)::int AS total FROM admins');
    const { rows } = await db.query(
      `SELECT id, username, display_name, role, status, token_version, totp_enabled, last_login_at, created_at
         FROM admins ORDER BY id ASC LIMIT $1 OFFSET $2`,
      [pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(operatorView), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.post('/api/admin/operators', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'operators:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(createSchema, request.body);
    const passwordHash = await hashPassword(body.password);
    try {
      const result = await db.withTransaction(async (tx) => {
        const { rows } = await tx.query(
          `INSERT INTO admins (username, password_hash, display_name, role, status)
           VALUES ($1, $2, $3, $4, 'active')
           RETURNING id, username, display_name, role, status, token_version, totp_enabled, last_login_at, created_at`,
          [body.username, passwordHash, body.display_name ?? '', body.role],
        );
        const auditId = await audit.write(
          {
            ...actor(request),
            action: 'operator.create',
            targetType: 'admin',
            targetId: String(rows[0].id),
            detail: { username: body.username, role: body.role, display_name: body.display_name ?? '' },
          },
          tx,
        );
        return { operator: rows[0], auditId };
      });
      return reply.code(201).send({ ok: true, operator: operatorView(result.operator), audit_id: result.auditId });
    } catch (error) {
      if (error && error.causeCode === '23505') throw new AppError(409, 'conflict', { message: 'username_exists' });
      throw error;
    }
  });

  app.patch('/api/admin/operators/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'operators:write')) throw new AppError(403, 'forbidden');
    const operatorId = Number(request.params.id);
    if (!Number.isInteger(operatorId) || operatorId < 1) {
      throw new AppError(400, 'invalid_request', { message: 'invalid_operator_id' });
    }
    const body = parseBody(patchSchema, request.body);

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM admins WHERE id = $1 FOR UPDATE', [operatorId]);
      const target = rows[0];
      if (!target) throw new AppError(404, 'operator_not_found');

      const nextStatus = body.status ?? target.status;
      const nextRole = body.role ?? target.role;

      // 不允许移除最后一个活跃超管（含自我降级/停用）
      const losesSuperadmin = target.role === 'superadmin' && target.status === 'active' && (nextStatus !== 'active' || nextRole !== 'superadmin');
      if (losesSuperadmin) {
        const others = await tx.query(
          "SELECT count(*)::int AS c FROM admins WHERE role = 'superadmin' AND status = 'active' AND id <> $1",
          [operatorId],
        );
        if (others.rows[0].c === 0) throw new AppError(400, 'last_superadmin', { message: 'cannot_remove_last_active_superadmin' });
      }

      const sets = [];
      const values = [];
      if (body.username !== undefined && body.username !== target.username) {
        const exists = await tx.query('SELECT 1 FROM admins WHERE username = $1 AND id <> $2', [body.username, operatorId]);
        if (exists.rows[0]) throw new AppError(409, 'conflict', { message: 'username_exists' });
        values.push(body.username);
        sets.push(`username = $${values.length}`);
      }
      if (body.display_name !== undefined) {
        values.push(body.display_name);
        sets.push(`display_name = $${values.length}`);
      }
      if (body.role !== undefined) {
        values.push(body.role);
        sets.push(`role = $${values.length}`);
      }
      if (body.status !== undefined) {
        values.push(body.status);
        sets.push(`status = $${values.length}`);
      }
      if (body.password !== undefined) {
        values.push(await hashPassword(body.password));
        sets.push(`password_hash = $${values.length}`);
      }
      const bumpsToken = body.password !== undefined || body.role !== undefined || body.status !== undefined || (body.username !== undefined && body.username !== target.username);
      if (bumpsToken) sets.push('token_version = token_version + 1');
      values.push(operatorId);
      const { rows: updatedRows } = await tx.query(
        `UPDATE admins SET ${sets.join(', ')} WHERE id = $${values.length}
         RETURNING id, username, display_name, role, status, token_version, totp_enabled, last_login_at, created_at`,
        values,
      );
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'operator.update',
          targetType: 'admin',
          targetId: String(operatorId),
          detail: {
            username: body.username ?? target.username,
            previous_username: target.username,
            changed: Object.keys(body),
            status: nextStatus,
            role: nextRole,
          },
        },
        tx,
      );
      return { operator: updatedRows[0], auditId };
    });

    return reply.send({ ok: true, operator: operatorView(result.operator), audit_id: result.auditId });
  });

  // 超管重置操作员 2FA（操作员丢失验证器时使用；仅 superadmin）
  app.post('/api/admin/operators/:id/2fa/reset', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (request.admin.role !== 'superadmin') throw new AppError(403, 'forbidden');
    const operatorId = Number(request.params.id);
    if (!Number.isInteger(operatorId) || operatorId < 1) {
      throw new AppError(400, 'invalid_request', { message: 'invalid_operator_id' });
    }
    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT id, username, role FROM admins WHERE id = $1 FOR UPDATE', [operatorId]);
      const target = rows[0];
      if (!target) throw new AppError(404, 'operator_not_found');
      await tx.query('UPDATE admins SET totp_secret = NULL, totp_enabled = false, token_version = token_version + 1 WHERE id = $1', [operatorId]);
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'operator.2fa_reset',
          targetType: 'admin',
          targetId: String(operatorId),
          detail: { username: target.username, reason: 'superadmin_reset' },
        },
        tx,
      );
      return { operator: target, auditId };
    });
    return reply.send({ ok: true, operator: { id: Number(result.operator.id), username: result.operator.username }, audit_id: result.auditId });
  });
}
