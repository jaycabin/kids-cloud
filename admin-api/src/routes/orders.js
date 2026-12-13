/**
 * routes/orders.js — 订单列表 / 新建 / 修改（docs/14 §5.5）。
 * 订单号缺省 XY{yyyymmdd}{6 位随机}；金额必须 >0；写操作全部 audit。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, generateOrderNo, parseBody, parsePagination, parseQuery } from './helpers.js';

const listQuerySchema = z.object({
  kind: z.enum(['hardware', 'service_fee']).optional(),
  status: z.enum(['pending', 'shipped', 'activated', 'paid', 'cancelled']).optional(),
  q: z.string().max(64).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const createSchema = z.object({
  order_no: z
    .string()
    .max(48)
    .regex(/^[A-Za-z0-9_-]{6,48}$/, 'order_no must be 6-48 chars [A-Za-z0-9_-]')
    .optional(),
  kind: z.enum(['hardware', 'service_fee']),
  buyer_nick: z.string().min(1).max(64),
  phone_tail: z
    .string()
    .regex(/^[0-9]{4}$/)
    .optional(),
  model: z.string().max(64).optional(),
  amount_cents: z.number().int().min(1).max(100_000_000),
  note: z.string().max(500).optional(),
});

const patchSchema = z
  .object({
    status: z.enum(['pending', 'shipped', 'activated', 'paid', 'cancelled']).optional(),
    note: z.string().max(500).optional(),
    family_id: z.string().max(64).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field required' });

function orderView(row) {
  return {
    id: Number(row.id),
    order_no: row.order_no,
    kind: row.kind,
    buyer_nick: row.buyer_nick,
    phone_tail: row.phone_tail,
    model: row.model,
    amount_cents: row.amount_cents,
    status: row.status,
    channel: row.channel,
    family_id: row.family_id,
    note: row.note,
    created_by: row.created_by ? Number(row.created_by) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function registerOrderRoutes(app, deps) {
  const { db, auth, audit } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/orders', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'orders:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.kind) {
      values.push(query.kind);
      where.push(`kind = $${values.length}`);
    }
    if (query.status) {
      values.push(query.status);
      where.push(`status = $${values.length}`);
    }
    if (query.q) {
      values.push(`%${query.q}%`);
      where.push(`(order_no ILIKE $${values.length} OR buyer_nick ILIKE $${values.length})`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM orders ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT * FROM orders ${whereSql} ORDER BY created_at DESC, id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(orderView), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.post('/api/admin/orders', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'orders:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(createSchema, request.body);

    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const orderNo = body.order_no ?? generateOrderNo();
      try {
        const result = await db.withTransaction(async (tx) => {
          const { rows } = await tx.query(
            `INSERT INTO orders (order_no, kind, buyer_nick, phone_tail, model, amount_cents, status, channel, note, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'pending', 'xianyu', $7, $8)
             RETURNING *`,
            [orderNo, body.kind, body.buyer_nick, body.phone_tail ?? null, body.model ?? null, body.amount_cents, body.note ?? null, request.admin.id],
          );
          const auditId = await audit.write(
            {
              ...actor(request),
              action: 'order.create',
              targetType: 'order',
              targetId: orderNo,
              detail: { order_id: Number(rows[0].id), kind: body.kind, amount_cents: body.amount_cents },
            },
            tx,
          );
          return { order: rows[0], auditId };
        });
        return reply.code(201).send({ ok: true, order: orderView(result.order), audit_id: result.auditId });
      } catch (error) {
        lastError = error;
        const uniqueViolation = error && error.causeCode === '23505';
        if (!uniqueViolation) throw error;
        if (body.order_no) throw new AppError(409, 'conflict', { message: 'order_no_exists' });
        // 自动生成的订单号冲突：重试
      }
    }
    throw Object.assign(new Error('order_no_generation_failed'), { cause: lastError });
  });

  app.patch('/api/admin/orders/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'orders:write')) throw new AppError(403, 'forbidden');
    const orderId = Number(request.params.id);
    if (!Number.isInteger(orderId) || orderId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_order_id' });
    const body = parseBody(patchSchema, request.body);

    if (body.family_id) {
      const family = await db.query('SELECT 1 FROM parents WHERE user_id = $1', [body.family_id]);
      if (family.rows.length === 0) throw new AppError(400, 'invalid_family', { message: 'family_not_found' });
    }

    const sets = [];
    const values = [];
    for (const field of ['status', 'note', 'family_id']) {
      if (body[field] !== undefined) {
        values.push(body[field]);
        sets.push(`${field} = $${values.length}`);
      }
    }
    values.push(orderId);
    const orderIdParam = values.length;
    sets.push('updated_at = now()');
    try {
      const result = await db.withTransaction(async (tx) => {
        const { rows } = await tx.query(`UPDATE orders SET ${sets.join(', ')} WHERE id = $${orderIdParam} RETURNING *`, values);
        if (!rows[0]) throw new AppError(404, 'order_not_found');
        const auditId = await audit.write(
          {
            ...actor(request),
            action: 'order.update',
            targetType: 'order',
            targetId: rows[0].order_no,
            detail: { order_id: orderId, changed: Object.keys(body) },
          },
          tx,
        );
        return { order: rows[0], auditId };
      });
      return reply.send({ ok: true, order: orderView(result.order), audit_id: result.auditId });
    } catch (error) {
      throw error;
    }
  });
}
