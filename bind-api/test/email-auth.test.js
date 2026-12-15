/**
 * email-auth.test.js — 邮箱验证码注册/登录/找回（docs/31）。
 * 用 fake emailService 捕获邮件内容提取验证码（不真发 SMTP）。
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { AppError } from '../src/errors.js';
import { createTestApp, testConfig } from './helpers/harness.js';
import { createPgliteDb } from './helpers/pglite.js';
import { PARENT_PASSWORD, seedParent } from './helpers/seed.js';

let ctx;
let app;
let db;
let fakeEmail;

/** 可配置 fake：isConfigured/sendMail；sendMail 失败时抛 AppError（模拟真实 email service）。 */
function createFakeEmailService() {
  const state = { configured: true, fail: null, sent: [] };
  return {
    state,
    async isConfigured() {
      return state.configured;
    },
    async sendMail(message) {
      if (state.fail) throw state.fail;
      state.sent.push(message);
      return { ok: true };
    },
    async loadSettings() {
      return null;
    },
    resetCache() {},
  };
}

async function post(url, payload) {
  return app.inject({ method: 'POST', url, payload });
}

function lastCodeFor(email) {
  const normalized = email.toLowerCase();
  const mails = fakeEmail.state.sent.filter((mail) => String(mail.to).toLowerCase() === normalized);
  assert.ok(mails.length > 0, `未捕获到 ${email} 的邮件`);
  const text = mails[mails.length - 1].text;
  const match = /验证码：(\d{6})/.exec(text);
  assert.ok(match, `邮件正文缺少 6 位验证码：${text}`);
  return match[1];
}

async function requestCode(email, purpose) {
  const response = await post('/api/auth/email-code', { email, purpose });
  assert.equal(response.statusCode, 202, response.payload);
  assert.equal(response.json().ok, true);
  assert.equal(response.json().resend_after, 60);
  return lastCodeFor(email);
}

const PASSWORD = 'EmailPass12345';

before(async () => {
  db = await createPgliteDb();
  await seedParent(db, { userId: 'parenttest', password: PARENT_PASSWORD });
  fakeEmail = createFakeEmailService();
  ctx = await createTestApp({ db, emailService: fakeEmail });
  app = ctx.app;
});

after(async () => {
  await app.close();
});

describe('POST /api/auth/email-code（邮箱验证码）', () => {
  test('register 验证码：202 + 邮件主题/正文“小树守护”+ 仅存 hash + 60s 重发限制', async () => {
    const email = 'code_user_1@example.com';
    const code = await requestCode(email, 'register');
    assert.match(code, /^\d{6}$/);
    const mail = fakeEmail.state.sent[0];
    assert.match(mail.subject, /小树守护/);
    assert.match(mail.text, /小树守护/);
    assert.equal(mail.to, email);

    const rows = await db.query('SELECT email, purpose, code_hash, attempts, consumed_at, expires_at FROM email_codes WHERE lower(email)=$1', [email]);
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].purpose, 'register');
    assert.equal(rows.rows[0].code_hash === code, false, '不得明文存验证码');
    assert.match(rows.rows[0].code_hash, /^[a-f0-9]{64}$/);
    assert.equal(rows.rows[0].attempts, 0);
    assert.equal(rows.rows[0].consumed_at, null);
    const ttlSeconds = (new Date(rows.rows[0].expires_at).getTime() - Date.now()) / 1000;
    assert.ok(ttlSeconds > 550 && ttlSeconds <= 600, `TTL 约 10 分钟（实际 ${ttlSeconds}s）`);

    const tooSoon = await post('/api/auth/email-code', { email, purpose: 'register' });
    assert.equal(tooSoon.statusCode, 429);
    assert.ok(Number(tooSoon.headers['retry-after']) > 0);
  });

  test('register 邮箱已存在 → 409 email_exists；reset 不存在 → 始终 202 且不发信', async () => {
    const code = await requestCode('registered_later@example.com', 'register');
    const registered = await post('/api/auth/register', { email: 'registered_later@example.com', code, password: PASSWORD });
    assert.equal(registered.statusCode, 201, registered.payload);

    const existing = await post('/api/auth/email-code', { email: 'registered_later@example.com', purpose: 'register' });
    assert.equal(existing.statusCode, 409);
    assert.equal(existing.json().error, 'email_exists');

    const sentBefore = fakeEmail.state.sent.length;
    const unknownReset = await post('/api/auth/email-code', { email: 'unknown_nobody@example.com', purpose: 'reset' });
    assert.equal(unknownReset.statusCode, 202, unknownReset.payload);
    assert.equal(fakeEmail.state.sent.length, sentBefore, '不存在的 reset 不发信');
  });

  test('SMTP 未配置 → 503 email_not_configured；发信失败 → 502 email_send_failed（码仍保留）', async () => {
    fakeEmail.state.configured = false;
    const unconfigured = await post('/api/auth/email-code', { email: 'smtp_off@example.com', purpose: 'register' });
    assert.equal(unconfigured.statusCode, 503);
    assert.equal(unconfigured.json().error, 'email_not_configured');
    fakeEmail.state.configured = true;

    fakeEmail.state.fail = new AppError(502, 'email_send_failed');
    const failed = await post('/api/auth/email-code', { email: 'smtp_fail@example.com', purpose: 'register' });
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.json().error, 'email_send_failed');
    fakeEmail.state.fail = null;
    const rows = await db.query("SELECT count(*)::int AS c FROM email_codes WHERE lower(email)='smtp_fail@example.com'");
    assert.equal(rows.rows[0].c, 1, '发送失败验证码仍保留');
  });

  test('非法 email/purpose → 400', async () => {
    assert.equal((await post('/api/auth/email-code', { email: 'not-an-email', purpose: 'register' })).statusCode, 400);
    assert.equal((await post('/api/auth/email-code', { email: 'a@b.com', purpose: 'other' })).statusCode, 400);
    assert.equal((await post('/api/auth/email-code', {})).statusCode, 400);
  });
});

