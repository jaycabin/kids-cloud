/**
 * routes/dashboard.js — 仪表盘（docs/14 §5.2）。
 * stats/expiring/recent_audit/version_distribution；只读，所有可登录角色可看（只读总览）。
 */

import { can } from '../policy.js';
import { AppError } from '../errors.js';

export function registerDashboardRoutes(app, deps) {
  const { db, auth } = deps;
  const { requireAdmin } = auth;

  app.get('/api/admin/dashboard', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'dashboard:read')) throw new AppError(403, 'forbidden');

    const statsResult = await db.query(
      `SELECT
         (SELECT count(*)::int FROM devices) AS devices_total,
         (SELECT count(*)::int FROM devices_admin_meta
            WHERE online = true AND last_seen_at >= now() - interval '5 minutes') AS devices_online,
         (SELECT count(*)::int FROM parents) AS families_total,
         (SELECT count(*)::int FROM devices WHERE owner_user IS NULL) AS devices_unactivated,
         (SELECT count(*)::int FROM families_service
            WHERE status = 'active' AND service_expires_at > now()
              AND service_expires_at <= now() + interval '30 days') AS services_expiring_30d,
         (SELECT count(*)::int FROM alerts WHERE status = 'open') AS open_alerts,
         (SELECT count(*)::int FROM orders WHERE status = 'pending') AS orders_pending,
         (SELECT count(*)::int FROM renewals WHERE paid_at >= date_trunc('month', now())) AS renewals_this_month,
         (SELECT count(*)::int FROM ota_jobs WHERE status = 'queued') AS ota_jobs_queued,
         (SELECT count(*)::int FROM tickets WHERE status IN ('open','processing','waiting')) AS open_tickets`,
    );
    const stats = statsResult.rows[0];

    const expiring = await db.query(
      `SELECT fs.family_id,
              COALESCE(
                (SELECT o.buyer_nick FROM orders o WHERE o.family_id = fs.family_id ORDER BY o.created_at DESC LIMIT 1),
                fs.family_id
              ) AS parent_nick,
              fs.service_expires_at,
              GREATEST(0, CEIL(EXTRACT(EPOCH FROM (fs.service_expires_at - now())) / 86400))::int AS days_left
         FROM families_service fs
        WHERE fs.status = 'active'
          AND fs.service_expires_at > now()
          AND fs.service_expires_at <= now() + interval '30 days'
        ORDER BY fs.service_expires_at ASC
        LIMIT 10`,
    );

    const recentAudit = await db.query(
      `SELECT ts, operator_name, action, target_type, target_id, result
         FROM admin_audit ORDER BY ts DESC, id DESC LIMIT 10`,
    );

    const versionDistribution = await db.query(
      `SELECT COALESCE(fw_version, 'unknown') AS fw_version, count(*)::int AS count
         FROM devices GROUP BY COALESCE(fw_version, 'unknown') ORDER BY count DESC`,
    );

    // A19：近 14 天经营趋势（按服务器本地日期切桶；无数据的日期补 0，供前端趋势图使用）
    const trend = await db.query(
      `WITH days AS (
         SELECT generate_series(CURRENT_DATE - interval '13 days', CURRENT_DATE, interval '1 day')::date AS day
       )
       SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
              (SELECT count(*)::int FROM devices x WHERE x.created_at >= d.day AND x.created_at < d.day + interval '1 day') AS devices,
              (SELECT count(*)::int FROM orders o WHERE o.created_at >= d.day AND o.created_at < d.day + interval '1 day') AS orders,
              (SELECT count(*)::int FROM renewals r WHERE r.paid_at >= d.day AND r.paid_at < d.day + interval '1 day') AS renewals
         FROM days d ORDER BY d.day ASC`,
    );

    return reply.send({
      ok: true,
      stats,
      expiring: expiring.rows,
      trend: trend.rows,
      recent_audit: recentAudit.rows,
      version_distribution: versionDistribution.rows,
    });
  });
}
