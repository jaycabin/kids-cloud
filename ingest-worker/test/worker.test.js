/** test/worker.test.js — ingest-worker：幂等/乱序/聚合/事件规则/命令重试/OTA 进度 + aedes 端到端。 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';

import aedes from 'aedes';
import mqtt from 'mqtt';
import { pino } from 'pino';

import { createPgliteDb } from '../src/db.js';
import { createStubPublisher } from '../src/publisher.js';
import { createIngestWorker } from '../src/worker.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const schemaFiles = [
  'postgres/init/002_schema.sql',
  'admin-api/sql/001_admin.sql',
  'admin-api/sql/002_v15.sql',
  'admin-api/sql/003_exam.sql',
  'admin-api/sql/004_telemetry.sql',
  'admin-api/sql/005_ota_appver.sql',
  'admin-api/sql/006_telemetry_categories.sql',
  'admin-api/sql/007_parents_nickname.sql',
  'admin-api/sql/008_command_jobs_ota_job.sql',
  'admin-api/sql/009_register_rate.sql',
  'admin-api/sql/010_email_auth.sql',
].map((relative) => `${REPO}${relative}`);

const logger = pino({ level: 'silent' });
let db;
let publisher;
let worker;

before(async () => {
  db = await createPgliteDb({ schemaFiles });
  await db.query("INSERT INTO parents (user_id, password_hash, status) VALUES ('u10001', 'placeholder', 'active')");
  await db.query(
    "INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at, status) VALUES ('KIDS-ING01','p','p','u10001',now(),'active')",
  );
  publisher = createStubPublisher();
  worker = createIngestWorker({ db, publisher, logger });
});

after(async () => {
  await db.close();
});

function telemetry(seq, extra = {}) {
  return { v: 1, seq, ts: 1_800_000_000 + seq, traffic: { rx_bytes: 100, tx_bytes: 50 }, clients: { total: 2 }, apps: { youtube: 10 }, categories: { education: 5, games: 3 }, ...extra };
}

describe('ingest-worker 核心处理', () => {
  test('遥测：首次入库 + 小时/日聚合；QoS1 重复幂等；乱序旧 seq 丢弃', async () => {
    const first = await worker.processMessage('kids/KIDS-ING01/telemetry', Buffer.from(JSON.stringify(telemetry(1))));
    assert.equal(first.status, 'inserted');
    await worker.processMessage('kids/KIDS-ING01/telemetry', Buffer.from(JSON.stringify(telemetry(2, { traffic: { rx_bytes: 200, tx_bytes: 60 } }))));

    const duplicate = await worker.processMessage('kids/KIDS-ING01/telemetry', Buffer.from(JSON.stringify(telemetry(2))));
    assert.equal(duplicate.status, 'duplicate');
    const stale = await worker.processMessage('kids/KIDS-ING01/telemetry', Buffer.from(JSON.stringify(telemetry(0))));
    assert.equal(stale.status, 'stale');

    const raw = await db.query("SELECT count(*)::int AS c FROM telemetry_raw WHERE device_id = 'KIDS-ING01' AND kind = 'telemetry'");
    assert.equal(raw.rows[0].c, 2);
    const hourly = await db.query("SELECT traffic_rx_bytes::bigint AS rx, online_clients FROM telemetry_hourly WHERE device_id = 'KIDS-ING01'");
    assert.equal(Number(hourly.rows[0].rx), 300);
    assert.equal(hourly.rows[0].online_clients, 2);
    const daily = await db.query("SELECT traffic_tx_bytes::bigint AS tx, top_apps, top_categories FROM telemetry_daily WHERE device_id = 'KIDS-ING01'");
    assert.equal(Number(daily.rows[0].tx), 110);
    assert.equal(daily.rows[0].top_apps.youtube, 20, 'apps 按 key 累加');
    assert.equal(daily.rows[0].top_categories.education, 10, 'categories 按 key 累加');
    assert.equal(daily.rows[0].top_categories.games, 6);

    const invalid = await worker.processMessage('kids/KIDS-ING01/telemetry', Buffer.from('{bad json'));
    assert.equal(invalid.status, 'invalid_json');
    const dlq = await db.query('SELECT count(*)::int AS c FROM telemetry_dlq');
    assert.ok(dlq.rows[0].c >= 1);
  });

  test('事件：规则命中 → alerts + usr/{uid}/events 推送；同 event_id 幂等（不重复告警）', async () => {
    const event = { event_id: 'evt-night-1', type: 'night.connect', ts: 1_800_000_100, severity: 'warning', data: { mac: 'aa:bb' } };
    const result = await worker.processMessage('kids/KIDS-ING01/event', Buffer.from(JSON.stringify(event)));
    assert.equal(result.status, 'inserted');
    assert.equal(result.alert_created, true);
    assert.equal(result.pushed, true);
    const push = publisher.calls.find((call) => call.topic === 'usr/u10001/events');
    assert.ok(push);
    assert.equal(push.payload.type, 'night.connect');

    const duplicate = await worker.processMessage('kids/KIDS-ING01/event', Buffer.from(JSON.stringify(event)));
    assert.equal(duplicate.status, 'duplicate');
    const alerts = await db.query("SELECT count(*)::int AS c FROM alerts WHERE type = 'night_connect'");
    assert.equal(alerts.rows[0].c, 1);

    const unknown = await worker.processMessage('kids/KIDS-ING01/event', Buffer.from(JSON.stringify({ event_id: 'evt-x', type: 'unknown.type', ts: 1_800_000_200 })));
    assert.equal(unknown.rule_enabled, false);
    assert.equal(unknown.alert_created, false);
  });

  test('categories Top10：超过 10 个分类只保留数值最大的 10 个', async () => {
    const categories = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`cat-${i}`, i + 1]));
    const result = await worker.processMessage('kids/KIDS-ING01/telemetry', Buffer.from(JSON.stringify(telemetry(100, { categories }))));
    assert.equal(result.status, 'inserted');
    const daily = await db.query("SELECT top_categories FROM telemetry_daily WHERE device_id = 'KIDS-ING01'");
    const merged = daily.rows[0].top_categories;
    assert.ok(Object.keys(merged).length <= 10);
    assert.equal(Object.hasOwn(merged, 'cat-11'), true, '最大分类保留');
    assert.equal(Object.hasOwn(merged, 'cat-0'), false, '最小分类被截断');
  });

  test('apps Top10：应用统计同样截断保留数值最大的 10 个', async () => {
    const apps = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`app-${i}`, i + 1]));
    const result = await worker.processMessage('kids/KIDS-ING01/telemetry', Buffer.from(JSON.stringify(telemetry(102, { apps }))));
    assert.equal(result.status, 'inserted');
    const daily = await db.query("SELECT top_apps FROM telemetry_daily WHERE device_id = 'KIDS-ING01'");
    assert.ok(Object.keys(daily.rows[0].top_apps).length <= 10);
    assert.equal(Object.hasOwn(daily.rows[0].top_apps, 'app-11'), true);
    assert.equal(Object.hasOwn(daily.rows[0].top_apps, 'app-0'), false);
  });

  test('categories 跨帧累加：后续遥测帧按 key 求和（非覆盖）', async () => {
    const before = await db.query("SELECT top_categories FROM telemetry_daily WHERE device_id = 'KIDS-ING01'");
    const base = before.rows[0].top_categories.education ?? 0;
    await worker.processMessage('kids/KIDS-ING01/telemetry', Buffer.from(JSON.stringify(telemetry(103, { categories: { education: 5 } }))));
    const after = await db.query("SELECT top_categories FROM telemetry_daily WHERE device_id = 'KIDS-ING01'");
    assert.equal(after.rows[0].top_categories.education, base + 5);
  });

  test('cmd/result：done/failed 更新 command_jobs；未知命令忽略', async () => {
    await db.query(
      `INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, expires_at)
       VALUES ('c0de0001','parent','u10001','KIDS-ING01','net.block','{}','sent', now() + interval '1 hour'),
              ('c0de0002','parent','u10001','KIDS-ING01','net.allow','{}','sent', now() + interval '1 hour')`,
    );
    const done = await worker.processMessage('kids/KIDS-ING01/cmd/result', Buffer.from(JSON.stringify({ id: 'c0de0001', code: 0, msg: 'ok', ts: 1_800_000_300 })));
    assert.equal(done.status, 'done');
    const failed = await worker.processMessage('kids/KIDS-ING01/cmd/result', Buffer.from(JSON.stringify({ id: 'c0de0002', code: 3, msg: 'blocked' })));
    assert.equal(failed.status, 'failed');
    const unknown = await worker.processMessage('kids/KIDS-ING01/cmd/result', Buffer.from(JSON.stringify({ id: 'c0de9999', code: 0 })));
    assert.equal(unknown.status, 'ignored');
    const rows = await db.query("SELECT id, status FROM command_jobs WHERE id IN ('c0de0001','c0de0002')");
    assert.deepEqual(rows.rows.map((row) => row.status).sort(), ['done', 'failed']);
  });

  test('OTA 进度：cmd/result(ota.update) → ota_devices/job stats 更新，全部完成 → done', async () => {
    const firmware = await db.query(
      "INSERT INTO firmware (version, model, url, sha256, status) VALUES ('1.2.6','KIDS-R1','https://cdn/fw.bin', repeat('a',64), 'published') RETURNING id",
    );
    const job = await db.query(
      "INSERT INTO ota_jobs (firmware_id, target_json, rollout_percent, status) VALUES ($1, '{\"type\":\"all\"}'::jsonb, 100, 'queued') RETURNING id",
      [firmware.rows[0].id],
    );
    await db.query("INSERT INTO ota_devices (job_id, device_id, status) VALUES ($1, 'KIDS-ING01', 'sent')", [job.rows[0].id]);
    await db.query(
      `INSERT INTO command_jobs (id, caller_type, device_id, action, params, status, expires_at)
       VALUES ('07a00001','admin','KIDS-ING01','ota.update','{"version":"1.2.6"}','sent', now() + interval '1 hour')`,
    );
    const result = await worker.processMessage('kids/KIDS-ING01/cmd/result', Buffer.from(JSON.stringify({ id: '07a00001', code: 0, data: { status: 'installed', progress: 100 } })));
    assert.equal(result.status, 'done');
    const ota = await db.query("SELECT status, progress FROM ota_devices WHERE job_id = $1 AND device_id = 'KIDS-ING01'", [job.rows[0].id]);
    assert.equal(ota.rows[0].status, 'installed');
    assert.equal(ota.rows[0].progress, 100);
    const updatedJob = await db.query('SELECT executor_state, stats_json FROM ota_jobs WHERE id = $1', [job.rows[0].id]);
    assert.equal(updatedJob.rows[0].executor_state, 'done');
    assert.equal(updatedJob.rows[0].stats_json.installed, 1);
  });

  test('命令泵：pending → 发布 sent；发布失败重试次数/backoff；过期 → expired', async () => {
    await db.query("DELETE FROM command_jobs");
    await db.query(
      `INSERT INTO command_jobs (id, caller_type, device_id, action, params, status, expires_at)
       VALUES ('b00b0001','admin','KIDS-ING01','net.block','{}','pending', now() + interval '1 hour'),
              ('b00b0002','admin','KIDS-ING01','net.allow','{}','pending', now() - interval '1 minute')`,
    );
    const okPump = await worker.pumpCommands();
    assert.equal(okPump.sent, 1);
    assert.equal(okPump.expired, 1);
    const sent = await db.query("SELECT status, attempts FROM command_jobs WHERE id = 'b00b0001'");
    assert.equal(sent.rows[0].status, 'sent');
    assert.equal(sent.rows[0].attempts, 1);

    // 发布失败：下一轮 attempts 增加 + next_retry_at 后移
    const failingPublisher = createStubPublisher(async () => ({ ok: false, skipped: true }));
    const failingWorker = createIngestWorker({ db, publisher: failingPublisher, logger });
    await db.query(
      "INSERT INTO command_jobs (id, caller_type, device_id, action, params, status, expires_at) VALUES ('b00b0003','admin','KIDS-ING01','net.block','{}','pending', now() + interval '1 hour')",
    );
    const failPump = await failingWorker.pumpCommands();
    assert.equal(failPump.failed, 1);
    const retry = await db.query("SELECT attempts, next_retry_at, status FROM command_jobs WHERE id = 'b00b0003'");
    assert.equal(retry.rows[0].attempts, 1);
    assert.ok(retry.rows[0].next_retry_at !== null);
    assert.equal(retry.rows[0].status, 'pending');
    await db.query("UPDATE command_jobs SET next_retry_at = now() - interval '1 second', attempts = max_attempts WHERE id = 'b00b0003'");
    await failingWorker.pumpCommands();
    const failed = await db.query("SELECT status FROM command_jobs WHERE id = 'b00b0003'");
    assert.equal(failed.rows[0].status, 'failed');
  });

  test('设备上线：offline 命令翻回 pending 并立即可发', async () => {
    await db.query("DELETE FROM command_jobs");
    await db.query(
      "INSERT INTO command_jobs (id, caller_type, device_id, action, params, status, expires_at) VALUES ('0f11e001','admin','KIDS-ING01','quiz.unlock','{}','offline', now() + interval '1 hour')",
    );
    const result = await worker.markDeviceOnline('KIDS-ING01');
    assert.equal(result.flushed, 1);
    const row = await db.query("SELECT status FROM command_jobs WHERE id = '0f11e001'");
    assert.equal(row.rows[0].status, 'pending');
  });
});

describe('aedes 端到端（真实 MQTT 连接 + 订阅）', () => {
  test('MQTT 消息 kids/{id}/telemetry → worker 入库', async () => {
    const broker = aedes();
    const server = createServer(broker.handle);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const client = mqtt.connect(`mqtt://127.0.0.1:${port}`, { username: 'svc:ingest', password: 'x'.repeat(16), clientId: 'svc:ingest-test' });
    await new Promise((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    try {
      await new Promise((resolve, reject) => client.subscribe('kids/+/telemetry', { qos: 1 }, (error) => (error ? reject(error) : resolve())));
      const received = new Promise((resolve) => {
        client.once('message', async (topic, payload) => {
          const result = await worker.processMessage(topic, payload);
          resolve(result);
        });
      });
      broker.publish({ topic: 'kids/KIDS-ING01/telemetry', payload: Buffer.from(JSON.stringify(telemetry(999))), qos: 1, retain: false }, () => null);
      const result = await received;
      assert.equal(result.status, 'inserted');
      assert.equal(result.seq, 999);
    } finally {
      client.end(true);
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => broker.close(resolve));
    }
  });
});