describe('POST /api/auth/register（邮箱+验证码）', () => {
  test('注册成功：user_id=u_+12hex、email_verified_at、token_version=1、消费验证码；旧 user_id 注册被拒', async () => {
    const email = 'new_email_user@example.com';
    const code = await requestCode(email, 'register');
    const response = await post('/api/auth/register', { email, code, password: PASSWORD, nickname: '邮箱用户' });
    assert.equal(response.statusCode, 201, response.payload);
    const body = response.json();
    assert.match(body.user_id, /^u_[0-9a-f]{12}$/);
    assert.equal(body.email, email);
    assert.ok(body.token && body.token.split('.').length === 3);
    assert.ok(!Number.isNaN(Date.parse(body.token_expires_at)));

    const rows = await db.query('SELECT * FROM parents WHERE user_id = $1', [body.user_id]);
    assert.equal(rows.rows[0].email, email);
    assert.equal(rows.rows[0].status, 'active');
    assert.equal(rows.rows[0].token_version, 1);
    assert.ok(rows.rows[0].email_verified_at);
    assert.equal(rows.rows[0].nickname, '邮箱用户');

    const codeRow = await db.query("SELECT consumed_at FROM email_codes WHERE lower(email)=$1 AND purpose='register'", [email]);
    assert.ok(codeRow.rows[0].consumed_at, '验证码已消费');

    // 旧公开注册格式（user_id+password）不再接受
    const legacy = await post('/api/auth/register', { user_id: 'old_style_user', password: PASSWORD });
    assert.equal(legacy.statusCode, 400);
  });

  test('错误/过期/已用验证码 → 400 invalid_code；弱密码 400 weak_password', async () => {
    const email = 'bad_code_user@example.com';
    const code = await requestCode(email, 'register');
    const wrong = await post('/api/auth/register', { email, code: code === '000000' ? '111111' : '000000', password: PASSWORD });
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error, 'invalid_code');
    const weak = await post('/api/auth/register', { email, code, password: 'short1' });
    assert.equal(weak.statusCode, 400);
    assert.equal(weak.json().error, 'weak_password');
    // 弱密码校验在消费码之前：正确码仍可注册
    const ok = await post('/api/auth/register', { email, code, password: PASSWORD });
    assert.equal(ok.statusCode, 201, ok.payload);
  });

  test('邮箱重复注册 → 409 email_exists', async () => {
    const email = 'dup_email_user@example.com';
    const code = await requestCode(email, 'register');
    assert.equal((await post('/api/auth/register', { email, code, password: PASSWORD })).statusCode, 201);
    // 直接插入一条新 register 验证码（绕过 60s 限制），模拟并发/重复提交
    const { hashEmailCode } = await import('../src/email.js');
    const { config } = ctx;
    await db.query(
      "INSERT INTO email_codes (email, purpose, code_hash, expires_at, ip) VALUES ($1,'register',$2, now() + interval '10 minutes', '127.0.0.1')",
      [email, hashEmailCode(config.apiTokenSecret, email, 'register', '123456')],
    );
    const duplicate = await post('/api/auth/register', { email, code: '123456', password: PASSWORD });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error, 'email_exists');
  });
});

describe('POST /api/auth/login（email 或 legacy user_id）', () => {
  test('email 登录（大小写不敏感、响应带 email）；legacy user_id 登录仍可用（email=null）', async () => {
    const email = 'login_email_user@example.com';
    const code = await requestCode(email, 'register');
    const registered = await post('/api/auth/register', { email, code, password: PASSWORD });
    assert.equal(registered.statusCode, 201);
    const userId = registered.json().user_id;

    const byEmail = await post('/api/auth/login', { email: email.toUpperCase(), password: PASSWORD });
    assert.equal(byEmail.statusCode, 200, byEmail.payload);
    assert.equal(byEmail.json().user_id, userId);
    assert.equal(byEmail.json().email, email);
    assert.ok(byEmail.json().token);

    const legacy = await post('/api/auth/login', { user_id: 'parenttest', password: PARENT_PASSWORD });
    assert.equal(legacy.statusCode, 200, legacy.payload);
    assert.equal(legacy.json().user_id, 'parenttest');
    assert.equal(legacy.json().email, null);

    const wrong = await post('/api/auth/login', { email, password: 'WrongPass12345' });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error, 'invalid_credentials');
  });
});

