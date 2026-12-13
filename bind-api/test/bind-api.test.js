/**
 * bind-api.test.js — 家长 HTTP API 集成测试（P1/P2/P3/P4/P5/P6 + I1/P7）。
 *
 * 真数据：PGlite 执行 postgres/init/002_schema.sql；真 argon2id hash（测试数据各 2–3 份）；
 * 真 JWT（API_TOKEN_SECRET 测试常量）；fastify.inject 走完整路由/错误处理链。
 * 不依赖 docker / 真实 postgres / 网络（见 docs/04 §6）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { DbError } from '../src/errors.js';
import { verifySecret } from '../src/security/hash.js';
import { createTestApp, waitForAudit } from './helpers/harness.js';
import { createPgliteDb } from './helpers/pglite.js';
import { PARENT_PASSWORD, seedDevice, seedParent } from './helpers/seed.js';

const INTERNAL_TOKEN = 'test-only-internal-token-0123456789abcdef0123456789abcdef';

/** @type {Awaited<ReturnType<typeof createTestApp>>} */
let ctx;
let db;
let app;
let emqx;

// 预签发 JWT（登录接口本身在 P1 用例里单独验证）
let tokenA; // u10001
let tokenB; // u20002
let tokenPwd; // u40004（P2 改密）
let tokenLoginLock; // u50005（P1 锁定）
let tokenBindLock; // u60006（P5 锁定）
let tokenUserLock; // u60007（P5 user 级锁定）
let tokenWindow; // u60009（P5 窗口重置）

async function login(userId, password = PARENT_PASSWORD) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: userId, password } });
  assert.equal(res.statusCode, 200, `login fixture failed for ${userId}: ${res.payload}`);
  return res.json().token;
}

function authHeaders(token) {
  return { authorization: `Bearer ${token}` };
}

