/**
 * routes/alerts.js — 告警列表 / 确认（docs/14 §5.7）。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const listQuerySchema = z.object({
  status: z.enum(['open', 'acked', 'closed', 'all']).optional(),
  type: z.enum(['offline', 'unactivated', 'service_expiring', 'service_expired', 'auth_fail']).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

export function registerAlertRoutes(app, deps) {
  const { db, auth, audit } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/alerts', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'alerts:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    const status = query.status ?? 'all';
    if (status !== 'all') {
      values.push(status);
      where.push(`a.status = $${values.length}`);
    }
    if (query.type) {
      values.push(query.type);
      where.push(`a.type = $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM alerts a ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT a.id, a.type, a.level, a.device_id, a.family_id, a.payload, a.status, a.created_at,
              a.acked_at, ad.username AS acked_by_name
         FROM alerts a LEFT JOIN admins ad ON ad.id = a.acked_by
         ${whereSql}
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows, total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.post('/api/admin/alerts/:id/ack', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'alerts:ack')) throw new AppError(403, 'forbidden');
    const alertId = Number(request.params.id);
    if (!Number.isInteger(alertId) || alertId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_alert_id' });

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM alerts WHERE id = $1 FOR UPDATE', [alertId]);
      const alert = rows[0];
      if (!alert) throw new AppError(404, 'alert_not_found');
      if (alert.status !== 'open') throw new AppError(400, 'cannot_ack', { message: `alert_status_${alert.status}` });
      const updated = await tx.query(
        "UPDATE alerts SET status = 'acked', acked_by = $1, acked_at = now() WHERE id = $2 RETURNING *",
        [request.admin.id, alertId],
      );
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'alert.ack',
          targetType: 'alert',
          targetId: String(alertId),
          detail: { type: alert.type, device_id: alert.device_id, family_id: alert.family_id },
        },
        tx,
      );
      return { alert: updated.rows[0], auditId };
    });

    return reply.send({
      ok: true,
      alert: {
        id: Number(result.alert.id),
        type: result.alert.type,
        level: result.alert.level,
        device_id: result.alert.device_id,
        family_id: result.alert.family_id,
        status: result.alert.status,
        acked_at: result.alert.acked_at,
      },
      audit_id: result.auditId,
    });
  });
}
