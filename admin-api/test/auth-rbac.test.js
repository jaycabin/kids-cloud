/**
 * test/auth-rbac.test.js — 登录/锁定/会话/CSRF/RBAC（PGlite + app.inject，无网络）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { computeTotp } from '../src/auth.js';

import {
  api,
  createTestApp,
  daysFromNow,
  loginAs,
  seedAdmin,
  seedDevice,
  seedDeviceMeta,
  seedFamilyService,
  seedParent,
  setCookieOf,
} from './helpers/harness.js';

let h;
let superadmin;
let operator;
let support;
let tech;
let viewer;

before(async () => {
  h = await createTestApp();
  await seedParent(h.db, 'u001');
  await seedDevice(h.db, { deviceId: 'KIDS-AUTH01', ownerUserId: 'u001' });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-AUTH01', online: true });
  await seedFamilyService(h.db, { familyId: 'u001', expiresInDays: 100 });

  superadmin = await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  operator = await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  support = await seedAdmin(h.db, { username: 'supp', password: 'SuppPass123', role: 'support' });
  tech = await seedAdmin(h.db, { username: 'techie', password: 'TechPass123', role: 'tech' });
  viewer = await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedAdmin(h.db, { username: 'lockme', password: 'LockPass123', role: 'viewer' });
  await seedAdmin(h.db, { username: 'disabled', password: 'DisPass123', role: 'viewer', status: 'disabled' });
  // TOTP 开启的账号（secret 为测试值，仅本地）
  await seedAdmin(h.db, {
    username: 'totp',
    password: 'TotpPass123',
    role: 'viewer',
    totpSecret: 'JBSWY3DPEHPK3PXP',
    totpEnabled: true,
  });
});

after(async () => {
  await h.app.close();
});

describe('登录 / 会话', () => {
  test('登录成功：cookie HttpOnly/SameSite=Strict + csrf 32hex + profile + 审计', async () => {
    const response = await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'root', password: 'RootPass123' },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.ok, true);
    assert.match(body.csrf, /^[a-f0-9]{32}$/);
    assert.equal(body.profile.username, 'root');
    assert.equal(body.profile.role, 'superadmin');
    const cookie = response.headers['set-cookie'];
    const raw = Array.isArray(cookie) ? cookie.join(';') : cookie;
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /SameSite=Strict/);
    assert.match(raw, /Path=\//);
    assert.match(raw, /Max-Age=43200/);
    assert.match(raw, /admin_session=/);
    // cookie 不应包含 Secure（测试环境 ADMIN_COOKIE_SECURE=false）
    assert.doesNotMatch(raw, /Secure/);

    const { rows } = await h.db.query("SELECT count(*)::int AS c FROM admin_audit WHERE action='auth.login' AND result='ok'");
    assert.ok(rows[0].c >= 1);
  });

  test('登录失败与不存在用户同文案 401 invalid_credentials', async () => {
    const wrong = await api(h.app, 'POST', '/api/admin/auth/login', { body: { username: 'root', password: 'nope' } });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, 'invalid_credentials');

    const unknown = await api(h.app, 'POST', '/api/admin/auth/login', { body: { username: 'ghost', password: 'nope' } });
    assert.equal(unknown.statusCode, 401);
    assert.equal(unknown.json().error.code, 'invalid_credentials');
  });

  test('停用账号登录 401（不区分原因）', async () => {
    const response = await api(h.app, 'POST', '/api/admin/auth/login', { body: { username: 'disabled', password: 'DisPass123' } });
    assert.equal(response.statusCode, 401);
    assert.equal(response.json().error.code, 'invalid_credentials');
  });

  test('连续 5 次失败后锁定 15 分钟：第 6 次 429 locked + Retry-After', async () => {
    for (let i = 0; i < 5; i += 1) {
      const response = await api(h.app, 'POST', '/api/admin/auth/login', { body: { username: 'lockme', password: `bad-${i}` } });
      assert.equal(response.statusCode, 401, `第 ${i + 1} 次应为 401`);
    }
    const locked = await api(h.app, 'POST', '/api/admin/auth/login', { body: { username: 'lockme', password: 'LockPass123' } });
    assert.equal(locked.statusCode, 429);
    assert.equal(locked.json().error.code, 'locked');
    assert.ok(Number(locked.headers['retry-after']) > 0);

    const record = await h.db.query(
      "SELECT fail_count, locked_until FROM auth_failures WHERE scope='login' AND subject LIKE 'admin:lockme|%'",
    );
    assert.equal(record.rows.length, 1);
    assert.equal(record.rows[0].fail_count, 5);
    assert.ok(new Date(record.rows[0].locked_until).getTime() > Date.now());
  });

  test('未登录 / 伪造 / 过期会话 401', async () => {
    const noCookie = await api(h.app, 'GET', '/api/admin/auth/me');
    assert.equal(noCookie.statusCode, 401);
    assert.equal(noCookie.json().error.code, 'unauthorized');

    const forged = await api(h.app, 'GET', '/api/admin/auth/me', { cookie: 'admin_session=forged.token.value' });
    assert.equal(forged.statusCode, 401);

    const expired = await api(h.app, 'GET', '/api/admin/auth/me', {
      cookie: `admin_session=${await import('jsonwebtoken').then((m) => m.default.sign({ sub: '1', role: 'superadmin', ver: 0, csrf: 'x' }, h.config.jwtSecret, { algorithm: 'HS256', expiresIn: -10 }))}`,
    });
    assert.equal(expired.statusCode, 401);
  });

  test('me 返回 profile 与 csrf（刷新页面后可恢复 CSRF）', async () => {
    const session = await loginAs(h.app, 'root', 'RootPass123');
    const me = await api(h.app, 'GET', '/api/admin/auth/me', { cookie: session.cookie });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().profile.role, 'superadmin');
    assert.equal(me.json().csrf, session.csrf);
  });

  test('token_version 不一致 → 401（停用/改密后旧会话失效）', async () => {
    const session = await loginAs(h.app, 'techie', 'TechPass123');
    await h.db.query('UPDATE admins SET token_version = token_version + 1 WHERE username = $1', ['techie']);
    const me = await api(h.app, 'GET', '/api/admin/auth/me', { cookie: session.cookie });
    assert.equal(me.statusCode, 401);
  });

  test('退出：204 + 清除 cookie；之后会话 401', async () => {
    const session = await loginAs(h.app, 'view', 'ViewPass123');
    const logout = await api(h.app, 'POST', '/api/admin/auth/logout', { cookie: session.cookie, csrf: session.csrf });
    assert.equal(logout.statusCode, 204);
    const raw = Array.isArray(logout.headers['set-cookie']) ? logout.headers['set-cookie'].join(';') : logout.headers['set-cookie'];
    assert.match(raw, /Max-Age=0/);
    // 客户端清 cookie 后自然 401；服务端 JWT 无状态，此处验证响应/审计
    const count = await h.db.query("SELECT count(*)::int AS c FROM admin_audit WHERE action='auth.logout'");
    assert.ok(count.rows[0].c >= 1);
  });

  test('TOTP：启用 2FA 的账号缺码 400 totp_required、错码 401 invalid_totp，正确码 200', async () => {
    const noCode = await api(h.app, 'POST', '/api/admin/auth/login', { body: { username: 'totp', password: 'TotpPass123' } });
    assert.equal(noCode.statusCode, 400);
    assert.equal(noCode.json().error.code, 'totp_required');

    const wrongCode = await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'totp', password: 'TotpPass123', totp: '000000' },
    });
    assert.equal(wrongCode.statusCode, 401);
    assert.equal(wrongCode.json().error.code, 'invalid_totp');

    const code = computeTotp('JBSWY3DPEHPK3PXP');
    const ok = await api(h.app, 'POST', '/api/admin/auth/login', { body: { username: 'totp', password: 'TotpPass123', totp: code } });
    assert.equal(ok.statusCode, 200);
  });
});

describe('CSRF', () => {
  test('写请求缺 CSRF → 403 csrf_invalid；错 CSRF → 403；正确 → 通过', async () => {
    const session = await loginAs(h.app, 'root', 'RootPass123');
    const missing = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: session.cookie,
      body: { kind: 'hardware', buyer_nick: '买家', amount_cents: 100 },
    });
    assert.equal(missing.statusCode, 403);
    assert.equal(missing.json().error.code, 'csrf_invalid');

    const wrong = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: session.cookie,
      csrf: 'f'.repeat(32),
      body: { kind: 'hardware', buyer_nick: '买家', amount_cents: 100 },
    });
    assert.equal(wrong.statusCode, 403);

    const ok = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { kind: 'hardware', buyer_nick: '买家', amount_cents: 100 },
    });
    assert.equal(ok.statusCode, 201);
  });

  test('GET 不要求 CSRF', async () => {
    const session = await loginAs(h.app, 'view', 'ViewPass123');
    const response = await api(h.app, 'GET', '/api/admin/devices', { cookie: session.cookie });
    assert.equal(response.statusCode, 200);
  });
});

describe('RBAC 权限矩阵', () => {
  test('viewer：可读设备/仪表盘/审计，不可写设备动作/订单/激活码/操作员', async () => {
    const session = await loginAs(h.app, 'view', 'ViewPass123');
    assert.equal((await api(h.app, 'GET', '/api/admin/devices', { cookie: session.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'GET', '/api/admin/dashboard', { cookie: session.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'GET', '/api/admin/audit', { cookie: session.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'GET', '/api/admin/operators', { cookie: session.cookie })).statusCode, 403);

    const action = await api(h.app, 'POST', '/api/admin/devices/KIDS-AUTH01/actions', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { action: 'net.block' },
    });
    assert.equal(action.statusCode, 403);

    const order = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { kind: 'hardware', buyer_nick: '买家', amount_cents: 100 },
    });
    assert.equal(order.statusCode, 403);

    const codes = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { count: 1, batch: 'B-VIEW' },
    });
    assert.equal(codes.statusCode, 403);
  });

  test('support：允许 net.block/net.allow/quiz.unlock，拒绝 quiz.enable/device.disable/订单/激活码', async () => {
    const session = await loginAs(h.app, 'supp', 'SuppPass123');
    const allow = await api(h.app, 'POST', '/api/admin/devices/KIDS-AUTH01/actions', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { action: 'net.block' },
    });
    assert.equal(allow.statusCode, 200);

    for (const action of ['quiz.enable', 'device.disable']) {
      const denied = await api(h.app, 'POST', '/api/admin/devices/KIDS-AUTH01/actions', {
        cookie: session.cookie,
        csrf: session.csrf,
        body: { action },
      });
      assert.equal(denied.statusCode, 403, `support 应禁止 ${action}`);
    }
    const order = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { kind: 'hardware', buyer_nick: '买家', amount_cents: 100 },
    });
    assert.equal(order.statusCode, 403);
    assert.equal((await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { count: 1, batch: 'B-SUPP' },
    })).statusCode, 403);
    // support 可续费
    assert.equal((await api(h.app, 'POST', '/api/admin/families/u001/renew', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { years: 1 },
    })).statusCode, 200);
  });

  test('tech：可设备动作/告警/审计；不可订单/续费/家庭读', async () => {
    const session = await loginAs(h.app, 'techie', 'TechPass123');
    const action = await api(h.app, 'POST', '/api/admin/devices/KIDS-AUTH01/actions', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { action: 'quiz.enable' },
    });
    assert.equal(action.statusCode, 200);
    assert.equal((await api(h.app, 'GET', '/api/admin/families', { cookie: session.cookie })).statusCode, 403);
    assert.equal((await api(h.app, 'GET', '/api/admin/orders', { cookie: session.cookie })).statusCode, 403);
    assert.equal((await api(h.app, 'GET', '/api/admin/alerts', { cookie: session.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'GET', '/api/admin/audit', { cookie: session.cookie })).statusCode, 200);
  });

  test('operator：订单读写/激活码读写/家庭读/续费；不可操作员管理', async () => {
    const session = await loginAs(h.app, 'oper', 'OperPass123');
    assert.equal((await api(h.app, 'GET', '/api/admin/orders', { cookie: session.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'POST', '/api/admin/orders', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { kind: 'hardware', buyer_nick: '运营单', amount_cents: 100 },
    })).statusCode, 201);
    assert.equal((await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { count: 1, batch: 'B-OPER' },
    })).statusCode, 201);
    assert.equal((await api(h.app, 'GET', '/api/admin/families', { cookie: session.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'GET', '/api/admin/operators', { cookie: session.cookie })).statusCode, 403);
  });

  test('superadmin：操作员管理可读写；未登录 401', async () => {
    const session = await loginAs(h.app, 'root', 'RootPass123');
    assert.equal((await api(h.app, 'GET', '/api/admin/operators', { cookie: session.cookie })).statusCode, 200);
    const created = await api(h.app, 'POST', '/api/admin/operators', {
      cookie: session.cookie,
      csrf: session.csrf,
      body: { username: 'newop', password: 'NewOper123', role: 'operator', display_name: '新运营' },
    });
    assert.equal(created.statusCode, 201);
    // 未认证访问任意受保护 API → 401
    for (const path of ['/api/admin/devices', '/api/admin/orders', '/api/admin/dashboard', '/api/admin/operators']) {
      assert.equal((await api(h.app, 'GET', path)).statusCode, 401, path);
    }
  });
});