describe('bind-api HTTP 集成（PGlite 真 schema + 真 argon2 + 真 JWT）', () => {
  before(async () => {
    db = await createPgliteDb();
    await seedParent(db, { userId: 'u10001' });
    await seedParent(db, { userId: 'u20002' });
    await seedParent(db, { userId: 'u40004' }); // P2 改密专用
    await seedParent(db, { userId: 'u50005' }); // P1 登录锁定专用
    await seedParent(db, { userId: 'u60006' }); // P5 设备级锁定专用
    await seedParent(db, { userId: 'u60007' }); // P5 user 级锁定专用
    await seedParent(db, { userId: 'u60009' }); // P5 失败窗口重置专用
    await seedParent(db, { userId: 'u70007' }); // JWT disabled 校验专用
    await seedParent(db, { userId: 'u80008' }); // audit 事务回滚专用

    await seedDevice(db, { deviceId: 'KIDS-0001', bindCode: '123456' }); // 待绑定
    await seedDevice(db, { deviceId: 'KIDS-0002', bindCode: '654321', ownerUserId: 'u20002' }); // 他人设备
    await seedDevice(db, { deviceId: 'KIDS-0003', bindCode: '111111', ownerUserId: 'u10001' }); // 本人已绑定
    await seedDevice(db, { deviceId: 'KIDS-0004', bindCode: '222222', status: 'disabled' }); // 禁用设备
    await seedDevice(db, { deviceId: 'KIDS-0005', bindCode: '999999' }); // P5 设备级锁定目标
    await seedDevice(db, { deviceId: 'KIDS-L01', bindCode: '010101' }); // user 级锁定累积
    await seedDevice(db, { deviceId: 'KIDS-L02', bindCode: '020202' });
    await seedDevice(db, { deviceId: 'KIDS-L03', bindCode: '030303' });
    await seedDevice(db, { deviceId: 'KIDS-W01', bindCode: '888888' }); // 窗口重置
    await seedDevice(db, { deviceId: 'KIDS-TX001', bindCode: '777777' }); // audit 事务回滚

    ctx = await createTestApp({ db });
    app = ctx.app;
    emqx = ctx.emqx;

    tokenA = await login('u10001');
    tokenB = await login('u20002');
    tokenPwd = await login('u40004');
    tokenLoginLock = await login('u50005');
    tokenBindLock = await login('u60006');
    tokenUserLock = await login('u60007');
    tokenWindow = await login('u60009');
  });

  after(async () => {
    if (app) await app.close(); // onClose → db.close（PGlite）
  });

  // -------------------------------------------------------------------------
  // P1 登录（契约 §6.2）
  // -------------------------------------------------------------------------
  describe('P1 POST /api/auth/login', () => {
    test('正确凭据：200 + JWT（sub/ver/exp reachable）+ token_expires_at', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { user_id: 'u10001', password: PARENT_PASSWORD },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.user_id, 'u10001');
      assert.match(body.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'HS256 JWT shape');
      assert.ok(Number.isFinite(Date.parse(body.token_expires_at)));
      assert.ok(Date.parse(body.token_expires_at) > Date.now(), 'expires in the future');
      assert.ok(typeof body.request_id === 'string' && body.request_id.length > 0);
      assert.equal(res.headers['x-request-id'], body.request_id, 'x-request-id echoed');

      // 签发的 token 通过真 JWT 校验链（签名/exp/用户存在/status/token_version）
      const me = await app.inject({ method: 'GET', url: '/api/me', headers: authHeaders(body.token) });
      assert.equal(me.statusCode, 200);
      assert.equal(me.json().user_id, 'u10001');
      assert.ok(Number.isFinite(Date.parse(me.json().created_at)));
    });

    test('错误密码与不存在用户统一 401 invalid_credentials（防枚举）', async () => {
      const wrong = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { user_id: 'u10001', password: 'WrongPassword1' },
      });
      assert.equal(wrong.statusCode, 401);
      assert.equal(wrong.json().error, 'invalid_credentials');

      const missing = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { user_id: 'u-nobody', password: 'WrongPassword1' },
      });
      assert.equal(missing.statusCode, 401);
      assert.equal(missing.json().error, 'invalid_credentials');

      const malformed = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: 'u10001' } });
      assert.equal(malformed.statusCode, 401, 'P1 请求体非法也按 401 处理，不泄露字段细节');
      assert.equal(malformed.json().error, 'invalid_credentials');
    });

    test('15 分钟窗口 5 次失败后第 6 次 429 locked + Retry-After（A11/P1）', async () => {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { user_id: 'u50005', password: 'WrongPassword1' },
        });
        assert.equal(res.statusCode, 401, `attempt ${attempt} should be 401`);
      }
      const locked = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { user_id: 'u50005', password: PARENT_PASSWORD }, // 即使密码正确也锁定
      });
      assert.equal(locked.statusCode, 429);
      assert.equal(locked.json().error, 'locked');
      const retryAfter = Number(locked.headers['retry-after']);
      assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, `Retry-After must be a positive integer, got ${locked.headers['retry-after']}`);

      const { rows } = await db.query(
        "SELECT fail_count, locked_until FROM auth_failures WHERE scope = 'login' AND subject = 'u50005'",
      );
      assert.equal(rows[0].fail_count, 5);
      assert.ok(rows[0].locked_until instanceof Date && rows[0].locked_until.getTime() > Date.now());
    });

    test('body 上限 16 KiB：超限返回 413 payload_too_large（契约 §6.1）', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ user_id: 'u10001', password: 'a'.repeat(17000) }),
      });
      assert.equal(res.statusCode, 413);
      assert.equal(res.json().error, 'payload_too_large');
    });
  });

  // -------------------------------------------------------------------------
  // JWT 校验 / P3 / P4（契约 §6.1 §6.2）
  // -------------------------------------------------------------------------
  describe('JWT 守卫与读取接口', () => {
    test('未带 JWT 调 /api/devices 返回 401（不是 502/500）（A13）', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/devices' });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error, 'invalid_token');
    });

    test('篡改 JWT 签名返回 401 invalid_token', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: authHeaders(`${tokenA}x`),
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error, 'invalid_token');
    });

    test('家长被禁用后已签发 JWT 立即失效（每次请求校验 status，契约 §6.1）', async () => {
      const token = await login('u70007');
      assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: authHeaders(token) })).statusCode, 200);
      await db.query("UPDATE parents SET status = 'disabled' WHERE user_id = 'u70007'");
      const res = await app.inject({ method: 'GET', url: '/api/me', headers: authHeaders(token) });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json().error, 'invalid_token');
    });

    test('P4 /api/devices 只返回本人设备（owner）', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/devices', headers: authHeaders(tokenB) });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.ok(Array.isArray(body.devices));
      assert.deepEqual(
        body.devices.map((device) => device.device_id),
        ['KIDS-0002'],
        'u20002 owns only KIDS-0002',
      );
      assert.equal(body.devices[0].role, 'owner');
      assert.ok(Number.isFinite(Date.parse(body.devices[0].bound_at)));
    });
  });

  // -------------------------------------------------------------------------
  // P2 改密：token_version 失效（契约 §6.2 P2 + §6.1）
  // -------------------------------------------------------------------------
  describe('P2 POST /api/auth/password', () => {
    test('改密成功 204；旧 JWT 因 token_version 失效；新密码可登录', async () => {
      const changed = await app.inject({
        method: 'POST',
        url: '/api/auth/password',
        headers: authHeaders(tokenPwd),
        payload: { old_password: PARENT_PASSWORD, new_password: 'NewParentPass456' },
      });
      assert.equal(changed.statusCode, 204);

      const stale = await app.inject({ method: 'GET', url: '/api/me', headers: authHeaders(tokenPwd) });
      assert.equal(stale.statusCode, 401, '旧 token 必须因 token_version+1 失效');
      assert.equal(stale.json().error, 'invalid_token');

      const { rows } = await db.query("SELECT token_version FROM parents WHERE user_id = 'u40004'");
      assert.equal(rows[0].token_version, 1);

      await login('u40004', 'NewParentPass456');
      const oldPassword = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { user_id: 'u40004', password: PARENT_PASSWORD },
      });
      assert.equal(oldPassword.statusCode, 401);
      assert.equal(emqx.calls.includes('usr:u40004'), true, 'P2 改密后踢该家长 MQTT 会话（契约 §6.3）');
    });

    test('弱密码 400 weak_password；旧密码错 401', async () => {
      const weak = await app.inject({
        method: 'POST',
        url: '/api/auth/password',
        headers: authHeaders(tokenA),
        payload: { old_password: PARENT_PASSWORD, new_password: 'short1' },
      });
      assert.equal(weak.statusCode, 400);
      assert.equal(weak.json().error, 'weak_password');

      const wrongOld = await app.inject({
        method: 'POST',
        url: '/api/auth/password',
        headers: authHeaders(tokenA),
        payload: { old_password: 'WrongPassword1', new_password: 'AnotherPass789' },
      });
      assert.equal(wrongOld.statusCode, 401);
      assert.equal(wrongOld.json().error, 'invalid_credentials');
    });
  });

  // -------------------------------------------------------------------------
  // P5 绑定（契约 §6.2 P5 / §10 A12）
  // -------------------------------------------------------------------------
  describe('P5 POST /api/bind', () => {
    test('400 invalid_bind_code：码格式非法 / 设备不存在 / 设备禁用统一防枚举', async () => {
      const malformed = await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-0001', bind_code: '12ab' },
      });
      assert.equal(malformed.statusCode, 400);
      assert.equal(malformed.json().error, 'invalid_bind_code');

      const missing = await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-NOPE', bind_code: '123456' },
      });
      assert.equal(missing.statusCode, 400);
      assert.equal(missing.json().error, 'invalid_bind_code');

      const disabled = await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-0004', bind_code: '222222' },
      });
      assert.equal(disabled.statusCode, 400);
      assert.equal(disabled.json().error, 'invalid_bind_code');
    });

    test('403 forbidden：设备已绑定到其他家长（正确 bind_code）', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-0002', bind_code: '654321' },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error, 'forbidden');
    });

    test('409 already_bound：设备已绑定到本人（正确 bind_code）', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-0003', bind_code: '111111' },
      });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().error, 'already_bound');
    });

    test('成功绑定 200：写 owner/bound_at + audit，且失败计数清零', async () => {
      // 先制造一次 bind 失败（KIDS-0004 禁用 → 400），验证成功路径会清零 user 级计数
      await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-0004', bind_code: '000000' },
      });
      const before = await db.query(
        "SELECT subject, fail_count FROM auth_failures WHERE scope = 'bind' AND subject IN ('u10001', 'KIDS-0001')",
      );
      // 前面的非法/禁用设备用例已给 user 级计入失败（device 级 / user 级各记一次）
      const userFailure = before.rows.find((row) => row.subject === 'u10001');
      assert.ok(userFailure && userFailure.fail_count >= 1, 'user 级 bind 失败计数应存在');

      const res = await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-0001', bind_code: '123456' },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.ok, true);
      assert.equal(body.device_id, 'KIDS-0001');
      assert.ok(Number.isFinite(Date.parse(body.bound_at)));
      assert.ok(typeof body.request_id === 'string');

      const { rows } = await db.query(
        "SELECT owner_user, bound_at FROM devices WHERE device_id = 'KIDS-0001'",
      );
      assert.equal(rows[0].owner_user, 'u10001');
      assert.ok(rows[0].bound_at instanceof Date);

      const audit = await waitForAudit(db, 'device.bind');
      assert.ok(audit, 'device.bind audit row should exist');
      assert.equal(audit.actor_type, 'parent');
      assert.equal(audit.actor_id, 'u10001');
      assert.equal(audit.device_id, 'KIDS-0001');

      const afterFailures = await db.query(
        "SELECT subject FROM auth_failures WHERE scope = 'bind' AND subject IN ('u10001', 'KIDS-0001')",
      );
      assert.deepEqual(afterFailures.rows, [], '成功绑定必须清零 user 级与 device 级失败计数');
    });

    test('P3/P4 绑定后可见：/api/me device_count、/api/devices 含新设备', async () => {
      const me = await app.inject({ method: 'GET', url: '/api/me', headers: authHeaders(tokenA) });
      assert.equal(me.statusCode, 200);
      assert.equal(me.json().user_id, 'u10001');
      assert.equal(me.json().device_count, 2, 'KIDS-0001 + KIDS-0003');

      const list = await app.inject({ method: 'GET', url: '/api/devices', headers: authHeaders(tokenA) });
      assert.equal(list.statusCode, 200);
      const ids = list.json().devices.map((device) => device.device_id).sort();
      assert.deepEqual(ids, ['KIDS-0001', 'KIDS-0003']);
      assert.ok(list.json().devices.every((device) => device.role === 'owner'));
    });

    test('429 locked：设备级 5 次 bind_code 错误后第 6 次锁定（A11）', async () => {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/bind',
          headers: authHeaders(tokenBindLock),
          payload: { device_id: 'KIDS-0005', bind_code: '000000' },
        });
        assert.equal(res.statusCode, 400, `attempt ${attempt} should be 400 invalid_bind_code`);
      }
      const locked = await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenBindLock),
        payload: { device_id: 'KIDS-0005', bind_code: '999999' }, // 正确码也被锁定拦截
      });
      assert.equal(locked.statusCode, 429);
      assert.equal(locked.json().error, 'locked');
      assert.ok(Number(locked.headers['retry-after']) >= 1);

      const { rows } = await db.query(
        "SELECT fail_count FROM auth_failures WHERE scope = 'bind' AND subject = 'KIDS-0005'",
      );
      assert.equal(rows[0].fail_count, 5);
    });

    test('429 locked：user 级 60min/10 次失败 → 锁定（双 key 中的 user 档）', async () => {
      // 5 次打在 L01（触发 device 档）、5 次打在 L02（user 档累计到 10）
      for (const [deviceId, bindCode] of [
        ['KIDS-L01', '010101'],
        ['KIDS-L02', '020202'],
      ]) {
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          const res = await app.inject({
            method: 'POST',
            url: '/api/bind',
            headers: authHeaders(tokenUserLock),
            payload: { device_id: deviceId, bind_code: '000000' },
          });
          assert.equal(res.statusCode, 400, `${deviceId} attempt ${attempt} should be 400 (bindCode=${bindCode})`);
        }
      }
      const locked = await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenUserLock),
        payload: { device_id: 'KIDS-L03', bind_code: '030303' }, // 全新设备 + 正确码，但 user 已被锁
      });
      assert.equal(locked.statusCode, 429);
      assert.equal(locked.json().error, 'locked');
      assert.ok(Number(locked.headers['retry-after']) >= 1);

      const { rows } = await db.query(
        "SELECT fail_count, locked_until FROM auth_failures WHERE scope = 'bind' AND subject = 'u60007'",
      );
      assert.equal(rows[0].fail_count, 10);
      assert.ok(rows[0].locked_until instanceof Date && rows[0].locked_until.getTime() > Date.now());
    });

    test('失败计数窗口过期后自动重置为 1（SQL 窗口语义，契约 §6.2 P5）', async () => {
      // 先累计 2 次失败
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        await app.inject({
          method: 'POST',
          url: '/api/bind',
          headers: authHeaders(tokenWindow),
          payload: { device_id: 'KIDS-W01', bind_code: '000000' },
        });
      }
      let row = await db.query(
        "SELECT fail_count FROM auth_failures WHERE scope = 'bind' AND subject = 'KIDS-W01'",
      );
      assert.equal(row.rows[0].fail_count, 2);

      // 把窗口起点拨回 11 分钟前（device 档窗口 10 分钟）→ 下一次失败应开启新窗口并从 1 计数
      await db.query(
        "UPDATE auth_failures SET first_failed_at = now() - interval '11 minutes' WHERE scope = 'bind' AND subject = 'KIDS-W01'",
      );
      await app.inject({
        method: 'POST',
        url: '/api/bind',
        headers: authHeaders(tokenWindow),
        payload: { device_id: 'KIDS-W01', bind_code: '000000' },
      });
      row = await db.query(
        "SELECT fail_count, locked_until FROM auth_failures WHERE scope = 'bind' AND subject = 'KIDS-W01'",
      );
      assert.equal(row.rows[0].fail_count, 1, '窗口过期后计数重置为 1');
      assert.equal(row.rows[0].locked_until, null);
    });
  });

  // -------------------------------------------------------------------------
  // P6 解绑（契约 §6.2 P6 / §6.3）
  // -------------------------------------------------------------------------
  describe('P6 POST /api/unbind', () => {
    test('204 解绑成功：owner 置空、写 audit、踢设备与该家长会话', async () => {
      emqx.calls.length = 0;
      const res = await app.inject({
        method: 'POST',
        url: '/api/unbind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-0001' },
      });
      assert.equal(res.statusCode, 204);
      assert.equal(res.payload, '');

      const { rows } = await db.query(
        "SELECT owner_user, bound_at FROM devices WHERE device_id = 'KIDS-0001'",
      );
      assert.equal(rows[0].owner_user, null);
      assert.equal(rows[0].bound_at, null);

      const audit = await waitForAudit(db, 'device.unbind');
      assert.ok(audit);
      assert.equal(audit.actor_id, 'u10001');
      assert.equal(audit.device_id, 'KIDS-0001');

      assert.deepEqual(emqx.calls.slice().sort(), ['dev:KIDS-0001', 'usr:u10001'], '写库后踢设备+家长会话');
    });

    test('403 forbidden：非 owner / 设备不存在 / 非法 ID 统一不泄露', async () => {
      const otherOwner = await app.inject({
        method: 'POST',
        url: '/api/unbind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-0002' },
      });
      assert.equal(otherOwner.statusCode, 403);
      assert.equal(otherOwner.json().error, 'forbidden');

      const notFound = await app.inject({
        method: 'POST',
        url: '/api/unbind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'KIDS-NOPE' },
      });
      assert.equal(notFound.statusCode, 403);

      const invalidId = await app.inject({
        method: 'POST',
        url: '/api/unbind',
        headers: authHeaders(tokenA),
        payload: { device_id: 'ab' },
      });
      assert.equal(invalidId.statusCode, 403);
    });
  });

  // -------------------------------------------------------------------------
  // I1 设备开通（契约 §6.3）
  // -------------------------------------------------------------------------
  describe('I1 POST /internal/devices', () => {
    test('缺失/错误 x-internal-token → 401 unauthorized', async () => {
      const missing = await app.inject({
        method: 'POST',
        url: '/internal/devices',
        payload: { device_id: 'KIDS-NEW01' },
      });
      assert.equal(missing.statusCode, 401);
      assert.equal(missing.json().error, 'unauthorized');

      const wrong = await app.inject({
        method: 'POST',
        url: '/internal/devices',
        headers: { 'x-internal-token': `${INTERNAL_TOKEN}-wrong` },
        payload: { device_id: 'KIDS-NEW01' },
      });
      assert.equal(wrong.statusCode, 401);
    });

    test('201 返回一次性明文凭据，数据库中只存 argon2id hash', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/internal/devices',
        headers: { 'x-internal-token': INTERNAL_TOKEN },
        payload: { device_id: 'KIDS-NEW01', model: 'R1', display_name: '测试设备' },
      });
      assert.equal(res.statusCode, 201);
      const body = res.json();
      assert.equal(body.device_id, 'KIDS-NEW01');
      assert.equal(body.mqtt_username, 'dev:KIDS-NEW01');
      assert.match(body.mqtt_password, /^[0-9a-f]{64}$/, '64 hex device secret（32 字节 CSPRNG）');
      assert.match(body.bind_code, /^\d{6}$/, '6 位十进制 bind_code');
      assert.equal(body.bind_code_version, 1);
      assert.ok(typeof body.request_id === 'string');

      const { rows } = await db.query(
        'SELECT secret_hash, bind_code_hash, status FROM devices WHERE device_id = $1',
        ['KIDS-NEW01'],
      );
      assert.equal(rows.length, 1);
      const device = rows[0];
      assert.equal(device.status, 'active');
      assert.match(device.secret_hash, /^\$argon2id\$/, 'secret 只存 argon2id hash');
      assert.match(device.bind_code_hash, /^\$argon2id\$/, 'bind_code 只存 argon2id hash');
      assert.notEqual(device.secret_hash, body.mqtt_password);
      assert.notEqual(device.bind_code_hash, body.bind_code);
      assert.equal(await verifySecret(device.secret_hash, body.mqtt_password), true);
      assert.equal(await verifySecret(device.bind_code_hash, body.bind_code), true);

      // 响应中的一次性明文不得出现在库中任何列（入库的只有 hash）
      const dumped = JSON.stringify(device);
      assert.equal(dumped.includes(body.mqtt_password), false, 'secret 明文不得入库');
      assert.equal(dumped.includes(body.bind_code), false, 'bind_code 明文不得入库');

      const audit = await waitForAudit(db, 'device.provision');
      assert.ok(audit);
      assert.equal(audit.device_id, 'KIDS-NEW01');
    });

    test('409 conflict：device_id 重复 / 与既有 user_id 冲突', async () => {
      const duplicate = await app.inject({
        method: 'POST',
        url: '/internal/devices',
        headers: { 'x-internal-token': INTERNAL_TOKEN },
        payload: { device_id: 'KIDS-NEW01' },
      });
      assert.equal(duplicate.statusCode, 409);
      assert.equal(duplicate.json().error, 'conflict');

      const collidesWithParent = await app.inject({
        method: 'POST',
        url: '/internal/devices',
        headers: { 'x-internal-token': INTERNAL_TOKEN },
        payload: { device_id: 'u10001' },
      });
      assert.equal(collidesWithParent.statusCode, 409);
      assert.equal(collidesWithParent.json().error, 'conflict');
    });
  });

  // -------------------------------------------------------------------------
  // P7 健康检查（契约 §6.2 P7）
  // -------------------------------------------------------------------------
  describe('P7 GET /healthz', () => {
    test('DB 可用 → 200 {status:ok, db:ok, version}', async () => {
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.status, 'ok');
      assert.equal(body.db, 'ok');
      assert.equal(body.version, ctx.config.serviceVersion);
      assert.ok(typeof body.request_id === 'string');
    });
  });

  // -------------------------------------------------------------------------
  // 事务性：业务 UPDATE 与 audit 同事务（audit 失败 → 回滚 → 503）
  // 注意：本用例关闭共享 PGlite，必须是文件内最后一个用例。
  // -------------------------------------------------------------------------
  describe('绑定事务 + audit 原子性', () => {
    test('事务内 audit 写入失败 → 回滚设备绑定并返回 503（不产生半成品状态）', async () => {
      /** 包装 db：事务连接内对 audit_log 的 INSERT 抛 DbError（模拟 audit 表故障），其余查询透传。 */
      const auditFailingDb = {
        query: (text, params = []) => db.query(text, params),
        async connect() {
          const client = await db.connect();
          return {
            async query(text, params = []) {
              if (/INSERT INTO audit_log/i.test(text)) throw new DbError('db_query_failed');
              return client.query(text, params);
            },
            release() {
              client.release();
            },
          };
        },
        close: () => db.close(),
      };

      const failCtx = await createTestApp({ db: auditFailingDb });
      try {
        const loginRes = await failCtx.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { user_id: 'u80008', password: PARENT_PASSWORD },
        });
        assert.equal(loginRes.statusCode, 200, '登录（事务外 audit 尽力而为）不受影响');
        const token = loginRes.json().token;

        const res = await failCtx.app.inject({
          method: 'POST',
          url: '/api/bind',
          headers: authHeaders(token),
          payload: { device_id: 'KIDS-TX001', bind_code: '777777' },
        });
        assert.equal(res.statusCode, 503);
        assert.equal(res.json().error, 'service_unavailable');

        const { rows } = await db.query("SELECT owner_user FROM devices WHERE device_id = 'KIDS-TX001'");
        assert.equal(rows[0].owner_user, null, 'audit 失败必须回滚业务 UPDATE（不得留下已绑定状态）');
        const audit = await db.query(
          "SELECT count(*)::int AS c FROM audit_log WHERE action = 'device.bind' AND device_id = 'KIDS-TX001'",
        );
        assert.equal(audit.rows[0].c, 0);
      } finally {
        await failCtx.app.close(); // 关闭共享 PGlite：本用例是文件内最后一个
      }
    });
  });
});
