/**
 * routes/exam-records.js — 试卷/考试记录查询与 CSV 导出（docs/02 v1.8 §6.5、docs/16 §4.6）。
 * 安全：任何响应/导出都不含答案（papers 不返回 answers_cipher 与 question.answer）。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { csvCell, parsePagination, parseQuery } from './helpers.js';

const STATUS = ['issued', 'submitted', 'expired', 'void'];

function parseDate(value, field) {
  if (value === undefined) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AppError(400, 'invalid_request', { message: `${field}_must_be_iso_datetime` });
  return date;
}

function paperListView(row) {
  return {
    paper_uid: row.paper_uid,
    template_id: Number(row.template_id),
    template_version: row.template_version,
    device_id: row.device_id,
    family_id: row.family_id,
    grade: row.grade,
    subject: row.subject,
    status: row.status,
    total_score: row.total_score,
    pass_score: row.pass_score,
    duration_sec: row.duration_sec,
    question_count: row.question_count === undefined ? undefined : Number(row.question_count),
    issued_at: row.issued_at,
    expires_at: row.expires_at,
    submitted_at: row.submitted_at,
  };
}

function attemptView(row) {
  return {
    id: Number(row.id),
    paper_uid: row.paper_uid,
    device_id: row.device_id,
    family_id: row.family_id,
    grade: row.grade,
    subject: row.subject,
    score: row.score,
    passed: row.passed,
    answers_hash: row.answers_hash,
    duration_ms: row.duration_ms,
    source: row.source,
    submitted_at: row.submitted_at,
  };
}

export function registerExamRecordsRoutes(app, deps) {
  const { db, auth } = deps;
  const { requireAdmin } = auth;

  app.get('/api/admin/exam-papers', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(
      z.object({
        device_id: z.string().max(64).optional(),
        family_id: z.string().max(64).optional(),
        status: z.enum(STATUS).optional(),
        from: z.string().max(40).optional(),
        to: z.string().max(40).optional(),
        page: z.string().optional(),
        page_size: z.string().optional(),
      }),
      request.query,
    );
    const { page, pageSize, offset } = parsePagination(query);
    const from = parseDate(query.from, 'from');
    const to = parseDate(query.to, 'to');
    const where = [];
    const values = [];
    if (query.device_id) {
      values.push(query.device_id);
      where.push(`device_id = $${values.length}`);
    }
    if (query.family_id) {
      values.push(query.family_id);
      where.push(`family_id = $${values.length}`);
    }
    if (query.status) {
      values.push(query.status);
      where.push(`status = $${values.length}`);
    }
    if (from) {
      values.push(from);
      where.push(`issued_at >= $${values.length}`);
    }
    if (to) {
      values.push(to);
      where.push(`issued_at <= $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM exam_papers ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT paper_uid, template_id, template_version, device_id, family_id, grade, subject, status,
              total_score, pass_score, duration_sec, issued_at, expires_at, submitted_at,
              jsonb_array_length(questions_json) AS question_count
         FROM exam_papers ${whereSql}
        ORDER BY issued_at DESC, id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(paperListView), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.get('/api/admin/exam-papers/:id', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:read')) throw new AppError(403, 'forbidden');
    const paperUid = String(request.params.id);
    const { rows } = await db.query(
      `SELECT paper_uid, template_id, template_version, device_id, family_id, grade, subject, status,
              total_score, pass_score, duration_sec, issued_at, expires_at, submitted_at, questions_json
         FROM exam_papers WHERE paper_uid = $1`,
      [paperUid],
    );
    if (!rows[0]) throw new AppError(404, 'exam_paper_not_found');
    // 明确剔除 answers_cipher（即使 DB 有，也不出现在管理端响应）
    const paper = rows[0];
    return reply.send({
      ok: true,
      paper: {
        ...paperListView({ ...paper, question_count: paper.questions_json?.length ?? 0 }),
        questions: (paper.questions_json ?? []).map((question) => ({
          id: question.id,
          score: question.score,
          type: question.type,
          stem: question.stem,
          options: question.options ?? null,
          knowledge_points: question.knowledge_points ?? [],
        })),
      },
    });
  });

  app.get('/api/admin/exam-papers/export', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(
      z.object({
        device_id: z.string().max(64).optional(),
        family_id: z.string().max(64).optional(),
        status: z.enum(STATUS).optional(),
        from: z.string().max(40).optional(),
        to: z.string().max(40).optional(),
      }),
      request.query,
    );
    const from = parseDate(query.from, 'from');
    const to = parseDate(query.to, 'to');
    const where = [];
    const values = [];
    for (const [column, value] of [['device_id', query.device_id], ['family_id', query.family_id], ['status', query.status]]) {
      if (value) {
        values.push(value);
        where.push(`${column} = $${values.length}`);
      }
    }
    if (from) {
      values.push(from);
      where.push(`issued_at >= $${values.length}`);
    }
    if (to) {
      values.push(to);
      where.push(`issued_at <= $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await db.query(
      `SELECT paper_uid, device_id, family_id, grade, subject, status, total_score, pass_score, duration_sec,
              issued_at, expires_at, submitted_at,
              (SELECT string_agg(question->>'id', '|') FROM jsonb_array_elements(questions_json) AS question) AS question_ids
         FROM exam_papers ${whereSql} ORDER BY issued_at DESC, id DESC`,
      values,
    );
    const header = ['paper_uid', 'device_id', 'family_id', 'grade', 'subject', 'status', 'total_score', 'pass_score', 'duration_sec', 'issued_at', 'expires_at', 'submitted_at', 'question_ids'];
    const lines = [header.join(',')];
    for (const row of rows) lines.push(header.map((field) => csvCell(row[field] instanceof Date ? row[field].toISOString() : row[field])).join(','));
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="exam-papers.csv"')
      .send(`${lines.join('\n')}\n`);
  });

  app.get('/api/admin/exam-attempts', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(
      z.object({
        device_id: z.string().max(64).optional(),
        family_id: z.string().max(64).optional(),
        passed: z.enum(['true', 'false']).optional(),
        grade: z.string().max(16).optional(),
        subject: z.string().max(32).optional(),
        from: z.string().max(40).optional(),
        to: z.string().max(40).optional(),
        page: z.string().optional(),
        page_size: z.string().optional(),
      }),
      request.query,
    );
    const { page, pageSize, offset } = parsePagination(query);
    const from = parseDate(query.from, 'from');
    const to = parseDate(query.to, 'to');
    const where = [];
    const values = [];
    for (const [alias, column, value] of [
      ['a', 'device_id', query.device_id],
      ['a', 'family_id', query.family_id],
      ['p', 'grade', query.grade],
      ['p', 'subject', query.subject],
    ]) {
      if (value) {
        values.push(value);
        where.push(`${alias}.${column} = $${values.length}`);
      }
    }
    if (query.passed) {
      values.push(query.passed === 'true');
      where.push(`a.passed = $${values.length}`);
    }
    if (from) {
      values.push(from);
      where.push(`a.submitted_at >= $${values.length}`);
    }
    if (to) {
      values.push(to);
      where.push(`a.submitted_at <= $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM exam_attempts a JOIN exam_papers p ON p.id = a.paper_id ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT a.*, p.paper_uid, p.grade, p.subject
         FROM exam_attempts a JOIN exam_papers p ON p.id = a.paper_id
         ${whereSql}
        ORDER BY a.submitted_at DESC, a.id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(attemptView), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.get('/api/admin/exam-attempts/export', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'exam:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(
      z.object({
        device_id: z.string().max(64).optional(),
        family_id: z.string().max(64).optional(),
        passed: z.enum(['true', 'false']).optional(),
        // A09：导出与列表筛选同口径（前端已传 grade/subject）
        grade: z.string().max(16).optional(),
        subject: z.string().max(32).optional(),
        from: z.string().max(40).optional(),
        to: z.string().max(40).optional(),
      }),
      request.query,
    );
    const from = parseDate(query.from, 'from');
    const to = parseDate(query.to, 'to');
    const where = [];
    const values = [];
    for (const [column, value] of [
      ['a.device_id', query.device_id],
      ['a.family_id', query.family_id],
      ['p.grade', query.grade],
      ['p.subject', query.subject],
    ]) {
      if (value) {
        values.push(value);
        where.push(`${column} = $${values.length}`);
      }
    }
    if (query.passed) {
      values.push(query.passed === 'true');
      where.push(`a.passed = $${values.length}`);
    }
    if (from) {
      values.push(from);
      where.push(`a.submitted_at >= $${values.length}`);
    }
    if (to) {
      values.push(to);
      where.push(`a.submitted_at <= $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await db.query(
      `SELECT a.paper_id, p.paper_uid, a.device_id, a.family_id, p.grade, p.subject,
              a.score, a.passed, a.answers_hash, a.duration_ms, a.source, a.submitted_at
         FROM exam_attempts a JOIN exam_papers p ON p.id = a.paper_id
         ${whereSql} ORDER BY a.submitted_at DESC, a.id DESC`,
      values,
    );
    const header = ['paper_uid', 'device_id', 'family_id', 'grade', 'subject', 'score', 'passed', 'answers_hash', 'duration_ms', 'source', 'submitted_at'];
    const lines = [header.join(',')];
    for (const row of rows) lines.push(header.map((field) => csvCell(row[field] instanceof Date ? row[field].toISOString() : row[field])).join(','));
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="exam-attempts.csv"')
      .send(`${lines.join('\n')}\n`);
  });
}
