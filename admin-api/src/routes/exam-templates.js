/**
 * routes/exam-templates.js — 试卷模板（docs/02 v1.8 §6.5、docs/16 §4.2/§4.6）。
 * 总分必须 100 且可被题数整除（10 题×10 分）；通过线 60；发布/灰度/归档；写操作审计。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const GRADE = z.string().regex(/^[A-Za-z0-9_-]{1,16}$/, 'grade must be 1-16 chars [A-Za-z0-9_-]');
const SUBJECT = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/, 'subject must be 1-32 chars [A-Za-z0-9_-]');

const configSchema = z
  .object({
    question_count: z.number().int().min(1).max(50).default(10),
    total_score: z.number().int().min(1).max(1000).default(100),
    pass_score: z.number().int().min(0).max(1000).default(60),
    duration_sec: z.number().int().min(60).max(7200).default(1800),
    cooldown_minutes: z.number().int().min(0).max(60).default(10),
    max_attempts_per_day: z.number().int().min(1).max(20).default(3),
    difficulty_mix: z.record(z.string().regex(/^[1-5]$/), z.number().int().min(0).max(50)).optional(),
    knowledge_coverage: z.number().min(0).max(1).default(0.8),
  })
  .superRefine((value, ctx) => {
    if (value.total_score !== 100) ctx.addIssue({ code: 'custom', message: 'total_score must be 100' });
    if (value.total_score % value.question_count !== 0) ctx.addIssue({ code: 'custom', message: 'total_score must be divisible by question_count' });
    if (value.pass_score > value.total_score) ctx.addIssue({ code: 'custom', message: 'pass_score must be <= total_score' });
    if (value.difficulty_mix) {
      const sum = Object.values(value.difficulty_mix).reduce((total, count) => total + count, 0);
      if (sum > value.question_count) ctx.addIssue({ code: 'custom', message: 'difficulty_mix sum must be <= question_count' });
    }
  });

const createSchema = z.object({ name: z.string().min(1).max(64), grade: GRADE, subject: SUBJECT, config: configSchema });
const patchSchema = z
  .object({
    name: z.string().min(1).max(64).optional(),
    // A10：模板编辑表单含年级/学科，PATCH 不得静默丢弃（草稿可改；已发布仍拒绝）
    grade: GRADE.optional(),
    subject: SUBJECT.optional(),
    config: configSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field required' });
const publishSchema = z.object({ gray_percent: z.number().int().min(0).max(100).default(100) });
const graySchema = z.object({ gray_percent: z.number().int().min(0).max(100) });

function templateView(row) {
  return {
    id: Number(row.id),
    name: row.name,
    grade: row.grade,
    subject: row.subject,
    config: row.config,
    version: row.version,
    status: row.status,
    gray_percent: row.gray_percent,
    published_at: row.published_at,
    created_by: row.created_by ? Number(row.created_by) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function registerExamTemplateRoutes(app, deps) {
  const { db, auth, audit, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/exam-templates', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(
      z.object({ grade: z.string().max(16).optional(), subject: z.string().max(32).optional(), status: z.enum(['draft', 'published', 'archived']).optional(), page: z.string().optional(), page_size: z.string().optional() }),
      request.query,
    );
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    for (const field of ['grade', 'subject', 'status']) {
      if (query[field]) {
        values.push(query[field]);
        where.push(`${field} = $${values.length}`);
      }
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM exam_templates ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT * FROM exam_templates ${whereSql} ORDER BY published_at DESC NULLS LAST, id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(templateView), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.get('/api/admin/exam-templates/:id', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:read')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_template_id' });
    const { rows } = await db.query('SELECT * FROM exam_templates WHERE id = $1', [id]);
    if (!rows[0]) throw new AppError(404, 'template_not_found');
    return reply.send({ ok: true, template: templateView(rows[0]) });
  });

  app.post('/api/admin/exam-templates', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(createSchema, request.body);
    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO exam_templates (name, grade, subject, config, version, status, gray_percent, created_by)
         VALUES ($1,$2,$3,$4::jsonb,1,'draft',0,$5) RETURNING *`,
        [body.name, body.grade, body.subject, JSON.stringify(body.config), request.admin.id],
      );
      const auditId = await audit.write(
        { ...actor(request), action: 'exam.template.create', targetType: 'exam_template', targetId: String(rows[0].id), detail: { name: body.name, grade: body.grade, subject: body.subject, config: body.config } },
        tx,
      );
      return { template: rows[0], auditId };
    });
    logger.info({ event: 'exam.template.create', id: Number(result.template.id) }, 'exam template created');
    return reply.code(201).send({ ok: true, template: templateView(result.template), audit_id: result.auditId });
  });

  app.patch('/api/admin/exam-templates/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_template_id' });
    const body = parseBody(patchSchema, request.body);
    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM exam_templates WHERE id = $1 FOR UPDATE', [id]);
      const current = rows[0];
      if (!current) throw new AppError(404, 'template_not_found');
      if (current.status === 'published') throw new AppError(400, 'template_published', { message: 'cannot_edit_published_template' });
      const sets = [];
      const values = [];
      if (body.name !== undefined) {
        values.push(body.name);
        sets.push(`name = $${values.length}`);
      }
      if (body.grade !== undefined) {
        values.push(body.grade);
        sets.push(`grade = $${values.length}`);
      }
      if (body.subject !== undefined) {
        values.push(body.subject);
        sets.push(`subject = $${values.length}`);
      }
      if (body.config !== undefined) {
        values.push(JSON.stringify(body.config));
        sets.push(`config = $${values.length}::jsonb`);
      }
      sets.push('updated_at = now()');
      values.push(id);
      const { rows: updated } = await tx.query(`UPDATE exam_templates SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values);
      const auditId = await audit.write(
        { ...actor(request), action: 'exam.template.update', targetType: 'exam_template', targetId: String(id), detail: { changed: Object.keys(body) } },
        tx,
      );
      return { template: updated[0], auditId };
    });
    return reply.send({ ok: true, template: templateView(result.template), audit_id: result.auditId });
  });

  app.post('/api/admin/exam-templates/:id/publish', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_template_id' });
    const body = parseBody(publishSchema, request.body ?? {});
    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM exam_templates WHERE id = $1 FOR UPDATE', [id]);
      if (!rows[0]) throw new AppError(404, 'template_not_found');
      const nextVersion = rows[0].status === 'archived' ? rows[0].version + 1 : rows[0].version;
      const { rows: updated } = await tx.query(
        "UPDATE exam_templates SET status = 'published', version = $1, gray_percent = $2, published_at = now(), updated_at = now() WHERE id = $3 RETURNING *",
        [nextVersion, body.gray_percent, id],
      );
      const auditId = await audit.write(
        { ...actor(request), action: 'exam.template.publish', targetType: 'exam_template', targetId: String(id), detail: { version: nextVersion, gray_percent: body.gray_percent } },
        tx,
      );
      return { template: updated[0], auditId };
    });
    logger.info({ event: 'exam.template.publish', id, version: result.template.version, gray: result.template.gray_percent }, 'exam template published');
    return reply.send({ ok: true, template: templateView(result.template), audit_id: result.auditId });
  });

  app.post('/api/admin/exam-templates/:id/gray', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_template_id' });
    const body = parseBody(graySchema, request.body);
    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query("UPDATE exam_templates SET gray_percent = $1, updated_at = now() WHERE id = $2 AND status = 'published' RETURNING *", [body.gray_percent, id]);
      if (!rows[0]) {
        const exists = await tx.query('SELECT 1 FROM exam_templates WHERE id = $1', [id]);
        if (exists.rows.length === 0) throw new AppError(404, 'template_not_found');
        throw new AppError(400, 'template_not_published');
      }
      const auditId = await audit.write(
        { ...actor(request), action: 'exam.template.gray', targetType: 'exam_template', targetId: String(id), detail: { gray_percent: body.gray_percent } },
        tx,
      );
      return { template: rows[0], auditId };
    });
    return reply.send({ ok: true, template: templateView(result.template), audit_id: result.auditId });
  });

  app.post('/api/admin/exam-templates/:id/archive', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_template_id' });
    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query("UPDATE exam_templates SET status = 'archived', updated_at = now() WHERE id = $1 RETURNING *", [id]);
      if (!rows[0]) throw new AppError(404, 'template_not_found');
      const auditId = await audit.write({ ...actor(request), action: 'exam.template.archive', targetType: 'exam_template', targetId: String(id) }, tx);
      return { template: rows[0], auditId };
    });
    return reply.send({ ok: true, template: templateView(result.template), audit_id: result.auditId });
  });
}
