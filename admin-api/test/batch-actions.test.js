/** 批量动作：逐台 topic、逐台审计、禁用设备跳过、角色/参数校验。 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { api, createTestApp, loginAs, seedAdmin, seedDevice } from './helpers/harness.js';

let h;
let adminSession;
let supportSession;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'supp', password: 'SuppPass123', role: 'support' });
  await seedDevice(h.db, { deviceId: 'KIDS-B01', ownerUserId: null, model: 'kids-x86-64', fwVersion: '1.3.1' });
  await seedDevice(h.db, { deviceId: 'KIDS-B02', ownerUserId: null, model: 'kids-x86-64', fwVersion: '1.3.1' });
  await seedDevice(h.db, { deviceId: 'KIDS-B03', ownerUserId: null, status: 'disabled' });
  adminSession = await loginAs(h.app, 'root', 'RootPass123');
  supportSession = await loginAs(h.app, 'supp', 'SuppPass123');
});
after(async () => { await h.app.close(); });

describe('批量动作', () => {
  test('逐台下发 + 跳过禁用设备 + 逐台审计', async () => {
    const res = await api(h.app, 'POST', '/api/admin/devices/batch-actions', {
      cookie: adminSession.cookie,
      csrf: adminSession.csrf,
      body: { action: 'net.block', device_ids: ['KIDS-B01', 'KIDS-B02', 'KIDS-B03', 'KIDS-NOPE'], reason: '批量断网测试' },
    });
    assert.equal(res.statusCode, 200);
    const b = res.json();
    assert.equal(b.count, 4);
    assert.equal(b.success, 2);
    assert.equal(b.failed, 2);
    const pub = h.publisher.published.filter((p) => p.action === 'net.block');
    assert.deepEqual(pub.map((p) => p.deviceId).sort(), ['KIDS-B01', 'KIDS-B02']);
    assert.deepEqual(pub.map((p) => p.topic).sort(), ['kids/KIDS-B01/cmd', 'kids/KIDS-B02/cmd']);
    const { rows } = await h.db.query("SELECT target_id, result FROM admin_audit WHERE action='device.action' AND detail->>'batch'='true' ORDER BY target_id");
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.target_id).sort(), ['KIDS-B01', 'KIDS-B02']);
  });

  test('support 允许 net.block 但不允许 quiz.enable；缺 reason 拒绝；不接受批量停用', async () => {
    const forbidden = await api(h.app, 'POST', '/api/admin/devices/batch-actions', {
      cookie: supportSession.cookie,
      csrf: supportSession.csrf,
      body: { action: 'quiz.enable', device_ids: ['KIDS-B01'], reason: '越权测试' },
    });
    assert.equal(forbidden.statusCode, 403);
    const noReason = await api(h.app, 'POST', '/api/admin/devices/batch-actions', {
      cookie: adminSession.cookie, csrf: adminSession.csrf,
      body: { action: 'net.block', device_ids: ['KIDS-B01'], reason: 'x' },
    });
    assert.equal(noReason.statusCode, 400);
    const disable = await api(h.app, 'POST', '/api/admin/devices/batch-actions', {
      cookie: adminSession.cookie, csrf: adminSession.csrf,
      body: { action: 'device.disable', device_ids: ['KIDS-B01'], reason: '禁止批量停用' },
    });
    assert.equal(disable.statusCode, 400);
  });
});
