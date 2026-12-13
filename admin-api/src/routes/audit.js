/**
 * routes/audit.js — 审计列表（只读；docs/14 §5.8）。
 * 过滤：action、operator（用户名）、from/to（ISO 日期时间）。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { parsePagination, parseQuery } from './helpers.js';

const listQuerySchema = z.object({
  action: z.string().max(64).optional(),
  operator: z.string().max(64).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

function parseDate(value, field) {
  if (value === undefined) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AppError(400, 'invalid_request', { message: `${field}_must_be_iso_datetime` });
  return date;
}

export function registerAuditRoutes(app, deps) {
  const { db, auth } = deps;
  const { requireAdmin } = auth;

  app.get('/api/admin/audit', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'audit:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const from = parseDate(query.from, 'from');
    const to = parseDate(query.to, 'to');

    const where = [];
    const values = [];
    if (query.action) {
      values.push(`%${query.action}%`);
      where.push(`action ILIKE $${values.length}`);
    }
    if (query.operator) {
      values.push(query.operator);
      where.push(`operator_name = $${values.length}`);
    }
    if (from) {
      values.push(from);
      where.push(`ts >= $${values.length}`);
    }
    if (to) {
      values.push(to);
      where.push(`ts <= $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM admin_audit ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT id, ts, operator_id, operator_name, action, target_type, target_id, detail, ip, result
         FROM admin_audit ${whereSql}
        ORDER BY ts DESC, id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({
      ok: true,
      items: rows.map((row) => ({ ...row, id: Number(row.id), operator_id: row.operator_id ? Number(row.operator_id) : null })),
      total: totalResult.rows[0].total,
      page,
      page_size: pageSize,
    });
  });
}
