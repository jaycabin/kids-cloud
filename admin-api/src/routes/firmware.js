/**
 * routes/firmware.js — 固件台账（docs/15 §2.1）。
 * 只管理元信息（version/model/sha256/url/release_notes/status），不存二进制。
 * 列表附带 ota_jobs_count；version+model 唯一（冲突 409）。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const VERSION_SCHEMA = z.string().regex(/^[0-9A-Za-z._-]{1,32}$/, 'version must be 1-32 chars [0-9A-Za-z._-]');
const MODEL_SCHEMA = z.string().regex(/^[0-9A-Za-z._-]{1,32}$/, 'model must be 1-32 chars [0-9A-Za-z._-]');
const SHA256_SCHEMA = z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex');
const STATUS_SCHEMA = z.enum(['draft', 'published', 'archived']);

const listQuerySchema = z.object({
  status: STATUS_SCHEMA.optional(),
  model: z.string().max(32).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const createSchema = z.object({
  version: VERSION_SCHEMA,
  model: MODEL_SCHEMA.default('all'),
  size_bytes: z.number().int().min(0).max(10 * 1024 * 1024 * 1024).optional(),
  sha256: SHA256_SCHEMA,
  url: z.string().max(512).optional(),
  release_notes: z.string().max(4000).default(''),
  status: STATUS_SCHEMA.default('draft'),
  // 离线签名（canonical: version\\nsha256\\nurl\\nmodel\\nmin_version\\n）
  signature: z.string().min(1).max(4096).optional(),
  min_version: VERSION_SCHEMA.optional(),
  channel: z.enum(['release', 'internal', 'staging']).default('release'),
});

const patchSchema = z
  .object({
    status: STATUS_SCHEMA.optional(),
    release_notes: z.string().max(4000).optional(),
    url: z.string().max(512).optional(),
    signature: z.string().min(1).max(4096).nullable().optional(),
    min_version: VERSION_SCHEMA.nullable().optional(),
    channel: z.enum(['release', 'internal', 'staging']).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field required' });

function firmwareView(row) {
  return {
    id: Number(row.id),
    version: row.version,
    model: row.model,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
    sha256: row.sha256,
    sha256_short: String(row.sha256).slice(0, 12),
    url: row.url,
    release_notes: row.release_notes,
    status: row.status,
    signature: row.signature ?? null,
    min_version: row.min_version ?? null,
    channel: row.channel ?? 'release',
    created_by: row.created_by ? Number(row.created_by) : null,
    created_at: row.created_at,
    ota_jobs_count: row.ota_jobs_count === undefined ? undefined : Number(row.ota_jobs_count),
  };
}

export function registerFirmwareRoutes(app, deps) {
  const { db, auth, audit, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/firmware', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'firmware:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.status) {
      values.push(query.status);
      where.push(`f.status = $${values.length}`);
    }
    if (query.model) {
      values.push(query.model);
      where.push(`f.model = $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM firmware f ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT f.*, (SELECT count(*)::int FROM ota_jobs j WHERE j.firmware_id = f.id) AS ota_jobs_count
         FROM firmware f ${whereSql}
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({
      ok: true,
      items: rows.map(firmwareView),
      total: totalResult.rows[0].total,
      page,
      page_size: pageSize,
    });
  });

  app.post('/api/admin/firmware', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'firmware:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(createSchema, request.body);
    try {
      const result = await db.withTransaction(async (tx) => {
        const { rows } = await tx.query(
          `INSERT INTO firmware (version, model, size_bytes, sha256, url, release_notes, status, created_by, signature, min_version, channel)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *, 0 AS ota_jobs_count`,
          [
            body.version,
            body.model,
            body.size_bytes ?? null,
            body.sha256,
            body.url ?? null,
            body.release_notes ?? '',
            body.status,
            request.admin.id,
            body.signature ?? null,
            body.min_version ?? null,
            body.channel,
          ],
        );
        const auditId = await audit.write(
          {
            ...actor(request),
            action: 'firmware.create',
            targetType: 'firmware',
            targetId: String(rows[0].id),
            detail: { version: body.version, model: body.model, sha256: body.sha256, status: body.status },
          },
          tx,
        );
        return { firmware: rows[0], auditId };
      });
      logger.info({ event: 'firmware.create', id: Number(result.firmware.id), version: body.version, model: body.model }, 'firmware created');
      return reply.code(201).send({ ok: true, firmware: firmwareView(result.firmware), audit_id: result.auditId });
    } catch (error) {
      if (error && error.causeCode === '23505') throw new AppError(409, 'conflict', { message: 'firmware_version_model_exists' });
      throw error;
    }
  });

  app.patch('/api/admin/firmware/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'firmware:write')) throw new AppError(403, 'forbidden');
    const firmwareId = Number(request.params.id);
    if (!Number.isInteger(firmwareId) || firmwareId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_firmware_id' });
    const body = parseBody(patchSchema, request.body);

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM firmware WHERE id = $1 FOR UPDATE', [firmwareId]);
      if (!rows[0]) throw new AppError(404, 'firmware_not_found');
      const sets = [];
      const values = [];
      if (body.status !== undefined) {
        values.push(body.status);
        sets.push(`status = $${values.length}`);
      }
      if (body.release_notes !== undefined) {
        values.push(body.release_notes);
        sets.push(`release_notes = $${values.length}`);
      }
      for (const field of ['url', 'signature', 'min_version', 'channel']) {
        if (body[field] !== undefined) {
          values.push(body[field]);
          sets.push(`${field} = $${values.length}`);
        }
      }
      values.push(firmwareId);
      const { rows: updated } = await tx.query(
        `UPDATE firmware SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *, 0 AS ota_jobs_count`,
        values,
      );
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'firmware.update',
          targetType: 'firmware',
          targetId: String(firmwareId),
          detail: { changed: Object.keys(body) },
        },
        tx,
      );
      return { firmware: updated[0], auditId };
    });
    return reply.send({ ok: true, firmware: firmwareView(result.firmware), audit_id: result.auditId });
  });
}
