/**
 * device-app-actions.test.js — 手机 APP 动作在商家设备详情可见（recent_actions 合并 command_jobs）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { api, createTestApp, loginAs, seedAdmin, seedDevice, seedParent } from './helpers/harness.js';

let h;
let root;
let viewer;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedParent(h.db, 'u001');
  await seedDevice(h.db, { deviceId: 'KIDS-APP1', ownerUserId: 'u001' });
  await seedDevice(h.db, { deviceId: 'KIDS-APP2', ownerUserId: 'u001' });
  root = await loginAs(h.app, 'root', 'RootPass123');
  viewer = await loginAs(h.app, 'view', 'ViewPass123');
});

after(async () => {
  await h.app.close();
});

function as(session, method, url, body) {
  return api(h.app, method, url, { cookie: session.cookie, csrf: session.csrf, body });
}

async function insertCommandJob({ id, deviceId = 'KIDS-APP1', callerType = 'parent', callerId = 'u001', action, params = {}, status = 'sent', createdAt, sentAt = null }) {
  await h.db.query(
    `INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, created_at, sent_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::timestamptz, $9::timestamptz, now() + interval '1 hour')`,
    [id, callerType, callerId, deviceId, action, JSON.stringify(params), status, createdAt, sentAt],
  );
}

async function insertAudit({ operatorName = 'root', action = 'device.action', deviceId = 'KIDS-APP1', result = 'ok', ts, detail = {} }) {
  await h.db.query(
    `INSERT INTO admin_audit (operator_name, action, target_type, target_id, result, detail, ts)
     VALUES ($1, $2, 'device', $3, $4, $5::jsonb, $6::timestamptz)`,
    [operatorName, action, deviceId, result, JSON.stringify(detail), ts],
  );
}

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

describe('设备详情 recent_actions：手机端动作可见', () => {
  test('parent command_jobs 合并进 recent_actions：手机端标记/状态映射/字段齐全；recent_audit 不变', async () => {
    await h.db.query("DELETE FROM command_jobs WHERE device_id IN ('KIDS-APP1','KIDS-APP2')");
    await h.db.query("DELETE FROM admin_audit WHERE target_type = 'device'");

    await insertAudit({ ts: minutesAgo(30), result: 'ok', detail: { action: 'net.allow', transport: 'stub' } });
    await insertCommandJob({ id: 'aa000001', action: 'net.block', params: { minutes: 15 }, status: 'sent', createdAt: minutesAgo(20), sentAt: minutesAgo(19) });
    await insertCommandJob({ id: 'aa000002', action: 'quiz.unlock', params: { minutes: 30 }, status: 'pending', createdAt: minutesAgo(10) });
    await insertCommandJob({ id: 'aa000003', action: 'app.block', params: { apps: ['com.example.game'] }, status: 'failed', createdAt: minutesAgo(5) });
    // 其他设备/其它来源的动作不得串入本设备
    await insertCommandJob({ id: 'aa000004', deviceId: 'KIDS-APP2', action: 'net.block', status: 'sent', createdAt: minutesAgo(3) });
    // 非 device.* 的 admin_audit：不进 recent_actions（保持原有过滤），但仍在 recent_audit
    await h.db.query(
      "INSERT INTO admin_audit (operator_name, action, target_type, target_id, result, ts) VALUES ('root', 'family.renew', 'device', 'KIDS-APP1', 'ok', $1::timestamptz)",
      [minutesAgo(1)],
    );

    const response = await as(viewer, 'GET', '/api/admin/devices/KIDS-APP1');
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();

    // recent_audit 行为不变：只含 admin_audit（2 条 device-target，其中 family.renew 也在）
    assert.equal(body.recent_audit.length, 2);
    assert.ok(body.recent_audit.every((entry) => !String(entry.action).startsWith('net.') && !String(entry.action).startsWith('quiz.')));

    const actions = body.recent_actions;
    assert.equal(actions.length, 4, '1 条商家审计 + 3 条手机端动作（不含其他设备）');
    const byCommand = (id) => actions.find((entry) => entry.id === id && entry.source === 'parent_app');
    const sent = byCommand('aa000001');
    const pending = byCommand('aa000002');
    const failed = byCommand('aa000003');
    assert.ok(sent && pending && failed);

    // 手机端来源与状态映射
    for (const [entry, result, action, params] of [
      [sent, '已发送', 'net.block', { minutes: 15 }],
      [pending, '待发送', 'quiz.unlock', { minutes: 30 }],
      [failed, '失败', 'app.block', { apps: ['com.example.game'] }],
    ]) {
      assert.equal(entry.operator_name, '手机端');
      assert.equal(entry.source, 'parent_app');
      assert.equal(entry.result, result);
      assert.equal(entry.action, action);
      assert.deepEqual(entry.params, params);
      assert.equal(entry.caller_type, 'parent');
      assert.equal(entry.caller_id, 'u001');
      assert.equal(entry.target_type, 'device');
      assert.equal(entry.target_id, 'KIDS-APP1');
      assert.ok(entry.created_at && entry.ts, '含 created_at/ts');
      assert.ok(Object.hasOwn(entry, 'sent_at'), '含 sent_at 字段');
    }
    assert.ok(sent.sent_at, 'sent 动作有 sent_at');
    assert.equal(pending.sent_at, null);
    assert.equal(sent.status, 'sent');
    assert.equal(entrySource(failed), 'parent_app');

    // 商家审计条目保持原字段原语义（不添加 parent_app 标记）
    const auditEntry = actions.find((entry) => entry.action === 'device.action');
    assert.ok(auditEntry);
    assert.equal(auditEntry.operator_name, 'root');
    assert.equal(auditEntry.result, 'ok');
    assert.equal(auditEntry.source, undefined);
    assert.equal(actions.some((entry) => entry.action === 'family.renew'), false, '非 device.* 审计不进 recent_actions');

    // 混合时间倒序：failed(-5m) → pending(-10m) → sent(-20m) → device.action(-30m)
    const times = actions.map((entry) => new Date(entry.ts || entry.created_at).getTime());
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i] <= times[i - 1], '按时间倒序');
    assert.equal(actions[0].source, 'parent_app');
    assert.equal(actions[actions.length - 1].action, 'device.action');

    assert.equal(JSON.stringify(body).includes('KIDS-APP2'), false, '其他设备动作不得出现');
  });

  test('上限 20 且与商家审计混排；越界旧记录被截断', async () => {
    await h.db.query("DELETE FROM command_jobs WHERE device_id IN ('KIDS-APP1','KIDS-APP2')");
    await h.db.query("DELETE FROM admin_audit WHERE target_type = 'device'");
    // 12 条商家审计（每分钟一条，从 60 分钟前起）+ 12 条手机端动作（从 90 分钟前起，交错）
    for (let i = 0; i < 12; i += 1) {
      await insertAudit({ action: 'device.action', ts: minutesAgo(60 - i), detail: { seq: i } });
      await insertCommandJob({
        id: `bb${String(i).padStart(6, '0')}`,
        action: 'net.block',
        status: 'sent',
        createdAt: minutesAgo(90 - i * 2),
        sentAt: minutesAgo(90 - i * 2),
      });
    }
    const response = await as(root, 'GET', '/api/admin/devices/KIDS-APP1');
    assert.equal(response.statusCode, 200, response.body);
    const actions = response.json().recent_actions;
    assert.equal(actions.length, 20, 'recent_actions 上限 20');
    assert.equal(response.json().recent_audit.length, 12, 'recent_audit 仍为 admin_audit 全量前 20');
    const times = actions.map((entry) => new Date(entry.ts || entry.created_at).getTime());
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i] <= times[i - 1], '倒序');
    assert.equal(actions.filter((entry) => entry.source === 'parent_app').length, 8, '最新 20 条中手机端 8 条（其余 12 条为商家审计）');
    // 最早的 4 条手机端命令（-90~-84 分钟）应被截断
    assert.equal(actions.some((entry) => ['bb000000', 'bb000001', 'bb000002', 'bb000003'].includes(entry.id) && entry.source === 'parent_app'), false);
  });
});

function entrySource(entry) {
  return entry.source;
}
