/**
 * seed.js — exam-api 本地 dev/验收种子（幂等；不含真实密钥）。
 * 只写 devices/parents（占位 hash）+ question_bank 20 题 + exam_templates 1 个已发布模板。
 */

import { createHash } from 'node:crypto';

const GRADE = 'g5';
const SUBJECT = 'math';
const PLACEHOLDER_HASH = 'seed-placeholder-not-a-real-credential';

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

const DIFFICULTY_MIX = [
  { difficulty: 1, count: 3 },
  { difficulty: 2, count: 4 },
  { difficulty: 3, count: 4 },
  { difficulty: 4, count: 4 },
  { difficulty: 5, count: 5 },
];

function buildQuestions() {
  const questions = [];
  let index = 0;
  for (const { difficulty, count } of DIFFICULTY_MIX) {
    for (let i = 0; i < count; i += 1) {
      index += 1;
      questions.push({
        grade: GRADE,
        subject: SUBJECT,
        difficulty,
        knowledge_points: [`kp-${String.fromCharCode(65 + ((index - 1) % 10))}`, `meta-${Math.ceil(index / 5)}`],
        type: 'single',
        stem: `演示题 ${index}：${index} + ${index} = ?`,
        options: ['0', String(index * 2), String(index + 1), String(index * 3)],
        answer: { correct: 1 },
        explain: `演示题 ${index} 解析（仅服务端）`,
        status: 'published',
        content_hash: sha256Hex(`${GRADE}|${SUBJECT}|演示题 ${index}：${index} + ${index} = ?`),
      });
    }
  }
  return questions;
}

/**
 * @param {{query: Function}} db
 * @param {{logger?: object, deviceId?: string, parentId?: string}} [options]
 */
export async function seedExamDemo(db, { logger = console, deviceId = 'KIDS-EXAM01', parentId = 'u001' } = {}) {
  await db.query(
    `INSERT INTO parents (user_id, password_hash, status) VALUES ($1, $2, 'active') ON CONFLICT (user_id) DO NOTHING`,
    [parentId, PLACEHOLDER_HASH],
  );
  await db.query(
    `INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at, status, model, fw_version)
     VALUES ($1, $2, $3, $4, now(), 'active', 'KIDS-R1', '1.2.5')
     ON CONFLICT (device_id) DO NOTHING`,
    [deviceId, PLACEHOLDER_HASH, PLACEHOLDER_HASH, parentId],
  );

  let inserted = 0;
  for (const question of buildQuestions()) {
    const { rowCount } = await db.query(
      `INSERT INTO question_bank (grade, subject, difficulty, knowledge_points, type, stem, options, answer, explain, status, content_hash)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11)
       ON CONFLICT (grade, subject, content_hash) DO NOTHING`,
      [
        question.grade, question.subject, question.difficulty, JSON.stringify(question.knowledge_points),
        question.type, question.stem, JSON.stringify(question.options), JSON.stringify(question.answer),
        question.explain, question.status, question.content_hash,
      ],
    );
    inserted += rowCount > 0 ? 1 : 0;
  }

  const config = {
    question_count: 10,
    total_score: 100,
    pass_score: 60,
    duration_sec: 1800,
    cooldown_minutes: 10,
    max_attempts_per_day: 3,
    difficulty_mix: { 1: 2, 2: 3, 3: 3, 4: 2, 5: 0 },
    knowledge_coverage: 0.8,
  };
  await db.query(
    `INSERT INTO exam_templates (name, grade, subject, config, version, status, gray_percent, published_at)
     VALUES ('g5-math-default', $1, $2, $3::jsonb, 1, 'published', 100, now())
     ON CONFLICT (name, version) DO UPDATE SET config = EXCLUDED.config, status = 'published', gray_percent = 100, published_at = COALESCE(exam_templates.published_at, now())`,
    [GRADE, SUBJECT, JSON.stringify(config)],
  );

  const template = await db.query("SELECT id, version FROM exam_templates WHERE name = 'g5-math-default' AND version = 1");
  const info = {
    deviceId,
    parentId,
    grade: GRADE,
    subject: SUBJECT,
    templateId: Number(template.rows[0].id),
    templateVersion: template.rows[0].version,
    questionsInserted: inserted,
  };
  if (logger && typeof logger.info === 'function') logger.info({ event: 'exam_seed_done', ...info }, 'exam demo seed done');
  return info;
}
