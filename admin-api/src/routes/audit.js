/**
 * routes/audit.js — 审计列表（只读；docs/14 §5.8）。
 * 过滤：action、operator（用户名）、from/to（ISO 日期时间或 YYYY-MM-DD）。
 * A22：纯日期按业务时区（Asia/Shanghai, +08:00）解析；to 为当日结束（次日 00:00 开区间），
 *      不再按 UTC 00:00 截断导致“当天”记录被排除；完整 ISO 时间仍按原语义 >= / <=。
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

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 业务时区固定 Asia/Shanghai（无夏令时） */
const BUSINESS_UTC_OFFSET = '+08:00';

/**
 * 解析日期边界。纯日期：from=当日 00:00(+08:00)，to=次日 00:00(+08:00) 且为开区间；
 * 完整 ISO 时间：保持闭区间。
 * @returns {{at: Date, exclusive: boolean}|null}
 */
function parseDateBound(value, field, { endOfDay = false } = {}) {
  if (value === undefined) return null;
  if (DATE_ONLY_RE.test(value)) {
    const start = new Date(`${value}T00:00:00${BUSINESS_UTC_OFFSET}`);
    if (Number.isNaN(start.getTime())) throw new AppError(400, 'invalid_request', { message: `${field}_must_be_iso_datetime` });
    if (endOfDay) return { at: new Date(start.getTime() + 86_400_000), exclusive: true };
    return { at: start, exclusive: false };
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AppError(400, 'invalid_request', { message: `${field}_must_be_iso_datetime` });
  return { at: date, exclusive: false };
}

export function registerAuditRoutes(app, deps) {
  const { db, auth } = deps;
  const { requireAdmin } = auth;

  app.get('/api/admin/audit', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'audit:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const from = parseDateBound(query.from, 'from');
    const to = parseDateBound(query.to, 'to', { endOfDay: true });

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
      values.push(from.at);
      where.push(`ts >= $${values.length}`);
    }
    if (to) {
      values.push(to.at);
      where.push(to.exclusive ? `ts < $${values.length}` : `ts <= $${values.length}`);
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
