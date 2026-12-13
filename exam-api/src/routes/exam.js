/**
 * routes/exam.js — 设备侧试卷接口（docs/02 v1.8 §6.5）。
 * GET  /api/exam/papers/current  设备 JWT → 组卷下发（questions 无答案 + answers_cipher）
 * POST /api/exam/results         设备 JWT → 记录浏览器判分结果（幂等；云端不重判）
 */

import { z } from 'zod';

import { AppError } from '../db.js';
import { generatePaper, recordResult } from '../paper.js';

const currentQuerySchema = z.object({
  grade: z.string().max(16).optional(),
  subject: z.string().max(32).optional(),
});

const resultSchema = z.object({
  paper_id: z.string().min(1).max(64),
  score: z.number().int().min(0).max(100),
  answers_hash: z.string().max(128).optional(),
  passed: z.boolean().optional(),
  duration_ms: z.number().int().min(0).max(24 * 3600 * 1000).optional(),
  paper_token: z.string().min(16).max(128),
  attempt_uid: z.string().max(64).optional(),
});

function parse(schema, input) {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ');
    throw new AppError(400, 'invalid_request', { message });
  }
  return parsed.data;
}

export function registerExamRoutes(app, deps) {
  const { db, config, deviceAuth } = deps;

  app.get('/api/exam/papers/current', { preHandler: [deviceAuth.requireDevice] }, async (request, reply) => {
    const query = parse(currentQuerySchema, request.query);
    const paper = await generatePaper(db, {
      deviceId: request.deviceId,
      grade: query.grade,
      subject: query.subject,
      config,
    });
    return reply.header('cache-control', 'no-store').send(paper);
  });

  app.post('/api/exam/results', { preHandler: [deviceAuth.requireDevice] }, async (request, reply) => {
    const body = parse(resultSchema, request.body);
    const result = await recordResult(db, { deviceId: request.deviceId, body });
    return reply.code(result.idempotent ? 200 : 201).send(result);
  });
}
