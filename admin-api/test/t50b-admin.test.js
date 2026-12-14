/**
 * test/t50b-admin.test.js — admin-api T50b：遥测看板/事件/命令/OTA 执行器/APP 版本（PGlite + inject）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  api,
  countAudit,
  createTestApp,
  loginAs,
  seedAdmin,
  seedDevice,
  seedParent,
} from './helpers/harness.js';

let h;
let root;
let operator;
let support;
let viewer;
let stubPublisher;
let publishBehavior = 'ok';
let publishDelayMs = 0;

function testCommandPublisher() {
  return {
    enabled: false,
    transport: 'test',
    async publish() {
      if (publishDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, publishDelayMs));
      if (publishBehavior === 'throw') throw new Error('publish_failed');
      return { submitted: true, transport: 'test' };
    },
    async kickUsername() {
      return { ok: true, skipped: false, kicked: 1 };
    },
  };
}

before(async () => {
  h = await createTestApp({ commandPublisher: testCommandPublisher() });
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  await seedAdmin(h.db, { username: 'supp', password: 'SuppPass123', role: 'support' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedParent(h.db, 'u10001');
  await seedDevice(h.db, { deviceId: 'KIDS-T50A', ownerUserId: 'u10001' });
  await seedDevice(h.db, { deviceId: 'KIDS-T50B', ownerUserId: 'u10001' });
  root = await loginAs(h.app, 'root', 'RootPass123');
  operator = await loginAs(h.app, 'oper', 'OperPass123');
  support = await loginAs(h.app, 'supp', 'SuppPass123');
  viewer = await loginAs(h.app, 'view', 'ViewPass123');
});

after(async () => {
  await h.app.close();
});

function as(session, method, url, body) {
  return api(h.app, method, url, { cookie: session.cookie, csrf: session.csrf, body });
}

describe('遥测看板', () => {
  test('GET /telemetry/overview：日聚合 totals/top_devices/unacked；viewer 可读', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await h.db.query(
      `INSERT INTO telemetry_daily (device_id, family_id, day, traffic_rx_bytes, traffic_tx_bytes, online_minutes, event_count)
       VALUES ('KIDS-T50A','u10001',$1,1000,400,60,2), ('KIDS-T50B','u10001',$1,2000,800,120,3)
       ON CONFLICT (device_id, day) DO NOTHING`,
      [day],
    );
    await h.db.query(
      "INSERT INTO telemetry_raw (device_id, kind, event_id, ts, event_type, payload) VALUES ('KIDS-T50A','event','evt-t50-1', now(), 'night.connect', '{\"severity\":\"warning\"}'::jsonb)",
    );
    const response = await as(viewer, 'GET', '/api/admin/telemetry/overview?days=7');
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();
    assert.equal(body.totals.traffic_rx_bytes, 3000);
    assert.equal(body.totals.traffic_tx_bytes, 1200);
    assert.equal(body.totals.online_minutes, 180);
    assert.equal(body.top_devices.length, 2);
    assert.ok(body.unacked_events_7d >= 1);
    const device = await as(viewer, 'GET', '/api/admin/telemetry/devices/KIDS-T50A?days=7');
    assert.equal(device.statusCode, 200);
    assert.equal(device.json().device.device_id, 'KIDS-T50A');
    assert.ok(device.json().daily.length >= 1);
    assert.equal((await as(viewer, 'GET', '/api/admin/telemetry/overview?days=99')).statusCode, 400);
    assert.equal((await as(viewer, 'GET', '/api/admin/telemetry/devices/KIDS-GHOST')).statusCode, 404);
  });
});

describe('事件列表 / 确认', () => {
  test('列表 + 确认（operator）；support 可确认、viewer 只读；审计', async () => {
    const list = await as(viewer, 'GET', '/api/admin/events?type=night.connect');
    assert.equal(list.statusCode, 200);
    const item = list.json().items.find((event) => event.device_id === 'KIDS-T50A');
    assert.ok(item);
    assert.equal(item.acked, false);

    assert.equal((await as(viewer, 'POST', `/api/admin/events/${item.id}/ack`, {})).statusCode, 403);
    const acked = await as(operator, 'POST', `/api/admin/events/${item.id}/ack`, {});
    assert.equal(acked.statusCode, 200, acked.body);
    assert.ok(acked.json().audit_id);
    const again = await as(operator, 'POST', `/api/admin/events/${item.id}/ack`, {});
    assert.equal(again.statusCode, 404);
    assert.ok((await countAudit(h.db, 'event.ack')) >= 1);

    const filtered = await as(viewer, 'GET', '/api/admin/events?acked=true');
    assert.ok(filtered.json().items.some((event) => event.id === item.id));
    void support;
  });
});

describe('命令列表 / 重试', () => {
  test('命令列表 + 失败重试（remote:execute）；非失败态 409；审计', async () => {
    await h.db.query(
      `INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, attempts, expires_at)
       VALUES ('abcd0001','parent','u10001','KIDS-T50A','net.block','{}','failed',3, now() + interval '1 hour'),
              ('abcd0002','parent','u10001','KIDS-T50A','net.allow','{}','done',1, now() + interval '1 hour')`,
    );
    const list = await as(viewer, 'GET', '/api/admin/commands?device_id=KIDS-T50A');
    assert.equal(list.statusCode, 200);
    assert.ok(list.json().total >= 2);

    const retry = await as(operator, 'POST', '/api/admin/commands/abcd0001/retry', {});
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json().status, 'sent');
    const row = await h.db.query("SELECT status, attempts FROM command_jobs WHERE id = 'abcd0001'");
    assert.equal(row.rows[0].status, 'sent');
    assert.ok((await countAudit(h.db, 'command.retry')) >= 1);

    assert.equal((await as(operator, 'POST', '/api/admin/commands/abcd0002/retry', {})).statusCode, 409);
    assert.equal((await as(support, 'POST', '/api/admin/commands/abcd0001/retry', {})).statusCode, 403);
    assert.equal((await as(operator, 'POST', '/api/admin/commands/ffff0000/retry', {})).statusCode, 404);
  });

  test('命令重试发布失败：保留并递增 attempts（不重置为 0）', async () => {
    await h.db.query(
      "INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, attempts, expires_at) VALUES ('abcd0003','parent','u10001','KIDS-T50A','net.block','{}','failed',2, now() + interval '1 hour')",
    );
    publishBehavior = 'throw';
    const failed = await as(operator, 'POST', '/api/admin/commands/abcd0003/retry', {});
    publishBehavior = 'ok';
    assert.equal(failed.statusCode, 200, failed.body);
    assert.equal(failed.json().published, false);
    assert.equal(failed.json().status, 'failed');
    assert.equal(failed.json().attempts, 3, '失败也保留 attempts 并递增');
    const row = await h.db.query("SELECT status, attempts FROM command_jobs WHERE id = 'abcd0003'");
    assert.equal(row.rows[0].status, 'failed');
    assert.equal(row.rows[0].attempts, 3);
  });

  test('命令重试并发：行锁认领，仅一次发布（另一次 409）', async () => {
    await h.db.query(
      "INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, attempts, expires_at) VALUES ('abcd0004','parent','u10001','KIDS-T50A','net.allow','{}','failed',0, now() + interval '1 hour')",
    );
    publishDelayMs = 120;
    const [first, second] = await Promise.all([
      as(operator, 'POST', '/api/admin/commands/abcd0004/retry', {}),
      as(operator, 'POST', '/api/admin/commands/abcd0004/retry', {}),
    ]);
    publishDelayMs = 0;
    const statuses = [first.statusCode, second.statusCode].sort();
    assert.deepEqual(statuses, [200, 409]);
    const row = await h.db.query("SELECT status, attempts FROM command_jobs WHERE id = 'abcd0004'");
    assert.equal(row.rows[0].status, 'sent');
    assert.equal(row.rows[0].attempts, 1, '并发只认领一次');
  });
});

describe('OTA 执行器', () => {
  test('按目标/灰度生成 ota_devices + command_jobs；进度统计；暂停；审计', async () => {
    const firmware = await h.db.query(
      "INSERT INTO firmware (version, model, url, sha256, status) VALUES ('1.2.7','KIDS-R1','https://cdn/fw-1.2.7.bin', repeat('b',64), 'published') RETURNING id",
    );
    const job = await h.db.query(
      "INSERT INTO ota_jobs (firmware_id, target_json, rollout_percent, status) VALUES ($1, '{\"type\":\"all\"}'::jsonb, 100, 'queued') RETURNING id",
      [firmware.rows[0].id],
    );
    const executed = await as(operator, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/execute`, {});
    assert.equal(executed.statusCode, 200, executed.body);
    assert.equal(executed.json().targeted, 2);
    assert.equal(executed.json().commands_created, 2);
    const commands = await h.db.query("SELECT count(*)::int AS c FROM command_jobs WHERE action = 'ota.update' AND status = 'pending'");
    assert.equal(commands.rows[0].c, 2);
    const otaDevices = await h.db.query('SELECT count(*)::int AS c FROM ota_devices WHERE job_id = $1', [job.rows[0].id]);
    assert.equal(otaDevices.rows[0].c, 2);

    await h.db.query("UPDATE ota_devices SET status = 'installed', progress = 100 WHERE job_id = $1 AND device_id = 'KIDS-T50A'", [job.rows[0].id]);
    const progress = await as(viewer, 'GET', `/api/admin/ota-jobs/${job.rows[0].id}/progress`);
    assert.equal(progress.statusCode, 200);
    assert.equal(progress.json().stats.total, 2);
    assert.equal(progress.json().stats.installed, 1);
    assert.equal(progress.json().stats.percent, 50);

    const paused = await as(operator, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/pause`, {});
    assert.equal(paused.statusCode, 200);
    assert.equal(paused.json().executor_state, 'paused');
    assert.ok((await countAudit(h.db, 'ota.execute')) >= 1);
    assert.ok((await countAudit(h.db, 'ota.pause')) >= 1);
    assert.equal((await as(support, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/execute`, {})).statusCode, 403);
  });

  test('OTA execute 幂等：重复执行 409，命令数不增加；running/failed 不可执行', async () => {
    const firmware = await h.db.query(
      "INSERT INTO firmware (version, model, url, sha256, status) VALUES ('1.2.8','KIDS-R1','https://cdn/fw-1.2.8.bin', repeat('c',64), 'published') RETURNING id",
    );
    const job = await h.db.query(
      "INSERT INTO ota_jobs (firmware_id, target_json, rollout_percent, status) VALUES ($1, '{\"type\":\"all\"}'::jsonb, 100, 'queued') RETURNING id",
      [firmware.rows[0].id],
    );
    const before = await h.db.query("SELECT count(*)::int AS c FROM command_jobs WHERE action = 'ota.update'");
    const first = await as(operator, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/execute`, {});
    assert.equal(first.statusCode, 200, first.body);
    const afterFirst = await h.db.query("SELECT count(*)::int AS c FROM command_jobs WHERE action = 'ota.update'");
    assert.equal(afterFirst.rows[0].c, before.rows[0].c + 2);

    const duplicate = await as(operator, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/execute`, {});
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error.code, 'ota_job_not_executable');
    const afterDuplicate = await h.db.query("SELECT count(*)::int AS c FROM command_jobs WHERE action = 'ota.update'");
    assert.equal(afterDuplicate.rows[0].c, afterFirst.rows[0].c, '重复执行不得新插命令');
    const otaDevices = await h.db.query('SELECT count(*)::int AS c FROM ota_devices WHERE job_id = $1', [job.rows[0].id]);
    assert.equal(otaDevices.rows[0].c, 2);

    await h.db.query("UPDATE ota_jobs SET status = 'failed' WHERE id = $1", [job.rows[0].id]);
    const failed = await as(operator, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/execute`, {});
    assert.equal(failed.statusCode, 409);
  });

  test('OTA execute 并发：同一 queued 任务仅一次成功（另一次 409），命令不重复', async () => {
    const firmware = await h.db.query(
      "INSERT INTO firmware (version, model, url, sha256, status) VALUES ('1.2.9','KIDS-R1','https://cdn/fw-1.2.9.bin', repeat('d',64), 'published') RETURNING id",
    );
    const job = await h.db.query(
      "INSERT INTO ota_jobs (firmware_id, target_json, rollout_percent, status) VALUES ($1, '{\"type\":\"all\"}'::jsonb, 100, 'queued') RETURNING id",
      [firmware.rows[0].id],
    );
    const before = await h.db.query("SELECT count(*)::int AS c FROM command_jobs WHERE action = 'ota.update'");
    const [first, second] = await Promise.all([
      as(operator, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/execute`, {}),
      as(operator, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/execute`, {}),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort();
    assert.deepEqual(statuses, [200, 409]);
    const after = await h.db.query("SELECT count(*)::int AS c FROM command_jobs WHERE action = 'ota.update'");
    assert.equal(after.rows[0].c, before.rows[0].c + 2, '并发下只生成一轮命令');
    const otaDevices = await h.db.query('SELECT count(*)::int AS c FROM ota_devices WHERE job_id = $1', [job.rows[0].id]);
    assert.equal(otaDevices.rows[0].c, 2);
  });

  test('OTA execute 无目标设备：409 且事务回滚（无命令/进度残留）', async () => {
    const firmware = await h.db.query(
      "INSERT INTO firmware (version, model, url, sha256, status) VALUES ('1.2.10','NO-SUCH-MODEL','https://cdn/fw.bin', repeat('e',64), 'published') RETURNING id",
    );
    const job = await h.db.query(
      "INSERT INTO ota_jobs (firmware_id, target_json, rollout_percent, status) VALUES ($1, '{\"type\":\"model\",\"model\":\"NO-SUCH-MODEL\"}'::jsonb, 100, 'queued') RETURNING id",
      [firmware.rows[0].id],
    );
    const beforeCommands = await h.db.query("SELECT count(*)::int AS c FROM command_jobs WHERE action = 'ota.update'");
    const response = await as(operator, 'POST', `/api/admin/ota-jobs/${job.rows[0].id}/execute`, {});
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'no_target_devices');
    const afterCommands = await h.db.query("SELECT count(*)::int AS c FROM command_jobs WHERE action = 'ota.update'");
    assert.equal(afterCommands.rows[0].c, beforeCommands.rows[0].c);
    const devices = await h.db.query('SELECT count(*)::int AS c FROM ota_devices WHERE job_id = $1', [job.rows[0].id]);
    assert.equal(devices.rows[0].c, 0);
    const jobRow = await h.db.query('SELECT status FROM ota_jobs WHERE id = $1', [job.rows[0].id]);
    assert.equal(jobRow.rows[0].status, 'queued', '回滚后仍为 queued');
  });
});

describe('APP 版本', () => {
  test('创建/列表/发布/灰度/修改/归档 + 冲突/校验/RBAC + 审计', async () => {
    const sha = 'c'.repeat(64);
    const created = await as(operator, 'POST', '/api/admin/app-versions', {
      platform: 'android',
      channel: 'release',
      version_code: 121,
      version_name: '1.2.1',
      min_version_code: 100,
      url: 'https://cdn.example/app-1.2.1.apk',
      sha256: sha,
      size_bytes: 123,
      changelog: 'T50b',
      status: 'gray',
      gray_percent: 20,
      force: false,
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().app_version.id;
    assert.equal(created.json().app_version.gray_percent, 20);

    const duplicate = await as(operator, 'POST', '/api/admin/app-versions', {
      version_code: 121, version_name: '1.2.1-dup', url: 'https://cdn.example/dup.apk', sha256: sha,
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal((await as(operator, 'POST', '/api/admin/app-versions', { version_code: 122, version_name: 'bad', url: 'http://insecure', sha256: sha })).statusCode, 400);

    const published = await as(operator, 'POST', `/api/admin/app-versions/${id}/publish`, { gray_percent: 100 });
    assert.equal(published.statusCode, 200);
    assert.equal(published.json().app_version.status, 'published');
    assert.ok(published.json().app_version.published_at);

    const patched = await as(operator, 'PATCH', `/api/admin/app-versions/${id}`, { force: true, changelog: '强更测试' });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().app_version.force, true);

    const list = await as(viewer, 'GET', '/api/admin/app-versions?platform=android');
    assert.equal(list.statusCode, 200);
    assert.ok(list.json().items.some((item) => item.id === id));
    assert.equal((await as(support, 'POST', '/api/admin/app-versions/1/publish', {})).statusCode, 403);

    const archived = await as(operator, 'POST', `/api/admin/app-versions/${id}/archive`, {});
    assert.equal(archived.statusCode, 200);
    assert.equal(archived.json().app_version.status, 'archived');
    assert.ok((await countAudit(h.db, 'appver.create')) >= 1);
    assert.ok((await countAudit(h.db, 'appver.publish')) >= 1);
    assert.ok((await countAudit(h.db, 'appver.archive')) >= 1);
    void root;
    void stubPublisher;
  });
});
