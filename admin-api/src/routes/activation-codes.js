/**
 * routes/activation-codes.js — 激活码批量生成 / 列表 / 作废 / 导出 CSV（docs/14 §5.6）。
 * 16 位 [A-Z2-9]；device_ids 提供时一一绑定且设备必须存在、未绑定家庭；
 * 导出需 codes:read 权限并写审计（action=codes.export）。
 */

import { randomInt } from 'node:crypto';

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, csvCell, parseBody, parsePagination, parseQuery } from './helpers.js';

const CODE_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789';
const CODE_REGEX = /^[A-Z2-9]{16}$/;

function generateCode() {
  let code = '';
  for (let i = 0; i < 16; i += 1) code += CODE_CHARSET[randomInt(CODE_CHARSET.length)];
  return code;
}

const batchSchema = z.object({
  count: z.number().int().min(1).max(200),
  batch: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_.-]{1,64}$/, 'batch must be 1-64 chars [A-Za-z0-9_.-]'),
  model: z.string().max(64).optional(),
  device_ids: z.array(z.string().max(64)).max(200).optional(),
  expires_in_days: z.number().int().min(1).max(3650).optional(),
});

const listQuerySchema = z.object({
  batch: z.string().max(64).optional(),
  status: z.enum(['unused', 'bound', 'revoked']).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const exportQuerySchema = z.object({
  batch: z.string().max(64).optional(),
  status: z.enum(['unused', 'bound', 'revoked']).optional(),
});

function codeView(row) {
  return {
    code: row.code,
    device_id: row.device_id,
    batch: row.batch,
    model: row.model,
    status: row.status,
    bound_family_id: row.bound_family_id,
    bound_at: row.bound_at,
    expires_at: row.expires_at,
    created_by: row.created_by ? Number(row.created_by) : null,
    created_at: row.created_at,
  };
}

export function registerActivationCodeRoutes(app, deps) {
  const { db, auth, audit } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.post('/api/admin/activation-codes/batch', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'codes:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(batchSchema, request.body);

    let deviceIds = null;
    if (body.device_ids !== undefined) {
      // 基础形状校验可在事务外（长度/去重）；设备存在性/占用在事务内加锁校验
      if (body.device_ids.length !== body.count) {
        throw new AppError(400, 'invalid_device', { message: 'device_ids_length_must_equal_count' });
      }
      deviceIds = [...new Set(body.device_ids)];
      if (deviceIds.length !== body.device_ids.length) {
        throw new AppError(400, 'invalid_device', { message: 'duplicate_device_ids' });
      }
    }

    const codes = [];
    const inserts = [];
    for (let i = 0; i < body.count; i += 1) {
      let code = generateCode();
      while (codes.includes(code)) code = generateCode();
      codes.push(code);
      inserts.push({ code, deviceId: deviceIds ? deviceIds[i] : null });
    }

    const result = await db.withTransaction(async (tx) => {
      // A21：设备校验 + 已有码校验与插入同一事务；按 device_id 排序 FOR UPDATE 锁设备行，
      // 并发批次针对同一设备会串行化，后到者看到已存在 unused/bound 码 → 400 device_has_code。
      // 不新增部分唯一索引（避免改 schema）；所有发放路径都经过设备行锁保证一致性。
      if (deviceIds) {
        const lockedDevices = await tx.query(
          `SELECT device_id, owner_user FROM devices WHERE device_id = ANY($1::text[]) ORDER BY device_id FOR UPDATE`,
          [deviceIds],
        );
        if (lockedDevices.rows.length !== deviceIds.length) {
          const found = new Set(lockedDevices.rows.map((row) => row.device_id));
          const missing = deviceIds.filter((id) => !found.has(id));
          throw new AppError(400, 'invalid_device', { message: `device_not_found:${missing.slice(0, 10).join(',')}` });
        }
        const bound = lockedDevices.rows.filter((row) => row.owner_user !== null);
        if (bound.length > 0) {
          throw new AppError(400, 'invalid_device', {
            message: `device_already_bound:${bound.map((row) => row.device_id).slice(0, 10).join(',')}`,
          });
        }
        const existing = await tx.query(
          "SELECT device_id FROM activation_codes WHERE device_id = ANY($1::text[]) AND status IN ('unused','bound')",
          [deviceIds],
        );
        if (existing.rows.length > 0) {
          throw new AppError(400, 'invalid_device', {
            message: `device_has_code:${existing.rows.map((row) => row.device_id).slice(0, 10).join(',')}`,
          });
        }
      }
      const inserted = [];
      for (const item of inserts) {
        const { rows } = await tx.query(
          `INSERT INTO activation_codes (code, device_id, batch, model, status, expires_at, created_by)
           VALUES ($1, $2, $3, $4, 'unused', $5, $6)
           RETURNING *`,
          [
            item.code,
            item.deviceId,
            body.batch,
            body.model ?? null,
            body.expires_in_days ? new Date(Date.now() + body.expires_in_days * 86_400_000) : null,
            request.admin.id,
          ],
        );
        inserted.push(rows[0]);
      }
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'codes.batch',
          targetType: 'activation_code_batch',
          targetId: body.batch,
          detail: { count: body.count, batch: body.batch, device_count: deviceIds ? deviceIds.length : 0, model: body.model ?? null },
        },
        tx,
      );
      return { rows: inserted, auditId };
    });

    return reply.code(201).send({
      ok: true,
      batch: body.batch,
      count: result.rows.length,
      codes: result.rows.map(codeView),
      audit_id: result.auditId,
    });
  });

  app.get('/api/admin/activation-codes', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'codes:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.batch) {
      values.push(query.batch);
      where.push(`batch = $${values.length}`);
    }
    if (query.status) {
      values.push(query.status);
      where.push(`status = $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM activation_codes ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT * FROM activation_codes ${whereSql} ORDER BY created_at DESC, code ASC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(codeView), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.post('/api/admin/activation-codes/:code/revoke', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'codes:write')) throw new AppError(403, 'forbidden');
    const code = String(request.params.code ?? '').toUpperCase();
    if (!CODE_REGEX.test(code)) throw new AppError(404, 'code_not_found');

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM activation_codes WHERE code = $1 FOR UPDATE', [code]);
      const row = rows[0];
      if (!row) throw new AppError(404, 'code_not_found');
      if (row.status !== 'unused') throw new AppError(400, 'cannot_revoke', { message: `code_status_${row.status}` });
      const updated = await tx.query(
        "UPDATE activation_codes SET status = 'revoked' WHERE code = $1 RETURNING *",
        [code],
      );
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'codes.revoke',
          targetType: 'activation_code',
          targetId: code,
          detail: { device_id: row.device_id, batch: row.batch },
        },
        tx,
      );
      return { row: updated.rows[0], auditId };
    });

    return reply.send({ ok: true, code: codeView(result.row), audit_id: result.auditId });
  });

  app.get('/api/admin/activation-codes/export', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'codes:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(exportQuerySchema, request.query);
    const where = [];
    const values = [];
    if (query.batch) {
      values.push(query.batch);
      where.push(`batch = $${values.length}`);
    }
    if (query.status) {
      values.push(query.status);
      where.push(`status = $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await db.query(
      `SELECT code, device_id, model, batch, status, bound_family_id, bound_at, expires_at, created_at
         FROM activation_codes ${whereSql} ORDER BY created_at DESC, code ASC`,
      values,
    );

    const header = ['code', 'device_id', 'model', 'batch', 'status', 'bound_family_id', 'bound_at', 'expires_at', 'created_at'];
    const lines = [header.join(',')];
    for (const row of rows) {
      lines.push(
        header
          .map((field) => csvCell(row[field] instanceof Date ? row[field].toISOString() : row[field]))
          .join(','),
      );
    }
    const filename = `codes-${query.batch ? query.batch.replace(/[^A-Za-z0-9_.-]/g, '_') : 'all'}.csv`;

    await audit.write({
      ...actor(request),
      action: 'codes.export',
      targetType: 'activation_code_batch',
      targetId: query.batch ?? 'all',
      detail: { count: rows.length, batch: query.batch ?? null, status: query.status ?? null },
    });

    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${filename}"`)
      .send(`${lines.join('\n')}\n`);
  });
}
