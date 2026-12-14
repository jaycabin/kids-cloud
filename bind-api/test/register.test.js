/**
 * register.test.js — 家长自助注册 POST /api/auth/register（契约 §6.2 P0）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { verifySecret } from '../src/security/hash.js';
import { createTestApp } from './helpers/harness.js';
import { createPgliteDb } from './helpers/pglite.js';
import { seedDevice } from './helpers/seed.js';

let ctx;
let app;
let db;

async function register(payload) {
  return app.inject({ method: 'POST', url: '/api/auth/register', payload });
}

function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

describe('POST /api/auth/register（家长注册）', () => {
  before(async () => {
    db = await createPgliteDb();
    await seedDevice(db, { deviceId: 'KIDS-REG-DEV' }); // 与注册 user_id 冲突测试用（未绑定）
    ctx = await createTestApp({ db });
    app = ctx.app;
  });

  after(async () => {
    await app.close();
  });

  test('注册成功：201 返回与登录一致 {token, token_expires_at, user_id}；parents 行 active/token_version=1/nickname；可登录', async () => {
    const response = await register({ user_id: 'new_parent_1', password: 'NewParent12345', nickname: '小明爸爸' });
    assert.equal(response.statusCode, 201, response.payload);
    const body = response.json();
    assert.ok(body.token && body.token.split('.').length === 3, '返回 JWT');
    assert.ok(!Number.isNaN(Date.parse(body.token_expires_at)), 'token_expires_at 为 ISO 时间');
    assert.equal(body.user_id, 'new_parent_1');
    assert.ok(body.request_id);

    // 新 token 立即可用
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: bearer(body.token) });
    assert.equal(me.statusCode, 200, me.payload);
    assert.equal(me.json().user_id, 'new_parent_1');

    // 库内字段：status=active、token_version=1、nickname 已存、密码为 argon2 哈希
    const { rows } = await db.query('SELECT * FROM parents WHERE user_id = $1', ['new_parent_1']);
    assert.equal(rows[0].status, 'active');
    assert.equal(rows[0].token_version, 1);
    assert.equal(rows[0].nickname, '小明爸爸');
    assert.notEqual(rows[0].password_hash, 'NewParent12345');
    assert.equal(await verifySecret(rows[0].password_hash, 'NewParent12345'), true);
    assert.equal(await verifySecret(rows[0].password_hash, 'WrongPassword123'), false);

    // 注册后可正常登录（P1），并写审计
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: 'new_parent_1', password: 'NewParent12345' } });
    assert.equal(login.statusCode, 200, login.payload);
    assert.equal(login.json().user_id, 'new_parent_1');
    const audit = await db.query("SELECT count(*)::int AS c FROM audit_log WHERE action = 'auth.register' AND actor_id = 'new_parent_1'");
    assert.ok(audit.rows[0].c >= 1);
  });

  test('重复 user_id → 409 user_exists（不泄露其他信息/不签发 token）', async () => {
    const response = await register({ user_id: 'new_parent_1', password: 'AnotherPass12345' });
    assert.equal(response.statusCode, 409, response.payload);
    const body = response.json();
    assert.equal(body.error, 'user_exists');
    assert.equal(Object.hasOwn(body, 'token'), false);
    assert.equal(Object.hasOwn(body, 'user_id'), false);
    assert.ok(body.request_id);
    // 原账号密码未被覆盖
    const { rows } = await db.query('SELECT password_hash FROM parents WHERE user_id = $1', ['new_parent_1']);
    assert.equal(await verifySecret(rows[0].password_hash, 'NewParent12345'), true);
    assert.equal(await verifySecret(rows[0].password_hash, 'AnotherPass12345'), false);
  });

  test('user_id 与已有设备同 ID → 409 user_exists（防 MQTT 裸 ID 歧义，统一冲突码）', async () => {
    const response = await register({ user_id: 'KIDS-REG-DEV', password: 'NewParent12345' });
    assert.equal(response.statusCode, 409, response.payload);
    assert.equal(response.json().error, 'user_exists');
    const { rows } = await db.query('SELECT count(*)::int AS c FROM parents WHERE user_id = $1', ['KIDS-REG-DEV']);
    assert.equal(rows[0].c, 0);
  });

  test('参数/密码策略校验：非法 user_id、弱密码、超长 nickname、缺失字段 → 400', async () => {
    const invalidId = await register({ user_id: 'ab', password: 'NewParent12345' });
    assert.equal(invalidId.statusCode, 400);
    assert.equal(invalidId.json().error, 'invalid_request');
    const badChars = await register({ user_id: 'bad id!', password: 'NewParent12345' });
    assert.equal(badChars.statusCode, 400);

    for (const [password, reason] of [['short1', 'password_too_short'], ['abcdefghijk', 'password_missing_digit'], ['1234567890', 'password_missing_letter']]) {
      const weak = await register({ user_id: 'weak_user_1', password });
      assert.equal(weak.statusCode, 400, `${password}: ${weak.payload}`);
      assert.equal(weak.json().error, 'weak_password');
      assert.equal(weak.json().message, reason);
    }
    const longNick = await register({ user_id: 'nick_user_1', password: 'NewParent12345', nickname: '昵'.repeat(33) });
    assert.equal(longNick.statusCode, 400);
    assert.equal(longNick.json().error, 'invalid_request');

    const missing = await app.inject({ method: 'POST', url: '/api/auth/register', payload: {} });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error, 'invalid_request');

    // 校验失败不得创建账号
    const created = await db.query("SELECT count(*)::int AS c FROM parents WHERE user_id IN ('weak_user_1','nick_user_1')");
    assert.equal(created.rows[0].c, 0);
  });

  test('可选 nickname：缺省/空白存储为 NULL；纯空白不报错', async () => {
    const noNick = await register({ user_id: 'no_nick_user', password: 'NewParent12345' });
    assert.equal(noNick.statusCode, 201, noNick.payload);
    const blankNick = await register({ user_id: 'blank_nick_user', password: 'NewParent12345', nickname: '   ' });
    assert.equal(blankNick.statusCode, 201, blankNick.payload);
    const { rows } = await db.query("SELECT user_id, nickname FROM parents WHERE user_id IN ('no_nick_user','blank_nick_user') ORDER BY user_id");
    assert.equal(rows[0].nickname, null);
    assert.equal(rows[1].nickname, null);
  });

  test('防刷限流：同一 IP 超过 20 次/10 分钟后 429 too_many_requests + Retry-After', async () => {
    let limited = null;
    for (let i = 0; i < 30 && !limited; i += 1) {
      const response = await register({ user_id: 'x', password: 'y' }); // 非法请求也计数（低成本耗尽）
      if (response.statusCode === 429) limited = response;
      else assert.equal(response.statusCode, 400);
    }
    assert.ok(limited, '应触发 429');
    assert.equal(limited.json().error, 'too_many_requests');
    assert.ok(Number(limited.headers['retry-after']) > 0);

    // 限流期内即使合法请求也被拒绝
    const valid = await register({ user_id: 'rate_limited_user', password: 'NewParent12345' });
    assert.equal(valid.statusCode, 429);
    const { rows } = await db.query("SELECT count(*)::int AS c FROM parents WHERE user_id = 'rate_limited_user'");
    assert.equal(rows[0].c, 0);
  });
});
