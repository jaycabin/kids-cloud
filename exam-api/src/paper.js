/**
 * paper.js — 云端组卷（docs/02 v1.8 §6.5、docs/16 §4.2）。
 *
 * 关键约束：
 * - 试卷 10 题 × 10 分、总分 100、通过 60（模板可调但总分必须 100 且可整除）；
 * - 下发 questions_json 无答案/无解析；答案包 answers_cipher = AES-256-GCM（key/iv/data 随卷下发，
 *   浏览器 WebCrypto 解密判分——按 docs/16 决策：云端不判分、不依赖在线，加密只降低随手作弊）；
 * - 知识点覆盖 ≥ 模板 knowledge_coverage；同一设备 24h 内已交卷题目去重；
 * - paper_token 绑定 device+nonce+TTL，DB 只存 sha256；结果上报幂等（paper_id 唯一）。
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';

import { AppError, withTransaction } from './db.js';

const DEVICE_RE = /^[A-Za-z0-9_-]{3,64}$/;
const GRADE_RE = /^[A-Za-z0-9_-]{1,16}$/;
const SUBJECT_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const DEFAULT_CONFIG = Object.freeze({
  question_count: 10,
  total_score: 100,
  pass_score: 60,
  duration_sec: 1800,
  cooldown_minutes: 10,
  max_attempts_per_day: 3,
  knowledge_coverage: 0.8,
});

export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function shuffle(array) {
  const copy = [...array];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** 知识点数组归一化（jsonb 可能是数组/字符串）。 */
export function normalizeKnowledgePoints(value) {
  if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)).filter(Boolean) : [];
    } catch {
      return [value];
    }
  }
  return [];
}

export function normalizeConfig(rawConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) };
  const questionCount = Number(config.question_count);
  const totalScore = Number(config.total_score);
  if (!Number.isInteger(questionCount) || questionCount < 1 || questionCount > 50) throw new AppError(500, 'template_invalid', { message: 'question_count invalid' });
  if (!Number.isInteger(totalScore) || totalScore !== 100 || totalScore % questionCount !== 0) {
    throw new AppError(500, 'template_invalid', { message: 'total_score must be 100 and divisible by question_count' });
  }
  const passScore = Number(config.pass_score ?? 60);
  return {
    question_count: questionCount,
    total_score: totalScore,
    pass_score: Number.isInteger(passScore) ? passScore : 60,
    duration_sec: Number(config.duration_sec ?? DEFAULT_CONFIG.duration_sec),
    cooldown_minutes: Number(config.cooldown_minutes ?? DEFAULT_CONFIG.cooldown_minutes),
    max_attempts_per_day: Number(config.max_attempts_per_day ?? DEFAULT_CONFIG.max_attempts_per_day),
    difficulty_mix: config.difficulty_mix ?? { 1: 2, 2: 3, 3: 3, 4: 2, 5: 0 },
    knowledge_coverage: Number(config.knowledge_coverage ?? DEFAULT_CONFIG.knowledge_coverage),
    score_per_question: totalScore / questionCount,
  };
}

/** 按难度配额 + 知识点覆盖选题（纯函数；不足返回 null）。 */
export function pickQuestions(pool, config) {
  const count = config.question_count;
  if (!Array.isArray(pool) || pool.length < count) return null;
  const available = shuffle(pool);
  const selected = [];
  const selectedIds = new Set();
  const kpSet = new Set();
  const targetKp = Math.ceil(count * Math.max(0, Math.min(1, config.knowledge_coverage)));

  const knowledgeOf = (question) => normalizeKnowledgePoints(question.knowledge_points);
  const addsNewKp = (question) => knowledgeOf(question).some((kp) => !kpSet.has(kp));
  const take = (question) => {
    selected.push(question);
    selectedIds.add(Number(question.id));
    for (const kp of knowledgeOf(question)) kpSet.add(kp);
  };

  // 第一轮：按难度配额，优先补新知识点
  const mix = config.difficulty_mix ?? {};
  for (const [level, quota] of Object.entries(mix)) {
    const target = Number(quota);
    if (!Number.isInteger(target) || target <= 0) continue;
    for (let i = 0; i < target && selected.length < count; i += 1) {
      const preferred = available.find((question) => !selectedIds.has(Number(question.id)) && Number(question.difficulty) === Number(level) && addsNewKp(question));
      const fallback = available.find((question) => !selectedIds.has(Number(question.id)) && Number(question.difficulty) === Number(level));
      const chosen = preferred ?? fallback;
      if (chosen) take(chosen);
    }
  }

  // 第二轮：补足题数，优先补新知识点直到达到覆盖目标
  while (selected.length < count) {
    const remaining = available.filter((question) => !selectedIds.has(Number(question.id)));
    if (remaining.length === 0) return null;
    const preferred = kpSet.size < targetKp ? remaining.find((question) => addsNewKp(question)) : null;
    take(preferred ?? remaining[0]);
  }

  return {
    questions: selected,
    distinct_knowledge_points: kpSet.size,
    target_knowledge_points: targetKp,
  };
}

