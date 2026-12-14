/**
 * test/dashboard-operators-health.test.js — 仪表盘、操作员 CRUD/RBAC/会话失效、健康检查 fail-closed。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import jwt from 'jsonwebtoken';

import { buildApp } from '../src/app.js';
import { DbError } from '../src/errors.js';

import {
  api,
  createTestApp,
  createStubCommandPublisher,
  daysFromNow,
  loginAs,
  seedAdmin,
  seedAlert,
  seedDevice,
  seedDeviceMeta,
  seedFamilyService,
  seedOrder,
  seedParent,
  silentLogger,
  testConfig,
} from './helpers/harness.js';

let h;
let adminSession;
let operatorSession;
let viewerSession;

before(async () => {
  h = await createTestApp();
  const root = await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedParent(h.db, 'u001');
  await seedParent(h.db, 'u002');
  await seedOrder(h.db, {
    orderNo: 'XY-DASH-0001',
    kind: 'hardware',
    buyerNick: '仪表盘买家',
    familyId: 'u001',
    status: 'pending',
  });
  await seedFamilyService(h.db, { familyId: 'u001', expiresInDays: 10, status: 'active' });
  await seedFamilyService(h.db, { familyId: 'u002', expiresInDays: 400, status: 'active' });
  await seedDevice(h.db, { deviceId: 'KIDS-DASH01', ownerUserId: 'u001', model: 'KIDS-R1', fwVersion: '1.0.0' });
  await seedDevice(h.db, { deviceId: 'KIDS-DASH02', ownerUserId: 'u002', model: 'KIDS-R2', fwVersion: '1.0.1' });
  await seedDevice(h.db, { deviceId: 'KIDS-DASH03', ownerUserId: null, model: 'KIDS-R1' });
  await seedDevice(h.db, { deviceId: 'KIDS-DASH04', ownerUserId: 'u001', model: 'KIDS-R1', status: 'disabled' });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-DASH01', online: true });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-DASH02', online: false, lastSeenAt: daysFromNow(-1) });
  await seedAlert(h.db, { type: 'offline', deviceId: 'KIDS-DASH02', familyId: 'u002' });
  await h.db.query(
    `INSERT INTO renewals (family_id, amount_cents, period_start, period_end, operator_id, paid_at)
     VALUES ('u001', 2000, now(), now() + interval '1 year', $1, now())`,
    [root.id],
  );

  adminSession = await loginAs(h.app, 'root', 'RootPass123');
  operatorSession = await loginAs(h.app, 'oper', 'OperPass123');
  viewerSession = await loginAs(h.app, 'view', 'ViewPass123');
});

after(async () => {
  await h.app.close();
});

describe('仪表盘', () => {
  test('统计口径与列表字段', async () => {
    const response = await api(h.app, 'GET', '/api/admin/dashboard', { cookie: adminSession.cookie });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.stats.devices_total, 4);
    assert.equal(body.stats.devices_online, 1);
    assert.equal(body.stats.families_total, 2);
    assert.equal(body.stats.devices_unactivated, 1);
    assert.equal(body.stats.services_expiring_30d, 1);
    assert.equal(body.stats.open_alerts, 1);
    assert.equal(body.stats.orders_pending, 1);
    assert.equal(body.stats.renewals_this_month, 1);

    assert.ok(Array.isArray(body.expiring));
    const u001 = body.expiring.find((item) => item.family_id === 'u001');
    assert.ok(u001, 'u001（10 天内到期）应在 expiring 列表');
    assert.ok(u001.days_left >= 1 && u001.parent_nick);

    assert.ok(Array.isArray(body.recent_audit));
    assert.ok(Array.isArray(body.version_distribution));
    const versions = new Map(body.version_distribution.map((row) => [row.fw_version, row.count]));
    assert.equal(versions.get('1.0.0'), 3); // DASH01 + DASH03 + DASH04
    assert.equal(versions.get('1.0.1'), 1);
  });

  test('RBAC：viewer/tech/operator 均可读仪表盘；未登录 401', async () => {
    assert.equal((await api(h.app, 'GET', '/api/admin/dashboard', { cookie: viewerSession.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'GET', '/api/admin/dashboard', { cookie: operatorSession.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'GET', '/api/admin/dashboard')).statusCode, 401);
  });
});

describe('操作员管理', () => {
  test('列表仅超管；返回体不含 password_hash/totp_secret', async () => {
    const response = await api(h.app, 'GET', '/api/admin/operators', { cookie: adminSession.cookie });
    assert.equal(response.statusCode, 200);
    assert.ok(response.json().total >= 3);
    for (const item of response.json().items) {
      assert.equal(Object.hasOwn(item, 'password_hash'), false);
      assert.equal(Object.hasOwn(item, 'totp_secret'), false);
      assert.ok(['superadmin', 'operator', 'support', 'tech', 'viewer'].includes(item.role));
    }
    assert.equal((await api(h.app, 'GET', '/api/admin/operators', { cookie: operatorSession.cookie })).statusCode, 403);
    assert.equal((await api(h.app, 'GET', '/api/admin/operators', { cookie: viewerSession.cookie })).statusCode, 403);
  });

  test('新建操作员：201、密码仅存 argon2 hash、审计；重复 409；参数校验 400；缺 CSRF 403', async () => {
    const response = await api(h.app, 'POST', '/api/admin/operators', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { username: 'support1', password: 'SupportPass123', display_name: '客服一号', role: 'support' },
    });
    assert.equal(response.statusCode, 201);
    const operator = response.json().operator;
    assert.equal(operator.username, 'support1');
    assert.equal(operator.role, 'support');
    assert.equal(operator.status, 'active');
    assert.equal(Object.hasOwn(operator, 'password_hash'), false);

    const dbRow = await h.db.query('SELECT password_hash FROM admins WHERE username = $1', ['support1']);
    assert.match(dbRow.rows[0].password_hash, /^\$argon2id\$/);

    const duplicate = await api(h.app, 'POST', '/api/admin/operators', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { username: 'support1', password: 'AnotherPass123', role: 'viewer' },
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error.code, 'conflict');

    for (const body of [
      { username: 'ab', password: 'ValidPass123', role: 'viewer' },
      { username: 'bad name!', password: 'ValidPass123', role: 'viewer' },
      { username: 'shortpw', password: '1234567', role: 'viewer' },
      { username: 'badrole', password: 'ValidPass123', role: 'owner' },
    ]) {
      const invalid = await api(h.app, 'POST', '/api/admin/operators', {
        cookie: adminSession.cookie,
        csrf: adminSession.csrf,
        body,
      });
      assert.equal(invalid.statusCode, 400, JSON.stringify(body));
    }

    const noCsrf = await api(h.app, 'POST', '/api/admin/operators', {
      cookie: adminSession.cookie,
      body: { username: 'nocsrf', password: 'ValidPass123', role: 'viewer' },
    });
    assert.equal(noCsrf.statusCode, 403);
  });

  test('修改角色 → token_version 提升，目标旧会话 401', async () => {
    const created = await api(h.app, 'POST', '/api/admin/operators', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { username: 'target1', password: 'TargetPass123', role: 'operator' },
    });
    assert.equal(created.statusCode, 201);
    const targetId = created.json().operator.id;
    const targetSession = await loginAs(h.app, 'target1', 'TargetPass123');
    assert.equal((await api(h.app, 'GET', '/api/admin/auth/me', { cookie: targetSession.cookie })).statusCode, 200);

    const patched = await api(h.app, 'PATCH', `/api/admin/operators/${targetId}`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { role: 'support' },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().operator.role, 'support');
    assert.equal(patched.json().operator.token_version, 1);

    assert.equal((await api(h.app, 'GET', '/api/admin/auth/me', { cookie: targetSession.cookie })).statusCode, 401);
  });

  test('改登录用户名：唯一冲突 409、成功 200、旧会话 401、新用户名可登录', async () => {
    const created = await api(h.app, 'POST', '/api/admin/operators', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { username: 'rename1', password: 'RenamePass123', role: 'operator' },
    });
    assert.equal(created.statusCode, 201);
    const targetId = created.json().operator.id;
    const oldSession = await loginAs(h.app, 'rename1', 'RenamePass123');
    assert.equal((await api(h.app, 'GET', '/api/admin/auth/me', { cookie: oldSession.cookie })).statusCode, 200);

    const conflict = await api(h.app, 'POST', '/api/admin/operators', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { username: 'rename2', password: 'RenamePass123', role: 'operator' },
    });
    assert.equal(conflict.statusCode, 201);
    const dup = await api(h.app, 'PATCH', `/api/admin/operators/${targetId}`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { username: 'rename2' },
    });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error.code, 'conflict');

    const renamed = await api(h.app, 'PATCH', `/api/admin/operators/${targetId}`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { username: 'Docker' },
    });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json().operator.username, 'Docker');
    assert.equal(renamed.json().operator.token_version, 1);
    assert.equal((await api(h.app, 'GET', '/api/admin/auth/me', { cookie: oldSession.cookie })).statusCode, 401);
    const newSession = await loginAs(h.app, 'Docker', 'RenamePass123');
    assert.equal((await api(h.app, 'GET', '/api/admin/auth/me', { cookie: newSession.cookie })).statusCode, 200);
  });

  test('改密/停用：新密码可登录、旧密码 401；停用后登录 401', async () => {
    const created = await api(h.app, 'POST', '/api/admin/operators', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { username: 'target2', password: 'OldPass1234', role: 'operator' },
    });
    const targetId = created.json().operator.id;
    const patched = await api(h.app, 'PATCH', `/api/admin/operators/${targetId}`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { password: 'NewPass1234' },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal((await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'target2', password: 'OldPass1234' },
    })).statusCode, 401);
    assert.equal((await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'target2', password: 'NewPass1234' },
    })).statusCode, 200);

    const disabled = await api(h.app, 'PATCH', `/api/admin/operators/${targetId}`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { status: 'disabled' },
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal((await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'target2', password: 'NewPass1234' },
    })).statusCode, 401);
  });

  test('保护最后一个活跃超管：自我停用/降级 → 400 last_superadmin', async () => {
    const me = await api(h.app, 'GET', '/api/admin/auth/me', { cookie: adminSession.cookie });
    const rootId = me.json().profile.id;
    for (const body of [{ status: 'disabled' }, { role: 'viewer' }]) {
      const response = await api(h.app, 'PATCH', `/api/admin/operators/${rootId}`, {
        cookie: adminSession.cookie,
        csrf: adminSession.csrf,
        body,
      });
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.equal(response.json().error.code, 'last_superadmin');
    }
  });

  test('修改未知操作员 404；操作员越权修改他人 403', async () => {
    assert.equal((await api(h.app, 'PATCH', '/api/admin/operators/999999', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { role: 'viewer' },
    })).statusCode, 404);
    assert.equal((await api(h.app, 'PATCH', '/api/admin/operators/1', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { role: 'viewer' },
    })).statusCode, 403);
  });
});

describe('健康检查 / 错误处理', () => {
  test('GET /api/admin/health 与 /healthz：200 ok（无需认证）', async () => {
    for (const path of ['/api/admin/health', '/healthz']) {
      const response = await api(h.app, 'GET', path);
      assert.equal(response.statusCode, 200, path);
      assert.equal(response.json().ok, true);
      assert.equal(response.json().db, 'ok');
    }
  });

  test('DB 不可用：health 503 degraded、login 503 service_unavailable（fail-closed）', async () => {
    const failingDb = {
      async query() {
        throw new DbError('db_query_failed');
      },
      async connect() {
        throw new DbError('db_connect_failed');
      },
      async close() {},
    };
    const app = await buildApp({
      config: testConfig(),
      db: failingDb,
      commandPublisher: createStubCommandPublisher(),
      logger: silentLogger(),
    });
    try {
      for (const path of ['/api/admin/health', '/healthz']) {
        const response = await api(app, 'GET', path);
        assert.equal(response.statusCode, 503, path);
        assert.equal(response.json().status, 'degraded');
        assert.equal(response.json().db, 'error');
      }
      const login = await api(app, 'POST', '/api/admin/auth/login', { body: { username: 'root', password: 'x' } });
      assert.equal(login.statusCode, 503);
      assert.equal(login.json().error.code, 'service_unavailable');

      // 带合法签名 JWT 的受保护请求：认证阶段查库即失败 → 503（fail-closed，不降级放行）
      const token = jwt.sign({ sub: '1', uname: 'root', role: 'superadmin', ver: 0, csrf: 'x'.repeat(32) }, testConfig().jwtSecret, {
        algorithm: 'HS256',
        expiresIn: 60,
      });
      const protectedApi = await api(app, 'GET', '/api/admin/devices', { cookie: 'admin_session=' + token });
      assert.equal(protectedApi.statusCode, 503);
      assert.equal(protectedApi.json().error.code, 'service_unavailable');
    } finally {
      await app.close();
    }
  });

  test('未知 API 路由 JSON 404；请求响应带 x-request-id', async () => {
    const missing = await api(h.app, 'GET', '/api/admin/not-exists', { cookie: adminSession.cookie });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, 'not_found');
    assert.ok(missing.headers['x-request-id']);

    const withId = await api(h.app, 'GET', '/api/admin/health', { headers: { 'x-request-id': 'trace-load-123' } });
    assert.equal(withId.headers['x-request-id'], 'trace-load-123');
    // 非法 request id 被替换为 UUID（不回显不可信头）
    const badId = await api(h.app, 'GET', '/api/admin/health', { headers: { 'x-request-id': 'bad id with spaces' } });
    assert.notEqual(badId.headers['x-request-id'], 'bad id with spaces');
  });
});
