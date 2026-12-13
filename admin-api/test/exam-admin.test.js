/**
 * test/exam-admin.test.js — admin-api V1.8 题库/模板/试卷/记录接口（PGlite + inject）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';

import {
  api,
  countAudit,
  createTestApp,
  loginAs,
  seedAdmin,
  seedDevice,
  seedParent,
} from './helpers/harness.js';

const EXAM_SQL = readFileSync(fileURLToPath(new URL('../sql/003_exam.sql', import.meta.url)), 'utf8');

const TEST_CONFIG = Object.freeze({
  question_count: 10,
  total_score: 100,
  pass_score: 60,
  duration_sec: 1800,
  cooldown_minutes: 10,
  max_attempts_per_day: 3,
  difficulty_mix: { 1: 2, 2: 3, 3: 3, 4: 2, 5: 0 },
  knowledge_coverage: 0.8,
});

let h;
let root;
let operator;
let support;
let viewer;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  await seedAdmin(h.db, { username: 'supp', password: 'SuppPass123', role: 'support' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedParent(h.db, 'u001');
  await seedDevice(h.db, { deviceId: 'KIDS-EXAMADM', ownerUserId: 'u001' });
  root = await loginAs(h.app, 'root', 'RootPass123');
  operator = await loginAs(h.app, 'oper', 'OperPass123');
  support = await loginAs(h.app, 'supp', 'SuppPass123');
  viewer = await loginAs(h.app, 'view', 'ViewPass123');
});

after(async () => {
  await h.app.close();
});

function as(session, method, url, body) {
  return api(h.app, method, url, { cookie: session.cookie, csrf: session.csrf, body });
}

async function createQuestion(session = operator, overrides = {}) {
  return as(session, 'POST', '/api/admin/question-bank', {
    grade: 'g5',
    subject: 'math',
    difficulty: 2,
    type: 'single',
    stem: overrides.stem ?? '默认题干 1+1=?',
    options: ['1', '2', '3', '4'],
    answer: { correct: 1 },
    knowledge_points: ['kp-A'],
    ...overrides,
  });
}

async function createTemplate(session = operator, config = TEST_CONFIG) {
  return as(session, 'POST', '/api/admin/exam-templates', {
    name: `模板-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    grade: 'g5',
    subject: 'math',
    config,
  });
}

describe('题库 CRUD / 导入', () => {
  test('创建/列表/详情/更新/归档：答案仅详情/创建返回；审计落库', async () => {
    const created = await createQuestion(operator, { stem: 'CRUD 题干 3+3=?' });
    assert.equal(created.statusCode, 201);
    const question = created.json().question;
    assert.equal(question.grade, 'g5');
    assert.deepEqual(question.answer, { correct: 1 });
    assert.match(question.content_hash, /^[a-f0-9]{64}$/);
    assert.ok(created.json().audit_id);

    const list = await as(viewer, 'GET', '/api/admin/question-bank?grade=g5');
    assert.equal(list.statusCode, 200);
    const item = list.json().items.find((row) => row.id === question.id);
    assert.ok(item);
    assert.equal(Object.hasOwn(item, 'answer'), false, '列表不返回答案');

    const viewerDetail = await as(viewer, 'GET', `/api/admin/question-bank/${question.id}`);
    assert.equal(viewerDetail.statusCode, 403, 'viewer 不能看答案');
    const detail = await as(operator, 'GET', `/api/admin/question-bank/${question.id}`);
    assert.equal(detail.statusCode, 200);
    assert.deepEqual(detail.json().question.answer, { correct: 1 });

    const patched = await as(operator, 'PATCH', `/api/admin/question-bank/${question.id}`, { difficulty: 3, status: 'published' });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().question.difficulty, 3);
    assert.equal(patched.json().question.status, 'published');

    const deleted = await as(operator, 'DELETE', `/api/admin/question-bank/${question.id}`);
    assert.equal(deleted.statusCode, 200);
    const archived = await h.db.query('SELECT status FROM question_bank WHERE id = $1', [question.id]);
    assert.equal(archived.rows[0].status, 'archived');
    assert.ok((await countAudit(h.db, 'exam.question.create')) >= 1);
    assert.ok((await countAudit(h.db, 'exam.question.update')) >= 1);
    assert.ok((await countAudit(h.db, 'exam.question.archive')) >= 1);
  });

  test('校验与冲突：重复题干 409、非法 type/难度 400、未知 404', async () => {
    const first = await createQuestion(operator, { stem: '冲突题干 5+5=?' });
    assert.equal(first.statusCode, 201);
    const duplicate = await createQuestion(operator, { stem: '冲突题干 5+5=?' });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error.code, 'conflict');

    assert.equal((await as(operator, 'POST', '/api/admin/question-bank', { grade: 'g5', subject: 'math', type: 'essay', stem: 'x', answer: {} })).statusCode, 400);
    assert.equal((await as(operator, 'POST', '/api/admin/question-bank', { grade: 'g5', subject: 'math', type: 'single', difficulty: 9, stem: 'x', answer: {} })).statusCode, 400);
    assert.equal((await as(operator, 'GET', '/api/admin/question-bank/999999')).statusCode, 404);
  });

  test('JSON 导入（幂等跳过）+ CSV 导入 + 错误行报告', async () => {
    const items = [
      { grade: 'g5', subject: 'math', difficulty: 1, type: 'single', stem: '导入题 A 1+1=?', options: ['1', '2'], answer: { correct: 1 }, knowledge_points: ['kp-A'] },
      { grade: 'g5', subject: 'math', difficulty: 2, type: 'single', stem: '导入题 B 2+2=?', options: ['2', '4'], answer: { correct: 1 } },
    ];
    const jsonImport = await as(operator, 'POST', '/api/admin/question-bank/import', { format: 'json', items });
    assert.equal(jsonImport.statusCode, 200);
    assert.equal(jsonImport.json().imported, 2);
    assert.equal(jsonImport.json().error_count, 0);

    const repeat = await as(operator, 'POST', '/api/admin/question-bank/import', { format: 'json', items });
    assert.equal(repeat.json().imported, 0);
    assert.equal(repeat.json().skipped, 2);

    const invalid = await as(operator, 'POST', '/api/admin/question-bank/import', {
      format: 'json',
      items: [{ grade: 'g5', subject: 'math', type: 'single', stem: '错误行无答案' }],
    });
    assert.equal(invalid.json().imported, 0);
    assert.equal(invalid.json().error_count, 1);

    const csv = [
      'grade,subject,difficulty,type,stem,options,answer,knowledge_points',
      'g5,math,1,single,"CSV 导入题 9+9=?","[""9"",""18""]","{""correct"":1}","[""kp-C""]"',
      'g5,math,2,single,"CSV 导入题 8+8=?","[""8"",""16""]","{""correct"":1}","[""kp-D""]"',
    ].join('\n');
    const csvImport = await as(operator, 'POST', '/api/admin/question-bank/import', { format: 'csv', data: csv });
    assert.equal(csvImport.statusCode, 200);
    assert.equal(csvImport.json().imported, 2);
    assert.ok((await countAudit(h.db, 'exam.question.import')) >= 2);
  });

  test('RBAC/CSRF：support/viewer 不可写，viewer 可读；缺 CSRF 403', async () => {
    assert.equal((await createQuestion(support)).statusCode, 403);
    assert.equal((await createQuestion(viewer)).statusCode, 403);
    assert.equal((await as(operator, 'GET', '/api/admin/question-bank')).statusCode, 200);
    const noCsrf = await api(h.app, 'POST', '/api/admin/question-bank', {
      cookie: operator.cookie,
      body: { grade: 'g5', subject: 'math', type: 'single', stem: 'no csrf', answer: {} },
    });
    assert.equal(noCsrf.statusCode, 403);
  });
});

describe('模板配置 / 发布 / 灰度', () => {
  test('配置校验：总分必须 100 且可整除；通过线/时长/冷却/限次边界', async () => {
    const invalidConfigs = [
      { ...TEST_CONFIG, total_score: 90 },
      { ...TEST_CONFIG, question_count: 6, total_score: 100 },
      { ...TEST_CONFIG, pass_score: 120 },
      { ...TEST_CONFIG, duration_sec: 10 },
      { ...TEST_CONFIG, cooldown_minutes: 61 },
      { ...TEST_CONFIG, max_attempts_per_day: 0 },
    ];
    for (const config of invalidConfigs) {
      const response = await createTemplate(operator, config);
      assert.equal(response.statusCode, 400, JSON.stringify(config));
    }
    const valid = await createTemplate(operator);
    assert.equal(valid.statusCode, 201);
    assert.equal(valid.json().template.status, 'draft');
    assert.equal(valid.json().template.version, 1);
  });

  test('发布/灰度/归档/重发布：版本与审计；已发布不可改 config', async () => {
    const created = await createTemplate(operator);
    const id = created.json().template.id;

    const published = await as(operator, 'POST', `/api/admin/exam-templates/${id}/publish`, { gray_percent: 30 });
    assert.equal(published.statusCode, 200);
    assert.equal(published.json().template.status, 'published');
    assert.equal(published.json().template.gray_percent, 30);
    assert.ok(published.json().template.published_at);
    assert.ok((await countAudit(h.db, 'exam.template.publish')) >= 1);

    const patchPublished = await as(operator, 'PATCH', `/api/admin/exam-templates/${id}`, { config: TEST_CONFIG });
    assert.equal(patchPublished.statusCode, 400);
    assert.equal(patchPublished.json().error.code, 'template_published');

    const gray = await as(operator, 'POST', `/api/admin/exam-templates/${id}/gray`, { gray_percent: 70 });
    assert.equal(gray.statusCode, 200);
    assert.equal(gray.json().template.gray_percent, 70);

    const archived = await as(operator, 'POST', `/api/admin/exam-templates/${id}/archive`);
    assert.equal(archived.statusCode, 200);
    assert.equal(archived.json().template.status, 'archived');

    const republished = await as(operator, 'POST', `/api/admin/exam-templates/${id}/publish`, { gray_percent: 100 });
    assert.equal(republished.statusCode, 200);
    assert.equal(republished.json().template.version, 2);

    assert.equal((await as(support, 'POST', `/api/admin/exam-templates/${id}/publish`, {})).statusCode, 403);
    assert.equal((await as(operator, 'POST', '/api/admin/exam-templates/999999/publish', {})).statusCode, 404);
  });
});

describe('试卷/记录查询与导出（不泄漏答案）', () => {
  let templateId;
  let paperUid = 'p_aaaaaaaaaaaaaaaaaaaaaaaa';

  before(async () => {
    const template = await createTemplate(operator);
    templateId = template.json().template.id;
    await as(operator, 'POST', `/api/admin/exam-templates/${templateId}/publish`, { gray_percent: 100 });
    const questions = [
      { id: 'q1', score: 10, type: 'single', stem: '记录题 1', options: ['A', 'B'] },
      { id: 'q2', score: 10, type: 'single', stem: '记录题 2', options: ['A', 'B'] },
    ];
    await h.db.query(
      `INSERT INTO exam_papers
         (paper_uid, template_id, template_version, device_id, family_id, grade, subject, difficulty, seed,
          questions_json, answers_cipher, answers_key, total_score, pass_score, duration_sec, cooldown_minutes,
          max_attempts_per_day, status, paper_token_hash, nonce, issued_at, expires_at, submitted_at)
       VALUES ($1,$2,1,'KIDS-EXAMADM','u001','g5','math',2,'seed',$3::jsonb,$4::jsonb,'record-demo-key',100,60,1800,10,3,'submitted','hash','nonce',now(),now()+interval '1 hour',now())
       ON CONFLICT (paper_uid) DO NOTHING
       RETURNING id`,
      [paperUid, templateId, JSON.stringify(questions), JSON.stringify({ alg: 'AES-GCM', iv: 'iv', data: 'data' })],
    );
    const paper = await h.db.query('SELECT id FROM exam_papers WHERE paper_uid = $1', [paperUid]);
    await h.db.query(
      `INSERT INTO exam_attempts (paper_id, device_id, family_id, score, passed, answers_hash, duration_ms, source)
       VALUES ($1,'KIDS-EXAMADM','u001',100,true,'answers-hash',600000,'browser')
       ON CONFLICT (paper_id) DO NOTHING`,
      [paper.rows[0].id],
    );
  });

  test('试卷列表/详情：不含 answers_cipher/answers_key/answer', async () => {
    const list = await as(viewer, 'GET', '/api/admin/exam-papers?device_id=KIDS-EXAMADM');
    assert.equal(list.statusCode, 200);
    const item = list.json().items.find((row) => row.paper_uid === paperUid);
    assert.ok(item);
    assert.equal(item.question_count, 2);
    for (const field of ['answers_cipher', 'answers_key', 'questions']) {
      assert.equal(Object.hasOwn(item, field), false, `列表不得含 ${field}`);
    }

    const detail = await as(viewer, 'GET', `/api/admin/exam-papers/${paperUid}`);
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().paper.questions.length, 2);
    assert.equal(Object.hasOwn(detail.json().paper, 'answers_cipher'), false);
    assert.equal(Object.hasOwn(detail.json().paper, 'answers_key'), false);
    assert.ok(detail.json().paper.questions.every((question) => Object.hasOwn(question, 'answer') === false));
    assert.equal((await as(viewer, 'GET', '/api/admin/exam-papers/p_ffffffffffffffffffffffff')).statusCode, 404);
  });

  test('考试记录筛选 + CSV 导出（剔除答案/密钥）', async () => {
    const attempts = await as(viewer, 'GET', '/api/admin/exam-attempts?device_id=KIDS-EXAMADM&passed=true');
    assert.equal(attempts.statusCode, 200);
    assert.ok(attempts.json().total >= 1);
    assert.ok(attempts.json().items.every((item) => item.passed === true));
    assert.equal(Object.hasOwn(attempts.json().items[0], 'answer'), false);

    const papersCsv = await api(h.app, 'GET', '/api/admin/exam-papers/export?device_id=KIDS-EXAMADM', { cookie: viewer.cookie });
    assert.equal(papersCsv.statusCode, 200);
    assert.match(String(papersCsv.headers['content-type']), /text\/csv/);
    assert.match(papersCsv.body.split('\n')[0], /^paper_uid,device_id,family_id,grade,subject,status/);
    assert.doesNotMatch(papersCsv.body, /answers_cipher|answers_key|record-demo-key|AES-GCM/);

    const attemptsCsv = await api(h.app, 'GET', '/api/admin/exam-attempts/export?device_id=KIDS-EXAMADM', { cookie: viewer.cookie });
    assert.equal(attemptsCsv.statusCode, 200);
    assert.match(attemptsCsv.body.split('\n')[0], /^paper_uid,device_id,family_id,grade,subject,score,passed/);
    assert.doesNotMatch(attemptsCsv.body, /answers_cipher|answers_key/);
    assert.equal((await as(viewer, 'GET', '/api/admin/exam-papers?from=not-a-date')).statusCode, 400);
  });
});

describe('迁移 003 幂等（A34）', () => {
  test('003_exam.sql 重复执行不报错，5 表与 answers_key 列存在', async () => {
    await h.db.pglite.exec(EXAM_SQL);
    await h.db.pglite.exec(EXAM_SQL);
    const tables = await h.db.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('question_bank','exam_templates','exam_papers','exam_attempts','exam_events')",
    );
    assert.equal(tables.rows.length, 5);
    const columns = await h.db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'exam_papers' AND column_name IN ('answers_cipher','answers_key')");
    assert.equal(columns.rows.length, 2);
  });
});
