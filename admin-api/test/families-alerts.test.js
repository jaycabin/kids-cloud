/**
 * test/families-alerts.test.js — 家庭列表/详情/续费（+1年、过期→active、重复订单400）+ 到期列表 + 告警 ack + 审计查询。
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
  seedAlert,
  seedDevice,
  seedDeviceMeta,
  seedFamilyService,
  seedOrder,
  seedParent,
} from './helpers/harness.js';

let h;
let adminSession;
let viewerSession;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedParent(h.db, 'u001');
  await seedParent(h.db, 'u002');
  await seedParent(h.db, 'u003'); // 无服务期记录
  await seedOrder(h.db, { orderNo: 'XY-FAM-0001', buyerNick: '闲鱼李四', familyId: 'u001', status: 'activated' });
  await seedFamilyService(h.db, { familyId: 'u001', expiresInDays: 100, renewalCount: 1 });
  await seedFamilyService(h.db, { familyId: 'u002', expiresInDays: -10, status: 'expired', renewalCount: 0 });
  await seedDevice(h.db, { deviceId: 'KIDS-FAM01', ownerUserId: 'u001' });
  await seedDevice(h.db, { deviceId: 'KIDS-FAM02', ownerUserId: 'u001', status: 'disabled' });
  await seedDevice(h.db, { deviceId: 'KIDS-FAM03', ownerUserId: 'u002' });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-FAM01', online: true });
  await seedAlert(h.db, { type: 'offline', level: 'warning', deviceId: 'KIDS-FAM02' });
  await seedAlert(h.db, { type: 'service_expiring', level: 'info', familyId: 'u001', status: 'acked' });
  adminSession = await loginAs(h.app, 'root', 'RootPass123');
  viewerSession = await loginAs(h.app, 'view', 'ViewPass123');
});

after(async () => {
  await h.app.close();
});

describe('家庭', () => {
  test('列表：昵称（订单买家）、设备数、服务期；q/service 筛选', async () => {
    const all = await api(h.app, 'GET', '/api/admin/families', { cookie: adminSession.cookie });
    assert.equal(all.statusCode, 200);
    assert.equal(all.json().total, 3);
    const u001 = all.json().items.find((item) => item.user_id === 'u001');
    assert.equal(u001.nick, '闲鱼李四');
    assert.equal(u001.device_count, 2);
    assert.equal(u001.status, 'active');

    const byQ = await api(h.app, 'GET', '/api/admin/families?q=u002', { cookie: adminSession.cookie });
    assert.equal(byQ.json().total, 1);

    const expired = await api(h.app, 'GET', '/api/admin/families?service=expired', { cookie: adminSession.cookie });
    assert.equal(expired.json().total, 1);
    assert.equal(expired.json().items[0].user_id, 'u002');
  });

  test('详情：家庭/服务期/设备/订单/续费记录；未知 404', async () => {
    const response = await api(h.app, 'GET', '/api/admin/families/u001', { cookie: adminSession.cookie });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.family.user_id, 'u001');
    assert.equal(body.family.nick, '闲鱼李四');
    assert.equal(body.service.renewal_count, 1);
    assert.equal(body.devices.length, 2);
    assert.equal(body.orders.length, 1);
    assert.ok(Array.isArray(body.renewals));

    assert.equal((await api(h.app, 'GET', '/api/admin/families/u-ghost', { cookie: adminSession.cookie })).statusCode, 404);
  });

  test('续费 +1 年：服务期顺延、renewal 记录、renewal_count+1、审计', async () => {
    const before = await api(h.app, 'GET', '/api/admin/families/u001', { cookie: adminSession.cookie });
    const oldExpires = new Date(before.json().service.service_expires_at).getTime();

    const response = await api(h.app, 'POST', '/api/admin/families/u001/renew', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { years: 1, amount_cents: 2000, note: '闲鱼续费 2026' },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    const newExpires = new Date(body.service.service_expires_at).getTime();
    const deltaDays = (newExpires - oldExpires) / 86_400_000;
    assert.ok(deltaDays > 364 && deltaDays < 367, `应顺延约 1 年（实际 ${deltaDays} 天）`);
    assert.equal(body.service.renewal_count, 2);
    assert.equal(body.renewal.amount_cents, 2000);
    assert.ok(body.renewal_id > 0);

    const audit = await lastAudit(h.db, 'family.renew');
    assert.equal(audit.target_type, 'family');
    assert.equal(audit.target_id, 'u001');

    const detail = await api(h.app, 'GET', '/api/admin/families/u001', { cookie: adminSession.cookie });
    assert.equal(detail.json().renewals.length, 1);
  });

  test('过期家庭续费 → 从 now 起算并置 active', async () => {
    const response = await api(h.app, 'POST', '/api/admin/families/u002/renew', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { years: 1 },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().service.status, 'active');
    const newExpires = new Date(response.json().service.service_expires_at).getTime();
    const days = (newExpires - Date.now()) / 86_400_000;
    assert.ok(days > 364 && days < 367, `应从当前时间起算约 1 年（实际 ${days} 天）`);
  });

  test('续费关联服务费订单：订单置 paid 且关联家庭；重复同订单 400', async () => {
    await seedOrder(h.db, {
      orderNo: 'XY-FAM-SVC-1',
      kind: 'service_fee',
      buyerNick: '闲鱼王五',
      amountCents: 2000,
      status: 'pending',
    });
    const response = await api(h.app, 'POST', '/api/admin/families/u001/renew', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { years: 1, order_no: 'XY-FAM-SVC-1' },
    });
    assert.equal(response.statusCode, 200);
    const order = await h.db.query("SELECT family_id, status FROM orders WHERE order_no = 'XY-FAM-SVC-1'");
    assert.equal(order.rows[0].family_id, 'u001');
    assert.equal(order.rows[0].status, 'paid');

    const duplicate = await api(h.app, 'POST', '/api/admin/families/u001/renew', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { years: 1, order_no: 'XY-FAM-SVC-1' },
    });
    assert.equal(duplicate.statusCode, 400);
    assert.equal(duplicate.json().error.code, 'invalid_order');
  });

  test('续费校验：订单不存在/非服务费/已关联其他家庭 → 400 invalid_order', async () => {
    await seedOrder(h.db, { orderNo: 'XY-FAM-HW-1', kind: 'hardware', buyerNick: '硬件单', familyId: 'u001' });
    await seedOrder(h.db, { orderNo: 'XY-FAM-SVC-2', kind: 'service_fee', buyerNick: '别家', familyId: 'u002' });

    for (const orderNo of ['XY-FAM-MISSING', 'XY-FAM-HW-1', 'XY-FAM-SVC-2']) {
      const response = await api(h.app, 'POST', '/api/admin/families/u001/renew', {
        cookie: adminSession.cookie,
        csrf: adminSession.csrf,
        body: { years: 1, order_no: orderNo },
      });
      assert.equal(response.statusCode, 400, orderNo);
      assert.equal(response.json().error.code, 'invalid_order');
    }
  });

  test('续费参数校验/边界：years 0、6；无服务期记录 404；未知家庭 404', async () => {
    assert.equal((await api(h.app, 'POST', '/api/admin/families/u001/renew', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { years: 0 },
    })).statusCode, 400);
    assert.equal((await api(h.app, 'POST', '/api/admin/families/u001/renew', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { years: 6 },
    })).statusCode, 400);
    assert.equal((await api(h.app, 'POST', '/api/admin/families/u003/renew', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { years: 1 },
    })).statusCode, 404);
    assert.equal((await api(h.app, 'POST', '/api/admin/families/u-ghost/renew', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { years: 1 },
    })).statusCode, 404);
  });

  test('viewer 只读：家庭列表 200、续费（写）403', async () => {
    assert.equal((await api(h.app, 'GET', '/api/admin/families', { cookie: viewerSession.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'POST', '/api/admin/families/u001/renew', {
      cookie: viewerSession.cookie,
      csrf: viewerSession.csrf,
      body: { years: 1 },
    })).statusCode, 403);
  });
});

describe('到期列表', () => {
  test('service/expiring?days=30：包含 30 天内到期/已过期家庭，含 days_left', async () => {
    // 构造一个 3 天内到期的家庭（前面用例已把 u002 续到未来）
    await seedFamilyService(h.db, { familyId: 'u002', expiresInDays: 3, status: 'active' });
    const response = await api(h.app, 'GET', '/api/admin/service/expiring?days=30', { cookie: adminSession.cookie });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.days, 30);
    const ids = body.items.map((item) => item.family_id);
    assert.ok(ids.includes('u002'), 'u002（3 天后到期）应出现在到期列表');
    assert.ok(ids.includes('u002'));
    assert.ok(body.items.every((item) => typeof item.days_left === 'number'));
    const u002 = body.items.find((item) => item.family_id === 'u002');
    assert.ok(u002.days_left >= 1 && u002.days_left <= 3, `days_left=${u002.days_left}`);
    // days 参数非法时回退 30
    const fallback = await api(h.app, 'GET', '/api/admin/service/expiring?days=9999', { cookie: adminSession.cookie });
    assert.equal(fallback.json().days, 30);
  });
});

describe('告警', () => {
  test('列表：status=open 仅未确认；all 全部', async () => {
    const open = await api(h.app, 'GET', '/api/admin/alerts?status=open', { cookie: adminSession.cookie });
    assert.equal(open.statusCode, 200);
    assert.equal(open.json().total, 1);
    assert.equal(open.json().items[0].status, 'open');
    assert.equal(open.json().items[0].device_id, 'KIDS-FAM02');

    const all = await api(h.app, 'GET', '/api/admin/alerts', { cookie: adminSession.cookie });
    assert.equal(all.json().total, 2);
  });

  test('确认告警：open → acked + acked_at + 审计；重复确认 400；未知 404', async () => {
    const open = await api(h.app, 'GET', '/api/admin/alerts?status=open', { cookie: adminSession.cookie });
    const alertId = open.json().items[0].id;
    const ack = await api(h.app, 'POST', `/api/admin/alerts/${alertId}/ack`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
    });
    assert.equal(ack.statusCode, 200);
    assert.equal(ack.json().alert.status, 'acked');
    assert.ok(ack.json().alert.acked_at);
    const audit = await lastAudit(h.db, 'alert.ack');
    assert.equal(audit.target_id, String(alertId));

    const again = await api(h.app, 'POST', `/api/admin/alerts/${alertId}/ack`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
    });
    assert.equal(again.statusCode, 400);
    assert.equal(again.json().error.code, 'cannot_ack');

    assert.equal((await api(h.app, 'POST', '/api/admin/alerts/999999/ack', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
    })).statusCode, 404);
  });

  test('viewer 只读告警（列表 200/确认 403）', async () => {
    assert.equal((await api(h.app, 'GET', '/api/admin/alerts', { cookie: viewerSession.cookie })).statusCode, 200);
    assert.equal((await api(h.app, 'POST', '/api/admin/alerts/1/ack', {
      cookie: viewerSession.cookie,
      csrf: viewerSession.csrf,
    })).statusCode, 403);
  });
});

describe('审计列表', () => {
  test('过滤 action/operator；viewer 可读；非法时间 400', async () => {
    const renews = await api(h.app, 'GET', '/api/admin/audit?action=family.renew', { cookie: adminSession.cookie });
    assert.equal(renews.statusCode, 200);
    assert.ok(renews.json().total >= 1);
    assert.ok(renews.json().items.every((item) => item.action === 'family.renew'));

    const byOperator = await api(h.app, 'GET', '/api/admin/audit?operator=root', { cookie: adminSession.cookie });
    assert.ok(byOperator.json().total >= 1);

    const from = await api(h.app, 'GET', `/api/admin/audit?from=${encodeURIComponent(new Date(Date.now() - 86400000).toISOString())}`, {
      cookie: adminSession.cookie,
    });
    assert.equal(from.statusCode, 200);
    assert.ok(from.json().total >= 1);

    const invalid = await api(h.app, 'GET', '/api/admin/audit?from=not-a-date', { cookie: adminSession.cookie });
    assert.equal(invalid.statusCode, 400);

    assert.equal((await api(h.app, 'GET', '/api/admin/audit', { cookie: viewerSession.cookie })).statusCode, 200);
  });
});
