/**
 * test/v15-firmware-ota.test.js — V1.5 固件台账 / OTA 任务（docs/15 §2.1）。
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
  seedDevice,
  seedParent,
} from './helpers/harness.js';

const SHA256 = 'a'.repeat(64);

let h;
let rootSession;
let operatorSession;
let techSession;
let viewerSession;
let supportSession;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  await seedAdmin(h.db, { username: 'tech', password: 'TechPass123', role: 'tech' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedAdmin(h.db, { username: 'supp', password: 'SuppPass123', role: 'support' });
  await seedParent(h.db, 'u001');
  await seedDevice(h.db, { deviceId: 'KIDS-V15A', ownerUserId: 'u001' });
  await seedDevice(h.db, { deviceId: 'KIDS-V15B', ownerUserId: null });

  rootSession = await loginAs(h.app, 'root', 'RootPass123');
  operatorSession = await loginAs(h.app, 'oper', 'OperPass123');
  techSession = await loginAs(h.app, 'tech', 'TechPass123');
  viewerSession = await loginAs(h.app, 'view', 'ViewPass123');
  supportSession = await loginAs(h.app, 'supp', 'SuppPass123');
});

after(async () => {
  await h.app.close();
});

async function createFirmware(body, session = operatorSession) {
  return api(h.app, 'POST', '/api/admin/firmware', {
    cookie: session.cookie,
    csrf: session.csrf,
    body: { sha256: SHA256, ...body },
  });
}

describe('固件台账', () => {
  test('创建固件：默认 draft/model=all、sha256_short、审计', async () => {
    const response = await createFirmware({ version: '1.0.0', size_bytes: 2048, release_notes: '首个版本' });
    assert.equal(response.statusCode, 201);
    const firmware = response.json().firmware;
    assert.equal(firmware.version, '1.0.0');
    assert.equal(firmware.model, 'all');
    assert.equal(firmware.status, 'draft');
    assert.equal(firmware.sha256, SHA256);
    assert.equal(firmware.sha256_short, SHA256.slice(0, 12));
    assert.equal(firmware.size_bytes, 2048);
    assert.ok(response.json().audit_id);
    const audit = await lastAudit(h.db, 'firmware.create');
    assert.equal(audit.target_type, 'firmware');
    assert.equal(audit.detail.version, '1.0.0');
  });

  test('创建校验：sha256 非 64hex / version 非法 → 400；version+model 重复 → 409；不同 model 可同版本', async () => {
    for (const body of [
      { version: '1.0.1', sha256: 'xyz' },
      { version: '1.0.1', sha256: 'A'.repeat(64) },
      { version: '版本非法', sha256: SHA256 },
      { version: 'v' + 'x'.repeat(40), sha256: SHA256 },
    ]) {
      const response = await createFirmware(body);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
    }

    const duplicate = await createFirmware({ version: '1.0.0' });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error.code, 'conflict');

    const otherModel = await createFirmware({ version: '1.0.0', model: 'KIDS-R2' });
    assert.equal(otherModel.statusCode, 201);
    assert.equal(otherModel.json().firmware.model, 'KIDS-R2');
  });

  test('PATCH 发布/归档 + release_notes；未知 404；非法状态 400；审计', async () => {
    const created = await createFirmware({ version: '2.0.0', status: 'draft' });
    const id = created.json().firmware.id;

    const published = await api(h.app, 'PATCH', `/api/admin/firmware/${id}`, {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'published', release_notes: '已发布' },
    });
    assert.equal(published.statusCode, 200);
    assert.equal(published.json().firmware.status, 'published');
    assert.equal(published.json().firmware.release_notes, '已发布');
    assert.ok((await countAudit(h.db, 'firmware.update')) >= 1);

    assert.equal((await api(h.app, 'PATCH', '/api/admin/firmware/999999', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'archived' },
    })).statusCode, 404);
    assert.equal((await api(h.app, 'PATCH', `/api/admin/firmware/${id}`, {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { status: 'deleted' },
    })).statusCode, 400);
    assert.equal((await api(h.app, 'PATCH', `/api/admin/firmware/${id}`, {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: {},
    })).statusCode, 400);
  });

  test('列表：status/model 筛选 + viewer 只读可看', async () => {
    const all = await api(h.app, 'GET', '/api/admin/firmware', { cookie: rootSession.cookie });
    assert.equal(all.statusCode, 200);
    assert.ok(all.json().total >= 3);

    const published = await api(h.app, 'GET', '/api/admin/firmware?status=published', { cookie: rootSession.cookie });
    assert.ok(published.json().items.every((item) => item.status === 'published'));

    const model = await api(h.app, 'GET', '/api/admin/firmware?model=KIDS-R2', { cookie: rootSession.cookie });
    assert.equal(model.json().total, 1);

    const viewer = await api(h.app, 'GET', '/api/admin/firmware', { cookie: viewerSession.cookie });
    assert.equal(viewer.statusCode, 200);
  });

  test('RBAC：viewer/support 不可写固件；tech/operator/superadmin 可写', async () => {
    const viewer = await createFirmware({ version: '3.0.0-view' }, viewerSession);
    assert.equal(viewer.statusCode, 403);
    const support = await createFirmware({ version: '3.0.0-supp' }, supportSession);
    assert.equal(support.statusCode, 403);
    const tech = await createFirmware({ version: '3.0.0-tech' }, techSession);
    assert.equal(tech.statusCode, 201);
    const root = await createFirmware({ version: '3.0.0-root' }, rootSession);
    assert.equal(root.statusCode, 201);
  });
});

describe('OTA 任务', () => {
  let firmwareId;

  before(async () => {
    const created = await createFirmware({ version: '9.9.9', status: 'published' });
    firmwareId = created.json().firmware.id;
  });

  test('创建 OTA（target=all，默认 rollout 100、status=running + 下发 command_jobs）', async () => {
    const response = await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { firmware_id: firmwareId, target: { type: 'all' } },
    });
    assert.equal(response.statusCode, 201);
    const job = response.json().job;
    assert.equal(job.status, 'running');
    assert.equal(job.rollout_percent, 100);
    assert.deepEqual(job.target, { type: 'all' });
    assert.equal(job.firmware_version, '9.9.9');
    assert.ok(response.json().audit_id);
    const audit = await lastAudit(h.db, 'ota.create');
    assert.equal(audit.target_type, 'ota_job');
    assert.equal(audit.detail.dispatch, 'command_jobs');
    assert.ok(response.json().dispatched >= 1);
  });

  test('OTAx 目标校验：model 缺 model 400；devices 设备不存在 400；合法 devices 去重', async () => {
    assert.equal((await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { firmware_id: firmwareId, target: { type: 'model' } },
    })).statusCode, 400);

    const unknown = await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { firmware_id: firmwareId, target: { type: 'devices', device_ids: ['KIDS-GHOST'] } },
    });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().error.code, 'invalid_device');

    const model = await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { firmware_id: firmwareId, target: { type: 'model', model: 'KIDS-R1' } },
    });
    assert.equal(model.statusCode, 201);
    assert.deepEqual(model.json().job.target, { type: 'model', model: 'KIDS-R1' });

    const devices = await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { firmware_id: firmwareId, target: { type: 'devices', device_ids: ['KIDS-V15A', 'KIDS-V15A'] } },
    });
    assert.equal(devices.statusCode, 201);
    assert.deepEqual(devices.json().job.target.device_ids, ['KIDS-V15A']);
  });

  test('rollout 1–100 校验；固件不存在 404', async () => {
    for (const rollout of [0, 101, -5]) {
      const response = await api(h.app, 'POST', '/api/admin/ota-jobs', {
        cookie: operatorSession.cookie,
        csrf: operatorSession.csrf,
        body: { firmware_id: firmwareId, target: { type: 'all' }, rollout_percent: rollout },
      });
      assert.equal(response.statusCode, 400, `rollout=${rollout}`);
    }
    const missing = await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { firmware_id: 999999, target: { type: 'all' } },
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, 'firmware_not_found');
  });

  test('列表/详情：状态筛选、firmware 版本机型、未知 404、固件 ota_jobs_count', async () => {
    const list = await api(h.app, 'GET', '/api/admin/ota-jobs?status=running', { cookie: rootSession.cookie });
    assert.equal(list.statusCode, 200);
    assert.ok(list.json().total >= 3);
    assert.ok(list.json().items.every((item) => item.status === 'running' && item.firmware_version === '9.9.9'));

    const firmware = await api(h.app, 'GET', '/api/admin/firmware?status=published', { cookie: rootSession.cookie });
    const target = firmware.json().items.find((item) => item.id === firmwareId);
    assert.ok(target.ota_jobs_count >= 3);

    const detail = await api(h.app, 'GET', `/api/admin/ota-jobs/${list.json().items[0].id}`, {
      cookie: rootSession.cookie,
    });
    assert.equal(detail.statusCode, 200);
    assert.ok(detail.json().job.target);

    assert.equal((await api(h.app, 'GET', '/api/admin/ota-jobs/999999', { cookie: rootSession.cookie })).statusCode, 404);
  });

  test('取消：queued → cancelled + 审计；重复取消 409；viewer/support 403', async () => {
    const created = await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: techSession.cookie,
      csrf: techSession.csrf,
      body: { firmware_id: firmwareId, target: { type: 'all' } },
    });
    const jobId = created.json().job.id;

    const cancelled = await api(h.app, 'POST', `/api/admin/ota-jobs/${jobId}/cancel`, {
      cookie: techSession.cookie,
      csrf: techSession.csrf,
    });
    assert.equal(cancelled.statusCode, 200);
    assert.equal(cancelled.json().job.status, 'cancelled');
    assert.ok((await countAudit(h.db, 'ota.cancel')) >= 1);
    // N20：取消任务后，尚未发出的 command_jobs 一并 cancelled
    const cancelledCmds = await h.db.query(
      "SELECT count(*)::int AS n FROM command_jobs WHERE params->>'ota_job_id' = $1 AND status = 'cancelled'",
      [String(jobId)],
    );
    assert.ok(cancelledCmds.rows[0].n >= 1, 'cancel should cancel pending commands of the job');

    const again = await api(h.app, 'POST', `/api/admin/ota-jobs/${jobId}/cancel`, {
      cookie: techSession.cookie,
      csrf: techSession.csrf,
    });
    assert.equal(again.statusCode, 409);

    const queued = await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
      body: { firmware_id: firmwareId, target: { type: 'all' } },
    });
    assert.equal((await api(h.app, 'POST', `/api/admin/ota-jobs/${queued.json().job.id}/cancel`, {
      cookie: viewerSession.cookie,
      csrf: viewerSession.csrf,
    })).statusCode, 403);
    assert.equal((await api(h.app, 'POST', `/api/admin/ota-jobs/${queued.json().job.id}/cancel`, {
      cookie: supportSession.cookie,
      csrf: supportSession.csrf,
    })).statusCode, 403);
    assert.equal((await api(h.app, 'POST', '/api/admin/ota-jobs/999999/cancel', {
      cookie: operatorSession.cookie,
      csrf: operatorSession.csrf,
    })).statusCode, 404);
  });

  test('N19 灰度：rollout_percent=50 只向部分目标设备下发 command_jobs', async () => {
    const total = (await h.db.query("SELECT count(*)::int AS n FROM devices WHERE status = 'active'")).rows[0].n;
    const response = await api(h.app, 'POST', '/api/admin/ota-jobs', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
      body: { firmware_id: firmwareId, target: { type: 'all' }, rollout_percent: 50 },
    });
    assert.equal(response.statusCode, 201);
    const expected = Math.max(1, Math.ceil(total / 2));
    assert.equal(response.json().dispatched, expected);
    const jobId = response.json().job.id;
    const cmds = await h.db.query("SELECT count(*)::int AS n, count(ota_job_id)::int AS with_col FROM command_jobs WHERE params->>'ota_job_id' = $1", [String(jobId)]);
    assert.equal(cmds.rows[0].n, expected);
    assert.equal(cmds.rows[0].with_col, expected, 'N21: command_jobs.ota_job_id should be populated');
    const devices = await h.db.query('SELECT count(*)::int AS n FROM ota_devices WHERE job_id = $1', [jobId]);
    assert.equal(devices.rows[0].n, expected);
  });
});