/**
 * 加密答案包（AES-256-GCM，每卷随机 key）。
 * 修订契约：cipher 与 key 分离——answers_cipher+answers_key 只随设备 JWT 的 HTTPS 响应下发给路由器，
 * 浏览器永远拿不到；路由器本地重算，云端不判分。
 */
export function encryptAnswers(answers) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(answers), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return {
    answers_cipher: { alg: 'AES-GCM', iv: iv.toString('base64'), data: encrypted.toString('base64') },
    answers_key: key.toString('base64'),
  };
}

/** 测试/排障/路由器等价实现：answers_cipher + answers_key 本地解密重算（ciphertext||tag）。 */
export function decryptAnswers(cipherPackage, answersKey) {
  if (!cipherPackage || cipherPackage.alg !== 'AES-GCM') throw new Error('unsupported cipher');
  const key = Buffer.from(answersKey, 'base64');
  const iv = Buffer.from(cipherPackage.iv, 'base64');
  const data = Buffer.from(cipherPackage.data, 'base64');
  const tag = data.subarray(data.length - 16);
  const ciphertext = data.subarray(0, data.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
}

function deviceBucket(deviceId, template) {
  return parseInt(sha256Hex(`${deviceId}|${template.grade}|${template.subject}`).slice(0, 8), 16) % 100;
}

/** 选模板：published 按发布时间倒序，按设备 hash 落在 gray_percent 内则用新版，否则回落旧版。 */
export async function selectTemplate(db, { deviceId, grade, subject }) {
  const where = ["status = 'published'"];
  const values = [];
  if (grade) {
    values.push(grade);
    where.push(`grade = $${values.length}`);
  }
  if (subject) {
    values.push(subject);
    where.push(`subject = $${values.length}`);
  }
  const { rows } = await db.query(
    `SELECT * FROM exam_templates WHERE ${where.join(' AND ')} ORDER BY published_at DESC NULLS LAST, id DESC`,
    values,
  );
  if (rows.length === 0) return null;
  const bucket = deviceBucket(deviceId, rows[0]);
  const chosen = rows.find((template) => bucket < template.gray_percent) ?? rows[rows.length - 1];
  return { template: chosen, fallback: chosen.id !== rows[0].id };
}

/** 24h 内已交卷题目（用于设备题目去重；未交卷的临时试卷不参与，容忍网络重试）。 */
export async function loadRecentSubmittedQuestionIds(db, deviceId) {
  const { rows } = await db.query(
    `SELECT p.questions_json
       FROM exam_papers p JOIN exam_attempts a ON a.paper_id = p.id
      WHERE p.device_id = $1 AND a.submitted_at > now() - interval '24 hours'`,
    [deviceId],
  );
  const ids = new Set();
  for (const row of rows) {
    for (const question of row.questions_json ?? []) {
      if (question && question.id !== undefined) ids.add(Number(question.id));
    }
  }
  return ids;
}

async function loadDevice(db, deviceId) {
  const { rows } = await db.query('SELECT device_id, owner_user, status FROM devices WHERE device_id = $1', [deviceId]);
  return rows[0] ?? null;
}

async function checkAttemptPolicy(db, { deviceId, config }) {
  const last = await db.query(
    'SELECT score, passed, submitted_at FROM exam_attempts WHERE device_id = $1 ORDER BY submitted_at DESC LIMIT 1',
    [deviceId],
  );
  const lastAttempt = last.rows[0] ?? null;
  if (lastAttempt && lastAttempt.passed === false) {
    const cooldownMs = Number(config.cooldown_minutes) * 60_000;
    const readyAt = new Date(lastAttempt.submitted_at).getTime() + cooldownMs;
    if (Date.now() < readyAt) {
      throw new AppError(429, 'cooldown', {
        message: 'cooldown after failed attempt',
        headers: { 'retry-after': String(Math.max(1, Math.ceil((readyAt - Date.now()) / 1000))) },
      });
    }
  }
  const today = await db.query(
    "SELECT count(*)::int AS c FROM exam_attempts WHERE device_id = $1 AND submitted_at >= date_trunc('day', now())",
    [deviceId],
  );
  if (today.rows[0].c >= Number(config.max_attempts_per_day)) {
    throw new AppError(429, 'max_attempts', { message: 'daily attempt limit reached' });
  }
  return { lastAttempt, attemptsToday: today.rows[0].c };
}

/**
 * 生成并下发一份试卷。
 * @returns {Promise<object>} 响应体（无明文答案）
 */
export async function generatePaper(db, { deviceId, grade, subject, config: runtimeConfig }) {
  if (!DEVICE_RE.test(deviceId)) throw new AppError(400, 'invalid_device');
  if (grade !== undefined && grade !== null && !GRADE_RE.test(grade)) throw new AppError(400, 'invalid_request', { message: 'invalid_grade' });
  if (subject !== undefined && subject !== null && !SUBJECT_RE.test(subject)) throw new AppError(400, 'invalid_request', { message: 'invalid_subject' });

  const device = await loadDevice(db, deviceId);
  if (!device) throw new AppError(403, 'device_forbidden', { message: 'device not found' });
  if (device.status !== 'active') throw new AppError(403, 'device_forbidden', { message: 'device disabled' });

  const templateResult = await selectTemplate(db, { deviceId, grade, subject });
  if (!templateResult) throw new AppError(404, 'exam_not_configured', { message: 'no published exam template' });
  const config = normalizeConfig(templateResult.template.config);
  await checkAttemptPolicy(db, { deviceId, config });

  const usedIds = await loadRecentSubmittedQuestionIds(db, deviceId);
  const { rows: pool } = await db.query(
    `SELECT id, grade, subject, difficulty, knowledge_points, type, stem, options
       FROM question_bank
      WHERE grade = $1 AND subject = $2 AND status = 'published'`,
    [templateResult.template.grade, templateResult.template.subject],
  );
  const freshPool = pool.filter((question) => !usedIds.has(Number(question.id)));
  const picked = pickQuestions(freshPool, config);
  if (!picked) {
    throw new AppError(409, 'insufficient_questions', {
      message: `need ${config.question_count} fresh questions, got ${freshPool.length} (24h dedupe)`,
    });
  }

  const questions = picked.questions.map((question) => ({
    id: Number(question.id),
    score: config.score_per_question,
    type: question.type,
    stem: question.stem,
    options: question.options ?? null,
    knowledge_points: normalizeKnowledgePoints(question.knowledge_points),
  }));
  const answerIds = picked.questions.map((question) => Number(question.id));
  const answerPlaceholders = answerIds.map((_, index) => `$${index + 1}`).join(', ');
  const answerRows = await db.query(`SELECT id, answer FROM question_bank WHERE id IN (${answerPlaceholders})`, answerIds);
  const answerById = new Map(answerRows.rows.map((row) => [Number(row.id), row.answer]));
  const answers = picked.questions.map((question) => ({
    id: Number(question.id),
    answer: answerById.get(Number(question.id)),
    score: config.score_per_question,
  }));
  const encryptedAnswers = encryptAnswers(answers);

  const paperUid = `p_${randomBytes(12).toString('hex')}`;
  const paperToken = randomBytes(16).toString('hex');
  const nonce = randomBytes(8).toString('hex');
  const durationSec = Math.max(60, Math.min(7200, Number(config.duration_sec)));
  const expiresAt = new Date(Date.now() + (durationSec + (runtimeConfig?.paperTtlExtraSeconds ?? 300)) * 1000);
  const familyId = device.owner_user ?? null;

  const inserted = await withTransaction(db, async (tx) => {
    const { rows } = await tx.query(
      `INSERT INTO exam_papers
         (paper_uid, template_id, template_version, device_id, family_id, grade, subject, difficulty,
          seed, questions_json, answers_cipher, total_score, pass_score, duration_sec, cooldown_minutes,
          max_attempts_per_day, status, paper_token_hash, nonce, issued_at, expires_at, answers_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,'issued',$17,$18,now(),$19,$20)
       RETURNING id, paper_uid, issued_at, expires_at`,
      [
        paperUid,
        templateResult.template.id,
        templateResult.template.version,
        deviceId,
        familyId,
        templateResult.template.grade,
        templateResult.template.subject,
        Number(templateResult.template.config?.difficulty) || 2,
        randomBytes(16).toString('hex'),
        JSON.stringify(questions),
        JSON.stringify(encryptedAnswers.answers_cipher),
        config.total_score,
        config.pass_score,
        durationSec,
        config.cooldown_minutes,
        config.max_attempts_per_day,
        sha256Hex(paperToken),
        nonce,
        expiresAt,
        encryptedAnswers.answers_key,
      ],
    );
    const paper = rows[0];
    await tx.query(
      "INSERT INTO exam_events (type, device_id, paper_id, detail, ts) VALUES ('issued', $1, $2, $3::jsonb, now())",
      [deviceId, paper.id, JSON.stringify({ template_id: Number(templateResult.template.id), fallback: templateResult.fallback })],
    );
    if (templateResult.fallback) {
      await tx.query(
        "INSERT INTO exam_events (type, device_id, paper_id, detail, ts) VALUES ('template_fallback', $1, $2, $3::jsonb, now())",
        [deviceId, paper.id, JSON.stringify({ bucket_percent: deviceBucket(deviceId, templateResult.template) })],
      );
    }
    return paper;
  });

  return {
    v: 1,
    ok: true,
    paper_id: inserted.paper_uid,
    device_id: deviceId,
    template_id: Number(templateResult.template.id),
    template_version: templateResult.template.version,
    grade: templateResult.template.grade,
    subject: templateResult.template.subject,
    total_score: config.total_score,
    pass_score: config.pass_score,
    duration_sec: durationSec,
    cooldown_minutes: config.cooldown_minutes,
    max_attempts_per_day: config.max_attempts_per_day,
    questions,
    // 修订契约：answers_cipher + answers_key 仅出现在设备 JWT 的 HTTPS 响应中（路由器的响应），
    // 路由器缓存 0600、交卷即删；浏览器永远拿不到答案。
    answers_cipher: encryptedAnswers.answers_cipher,
    answers_key: encryptedAnswers.answers_key,
    paper_token: paperToken,
    nonce,
    issued_at: inserted.issued_at,
    expires_at: inserted.expires_at,
    knowledge_coverage: {
      distinct: picked.distinct_knowledge_points,
      target: picked.target_knowledge_points,
    },
  };
}

/** 记录浏览器判分结果（云端只记录、不重判；幂等）。 */
export async function recordResult(db, { deviceId, body }) {
  const { paper_id: paperUid, score, passed: reportedPassed, answers_hash: answersHash, duration_ms: durationMs, paper_token: paperToken, attempt_uid: attemptUid } = body;
  if (typeof paperUid !== 'string' || !/^p_[a-f0-9]{24}$/.test(paperUid)) throw new AppError(400, 'invalid_request', { message: 'invalid_paper_id' });
  if (!Number.isInteger(score) || score < 0 || score > 100) throw new AppError(400, 'invalid_request', { message: 'score must be 0..100' });

  const { rows } = await db.query('SELECT * FROM exam_papers WHERE paper_uid = $1', [paperUid]);
  const paper = rows[0];
  if (!paper || paper.device_id !== deviceId) throw new AppError(404, 'exam_paper_not_found');
  if (paper.status === 'void') throw new AppError(400, 'paper_void', { message: 'paper voided' });
  if (sha256Hex(paperToken) !== paper.paper_token_hash) {
    throw new AppError(403, 'paper_token_invalid', { message: 'paper_token mismatch' });
  }
  if (paper.expires_at && new Date(paper.expires_at).getTime() < Date.now()) {
    throw new AppError(400, 'paper_expired', { message: 'paper expired' });
  }

  const existing = await db.query('SELECT * FROM exam_attempts WHERE paper_id = $1', [paper.id]);
  if (existing.rows[0]) {
    const attempt = existing.rows[0];
    if (attempt.score === score) {
      return { ok: true, idempotent: true, paper_id: paperUid, score: attempt.score, passed: attempt.passed, submitted_at: attempt.submitted_at };
    }
    throw new AppError(409, 'conflict', { message: 'result_already_recorded_with_different_score' });
  }

  // 云端不判分/不参与解锁：passed 一律由 score 与 pass_score 推导，不信任客户端传入的 passed。
  const passed = score >= paper.pass_score;
  if (typeof reportedPassed === 'boolean' && reportedPassed !== passed) {
    throw new AppError(400, 'invalid_request', { message: 'passed mismatch' });
  }
  const result = await withTransaction(db, async (tx) => {
    const inserted = await tx.query(
      `INSERT INTO exam_attempts (paper_id, attempt_uid, device_id, family_id, score, passed, answers_hash, duration_ms, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'browser')
       RETURNING id, submitted_at`,
      [paper.id, attemptUid ?? null, deviceId, paper.family_id, score, passed, answersHash ?? null, durationMs ?? null],
    );
    await tx.query("UPDATE exam_papers SET status = 'submitted', submitted_at = now() WHERE id = $1 AND status <> 'submitted'", [paper.id]);
    const attempt = inserted.rows[0];
    await tx.query(
      `INSERT INTO exam_events (type, device_id, paper_id, attempt_id, detail, ts)
       VALUES ($1, $2, $3, $4, $5::jsonb, now())`,
      [passed ? 'passed' : 'failed', deviceId, paper.id, attempt.id, JSON.stringify({ score, pass_score: paper.pass_score, passed_reported: typeof reportedPassed === 'boolean' })],
    );
    return attempt;
  });

  return {
    ok: true,
    idempotent: false,
    paper_id: paperUid,
    score,
    passed,
    pass_score: paper.pass_score,
    submitted_at: result.submitted_at,
  };
}
