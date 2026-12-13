/**
 * test/orders-codes.test.js — 订单（创建/校验/列表/修改）+ 激活码（批量/绑定设备/列表/作废/导出 CSV）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  api,
  countAudit,
  createTestApp,
  lastAudit,
  loginAs,
  seedAdmin,
  seedCode,
  seedDevice,
  seedParent,
} from './helpers/harness.js';

let h;
let adminSession;
let operatorSession;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  await seedParent(h.db, 'u001');
  await seedDevice(h.db, { deviceId: 'KIDS-CODE01', ownerUserId: null });
  await seedDevice(h.db, { deviceId: 'KIDS-CODE02', ownerUserId: null });
  await seedDevice(h.db, { deviceId: 'KIDS-CODE03', ownerUserId: 'u001' });
  adminSession = await loginAs(h.app, 'root', 'RootPass123');
  operatorSession = await loginAs(h.app, 'oper', 'OperPass123');
});

after(async () => {
  await h.app.close();
});

describe('订单', () => {
  test('创建硬件订单：自动订单号、pending、审计', async () => {
    const response = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { kind: 'hardware', buyer_nick: '闲鱼买家A', phone_tail: '8888', model: 'KIDS-R1', amount_cents: 29900, note: '整机' },
    });
    assert.equal(response.statusCode, 201);
    const order = response.json().order;
    assert.match(order.order_no, /^XY\d{14}$/);
    assert.equal(order.status, 'pending');
    assert.equal(order.amount_cents, 29900);
    assert.equal(order.buyer_nick, '闲鱼买家A');
    assert.ok(response.json().audit_id);

    const audit = await lastAudit(h.db, 'order.create');
    assert.equal(audit.target_type, 'order');
    assert.equal(audit.target_id, order.order_no);
  });

  test('创建服务费订单（指定订单号）；重复订单号 409', async () => {
    const body = { order_no: 'XY-MANUAL-0001', kind: 'service_fee', buyer_nick: '闲鱼买家B', amount_cents: 2000 };
    const response = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body,
    });
    assert.equal(response.statusCode, 201);
    assert.equal(response.json().order.order_no, 'XY-MANUAL-0001');

    const duplicate = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body,
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error.code, 'conflict');
  });

  test('创建校验：金额>0、kind 枚举、phone_tail 4 位、buyer_nick 必填', async () => {
    const invalidBodies = [
      { kind: 'hardware', buyer_nick: 'x', amount_cents: 0 },
      { kind: 'hardware', buyer_nick: 'x', amount_cents: -1 },
      { kind: 'subscription', buyer_nick: 'x', amount_cents: 100 },
      { kind: 'hardware', buyer_nick: 'x', amount_cents: 100, phone_tail: '123' },
      { kind: 'hardware', buyer_nick: '', amount_cents: 100 },
    ];
    for (const body of invalidBodies) {
      const response = await api(h.app, 'POST', '/api/admin/orders', {
        cookie: adminSession.cookie,
        csrf: adminSession.csrf,
        body,
      });
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.equal(response.json().error.code, 'invalid_request');
    }
  });

  test('列表：筛选 kind/status/q + 分页', async () => {
    const all = await api(h.app, 'GET', '/api/admin/orders', { cookie: adminSession.cookie });
    assert.equal(all.statusCode, 200);
    assert.ok(all.json().total >= 2);

    const hardware = await api(h.app, 'GET', '/api/admin/orders?kind=hardware', { cookie: adminSession.cookie });
    assert.equal(hardware.json().total, 1);
    assert.ok(hardware.json().items.every((item) => item.kind === 'hardware'));

    const service = await api(h.app, 'GET', '/api/admin/orders?kind=service_fee', { cookie: adminSession.cookie });
    assert.ok(service.json().items.every((item) => item.kind === 'service_fee'));

    const byQ = await api(h.app, 'GET', '/api/admin/orders?q=买家B', { cookie: adminSession.cookie });
    assert.equal(byQ.json().total, 1);

    const paged = await api(h.app, 'GET', '/api/admin/orders?page=1&page_size=1', { cookie: adminSession.cookie });
    assert.equal(paged.json().items.length, 1);
  });

  test('修改订单：状态/备注/关联家庭；非法值 400；未知订单 404；审计', async () => {
    const created = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { kind: 'hardware', buyer_nick: '待发货', amount_cents: 19900 },
    });
    const orderId = created.json().order.id;

    const patched = await api(h.app, 'PATCH', `/api/admin/orders/${orderId}`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { status: 'shipped', note: '已发顺丰', family_id: 'u001' },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().order.status, 'shipped');
    assert.equal(patched.json().order.family_id, 'u001');
    assert.ok((await countAudit(h.db, 'order.update')) >= 1);

    const invalidStatus = await api(h.app, 'PATCH', `/api/admin/orders/${orderId}`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { status: 'refunded' },
    });
    assert.equal(invalidStatus.statusCode, 400);

    const invalidFamily = await api(h.app, 'PATCH', `/api/admin/orders/${orderId}`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { family_id: 'u-missing' },
    });
    assert.equal(invalidFamily.statusCode, 400);
    assert.equal(invalidFamily.json().error.code, 'invalid_family');

    const missing = await api(h.app, 'PATCH', '/api/admin/orders/999999', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { status: 'paid' },
    });
    assert.equal(missing.statusCode, 404);
  });

  test('operator 可创建订单；viewer 不可（RBAC 已覆盖，此处验证写审计操作者）', async () => {
    const response = await api(h.app, 'POST', '/api/admin/orders', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { kind: 'hardware', buyer_nick: '运营创建', amount_cents: 9900 },
    });
    assert.equal(response.statusCode, 201);
    const audit = await lastAudit(h.db, 'order.create');
    assert.equal(audit.operator_name, 'oper');
  });
});

describe('激活码', () => {
  test('批量生成：16 位 [A-Z2-9]、数量正确、审计', async () => {
    const response = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { count: 3, batch: 'BATCH-TEST-1', model: 'KIDS-R1', expires_in_days: 365 },
    });
    assert.equal(response.statusCode, 201);
    const body = response.json();
    assert.equal(body.count, 3);
    assert.equal(body.batch, 'BATCH-TEST-1');
    for (const item of body.codes) {
      assert.match(item.code, /^[A-Z2-9]{16}$/);
      assert.equal(item.status, 'unused');
      assert.equal(item.model, 'KIDS-R1');
      assert.ok(item.expires_at);
    }
    const audit = await lastAudit(h.db, 'codes.batch');
    assert.equal(audit.target_id, 'BATCH-TEST-1');

    const second = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { count: 2, batch: 'BATCH-TEST-2' },
    });
    const codes = [...body.codes.map((item) => item.code), ...second.json().codes.map((item) => item.code)];
    assert.equal(new Set(codes).size, codes.length, '批量激活码不得重复');
  });

  test('批量绑定设备：一一绑定；设备不存在/已绑定/长度不一致/重复 → 400', async () => {
    const response = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { count: 2, batch: 'BATCH-DEVICES', device_ids: ['KIDS-CODE01', 'KIDS-CODE02'] },
    });
    assert.equal(response.statusCode, 201);
    const codes = response.json().codes;
    const byDevice = new Map(codes.map((item) => [item.device_id, item.code]));
    assert.ok(byDevice.get('KIDS-CODE01'));
    assert.ok(byDevice.get('KIDS-CODE02'));

    const boundDevice = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { count: 1, batch: 'BATCH-BOUND', device_ids: ['KIDS-CODE03'] },
    });
    assert.equal(boundDevice.statusCode, 400);
    assert.equal(boundDevice.json().error.code, 'invalid_device');

    const missingDevice = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { count: 1, batch: 'BATCH-MISS', device_ids: ['KIDS-GHOST'] },
    });
    assert.equal(missingDevice.statusCode, 400);

    const mismatch = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { count: 2, batch: 'BATCH-MISMATCH', device_ids: ['KIDS-CODE01'] },
    });
    assert.equal(mismatch.statusCode, 400);

    const duplicate = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { count: 2, batch: 'BATCH-DUP', device_ids: ['KIDS-CODE01', 'KIDS-CODE01'] },
    });
    assert.equal(duplicate.statusCode, 400);
  });

  test('批量参数校验：count 1..200、batch 必填', async () => {
    for (const body of [{ count: 0, batch: 'B' }, { count: 201, batch: 'B' }, { count: 1 }, { count: 1, batch: '' }]) {
      const response = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
        cookie: adminSession.cookie,
        csrf: adminSession.csrf,
        body,
      });
      assert.equal(response.statusCode, 400, JSON.stringify(body));
    }
  });

  test('列表：batch/status 筛选 + 分页', async () => {
    const byBatch = await api(h.app, 'GET', '/api/admin/activation-codes?batch=BATCH-TEST-1', {
      cookie: adminSession.cookie,
    });
    assert.equal(byBatch.statusCode, 200);
    assert.equal(byBatch.json().total, 3);

    const unused = await api(h.app, 'GET', '/api/admin/activation-codes?status=unused&page_size=2', {
      cookie: adminSession.cookie,
    });
    assert.equal(unused.json().items.length, 2);
    assert.ok(unused.json().items.every((item) => item.status === 'unused'));
  });

  test('作废：未用 → revoked + 审计；重复作废/已绑定 → 400；不存在 404', async () => {
    const batch = await api(h.app, 'POST', '/api/admin/activation-codes/batch', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { count: 1, batch: 'BATCH-REVOKE' },
    });
    const code = batch.json().codes[0].code;

    const revoked = await api(h.app, 'POST', `/api/admin/activation-codes/${code}/revoke`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
    });
    assert.equal(revoked.statusCode, 200);
    assert.equal(revoked.json().code.status, 'revoked');
    assert.ok((await countAudit(h.db, 'codes.revoke')) >= 1);

    const again = await api(h.app, 'POST', `/api/admin/activation-codes/${code}/revoke`, {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
    });
    assert.equal(again.statusCode, 400);
    assert.equal(again.json().error.code, 'cannot_revoke');

    await seedCode(h.db, { code: 'SEEDBOUNDAAAA222', deviceId: 'KIDS-CODE01', batch: 'B-BOUND', status: 'bound', boundFamilyId: 'u001' });
    const bound = await api(h.app, 'POST', '/api/admin/activation-codes/SEEDBOUNDAAAA222/revoke', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
    });
    assert.equal(bound.statusCode, 400);

    const unknown = await api(h.app, 'POST', '/api/admin/activation-codes/ZZZZ2222ZZZZ2222/revoke', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
    });
    assert.equal(unknown.statusCode, 404);
  });

  test('导出 CSV：content-type/表头/行数 + 审计', async () => {
    const response = await api(h.app, 'GET', '/api/admin/activation-codes/export?batch=BATCH-TEST-1', {
      cookie: adminSession.cookie,
    });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers['content-type']), /text\/csv/);
    assert.match(String(response.headers['content-disposition']), /attachment; filename="codes-BATCH-TEST-1\.csv"/);
    const lines = response.body.trim().split('\n');
    assert.equal(lines[0], 'code,device_id,model,batch,status,bound_family_id,bound_at,expires_at,created_at');
    assert.equal(lines.length, 4); // header + 3
    assert.ok(lines[1].startsWith('"') || /^[A-Z2-9]{16},/.test(lines[1]));
    const audit = await lastAudit(h.db, 'codes.export');
    assert.equal(audit.target_id, 'BATCH-TEST-1');

    // viewer 无 codes:read → 403（用只读账号）
    await seedAdmin(h.db, { username: 'view2', password: 'ViewPass123', role: 'viewer' });
    const viewerSession = await loginAs(h.app, 'view2', 'ViewPass123');
    assert.equal((await api(h.app, 'GET', '/api/admin/activation-codes/export', { cookie: viewerSession.cookie })).statusCode, 403);
  });
});
