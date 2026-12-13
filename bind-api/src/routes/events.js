/**
 * routes/events.js — GET /api/events?since=&limit=（docs/02 v1.8 §6.5，家长 APP 事件补齐）。
 * 仅返回自己家庭设备的事件（owner 或 device_members）；无事件表新增，事件存 telemetry_raw(kind='event')。
 */

import { AppError } from '../errors.js';

const DEFAULT_SINCE_MS = 24 * 3600 * 1000;

export function registerEventRoutes(app, deps) {
  const { db, audit, logger } = deps;

  app.get('/api/events', { preHandler: deps.requireParent }, async (request, reply) => {
    const userId = request.parent.userId;
    const query = request.query ?? {};
    let since = new Date(Date.now() - DEFAULT_SINCE_MS);
    if (typeof query.since === 'string' && query.since.length > 0) {
      since = new Date(query.since);
      if (Number.isNaN(since.getTime())) throw new AppError(400, 'invalid_request', { message: 'since must be ISO datetime' });
    }
    const limitRaw = Number(query.limit ?? 100);
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 100;

    const { rows } = await db.query(
      `SELECT e.id, e.device_id, e.event_id, e.event_type, e.ts, e.payload, e.acked_at, ack.acked_at AS parent_acked_at
         FROM telemetry_raw e
        LEFT JOIN event_acks ack ON ack.event_id = e.event_id AND ack.user_id = $2
        WHERE e.kind = 'event' AND e.ts > $1
          AND EXISTS (
            SELECT 1 FROM devices d
             WHERE d.device_id = e.device_id
               AND (d.owner_user = $2 OR EXISTS (
                     SELECT 1 FROM device_members m WHERE m.device_id = d.device_id AND m.user_id = $2))
          )
        ORDER BY e.ts ASC, e.id ASC
        LIMIT $3`,
      [since, userId, limit + 1],
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;

    const events = pageRows.map((row) => ({
      event_id: row.event_id,
      device_id: row.device_id,
      type: row.event_type,
      ts: row.ts instanceof Date ? row.ts.toISOString() : row.ts,
      severity: row.payload && row.payload.severity ? row.payload.severity : 'info',
      data: row.payload && row.payload.data ? row.payload.data : {},
      acked: Boolean(row.acked_at) || Boolean(row.parent_acked_at),
    }));
    const nextSince = events.length > 0 ? events[events.length - 1].ts : since.toISOString();
    return reply.send({ events, next_since: nextSince, has_more: hasMore, limit, request_id: request.id });
  });

  /** POST /api/events/{event_id}/ack — 家长本人确认（幂等；event_acks 表；审计）。 */
  app.post('/api/events/:event_id/ack', { preHandler: deps.requireParent }, async (request, reply) => {
    const userId = request.parent.userId;
    const eventId = typeof request.params.event_id === 'string' ? request.params.event_id.slice(0, 128) : '';
    if (!eventId) throw new AppError(400, 'invalid_request', { message: 'event_id required' });
    const { rows } = await db.query(
      `SELECT e.event_id, e.device_id
         FROM telemetry_raw e
        WHERE e.kind = 'event' AND e.event_id = $1
          AND EXISTS (
            SELECT 1 FROM devices d
             WHERE d.device_id = e.device_id
               AND (d.owner_user = $2 OR EXISTS (
                     SELECT 1 FROM device_members m WHERE m.device_id = d.device_id AND m.user_id = $2))
          )
        ORDER BY e.ts DESC LIMIT 1`,
      [eventId, userId],
    );
    const event = rows[0];
    if (!event) throw new AppError(404, 'event_not_found');
    const inserted = await db.query(
      'INSERT INTO event_acks (event_id, device_id, user_id) VALUES ($1, $2, $3) ON CONFLICT (event_id, user_id) DO NOTHING RETURNING acked_at',
      [event.event_id, event.device_id, userId],
    );
    const idempotent = inserted.rows.length === 0;
    const ackedAt = inserted.rows[0] ? inserted.rows[0].acked_at : (await db.query('SELECT acked_at FROM event_acks WHERE event_id = $1 AND user_id = $2', [event.event_id, userId])).rows[0].acked_at;
    audit.writeBestEffort({
      actorType: 'parent',
      actorId: userId,
      action: 'events.ack',
      deviceId: event.device_id,
      result: 'allow',
      ip: request.ip,
      detail: { event_id: event.event_id, idempotent },
    });
    logger.info({ event: 'events.ack', user_id: userId, event_id: event.event_id, idempotent }, 'event acked by parent');
    return reply.send({
      ok: true,
      event_id: event.event_id,
      device_id: event.device_id,
      acked_at: ackedAt instanceof Date ? ackedAt.toISOString() : ackedAt,
      idempotent,
      request_id: request.id,
    });
  });
}
