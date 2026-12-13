/**
 * routes/exam-question-bank.js — 题库（docs/02 v1.8 §6.5、docs/16 §4.6）。
 * 答案仅管理端可见；设备下发/任何导出不得含明文答案。写操作全部 admin_audit。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parseCsv, parsePagination, parseQuery, sha256Hex } from './helpers.js';

const GRADE = z.string().regex(/^[A-Za-z0-9_-]{1,16}$/, 'grade must be 1-16 chars [A-Za-z0-9_-]');
const SUBJECT = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/, 'subject must be 1-32 chars [A-Za-z0-9_-]');
const TYPES = ['single', 'multi', 'judge'];
const STATUS = ['draft', 'published', 'archived'];

const listQuerySchema = z.object({
  grade: z.string().max(16).optional(),
  subject: z.string().max(32).optional(),
  difficulty: z.string().optional(),
  type: z.enum(TYPES).optional(),
  status: z.enum(STATUS).optional(),
  q: z.string().max(120).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const questionSchema = z.object({
  grade: GRADE,
  subject: SUBJECT,
  difficulty: z.number().int().min(1).max(5).default(2),
  knowledge_points: z.array(z.string().min(1).max(64)).max(20).default([]),
  type: z.enum(TYPES),
  stem: z.string().min(1).max(2000),
  options: z.array(z.string().max(200)).max(10).optional(),
  answer: z.unknown().refine((value) => value !== undefined, { message: 'answer is required' }),
  explain: z.string().max(2000).optional(),
  status: z.enum(STATUS).default('draft'),
});

const patchSchema = questionSchema.partial().refine((value) => Object.keys(value).length > 0, {
  message: 'at least one field required',
});

const importSchema = z.object({
  format: z.enum(['json', 'csv']),
  items: z.array(z.record(z.string(), z.unknown())).max(500).optional(),
  data: z.string().max(512 * 1024).optional(),
});

function contentHash(grade, subject, stem) {
  return sha256Hex(`${grade}|${subject}|${String(stem).trim()}`);
}

function questionView(row, { includeAnswer = true } = {}) {
  const view = {
    id: Number(row.id),
    grade: row.grade,
    subject: row.subject,
    difficulty: row.difficulty,
    knowledge_points: row.knowledge_points ?? [],
    type: row.type,
    stem: row.stem,
    options: row.options ?? null,
    explain: row.explain ?? null,
    status: row.status,
    content_hash: row.content_hash,
    created_by: row.created_by ? Number(row.created_by) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (includeAnswer) view.answer = row.answer ?? null;
  return view;
}

function normalizeQuestionInput(input) {
  const parsed = questionSchema.parse(input);
  return {
    ...parsed,
    content_hash: contentHash(parsed.grade, parsed.subject, parsed.stem),
  };
}

export function registerQuestionBankRoutes(app, deps) {
  const { db, auth, audit, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/question-bank', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.grade) {
      values.push(query.grade);
      where.push(`grade = $${values.length}`);
    }
    if (query.subject) {
      values.push(query.subject);
      where.push(`subject = $${values.length}`);
    }
    if (query.difficulty) {
      const difficulty = Number(query.difficulty);
      if (!Number.isInteger(difficulty) || difficulty < 1 || difficulty > 5) throw new AppError(400, 'invalid_request', { message: 'invalid_difficulty' });
      values.push(difficulty);
      where.push(`difficulty = $${values.length}`);
    }
    if (query.type) {
      values.push(query.type);
      where.push(`type = $${values.length}`);
    }
    if (query.status) {
      values.push(query.status);
      where.push(`status = $${values.length}`);
    }
    if (query.q) {
      values.push(`%${query.q}%`);
      where.push(`stem ILIKE $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM question_bank ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT * FROM question_bank ${whereSql} ORDER BY id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map((row) => questionView(row, { includeAnswer: false })), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.get('/api/admin/question-bank/:id', { preHandler: [requireAdmin] }, async (request, reply) => {
    // 详情含答案/解析：仅写权限角色可见（列表不含答案，exam:read 可看列表）
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_question_id' });
    const { rows } = await db.query('SELECT * FROM question_bank WHERE id = $1', [id]);
    if (!rows[0]) throw new AppError(404, 'question_not_found');
    return reply.send({ ok: true, question: questionView(rows[0]) });
  });

  app.post('/api/admin/question-bank', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const body = normalizeQuestionInput(parseBody(questionSchema, request.body));
    try {
      const result = await db.withTransaction(async (tx) => {
        const { rows } = await tx.query(
          `INSERT INTO question_bank (grade, subject, difficulty, knowledge_points, type, stem, options, answer, explain, status, content_hash, created_by)
           VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12) RETURNING *`,
          [
            body.grade, body.subject, body.difficulty, JSON.stringify(body.knowledge_points), body.type, body.stem,
            body.options === undefined ? null : JSON.stringify(body.options), JSON.stringify(body.answer), body.explain ?? null,
            body.status, body.content_hash, request.admin.id,
          ],
        );
        const auditId = await audit.write(
          { ...actor(request), action: 'exam.question.create', targetType: 'question', targetId: String(rows[0].id), detail: { grade: body.grade, subject: body.subject, type: body.type, status: body.status } },
          tx,
        );
        return { question: rows[0], auditId };
      });
      return reply.code(201).send({ ok: true, question: questionView(result.question), audit_id: result.auditId });
    } catch (error) {
      if (error && error.causeCode === '23505') throw new AppError(409, 'conflict', { message: 'question_content_exists' });
      throw error;
    }
  });

  app.patch('/api/admin/question-bank/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_question_id' });
    const body = parseBody(patchSchema, request.body);

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM question_bank WHERE id = $1 FOR UPDATE', [id]);
      const current = rows[0];
      if (!current) throw new AppError(404, 'question_not_found');
      const next = { ...current, ...body };
      const sets = [];
      const values = [];
      const assign = (column, value, cast = '') => {
        values.push(value);
        sets.push(`${column} = $${values.length}${cast}`);
      };
      for (const field of ['grade', 'subject', 'difficulty', 'type', 'stem', 'explain', 'status']) {
        if (body[field] !== undefined) assign(field, body[field]);
      }
      if (body.options !== undefined) assign('options', body.options === null ? null : JSON.stringify(body.options), '::jsonb');
      if (body.answer !== undefined) assign('answer', JSON.stringify(body.answer), '::jsonb');
      if (body.knowledge_points !== undefined) assign('knowledge_points', JSON.stringify(body.knowledge_points), '::jsonb');
      if (body.grade !== undefined || body.subject !== undefined || body.stem !== undefined) {
        assign('content_hash', contentHash(next.grade, next.subject, next.stem));
      }
      sets.push('updated_at = now()');
      values.push(id);
      const { rows: updated } = await tx.query(`UPDATE question_bank SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values);
      const auditId = await audit.write(
        { ...actor(request), action: 'exam.question.update', targetType: 'question', targetId: String(id), detail: { changed: Object.keys(body) } },
        tx,
      );
      return { question: updated[0], auditId };
    });
    return reply.send({ ok: true, question: questionView(result.question), audit_id: result.auditId });
  });

  app.delete('/api/admin/question-bank/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_question_id' });
    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query("UPDATE question_bank SET status = 'archived', updated_at = now() WHERE id = $1 RETURNING id", [id]);
      if (!rows[0]) throw new AppError(404, 'question_not_found');
      const auditId = await audit.write({ ...actor(request), action: 'exam.question.archive', targetType: 'question', targetId: String(id) }, tx);
      return { auditId };
    });
    return reply.send({ ok: true, archived: true, audit_id: result.auditId });
  });

  app.post('/api/admin/question-bank/import', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(importSchema, request.body);
    let rawItems;
    if (body.format === 'json') {
      if (!Array.isArray(body.items)) throw new AppError(400, 'invalid_request', { message: 'items_required_for_json_import' });
      rawItems = body.items;
    } else {
      if (typeof body.data !== 'string') throw new AppError(400, 'invalid_request', { message: 'data_required_for_csv_import' });
      rawItems = parseCsv(body.data).map((row) => {
        const parsed = { ...row };
        for (const field of ['options', 'answer', 'knowledge_points']) {
          if (typeof parsed[field] === 'string' && parsed[field].trim().length > 0) {
            try {
              parsed[field] = JSON.parse(parsed[field]);
            } catch {
              // 保留原字符串让后续校验报错
            }
          }
        }
        if (typeof parsed.difficulty === 'string' && /^\d+$/.test(parsed.difficulty.trim())) parsed.difficulty = Number(parsed.difficulty);
        return parsed;
      });
    }
    if (rawItems.length > 500) throw new AppError(400, 'invalid_request', { message: 'import_max_500' });

    const errors = [];
    const accepted = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      try {
        accepted.push(normalizeQuestionInput(rawItems[i]));
      } catch (error) {
        const message = error && error.issues ? error.issues.map((issue) => `${issue.path.join('.') || 'row'}: ${issue.message}`).join('; ') : 'invalid_question';
        errors.push({ row: rawItems[i].__row ?? i + 2, error: message.slice(0, 200) });
      }
    }

    let imported = 0;
    let skipped = 0;
    await db.withTransaction(async (tx) => {
      for (const item of accepted) {
        const { rowCount } = await tx.query(
          `INSERT INTO question_bank (grade, subject, difficulty, knowledge_points, type, stem, options, answer, explain, status, content_hash, created_by)
           VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12)
           ON CONFLICT (grade, subject, content_hash) DO NOTHING`,
          [
            item.grade, item.subject, item.difficulty, JSON.stringify(item.knowledge_points), item.type, item.stem,
            item.options === undefined ? null : JSON.stringify(item.options), JSON.stringify(item.answer), item.explain ?? null,
            item.status, item.content_hash, request.admin.id,
          ],
        );
        if (rowCount > 0) imported += 1;
        else skipped += 1;
      }
      await audit.write(
        { ...actor(request), action: 'exam.question.import', targetType: 'question_batch', detail: { format: body.format, received: rawItems.length, imported, skipped, errors: errors.length } },
        tx,
      );
    });
    logger.info({ event: 'exam.question.import', format: body.format, imported, skipped, errors: errors.length }, 'question bank imported');
    return reply.send({ ok: true, received: rawItems.length, imported, skipped, errors: errors.slice(0, 20), error_count: errors.length });
  });
}