describe('POST /api/auth/password/reset（找回密码）', () => {
  test('重置成功：旧 token 失效、旧密码不可登录、新密码可登录、验证码一次性、锁定清除', async () => {
    const email = 'reset_user@example.com';
    const code = await requestCode(email, 'register');
    const registered = await post('/api/auth/register', { email, code, password: PASSWORD });
    assert.equal(registered.statusCode, 201);
    const oldToken = registered.json().token;
    const before = await app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${oldToken}` } });
    assert.equal(before.statusCode, 200);

    const resetCode = await requestCode(email, 'reset');
    const reset = await post('/api/auth/password/reset', { email, code: resetCode, new_password: 'BrandNewPass987' });
    assert.equal(reset.statusCode, 200, reset.payload);
    assert.equal(reset.json().ok, true);

    const oldTokenAfter = await app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${oldToken}` } });
    assert.equal(oldTokenAfter.statusCode, 401, '旧 token 必须失效');

    assert.equal((await post('/api/auth/login', { email, password: PASSWORD })).statusCode, 401);
    assert.equal((await post('/api/auth/login', { email, password: 'BrandNewPass987' })).statusCode, 200);

    const reused = await post('/api/auth/password/reset', { email, code: resetCode, new_password: 'AnotherPass456' });
    assert.equal(reused.statusCode, 400);
    assert.equal(reused.json().error, 'invalid_code');
  });

  test('reset 弱密码/未知邮箱/错误码 → 400（不泄露存在性）；错误不消费验证码', async () => {
    const email = 'reset_weak@example.com';
    const regCode = await requestCode(email, 'register');
    assert.equal((await post('/api/auth/register', { email, code: regCode, password: PASSWORD })).statusCode, 201);
    const resetCode = await requestCode(email, 'reset');

    const weak = await post('/api/auth/password/reset', { email, code: resetCode, new_password: 'short1' });
    assert.equal(weak.statusCode, 400);
    assert.equal(weak.json().error, 'weak_password');

    const wrongCode = await post('/api/auth/password/reset', { email, code: resetCode === '000000' ? '111111' : '000000', new_password: 'BrandNewPass987' });
    assert.equal(wrongCode.statusCode, 400);
    assert.equal(wrongCode.json().error, 'invalid_code');

    const unknown = await post('/api/auth/password/reset', { email: 'nobody_reset@example.com', code: '123456', new_password: 'BrandNewPass987' });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().error, 'invalid_code');

    // 前面的失败不应消费正确码
    const ok = await post('/api/auth/password/reset', { email, code: resetCode, new_password: 'BrandNewPass987' });
    assert.equal(ok.statusCode, 200, ok.payload);
  });
});

describe('验证码限流（email_codes 计数）', () => {
  test('同邮箱 60s、同邮箱 10/h、同 IP 30/h；超限 429 + Retry-After', async () => {
    const email = 'limit_email@example.com';
    await requestCode(email, 'register');
    const tooSoon = await post('/api/auth/email-code', { email, purpose: 'register' });
    assert.equal(tooSoon.statusCode, 429);

    // 同邮箱 10 次/小时：插入 9 条历史（+刚才 1 条 = 10）
    for (let i = 0; i < 9; i += 1) {
      await db.query(
        "INSERT INTO email_codes (email, purpose, code_hash, expires_at, ip, created_at) VALUES ($1,'register','h', now()+interval '10 minutes', '127.0.0.1', now() - interval '5 minutes')",
        [email],
      );
    }
    const overEmail = await post('/api/auth/email-code', { email: 'another_limit@example.com', purpose: 'register' });
    // another_limit 未超邮箱限制，但同 IP 30/h 尚未触发 → 应 202（用于确认流程）
    assert.equal(overEmail.statusCode, 202, overEmail.payload);
    const overEmail2 = await post('/api/auth/email-code', { email, purpose: 'register' });
    assert.equal(overEmail2.statusCode, 429, '同邮箱 10 次/小时应 429');

    // 同 IP 30 次/小时：插入足够历史后新邮箱也 429
    const { rows } = await db.query("SELECT count(*)::int AS c FROM email_codes WHERE ip='127.0.0.1' AND created_at > now() - interval '1 hour'");
    for (let i = rows[0].c; i < 30; i += 1) {
      await db.query(
        "INSERT INTO email_codes (email, purpose, code_hash, expires_at, ip, created_at) VALUES ($1,'register','h', now()+interval '10 minutes', '127.0.0.1', now() - interval '5 minutes')",
        [`ipfill${i}@example.com`],
      );
    }
    const overIp = await post('/api/auth/email-code', { email: 'fresh_ip_limit@example.com', purpose: 'register' });
    assert.equal(overIp.statusCode, 429);
    assert.ok(Number(overIp.headers['retry-after']) > 0);
  });
});
