/**
 * routes/content.js — 内容中心（docs/15 §2.2）。
 * 列表不返回完整 payload（只给 payload_size）；详情含 payload；payload JSON 字符串 ≤65536 字节；
 * 发布互斥：同一 type 仅一个 published，发布时自动归档其他 published；归档后允许重新发布。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const CONTENT_TYPES = ['quiz', 'app_catalog', 'template'];
const STATUS_SCHEMA = z.enum(['draft', 'published', 'archived']);
const VERSION_SCHEMA = z.string().regex(/^[0-9A-Za-z._-]{1,32}$/, 'version must be 1-32 chars [0-9A-Za-z._-]');
const MAX_PAYLOAD_BYTES = 65536; // A23：UTF-8 字节（与 payload_size=octet_length 同口径）

const listQuerySchema = z.object({
  type: z.enum(CONTENT_TYPES).optional(),
  status: STATUS_SCHEMA.optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const createSchema = z.object({
  type: z.enum(CONTENT_TYPES),
  version: VERSION_SCHEMA,
  payload: z.unknown(),
  status: STATUS_SCHEMA.default('draft'),
});

const patchSchema = z
  .object({
    status: STATUS_SCHEMA.optional(),
    payload: z.unknown().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field required' });

/**
 * A23：payload 上限按 UTF-8 字节，且与列表/详情 payload_size（octet_length(payload::text)）同一口径：
 * 用 PostgreSQL 对 jsonb 的规范化文本长度校验（jsonb 会在键后加空格，不能用 JSON.stringify 字符数近似）。
 */
async function assertPayloadSize(db, payload) {
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new AppError(400, 'invalid_payload', { message: 'payload must be JSON serializable' });
  }
  if (serialized === undefined) throw new AppError(400, 'invalid_payload', { message: 'payload must be JSON serializable' });
  const { rows } = await db.query('SELECT octet_length($1::jsonb::text)::int AS size', [serialized]);
  const payloadSize = Number(rows[0].size ?? 0);
  if (payloadSize > MAX_PAYLOAD_BYTES) {
    throw new AppError(400, 'payload_too_large', { message: `payload must be <= ${MAX_PAYLOAD_BYTES} bytes (UTF-8)` });
  }
  return payloadSize;
}

function contentListItem(row) {
  return {
    id: Number(row.id),
    type: row.type,
    version: row.version,
    status: row.status,
    payload_size: Number(row.payload_size ?? 0),
    created_by: row.created_by ? Number(row.created_by) : null,
    created_at: row.created_at,
    published_at: row.published_at,
  };
}

function contentDetail(row) {
  return { ...contentListItem(row), payload: row.payload };
}

export function registerContentRoutes(app, deps) {
  const { db, auth, audit, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/content', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'content:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.type) {
      values.push(query.type);
      where.push(`type = $${values.length}`);
    }
    if (query.status) {
      values.push(query.status);
      where.push(`status = $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM content_banks ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT id, type, version, status, created_by, created_at, published_at,
              octet_length(payload::text)::int AS payload_size
         FROM content_banks ${whereSql}
        ORDER BY created_at DESC, id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(contentListItem), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.get('/api/admin/content/:id', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'content:read')) throw new AppError(403, 'forbidden');
    const contentId = Number(request.params.id);
    if (!Number.isInteger(contentId) || contentId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_content_id' });
    const { rows } = await db.query(
      `SELECT id, type, version, status, payload, created_by, created_at, published_at,
              octet_length(payload::text)::int AS payload_size
         FROM content_banks WHERE id = $1`,
      [contentId],
    );
    if (!rows[0]) throw new AppError(404, 'content_not_found');
    return reply.send({ ok: true, content: contentDetail(rows[0]) });
  });

  app.post('/api/admin/content', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'content:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(createSchema, request.body);
    if (body.payload === undefined) throw new AppError(400, 'invalid_payload', { message: 'payload is required' });
    const payloadSize = await assertPayloadSize(db, body.payload);

    try {
      const result = await db.withTransaction(async (tx) => {
        let archived = 0;
        if (body.status === 'published') {
          const archivedResult = await tx.query(
            "UPDATE content_banks SET status = 'archived' WHERE type = $1 AND status = 'published'",
            [body.type],
          );
          archived = archivedResult.rowCount ?? 0;
        }
        const { rows } = await tx.query(
          `INSERT INTO content_banks (type, version, payload, status, created_by, published_at)
           VALUES ($1, $2, $3::jsonb, $4, $5, CASE WHEN $4 = 'published' THEN now() ELSE NULL END)
           RETURNING id, type, version, status, payload, created_by, created_at, published_at,
                     octet_length(payload::text)::int AS payload_size`,
          [body.type, body.version, JSON.stringify(body.payload), body.status, request.admin.id],
        );
        const auditId = await audit.write(
          {
            ...actor(request),
            action: 'content.create',
            targetType: 'content',
            targetId: String(rows[0].id),
            detail: { type: body.type, version: body.version, status: body.status, payload_size: payloadSize, archived_siblings: archived },
          },
          tx,
        );
        return { content: rows[0], auditId, archived };
      });
      logger.info({ event: 'content.create', id: Number(result.content.id), type: body.type, version: body.version, status: body.status }, 'content created');
      return reply.code(201).send({ ok: true, content: contentDetail(result.content), audit_id: result.auditId });
    } catch (error) {
      if (error && error.causeCode === '23505') throw new AppError(409, 'conflict', { message: 'content_type_version_exists' });
      throw error;
    }
  });

  app.patch('/api/admin/content/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'content:write')) throw new AppError(403, 'forbidden');
    const contentId = Number(request.params.id);
    if (!Number.isInteger(contentId) || contentId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_content_id' });
    const body = parseBody(patchSchema, request.body);
    const payloadSize = body.payload === undefined ? null : await assertPayloadSize(db, body.payload);

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM content_banks WHERE id = $1 FOR UPDATE', [contentId]);
      const current = rows[0];
      if (!current) throw new AppError(404, 'content_not_found');

      const nextStatus = body.status ?? current.status;
      let archived = 0;
      if (nextStatus === 'published') {
        const archivedResult = await tx.query(
          "UPDATE content_banks SET status = 'archived' WHERE type = $1 AND status = 'published' AND id <> $2",
          [current.type, contentId],
        );
        archived = archivedResult.rowCount ?? 0;
      }

      const sets = [];
      const values = [];
      if (body.status !== undefined) {
        values.push(body.status);
        sets.push(`status = $${values.length}`);
        if (body.status === 'published') sets.push('published_at = now()');
      }
      if (body.payload !== undefined) {
        values.push(JSON.stringify(body.payload));
        sets.push(`payload = $${values.length}::jsonb`);
      }
      values.push(contentId);
      const { rows: updated } = await tx.query(
        `UPDATE content_banks SET ${sets.join(', ')} WHERE id = $${values.length}
         RETURNING id, type, version, status, payload, created_by, created_at, published_at,
                   octet_length(payload::text)::int AS payload_size`,
        values,
      );
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'content.update',
          targetType: 'content',
          targetId: String(contentId),
          detail: { changed: Object.keys(body), status: nextStatus, archived_siblings: archived, ...(payloadSize === null ? {} : { payload_size: payloadSize }) },
        },
        tx,
      );
      return { content: updated[0], auditId, archived, previousStatus: current.status };
    });

    return reply.send({
      ok: true,
      content: contentDetail(result.content),
      audit_id: result.auditId,
      archived_siblings: result.archived,
    });
  });
}
