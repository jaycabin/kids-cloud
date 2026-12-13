/**
 * test/exam.test.js — exam-api：设备 JWT（A30）、组卷/答案包（A29 云端侧）、幂等记录、冷却/限次、迁移幂等（A34）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';

import jwt from 'jsonwebtoken';
import { pino } from 'pino';

import { buildApp } from '../src/app.js';
import { decryptAnswers } from '../src/paper.js';

import {
  DEFAULT_CONFIG,
  EXAM_SQL_PATH,
  authHeaders,
  countRows,
  createTestApp,
  getPaper,
  mintDeviceToken,
  resetPapers,
  seedBase,
  seedQuestions,
  seedTemplate,
  testConfig,
} from './helpers/harness.js';

let h;
let token;
let secondToken;

before(async () => {
  h = await createTestApp();
  await seedBase(h.db);
  await seedQuestions(h.db, { count: 20 });
  await seedTemplate(h.db);
  token = mintDeviceToken(h.config);
  secondToken = mintDeviceToken(h.config, { deviceId: 'KIDS-EXAM02' });
});

after(async () => {
  await h.app.close();
});

async function getPaperViaApi(options = {}) {
  return h.app.inject({ method: 'GET', url: '/api/exam/papers/current', headers: { authorization: `Bearer ${options.token ?? token}` } });
}

async function postResult(body, options = {}) {
  return h.app.inject({ method: 'POST', url: '/api/exam/results', headers: { authorization: `Bearer ${options.token ?? token}` }, payload: body });
}

async function submitPaper(paper, score, extra = {}) {
  return postResult({ paper_id: paper.paper_id, paper_token: paper.paper_token, score, answers_hash: 'hash', ...extra });
}

describe('健康检查 / 认证（A30）', () => {
  test('health 200（无认证）', async () => {
    const response = await h.app.inject({ method: 'GET', url: '/api/exam/health' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().ok, true);
    assert.equal(response.json().db, 'ok');
  });

  test('缺 token / 篡改 token → 401 invalid_token', async () => {
    const missing = await h.app.inject({ method: 'GET', url: '/api/exam/papers/current' });
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.json().error, 'invalid_token');

    const tampered = await getPaperViaApi({ token: `${token}tampered` });
    assert.equal(tampered.statusCode, 401);
  });

  test('aud/scope/sec_ver 缺失或错误 → 401', async () => {
    const wrongAud = await getPaperViaApi({ token: mintDeviceToken(h.config, { audience: 'telemetry' }) });
    assert.equal(wrongAud.statusCode, 401);

    const wrongScope = await getPaperViaApi({ token: mintDeviceToken(h.config, { scope: 'parent' }) });
    assert.equal(wrongScope.statusCode, 401);

    const noSecVer = jwt.sign({ sub: 'KIDS-EXAM01', aud: 'exam-api', scope: 'device' }, h.config.deviceJwtSecret, {
      algorithm: 'HS256',
      expiresIn: 3600,
    });
    assert.equal((await getPaperViaApi({ token: noSecVer })).statusCode, 401);

    const negativeSecVer = jwt.sign({ sub: 'KIDS-EXAM01', aud: 'exam-api', scope: 'device', sec_ver: -1 }, h.config.deviceJwtSecret, {
      algorithm: 'HS256',
      expiresIn: 3600,
    });
    assert.equal((await getPaperViaApi({ token: negativeSecVer })).statusCode, 401);
  });

  test('过期 / TTL 超 120min → 401', async () => {
    const expired = jwt.sign({ sub: 'KIDS-EXAM01', aud: 'exam-api', scope: 'device', sec_ver: 1 }, h.config.deviceJwtSecret, {
      algorithm: 'HS256',
      expiresIn: -10,
    });
    assert.equal((await getPaperViaApi({ token: expired })).statusCode, 401);

    const tooLong = mintDeviceToken(h.config, { ttlSeconds: 5 * 3600 });
    assert.equal((await getPaperViaApi({ token: tooLong })).statusCode, 401);
  });

  test('rotate-secret（sec_ver 变化）→ 旧 token 401 token_revoked；恢复后可用', async () => {
    await h.db.query("UPDATE devices SET secret_version = 2 WHERE device_id = 'KIDS-EXAM01'");
    const revoked = await getPaperViaApi();
    assert.equal(revoked.statusCode, 401);
    assert.equal(revoked.json().error, 'token_revoked');
    await h.db.query("UPDATE devices SET secret_version = 1 WHERE device_id = 'KIDS-EXAM01'");
    const ok = await getPaperViaApi();
    assert.equal(ok.statusCode, 200);
  });

  test('disable / unbind → 403 device_forbidden；恢复后可用', async () => {
    await h.db.query("UPDATE devices SET status = 'disabled' WHERE device_id = 'KIDS-EXAM01'");
    assert.equal((await getPaperViaApi()).statusCode, 403);
    await h.db.query("UPDATE devices SET status = 'active' WHERE device_id = 'KIDS-EXAM01'");

    await h.db.query("UPDATE devices SET owner_user = NULL WHERE device_id = 'KIDS-EXAM01'");
    assert.equal((await getPaperViaApi()).statusCode, 403);
    await h.db.query("UPDATE devices SET owner_user = 'u001' WHERE device_id = 'KIDS-EXAM01'");
    assert.equal((await getPaperViaApi()).statusCode, 200);
  });
});

describe('组卷与下发（A29 云端侧 / A30）', () => {
  test('GET papers/current：10 题×10 分、总分 100、无明文答案、answers_cipher+answers_key 分离', async () => {
    await resetPapers(h.db);
    const response = await getPaperViaApi();
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const paper = response.json();
    assert.match(paper.paper_id, /^p_[a-f0-9]{24}$/);
    assert.equal(paper.questions.length, 10);
    assert.equal(paper.total_score, 100);
    assert.equal(paper.pass_score, 60);
    assert.equal(paper.duration_sec, 1800);
    for (const question of paper.questions) {
      assert.equal(question.score, 10);
      assert.equal(Object.hasOwn(question, 'answer'), false, 'questions 不得含 answer');
      assert.equal(Object.hasOwn(question, 'explain'), false, 'questions 不得含 explain');
      assert.ok(question.stem);
    }
    assert.equal(paper.answers_cipher.alg, 'AES-GCM');
    assert.ok(paper.answers_cipher.iv && paper.answers_cipher.data);
    assert.equal(Object.hasOwn(paper.answers_cipher, 'key'), false, 'answers_key 必须与 cipher 分离');
    assert.match(paper.answers_key, /^[A-Za-z0-9+/=]{40,}$/);
    assert.match(paper.paper_token, /^[a-f0-9]{32}$/);
    assert.ok(new Date(paper.expires_at).getTime() > Date.now());
    assert.ok(paper.knowledge_coverage.distinct >= paper.knowledge_coverage.target);

    const row = await getPaper(h.db, paper.paper_id);
    assert.ok(row.answers_key, 'DB 存储 answers_key（仅服务端）');
    assert.equal(row.answers_cipher.alg, 'AES-GCM');
  });

  test('answers_cipher+answers_key 可由路由器本地解密重算（浏览器永不下发）', async () => {
    await resetPapers(h.db);
    const response = await getPaperViaApi();
    assert.equal(response.statusCode, 200, response.body.slice(0, 300));
    const paper = response.json();
    assert.ok(paper.answers_cipher, 'answers_cipher 必须存在');
    assert.ok(paper.answers_key, 'answers_key 必须存在');
    const answers = decryptAnswers(paper.answers_cipher, paper.answers_key);
    assert.equal(answers.length, 10);
    assert.ok(answers.every((answer) => Object.hasOwn(answer, 'answer') && answer.score === 10));
    // 模拟路由器本地判分：全对 = 100 分
    const localScore = answers.reduce((total, answer) => total + (answer.answer ? answer.score : 0), 0);
    assert.equal(localScore, 100);
  });

  test('24h 题去重：交卷后再拉卷题目与上一份不重叠', async () => {
    await resetPapers(h.db);
    const first = (await getPaperViaApi()).json();
    assert.equal((await submitPaper(first, 100)).statusCode, 201);
    const second = (await getPaperViaApi()).json();
    assert.equal(second.questions.length, 10);
    const firstIds = new Set(first.questions.map((question) => question.id));
    assert.ok(second.questions.every((question) => !firstIds.has(question.id)), '24h 内不得重复题目');
  });

  test('未交卷的临时卷不参与 24h 去重（容忍网络重试）', async () => {
    await resetPapers(h.db);
    const first = await getPaperViaApi();
    const second = await getPaperViaApi();
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.notEqual(first.json().paper_id, second.json().paper_id);
  });

  test('题库不足（<10 题）→ 409 insufficient_questions', async () => {
    const template = await seedTemplate(h.db, {
      name: 'g6-small',
      grade: 'g6',
      subject: 'math',
      config: { ...DEFAULT_CONFIG },
    });
    await seedQuestions(h.db, { grade: 'g6', count: 3, prefix: 'small' });
    void template;
    const response = await getPaperViaApi();
    // grade 参数缺省时选最新模板（g6-small 比默认模板晚发布）→ 仅 3 题
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error, 'insufficient_questions');
    await h.db.query("DELETE FROM exam_templates WHERE name = 'g6-small'");
    await h.db.query("DELETE FROM question_bank WHERE grade = 'g6'");
  });

  test('模板灰度：新模板 gray=0 时回落到旧版并记 template_fallback 事件', async () => {
    await resetPapers(h.db);
    await seedQuestions(h.db, { grade: 'g7', count: 20, prefix: 'g7' });
    const older = await seedTemplate(h.db, { name: 'g7-old', grade: 'g7', subject: 'math', grayPercent: 100, publishedAt: new Date(Date.now() - 60_000) });
    await seedTemplate(h.db, { name: 'g7-new', grade: 'g7', subject: 'math', grayPercent: 0, publishedAt: new Date() });
    const response = await h.app.inject({
      method: 'GET',
      url: '/api/exam/papers/current?grade=g7&subject=math',
      headers: authHeaders(token),
    });
    assert.equal(response.statusCode, 200);
    assert.equal(Number(response.json().template_id), Number(older.id));
    const events = await h.db.query("SELECT count(*)::int AS c FROM exam_events WHERE type = 'template_fallback'");
    assert.ok(events.rows[0].c >= 1);
    await h.db.query("DELETE FROM exam_papers WHERE grade = 'g7'");
    await h.db.query("DELETE FROM exam_templates WHERE name IN ('g7-old','g7-new')");
    await h.db.query("DELETE FROM question_bank WHERE grade = 'g7'");
  });

  test('冷却：未通过后 429 cooldown + retry-after；冷却结束可再考', async () => {
    await resetPapers(h.db);
    const paper = (await getPaperViaApi()).json();
    assert.equal((await submitPaper(paper, 50)).statusCode, 201);
    const blocked = await getPaperViaApi();
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.json().error, 'cooldown');
    assert.ok(Number(blocked.headers['retry-after']) > 0);

    await h.db.query("UPDATE exam_attempts SET submitted_at = now() - interval '20 minutes' WHERE paper_id = (SELECT id FROM exam_papers WHERE paper_uid = $1)", [paper.paper_id]);
    assert.equal((await getPaperViaApi()).statusCode, 200);
  });

  test('每日限次：达到 max_attempts_per_day 后 429 max_attempts', async () => {
    await resetPapers(h.db);
    await h.db.query("UPDATE exam_templates SET config = jsonb_set(config, '{max_attempts_per_day}', '1') WHERE name = 'g5-math-test'");
    await h.db.query("UPDATE exam_templates SET config = jsonb_set(config, '{cooldown_minutes}', '0') WHERE name = 'g5-math-test'");
    const paper = (await getPaperViaApi()).json();
    assert.equal((await submitPaper(paper, 50)).statusCode, 201);
    const blocked = await getPaperViaApi();
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.json().error, 'max_attempts');
    await h.db.query("UPDATE exam_templates SET config = $1::jsonb WHERE name = 'g5-math-test'", [JSON.stringify(DEFAULT_CONFIG)]);
  });
});

describe('结果记录（云端不判分/不解锁）', () => {
  test('结果幂等：同分重复提交 200 idempotent；不同分 409', async () => {
    await resetPapers(h.db);
    const paper = (await getPaperViaApi()).json();
    const first = await submitPaper(paper, 59);
    assert.equal(first.statusCode, 201);
    assert.equal(first.json().idempotent, false);
    assert.equal(first.json().passed, false);

    const duplicate = await submitPaper(paper, 59);
    assert.equal(duplicate.statusCode, 200);
    assert.equal(duplicate.json().idempotent, true);

    const conflict = await submitPaper(paper, 100);
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error, 'conflict');
  });

  test('边界 0/59/60/100 仅按上报分数记录（云端不重判、不解锁）', async () => {
    const cases = [
      { score: 0, passed: false },
      { score: 59, passed: false },
      { score: 60, passed: true },
      { score: 100, passed: true },
    ];
    for (const item of cases) {
      await resetPapers(h.db);
      const paper = (await getPaperViaApi()).json();
      const response = await submitPaper(paper, item.score);
      assert.equal(response.statusCode, 201, `score=${item.score}`);
      assert.equal(response.json().passed, item.passed, `score=${item.score}`);
      // 云端返回体不包含任何解锁/命令字段（解锁由路由器本地完成）
      assert.equal(Object.hasOwn(response.json(), 'unlock'), false);
      assert.equal(Object.hasOwn(response.json(), 'action'), false);
    }
  });

  test('passed 由 score 推导：score=59 + 伪造 passed=true 被拒绝（云端不重算/不解锁）', async () => {
    await resetPapers(h.db);
    const paper = (await getPaperViaApi()).json();
    const response = await submitPaper(paper, 59, { passed: true });
    assert.equal(response.statusCode, 400);
    const attempt = await h.db.query('SELECT passed FROM exam_attempts WHERE paper_id = (SELECT id FROM exam_papers WHERE paper_uid = $1)', [paper.paper_id]);
    assert.equal(attempt.rows.length, 0);
    const ok = await submitPaper(paper, 59, {});
    assert.equal(ok.statusCode, 201);
    assert.equal(ok.json().passed, false);
  });

  test('paper_token 不匹配 403；跨设备提交 404', async () => {
    await resetPapers(h.db);
    const paper = (await getPaperViaApi()).json();
    const badToken = await postResult({ paper_id: paper.paper_id, score: 100, paper_token: 'f'.repeat(32) });
    assert.equal(badToken.statusCode, 403);
    assert.equal(badToken.json().error, 'paper_token_invalid');

    const crossDevice = await postResult({ paper_id: paper.paper_id, score: 100, paper_token: paper.paper_token }, { token: secondToken });
    assert.equal(crossDevice.statusCode, 404);
  });

  test('非法分数/未知 paper → 400/404', async () => {
    await resetPapers(h.db);
    const paper = (await getPaperViaApi()).json();
    assert.equal((await postResult({ paper_id: paper.paper_id, score: 101, paper_token: paper.paper_token })).statusCode, 400);
    assert.equal((await postResult({ paper_id: paper.paper_id, score: -1, paper_token: paper.paper_token })).statusCode, 400);
    assert.equal((await postResult({ paper_id: 'p_ffffffffffffffffffffffff', score: 100, paper_token: 'a'.repeat(32) })).statusCode, 404);
  });
});

describe('迁移与限速', () => {
  test('A34：003_exam.sql 重复执行幂等（5 表 + answers_key 列）', async () => {
    const sql = readFileSync(EXAM_SQL_PATH, 'utf8');
    await h.db.pglite.exec(sql);
    await h.db.pglite.exec(sql);
    const tables = await h.db.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('question_bank','exam_templates','exam_papers','exam_attempts','exam_events')",
    );
    assert.equal(tables.rows.length, 5);
    const column = await h.db.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'exam_papers' AND column_name = 'answers_key'",
    );
    assert.equal(column.rows.length, 1);
    assert.equal(await countRows(h.db, 'exam_papers'), await countRows(h.db, 'exam_papers')); // 幂等不抛错
  });

  test('设备接口限速：超过每分钟上限 429 rate_limited', async () => {
    // 共享同一 PGlite 适配器；EXAM02 使用独立计数桶。此测试最后执行：rateApp.close() 会关闭共享 db（幂等）。
    const rateApp = await buildApp({ config: testConfig({ EXAM_RATE_LIMIT_PER_MINUTE: '1' }), db: h.db, logger: pino({ level: 'silent' }) });
    const rateToken = mintDeviceToken(h.config, { deviceId: 'KIDS-EXAM02' });
    const one = await rateApp.inject({ method: 'GET', url: '/api/exam/papers/current', headers: authHeaders(rateToken) });
    assert.ok([200, 409].includes(one.statusCode), String(one.statusCode));
    const two = await rateApp.inject({ method: 'GET', url: '/api/exam/papers/current', headers: authHeaders(rateToken) });
    assert.equal(two.statusCode, 429);
    assert.equal(two.json().error, 'rate_limited');
    await rateApp.close().catch(() => null);
  });
});
