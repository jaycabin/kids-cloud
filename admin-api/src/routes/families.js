/**
 * routes/families.js — 家庭列表 / 详情 / 续费（docs/14 §5.4）。
 * 家庭 = parents.user_id；服务期 = families_service；续费写 renewals + 更新服务期 + audit（事务）。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const listQuerySchema = z.object({
  q: z.string().max(64).optional(),
  service: z.enum(['active', 'grace', 'expired']).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const renewSchema = z.object({
  years: z.number().int().min(1).max(5).default(1),
  order_no: z.string().max(64).optional(),
  amount_cents: z.number().int().min(0).max(100_000_000).default(2000),
  note: z.string().max(500).optional(),
});

const NICK_SQL = `
  COALESCE(
    NULLIF(p.nickname, ''),
    (SELECT o.buyer_nick FROM orders o WHERE o.family_id = p.user_id ORDER BY o.created_at DESC LIMIT 1),
    p.user_id
  )`;

export function registerFamilyRoutes(app, deps) {
  const { db, auth, audit, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/families', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'families:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.q) {
      // A04：账号或订单买家昵称（页面搜索提示为“账号/昵称”）
      values.push(`%${query.q}%`);
      where.push(`(p.user_id ILIKE $${values.length} OR EXISTS (
        SELECT 1 FROM orders oq WHERE oq.family_id = p.user_id AND oq.buyer_nick ILIKE $${values.length}))`);
    }
    // A03：不依赖不会自动翻转的 fs.status，按 service_expires_at 推导 effective status
    // active: > now；grace: 过期 ≤ 7 天（docs/13 宽限 7 天）；expired: 过期 > 7 天。
    if (query.service === 'active') {
      where.push('fs.service_expires_at > now()');
    } else if (query.service === 'grace') {
      where.push("fs.service_expires_at <= now() AND fs.service_expires_at > now() - interval '7 days'");
    } else if (query.service === 'expired') {
      where.push("fs.service_expires_at <= now() - interval '7 days'");
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    const totalResult = await db.query(
      `SELECT count(*)::int AS total FROM parents p LEFT JOIN families_service fs ON fs.family_id = p.user_id ${whereSql}`,
      values,
    );
    const { rows } = await db.query(
      `SELECT p.user_id,
              ${NICK_SQL} AS nick,
              (SELECT count(*)::int FROM devices d WHERE d.owner_user = p.user_id) AS device_count,
              fs.service_start_at, fs.service_expires_at,
              fs.status AS stored_status,
              CASE WHEN fs.family_id IS NULL THEN NULL
                   WHEN fs.service_expires_at > now() THEN 'active'
                   WHEN fs.service_expires_at > now() - interval '7 days' THEN 'grace'
                   ELSE 'expired' END AS status,
              fs.renewal_count, p.created_at
         FROM parents p
         LEFT JOIN families_service fs ON fs.family_id = p.user_id
         ${whereSql}
        ORDER BY p.created_at DESC, p.user_id ASC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows, total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.get('/api/admin/families/:user_id', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'families:read')) throw new AppError(403, 'forbidden');
    const userId = request.params.user_id;
    const { rows } = await db.query(
      `SELECT p.user_id, ${NICK_SQL} AS nick, p.created_at, p.status AS parent_status,
              fs.service_start_at, fs.service_expires_at, fs.last_renewed_at, fs.renewal_count,
              fs.status AS stored_status,
              CASE WHEN fs.family_id IS NULL THEN NULL
                   WHEN fs.service_expires_at > now() THEN 'active'
                   WHEN fs.service_expires_at > now() - interval '7 days' THEN 'grace'
                   ELSE 'expired' END AS service_status
         FROM parents p
         LEFT JOIN families_service fs ON fs.family_id = p.user_id
        WHERE p.user_id = $1`,
      [userId],
    );
    const family = rows[0];
    if (!family) throw new AppError(404, 'family_not_found');

    const [devices, orders, renewals] = await Promise.all([
      db.query(
        `SELECT d.device_id, d.model, d.fw_version, d.display_name, d.status, d.bound_at,
                (COALESCE(m.online, false) AND m.last_seen_at >= now() - interval '5 minutes') AS online, m.last_seen_at
           FROM devices d LEFT JOIN devices_admin_meta m ON m.device_id = d.device_id
          WHERE d.owner_user = $1 ORDER BY d.device_id ASC`,
        [userId],
      ),
      db.query(
        `SELECT id, order_no, kind, buyer_nick, model, amount_cents, status, channel, note, created_at, updated_at
           FROM orders WHERE family_id = $1 ORDER BY created_at DESC, id DESC`,
        [userId],
      ),
      db.query(
        `SELECT r.id, r.order_id, o.order_no, r.amount_cents, r.period_start, r.period_end, r.paid_at, r.note,
                a.username AS operator_name
           FROM renewals r LEFT JOIN admins a ON a.id = r.operator_id
                LEFT JOIN orders o ON o.id = r.order_id
          WHERE r.family_id = $1 ORDER BY r.paid_at DESC, r.id DESC`,
        [userId],
      ),
    ]);

    return reply.send({
      ok: true,
      family: {
        user_id: family.user_id,
        nick: family.nick,
        status: family.service_status ?? null,
        parent_status: family.parent_status,
        created_at: family.created_at,
      },
      service: family.service_start_at
        ? {
            service_start_at: family.service_start_at,
            service_expires_at: family.service_expires_at,
            last_renewed_at: family.last_renewed_at,
            renewal_count: family.renewal_count,
            status: family.service_status,
            stored_status: family.stored_status ?? null,
          }
        : null,
      devices: devices.rows,
      orders: orders.rows,
      renewals: renewals.rows,
    });
  });

  app.post(
    '/api/admin/families/:user_id/renew',
    { preHandler: [requireAdmin, requireCsrf] },
    async (request, reply) => {
      if (!can(request.admin.role, 'families:renew')) throw new AppError(403, 'forbidden');
      const userId = request.params.user_id;
      const body = parseBody(renewSchema, request.body);

      const familyResult = await db.query(
        `SELECT p.user_id, fs.family_id AS service_family, fs.service_expires_at
           FROM parents p LEFT JOIN families_service fs ON fs.family_id = p.user_id
          WHERE p.user_id = $1`,
        [userId],
      );
      const family = familyResult.rows[0];
      if (!family) throw new AppError(404, 'family_not_found');
      if (!family.service_family) throw new AppError(404, 'service_not_found');

      let result;
      try {
        result = await db.withTransaction(async (tx) => {
          const locked = await tx.query(
            'SELECT service_start_at, service_expires_at FROM families_service WHERE family_id = $1 FOR UPDATE',
            [userId],
          );
          if (!locked.rows[0]) throw new AppError(404, 'service_not_found');

          // A06：订单校验/锁定必须在事务内完成：FOR UPDATE 行锁 + 状态白名单（仅 pending 可续费），
          // 防止 cancelled/shipped/activated/paid 等异常状态被改成 paid，也防止并发重复使用同一订单。
          let order = null;
          if (body.order_no) {
            const orderResult = await tx.query(
              'SELECT id, order_no, kind, family_id, status FROM orders WHERE order_no = $1 FOR UPDATE',
              [body.order_no],
            );
            order = orderResult.rows[0] ?? null;
            if (!order || order.kind !== 'service_fee') throw new AppError(400, 'invalid_order', { message: 'order_not_found_or_not_service_fee' });
            if (order.family_id && order.family_id !== userId) throw new AppError(400, 'invalid_order', { message: 'order_linked_to_other_family' });
            if (order.status !== 'pending') {
              throw new AppError(400, 'invalid_order', { message: `order_status_${order.status}_not_payable` });
            }
            const existing = await tx.query('SELECT 1 FROM renewals WHERE order_id = $1', [order.id]);
            if (existing.rows.length > 0) throw new AppError(400, 'invalid_order', { message: 'order_already_renewed' });
          }

          const baseResult = await tx.query('SELECT GREATEST(now(), $1::timestamptz) AS base', [locked.rows[0].service_expires_at]);
          const periodStart = baseResult.rows[0].base;

          const updated = await tx.query(
            `UPDATE families_service
                SET service_expires_at = $2::timestamptz + ($3 || ' years')::interval,
                    last_renewed_at = now(),
                    renewal_count = renewal_count + 1,
                    status = 'active',
                    updated_at = now()
              WHERE family_id = $1
              RETURNING service_start_at, service_expires_at, last_renewed_at, renewal_count, status`,
            [userId, periodStart, String(body.years)],
          );
          const renewal = await tx.query(
            `INSERT INTO renewals (family_id, order_id, amount_cents, period_start, period_end, operator_id, note)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id, family_id, order_id, amount_cents, period_start, period_end, paid_at`,
            [userId, order ? order.id : null, body.amount_cents, periodStart, updated.rows[0].service_expires_at, request.admin.id, body.note ?? null],
          );
          if (order) {
            await tx.query("UPDATE orders SET family_id = $1, status = 'paid', updated_at = now() WHERE id = $2", [userId, order.id]);
          }
          const auditId = await audit.write(
            {
              ...actor(request),
              action: 'family.renew',
              targetType: 'family',
              targetId: userId,
              detail: {
                years: body.years,
                order_no: body.order_no ?? null,
                amount_cents: body.amount_cents,
                renewal_id: Number(renewal.rows[0].id),
                service_expires_at: updated.rows[0].service_expires_at,
              },
            },
            tx,
          );
          return { service: updated.rows[0], renewal: renewal.rows[0], auditId };
        });
      } catch (error) {
        if (error && error.causeCode === '23505') {
          throw new AppError(400, 'invalid_order', { message: 'order_already_renewed' });
        }
        throw error;
      }

      logger.info(
        { event: 'family.renew', family_id: userId, years: body.years, renewal_id: Number(result.renewal.id) },
        'family service renewed',
      );
      return reply.send({
        ok: true,
        service: result.service,
        renewal: result.renewal,
        renewal_id: Number(result.renewal.id),
        audit_id: result.auditId,
      });
    },
  );
}
