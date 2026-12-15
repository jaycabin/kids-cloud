/**
 * test/helpers/harness.js — exam-api 集成测试装配（PGlite 真 schema + buildApp + 种子/JWT 工具）。
 */

import { fileURLToPath } from 'node:url';

import { pino } from 'pino';

import { buildApp } from '../../src/app.js';
import { issueDeviceToken } from '../../src/auth.js';
import { loadConfig } from '../../src/config.js';
import { createPgliteDb } from '../../src/db.js';

const CORE = fileURLToPath(new URL('../../../postgres/init/002_schema.sql', import.meta.url));
const ADMIN = fileURLToPath(new URL('../../../admin-api/sql/001_admin.sql', import.meta.url));
const V15 = fileURLToPath(new URL('../../../admin-api/sql/002_v15.sql', import.meta.url));
const EXAM = fileURLToPath(new URL('../../../admin-api/sql/003_exam.sql', import.meta.url));
const TELEMETRY = fileURLToPath(new URL('../../../admin-api/sql/004_telemetry.sql', import.meta.url));
const OTA_APPVER = fileURLToPath(new URL('../../../admin-api/sql/005_ota_appver.sql', import.meta.url));
const TELEMETRY_CATEGORIES = fileURLToPath(new URL('../../../admin-api/sql/006_telemetry_categories.sql', import.meta.url));
const PARENTS_NICKNAME = fileURLToPath(new URL('../../../admin-api/sql/007_parents_nickname.sql', import.meta.url));
const COMMAND_JOBS_OTA = fileURLToPath(new URL('../../../admin-api/sql/008_command_jobs_ota_job.sql', import.meta.url));
const REGISTER_RATE = fileURLToPath(new URL('../../../admin-api/sql/009_register_rate.sql', import.meta.url));

export const SCHEMA_FILES = [CORE, ADMIN, V15, EXAM, TELEMETRY, OTA_APPVER, TELEMETRY_CATEGORIES, PARENTS_NICKNAME, COMMAND_JOBS_OTA, REGISTER_RATE];
export const EXAM_SQL_PATH = EXAM;
export const TEST_ENV = Object.freeze({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DEVICE_JWT_SECRET: 'test-device-jwt-secret-0123456789abcdef0123456789abcdef',
  EXAM_DB_DRIVER: 'pglite',
  EXAM_RATE_LIMIT_PER_MINUTE: '1000',
});

export function testConfig(overrides = {}) {
  return loadConfig({ ...TEST_ENV, ...overrides });
}

export async function createTestApp({ config = testConfig() } = {}) {
  const db = await createPgliteDb({ schemaFiles: SCHEMA_FILES });
  const app = await buildApp({ config, db, logger: pino({ level: 'silent' }) });
  return { app, db, config };
}

export function mintDeviceToken(config, { deviceId = 'KIDS-EXAM01', audience = 'exam-api', scope = 'device', secVer = 1, ttlSeconds = 3600, secret } = {}) {
  return issueDeviceToken({ secret: secret ?? config.deviceJwtSecret, deviceId, audience, scope, secVer, ttlSeconds });
}

export function authHeaders(token) {
  return { authorization: `Bearer ${token}` };
}

/** 基础数据：家长 + 2 台已绑定设备（第二台用于限速测试）。 */
export async function seedBase(db, { parentId = 'u001', deviceId = 'KIDS-EXAM01', secondDeviceId = 'KIDS-EXAM02' } = {}) {
  const placeholder = 'seed-placeholder-not-a-real-credential';
  await db.query("INSERT INTO parents (user_id, password_hash, status) VALUES ($1, $2, 'active') ON CONFLICT (user_id) DO NOTHING", [parentId, placeholder]);
  for (const id of [deviceId, secondDeviceId]) {
    await db.query(
      `INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at, status, model, fw_version)
       VALUES ($1, $2, $3, $4, now(), 'active', 'KIDS-R1', '1.2.5') ON CONFLICT (device_id) DO NOTHING`,
      [id, placeholder, placeholder, parentId],
    );
  }
}

/** 生成题库（难度循环 1–5；知识点丰富，便于覆盖断言）。 */
export async function seedQuestions(db, { grade = 'g5', subject = 'math', count = 20, prefix = 't', knowledgePoints = 10, status = 'published' } = {}) {
  const inserted = [];
  for (let i = 0; i < count; i += 1) {
    const difficulty = (i % 5) + 1;
    const stem = `${prefix}-${i + 1}: ${i + 1} + ${i + 1} = ?`;
    const points = Array.from({ length: knowledgePoints }, (_, k) => `kp-${String.fromCharCode(65 + k)}`);
    const { rows } = await db.query(
      `INSERT INTO question_bank (grade, subject, difficulty, knowledge_points, type, stem, options, answer, explain, status, content_hash)
       VALUES ($1, $2, $3, $4::jsonb, 'single', $5, $6::jsonb, $7::jsonb, 'explain', $8, $9)
       ON CONFLICT (grade, subject, content_hash) DO NOTHING
       RETURNING id`,
      [
        grade, subject, difficulty, JSON.stringify([points[i % points.length]]), stem,
        JSON.stringify(['A', 'B', 'C', 'D']), JSON.stringify({ correct: 1 }), status,
        `${grade}|${subject}|${stem}`,
      ],
    );
    if (rows[0]) inserted.push(Number(rows[0].id));
  }
  return inserted;
}

export const DEFAULT_CONFIG = Object.freeze({
  question_count: 10,
  total_score: 100,
  pass_score: 60,
  duration_sec: 1800,
  cooldown_minutes: 10,
  max_attempts_per_day: 3,
  difficulty_mix: { 1: 2, 2: 3, 3: 3, 4: 2, 5: 0 },
  knowledge_coverage: 0.8,
});

export async function seedTemplate(
  db,
  { name = 'g5-math-test', grade = 'g5', subject = 'math', config = DEFAULT_CONFIG, grayPercent = 100, status = 'published', publishedAt = new Date() } = {},
) {
  const { rows } = await db.query(
    `INSERT INTO exam_templates (name, grade, subject, config, version, status, gray_percent, published_at)
     VALUES ($1, $2, $3, $4::jsonb, 1, $5, $6, $7)
     ON CONFLICT (name, version) DO UPDATE SET config = EXCLUDED.config, status = EXCLUDED.status, gray_percent = EXCLUDED.gray_percent, published_at = EXCLUDED.published_at
     RETURNING id, version`,
    [name, grade, subject, JSON.stringify(config), status, grayPercent, publishedAt],
  );
  return rows[0];
}

export async function resetPapers(db) {
  await db.query('DELETE FROM exam_papers'); // attempts ON DELETE CASCADE
  await db.query('DELETE FROM exam_events');
}

export async function countRows(db, table) {
  const { rows } = await db.query(`SELECT count(*)::int AS c FROM ${table}`);
  return rows[0].c;
}

export async function getPaper(db, paperUid) {
  const { rows } = await db.query('SELECT * FROM exam_papers WHERE paper_uid = $1', [paperUid]);
  return rows[0] ?? null;
}
