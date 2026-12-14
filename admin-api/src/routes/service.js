/**
 * routes/service.js — 服务/续费（docs/14 §5.4 service/expiring）。
 * GET /api/admin/service/expiring?days=30（1..365）→ 到期/已过期家庭列表（含 days_left/expired/effective status）。
 * A20：已过期 days_left 为负数（不足 24h 记 -1，不再显示“今天到期/剩 0 天”）；status 按到期时间推导（active/grace(7d)/expired）。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { parseQuery } from './helpers.js';

const expiringQuerySchema = z.object({
  days: z.string().optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

export function registerServiceRoutes(app, deps) {
  const { db, auth } = deps;
  const { requireAdmin } = auth;

  app.get('/api/admin/service/expiring', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'service:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(expiringQuerySchema, request.query);
    const rawDays = Number(query.days ?? 30);
    const days = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 365 ? rawDays : 30;
    const rawPage = Number(query.page ?? 1);
    const rawSize = Number(query.page_size ?? 20);
    const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
    const pageSize = Number.isInteger(rawSize) && rawSize >= 1 ? Math.min(rawSize, 100) : 20;
    const offset = (page - 1) * pageSize;

    const whereSql = `WHERE fs.service_expires_at <= now() + ($1 || ' days')::interval`;
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM families_service fs ${whereSql}`, [String(days)]);
    const { rows } = await db.query(
      `SELECT fs.family_id,
              COALESCE(
                (SELECT o.buyer_nick FROM orders o WHERE o.family_id = fs.family_id ORDER BY o.created_at DESC LIMIT 1),
                fs.family_id
              ) AS parent_nick,
              fs.service_start_at,
              fs.service_expires_at,
              fs.status AS stored_status,
              CASE WHEN fs.service_expires_at > now() THEN 'active'
                   WHEN fs.service_expires_at > now() - interval '7 days' THEN 'grace'
                   ELSE 'expired' END AS status,
              fs.renewal_count,
              CASE WHEN fs.service_expires_at <= now()
                   THEN (-GREATEST(1, CEIL(EXTRACT(EPOCH FROM (now() - fs.service_expires_at)) / 86400)))::int
                   ELSE CEIL(EXTRACT(EPOCH FROM (fs.service_expires_at - now())) / 86400)::int
              END AS days_left,
              (fs.service_expires_at <= now()) AS expired
         FROM families_service fs
         ${whereSql}
        ORDER BY fs.service_expires_at ASC
        LIMIT $2 OFFSET $3`,
      [String(days), pageSize, offset],
    );
    return reply.send({ ok: true, items: rows, total: totalResult.rows[0].total, days, page, page_size: pageSize });
  });
}
