/**
 * routes/tickets.js — 工单（docs/15 §2.3）。
 * 编号 TK{yyyymmdd}{4 位大写字母数字}；创建时 content 落为首条 reply；详情 replies 最新在前；
 * 回复/状态/处理人变更更新 updated_at；写操作全部审计。
 */

import { randomInt } from 'node:crypto';

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const TICKET_STATUS = ['open', 'processing', 'waiting', 'resolved', 'closed'];
const SOURCES = ['xianyu', 'wechat', 'phone', 'other'];
const TICKET_NO_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

const listQuerySchema = z.object({
  status: z.enum(TICKET_STATUS).optional(),
  q: z.string().max(80).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const createSchema = z.object({
  family_id: z.string().max(64).optional(),
  device_id: z.string().max(64).optional(),
  order_id: z.number().int().min(1).optional(),
  source: z.enum(SOURCES).default('wechat'),
  subject: z.string().min(1).max(200),
  assignee: z.string().max(64).nullable().optional(),
  content: z
    .string()
    .max(8000)
    .refine((value) => value.trim().length > 0, { message: 'content must not be blank' }),
});

const replySchema = z.object({
  content: z
    .string()
    .max(8000)
    .refine((value) => value.trim().length > 0, { message: 'content must not be blank' }),
});

const patchSchema = z
  .object({
    status: z.enum(TICKET_STATUS).optional(),
    assignee: z.string().max(64).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field required' });

function generateTicketNo(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  let suffix = '';
  for (let i = 0; i < 4; i += 1) suffix += TICKET_NO_CHARS[randomInt(TICKET_NO_CHARS.length)];
  return `TK${y}${m}${d}${suffix}`;
}

function ticketView(row) {
  return {
    id: Number(row.id),
    ticket_no: row.ticket_no,
    family_id: row.family_id,
    device_id: row.device_id,
    order_id: row.order_id === null || row.order_id === undefined ? null : Number(row.order_id),
    source: row.source,
    subject: row.subject,
    status: row.status,
    assignee: row.assignee,
    created_by: row.created_by ? Number(row.created_by) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    reply_count: row.reply_count === undefined ? undefined : Number(row.reply_count),
  };
}

function replyView(row) {
  return {
    id: Number(row.id),
    ticket_id: Number(row.ticket_id),
    operator_id: row.operator_id ? Number(row.operator_id) : null,
    operator_name: row.operator_name ?? null,
    content: row.content,
    created_at: row.created_at,
  };
}

export function registerTicketRoutes(app, deps) {
  const { db, auth, audit, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/tickets', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'tickets:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.status) {
      values.push(query.status);
      where.push(`status = $${values.length}`);
    }
    if (query.q) {
      values.push(`%${query.q}%`);
      where.push(`(ticket_no ILIKE $${values.length} OR subject ILIKE $${values.length})`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM tickets ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT t.*, (SELECT count(*)::int FROM ticket_replies r WHERE r.ticket_id = t.id) AS reply_count
         FROM tickets t ${whereSql}
        ORDER BY t.updated_at DESC, t.id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(ticketView), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.post('/api/admin/tickets', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'tickets:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(createSchema, request.body);
    const assignee = typeof body.assignee === 'string' && body.assignee.trim() ? body.assignee.trim() : null;

    let result = null;
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const ticketNo = generateTicketNo();
      try {
        result = await db.withTransaction(async (tx) => {
          const { rows } = await tx.query(
            `INSERT INTO tickets (ticket_no, family_id, device_id, order_id, source, subject, status, assignee, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8)
             RETURNING *`,
            [ticketNo, body.family_id ?? null, body.device_id ?? null, body.order_id ?? null, body.source, body.subject, assignee, request.admin.id],
          );
          const ticket = rows[0];
          const firstReply = await tx.query(
            `INSERT INTO ticket_replies (ticket_id, operator_id, content) VALUES ($1, $2, $3) RETURNING *`,
            [ticket.id, request.admin.id, body.content],
          );
          const auditId = await audit.write(
            {
              ...actor(request),
              action: 'ticket.create',
              targetType: 'ticket',
              targetId: ticket.ticket_no,
              detail: {
                ticket_id: Number(ticket.id),
                source: body.source,
                family_id: body.family_id ?? null,
                device_id: body.device_id ?? null,
                order_id: body.order_id ?? null,
                subject: body.subject,
                assignee,
              },
            },
            tx,
          );
          return { ticket, firstReply: firstReply.rows[0], auditId };
        });
        break;
      } catch (error) {
        lastError = error;
        if (error && error.causeCode === '23505') continue; // ticket_no 碰撞：重试
        throw error;
      }
    }
    if (!result) throw Object.assign(new Error('ticket_no_generation_failed'), { cause: lastError });
    logger.info({ event: 'ticket.create', ticket_no: result.ticket.ticket_no, id: Number(result.ticket.id) }, 'ticket created');
    return reply.code(201).send({
      ok: true,
      ticket: ticketView({ ...result.ticket, reply_count: 1 }),
      first_reply: replyView({ ...result.firstReply, operator_name: request.admin.username }),
      audit_id: result.auditId,
    });
  });

  app.get('/api/admin/tickets/:id', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'tickets:read')) throw new AppError(403, 'forbidden');
    const ticketId = Number(request.params.id);
    if (!Number.isInteger(ticketId) || ticketId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_ticket_id' });
    const { rows } = await db.query('SELECT * FROM tickets WHERE id = $1', [ticketId]);
    if (!rows[0]) throw new AppError(404, 'ticket_not_found');
    const replies = await db.query(
      `SELECT r.*, a.username AS operator_name
         FROM ticket_replies r LEFT JOIN admins a ON a.id = r.operator_id
        WHERE r.ticket_id = $1
        ORDER BY r.created_at DESC, r.id DESC`,
      [ticketId],
    );
    return reply.send({ ok: true, ticket: ticketView({ ...rows[0], reply_count: replies.rows.length }), replies: replies.rows.map(replyView) });
  });

  app.post('/api/admin/tickets/:id/replies', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'tickets:write')) throw new AppError(403, 'forbidden');
    const ticketId = Number(request.params.id);
    if (!Number.isInteger(ticketId) || ticketId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_ticket_id' });
    const body = parseBody(replySchema, request.body);

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM tickets WHERE id = $1 FOR UPDATE', [ticketId]);
      const ticket = rows[0];
      if (!ticket) throw new AppError(404, 'ticket_not_found');
      const reply = await tx.query(
        `INSERT INTO ticket_replies (ticket_id, operator_id, content) VALUES ($1, $2, $3) RETURNING *`,
        [ticketId, request.admin.id, body.content],
      );
      await tx.query('UPDATE tickets SET updated_at = now() WHERE id = $1', [ticketId]);
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'ticket.reply',
          targetType: 'ticket',
          targetId: ticket.ticket_no,
          detail: { ticket_id: ticketId, reply_id: Number(reply.rows[0].id), length: body.content.length },
        },
        tx,
      );
      return { reply: reply.rows[0], auditId };
    });

    return reply.code(201).send({
      ok: true,
      reply: replyView({ ...result.reply, operator_name: request.admin.username }),
      audit_id: result.auditId,
    });
  });

  app.patch('/api/admin/tickets/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'tickets:write')) throw new AppError(403, 'forbidden');
    const ticketId = Number(request.params.id);
    if (!Number.isInteger(ticketId) || ticketId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_ticket_id' });
    const body = parseBody(patchSchema, request.body);

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM tickets WHERE id = $1 FOR UPDATE', [ticketId]);
      const ticket = rows[0];
      if (!ticket) throw new AppError(404, 'ticket_not_found');
      const sets = [];
      const values = [];
      if (body.status !== undefined) {
        values.push(body.status);
        sets.push(`status = $${values.length}`);
      }
      if (body.assignee !== undefined) {
        values.push(body.assignee);
        sets.push(`assignee = $${values.length}`);
      }
      sets.push('updated_at = now()');
      values.push(ticketId);
      const { rows: updated } = await tx.query(`UPDATE tickets SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values);
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'ticket.update',
          targetType: 'ticket',
          targetId: ticket.ticket_no,
          detail: { ticket_id: ticketId, changed: Object.keys(body) },
        },
        tx,
      );
      return { ticket: updated[0], auditId };
    });

    return reply.send({ ok: true, ticket: ticketView(result.ticket), audit_id: result.auditId });
  });
}
