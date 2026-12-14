/**
 * test/devices.test.js — 设备列表/筛选/详情/动作白名单/参数校验/fail-closed（PGlite + inject）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  api,
  countAudit,
  createTestApp,
  daysFromNow,
  lastAudit,
  loginAs,
  seedAdmin,
  seedDevice,
  seedDeviceMeta,
  seedFamilyService,
  seedOrder,
  seedParent,
} from './helpers/harness.js';

let h;
let adminSession;
let supportSession;
let viewerSession;
let kickCalls;
let published;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'supp', password: 'SuppPass123', role: 'support' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedAdmin(h.db, { username: 'techie', password: 'TechPass123', role: 'tech' });
  await seedParent(h.db, 'u001');
  await seedParent(h.db, 'u002');
  await seedOrder(h.db, { orderNo: 'XY-DEV-ORDER-1', buyerNick: '闲鱼张三', familyId: 'u001', status: 'activated' });
  await seedFamilyService(h.db, { familyId: 'u001', expiresInDays: 100 });

  await seedDevice(h.db, { deviceId: 'KIDS-D01', ownerUserId: 'u001', model: 'KIDS-R1', fwVersion: '1.0.0', displayName: '客厅' });
  await seedDevice(h.db, { deviceId: 'KIDS-D02', ownerUserId: 'u001', model: 'KIDS-R1', fwVersion: '1.0.0' });
  await seedDevice(h.db, { deviceId: 'KIDS-D03', ownerUserId: 'u002', model: 'KIDS-R2', fwVersion: '1.0.1' });
  await seedDevice(h.db, { deviceId: 'KIDS-D04', ownerUserId: null, model: 'KIDS-R1', fwVersion: null });
  await seedDevice(h.db, { deviceId: 'KIDS-D05', ownerUserId: 'u001', status: 'disabled' });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-D01', online: true });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-D02', online: false, lastSeenAt: daysFromNow(-2) });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-D03', online: true });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-D05', online: false });

  adminSession = await loginAs(h.app, 'root', 'RootPass123');
  supportSession = await loginAs(h.app, 'supp', 'SuppPass123');
  viewerSession = await loginAs(h.app, 'view', 'ViewPass123');
});

after(async () => {
  await h.app.close();
});

describe('设备列表 / 筛选 / 详情', () => {
  test('列表：总数、字段、parent_nick、online、服务期', async () => {
    const response = await api(h.app, 'GET', '/api/admin/devices', { cookie: adminSession.cookie });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.total, 5);
    const d01 = body.items.find((item) => item.device_id === 'KIDS-D01');
    assert.equal(d01.parent_nick, '闲鱼张三');
    assert.equal(d01.online, true);
    assert.ok(d01.service_expires_at);
    const d04 = body.items.find((item) => item.device_id === 'KIDS-D04');
    assert.equal(d04.owner_user, null);
    assert.equal(d04.online, false);
  });

  test('筛选：q / status=unactivated / status=disabled / online', async () => {
    const byQ = await api(h.app, 'GET', '/api/admin/devices?q=D03', { cookie: adminSession.cookie });
    assert.equal(byQ.json().total, 1);
    assert.equal(byQ.json().items[0].device_id, 'KIDS-D03');

    const unactivated = await api(h.app, 'GET', '/api/admin/devices?status=unactivated', { cookie: adminSession.cookie });
    assert.equal(unactivated.json().total, 1);
    assert.equal(unactivated.json().items[0].device_id, 'KIDS-D04');

    const disabled = await api(h.app, 'GET', '/api/admin/devices?status=disabled', { cookie: adminSession.cookie });
    assert.equal(disabled.json().total, 1);

    const online = await api(h.app, 'GET', '/api/admin/devices?online=true', { cookie: adminSession.cookie });
    assert.equal(online.json().total, 2);
    for (const item of online.json().items) assert.equal(item.online, true);
  });

  test('分页：page_size/page 生效且 total 不变', async () => {
    const response = await api(h.app, 'GET', '/api/admin/devices?page=2&page_size=2', { cookie: adminSession.cookie });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().items.length, 2);
    assert.equal(response.json().page, 2);
    assert.equal(response.json().page_size, 2);
    assert.equal(response.json().total, 5);
  });

  test('详情：设备 + 家庭 + meta + 审计；未知设备 404', async () => {
    const response = await api(h.app, 'GET', '/api/admin/devices/KIDS-D01', { cookie: adminSession.cookie });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.device.device_id, 'KIDS-D01');
    assert.equal(body.device.parent_nick, '闲鱼张三');
    assert.equal(body.family.user_id, 'u001');
    assert.equal(body.meta.online, true);
    assert.ok(Array.isArray(body.recent_audit));

    const missing = await api(h.app, 'GET', '/api/admin/devices/KIDS-NOPE', { cookie: adminSession.cookie });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, 'device_not_found');
  });
});

describe('设备动作（白名单 / 参数 / 权限 / 审计）', () => {
  async function action(body, session = adminSession) {
    return api(h.app, 'POST', '/api/admin/devices/KIDS-D01/actions', {
      cookie: session.cookie,
      csrf: session.csrf,
      body,
    });
  }

  test('白名单外动作 → 400 invalid_action', async () => {
    for (const name of ['ota.push', 'reboot', 'no.such.action']) {
      const response = await action({ action: name });
      assert.equal(response.statusCode, 400, name);
      assert.equal(response.json().error.code, 'invalid_action');
    }
  });

  test('MQTT 动作 net.block：stub 提交 + topic + 审计', async () => {
    const response = await action({ action: 'net.block', reason: '家长申请断网' });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.submitted, true);
    assert.equal(body.action, 'net.block');
    assert.equal(body.topic, 'kids/KIDS-D01/cmd');
    assert.ok(Array.isArray(h.publisher.published));
    const record = h.publisher.published.at(-1);
    assert.equal(record.deviceId, 'KIDS-D01');
    assert.equal(record.action, 'net.block');
    const audit = await lastAudit(h.db, 'device.action');
    assert.equal(audit.target_id, 'KIDS-D01');
    assert.equal(audit.result, 'ok');
  });

  test('分钟参数校验：net.allow 缺 minutes 400；0/241 400；30 通过', async () => {
    assert.equal((await action({ action: 'net.allow' })).statusCode, 400);
    assert.equal((await action({ action: 'net.allow', params: { minutes: 0 } })).statusCode, 400);
    assert.equal((await action({ action: 'net.allow', params: { minutes: 241 } })).statusCode, 400);
    const ok = await action({ action: 'net.allow', params: { minutes: 30 } });
    assert.equal(ok.statusCode, 200);
    assert.equal(h.publisher.published.at(-1).params.minutes, 30);
  });

  test('net.whitelist.set：CIDR 必填且为合法 IPv4 CIDR；合法值规范化', async () => {
    assert.equal((await action({ action: 'net.whitelist.set' })).statusCode, 400);
    assert.equal((await action({ action: 'net.whitelist.set', params: { cidr: '999.1.1.0/24' } })).statusCode, 400);
    assert.equal((await action({ action: 'net.whitelist.set', params: { cidr: '10.0.0.0/33' } })).statusCode, 400);
    const ok = await action({ action: 'net.whitelist.set', params: { cidr: '10.0.0.0/8' } });
    assert.equal(ok.statusCode, 200);
    assert.equal(h.publisher.published.at(-1).params.cidr, '10.0.0.0/8');
  });

  test('device.disable：DB status=disabled + EMQX kick + 审计；enable 恢复', async () => {
    const disable = await action({ action: 'device.disable', reason: '欠费停用' });
    assert.equal(disable.statusCode, 200);
    assert.equal(disable.json().status, 'disabled');
    assert.ok(h.publisher.kicks.includes('dev:KIDS-D01'));
    const row = await h.db.query('SELECT status FROM devices WHERE device_id = $1', ['KIDS-D01']);
    assert.equal(row.rows[0].status, 'disabled');
    const audit = await lastAudit(h.db, 'device.disable');
    assert.equal(audit.target_id, 'KIDS-D01');

    const enable = await action({ action: 'device.enable' });
    assert.equal(enable.statusCode, 200);
    assert.equal(enable.json().status, 'active');
    const rowAfter = await h.db.query('SELECT status FROM devices WHERE device_id = $1', ['KIDS-D01']);
    assert.equal(rowAfter.rows[0].status, 'active');
  });

  test('管理动作不接受参数 → 400 invalid_params', async () => {
    const response = await action({ action: 'device.disable', params: { minutes: 10 } });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, 'invalid_params');
  });

  test('support 仅允许断网/恢复/解锁；device.disable/quiz.enable 403；viewer 403；tech 可 quiz.enable', async () => {
    assert.equal((await action({ action: 'net.block' }, supportSession)).statusCode, 200);
    assert.equal((await action({ action: 'device.disable' }, supportSession)).statusCode, 403);
    assert.equal((await action({ action: 'quiz.enable' }, supportSession)).statusCode, 403);
    assert.equal((await action({ action: 'net.block' }, viewerSession)).statusCode, 403);

    const techSession = await loginAs(h.app, 'techie', 'TechPass123');
    assert.equal((await action({ action: 'quiz.enable' }, techSession)).statusCode, 200);
  });

  test('未知设备 404；缺 CSRF 403', async () => {
    const missing = await api(h.app, 'POST', '/api/admin/devices/KIDS-NOPE/actions', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { action: 'net.block' },
    });
    assert.equal(missing.statusCode, 404);

    const noCsrf = await api(h.app, 'POST', '/api/admin/devices/KIDS-D01/actions', {
      cookie: adminSession.cookie,
      body: { action: 'net.block' },
    });
    assert.equal(noCsrf.statusCode, 403);

    assert.ok((await countAudit(h.db, 'device.action')) >= 3);
  });
});

describe('设备别名（多机可读标识）', () => {
  test('PATCH display_name 更新别名并写审计；缺 CSRF/过长拒绝', async () => {
    const ok = await api(h.app, 'PATCH', '/api/admin/devices/KIDS-D01', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { display_name: '  客厅路由器  ' },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().display_name, '客厅路由器');
    const { rows } = await h.db.query('SELECT display_name FROM devices WHERE device_id = $1', ['KIDS-D01']);
    assert.equal(rows[0].display_name, '客厅路由器');
    assert.ok((await countAudit(h.db, 'device.update')) >= 1);

    const noCsrf = await api(h.app, 'PATCH', '/api/admin/devices/KIDS-D01', {
      cookie: adminSession.cookie,
      body: { display_name: 'x' },
    });
    assert.equal(noCsrf.statusCode, 403);
    const tooLong = await api(h.app, 'PATCH', '/api/admin/devices/KIDS-D01', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { display_name: 'x'.repeat(65) },
    });
    assert.equal(tooLong.statusCode, 400);
  });
});
