/**
 * test/t50b.test.js — bind-api T50b：设备 JWT（A30）、家长事件/遥测/动作、APP 版本、svc:ingest（A31）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import { after, before, describe, test } from 'node:test';

import { createStubCommandPublisher, createTestApp, testConfig } from './helpers/harness.js';
import { createPgliteDb } from './helpers/pglite.js';
import { PARENT_PASSWORD, deviceSecret, seedDevice, seedParent } from './helpers/seed.js';

const INGEST_PASSWORD = 'test-ingest-mqtt-password-0123456789';
const ALLOWED_REMOTE = '172.29.0.10';

let ctx;
let app;
let db;
let publisher;
let tokenA;
let tokenB;

async function login(userId, password = PARENT_PASSWORD) {
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: userId, password } });
  assert.equal(response.statusCode, 200, response.payload);
  return response.json().token;
}

function auth(token) {
  return { authorization: `Bearer ${token}` };
}

describe('T50b bind-api 增量（PGlite + inject）', () => {
  before(async () => {
    db = await createPgliteDb();
    await seedParent(db, { userId: 'u10001' });
    await seedParent(db, { userId: 'u20002' });
    await seedDevice(db, { deviceId: 'KIDS-T50A', ownerUserId: 'u10001' });
    await seedDevice(db, { deviceId: 'KIDS-T50B', ownerUserId: 'u20002' });
    await seedDevice(db, { deviceId: 'KIDS-T50D', ownerUserId: null, status: 'disabled' });
    await seedDevice(db, { deviceId: 'KIDS-T50E', ownerUserId: 'u10001' });
    publisher = createStubCommandPublisher();
    ctx = await createTestApp({ db, config: testConfig({ INGEST_MQTT_PASSWORD: INGEST_PASSWORD }), commandPublisher: publisher });
    app = ctx.app;
    tokenA = await login('u10001');
    tokenB = await login('u20002');
  });

  after(async () => {
    await app.close();
  });

  test('POST /api/device/token：设备凭据 → 设备 JWT（aud/scope/sec_ver/ttl）', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/device/token',
      payload: { device_id: 'KIDS-T50A', secret: deviceSecret('KIDS-T50A'), aud: 'exam-api' },
    });
    assert.equal(response.statusCode, 200, response.payload);
    const body = response.json();
    assert.equal(body.device_id, 'KIDS-T50A');
    assert.equal(body.aud, 'exam-api');
    assert.equal(body.scope, 'device');
    assert.equal(body.sec_ver, 1);
    const decoded = jwt.decode(body.token);
    assert.equal(decoded.sub, 'KIDS-T50A');
    assert.equal(decoded.aud, 'exam-api');
    assert.equal(decoded.scope, 'device');
    assert.equal(decoded.sec_ver, 1);
    const ttl = decoded.exp - decoded.iat;
    assert.ok(ttl >= 30 * 60 && ttl <= 120 * 60, `ttl=${ttl}`);
  });

  test('设备凭据错误/未知/禁用 → 401；非法 aud → 400', async () => {
    for (const payload of [
      { device_id: 'KIDS-T50A', secret: 'wrong-secret' },
      { device_id: 'KIDS-GHOST', secret: 'wrong-secret' },
      { device_id: 'KIDS-T50D', secret: deviceSecret('KIDS-T50D') },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/device/token', payload });
      assert.equal(response.statusCode, 401, JSON.stringify(payload));
      assert.equal(response.json().error, 'invalid_credentials');
    }
    const invalidAud = await app.inject({
      method: 'POST',
      url: '/api/device/token',
      payload: { device_id: 'KIDS-T50A', secret: deviceSecret('KIDS-T50A'), aud: 'parent-api' },
    });
    assert.equal(invalidAud.statusCode, 400);
  });

  test('设备 token 限速/锁定：连续失败后 429 locked + Retry-After', async () => {
    for (let i = 0; i < 5; i += 1) {
      const response = await app.inject({ method: 'POST', url: '/api/device/token', payload: { device_id: 'KIDS-T50E', secret: 'bad' } });
      assert.equal(response.statusCode, 401);
    }
    const locked = await app.inject({ method: 'POST', url: '/api/device/token', payload: { device_id: 'KIDS-T50E', secret: deviceSecret('KIDS-T50E') } });
    assert.equal(locked.statusCode, 429);
    assert.equal(locked.json().error, 'locked');
    assert.ok(Number(locked.headers['retry-after']) > 0);
  });

  test('rotate-secret 递增 secret_version → 旧设备 JWT sec_ver 失效（A30）', async () => {
    const first = await app.inject({ method: 'POST', url: '/api/device/token', payload: { device_id: 'KIDS-T50A', secret: deviceSecret('KIDS-T50A') } });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().sec_ver, 1);
    const rotated = await app.inject({
      method: 'POST',
      url: '/internal/devices/KIDS-T50A/rotate-secret',
      headers: { 'x-internal-token': 'test-only-internal-token-0123456789abcdef0123456789abcdef' },
    });
    assert.equal(rotated.statusCode, 200, rotated.payload);
    assert.equal(rotated.json().sec_ver, 2);
    const oldSecret = await app.inject({ method: 'POST', url: '/api/device/token', payload: { device_id: 'KIDS-T50A', secret: deviceSecret('KIDS-T50A') } });
    assert.equal(oldSecret.statusCode, 401, 'rotate 后旧 secret 不可再换 token');
    const newSecret = await app.inject({ method: 'POST', url: '/api/device/token', payload: { device_id: 'KIDS-T50A', secret: rotated.json().mqtt_password } });
    assert.equal(newSecret.statusCode, 200);
    assert.equal(newSecret.json().sec_ver, 2, '新 token 携带新 sec_ver（旧 JWT 被 exam-api 拒绝）');
  });

  test('POST /api/device/actions：归属校验、发布命令、写 command_jobs、动作/参数校验', async () => {
    const ok = await app.inject({
      method: 'POST',
      url: '/api/device/actions',
      headers: auth(tokenA),
      payload: { device_id: 'KIDS-T50A', action: 'net.block', params: {}, reason: 'T50b 测试' },
    });
    assert.equal(ok.statusCode, 200, ok.payload);
    assert.equal(ok.json().published, true);
    assert.equal(publisher.published.length, 1);
    assert.equal(publisher.published[0].topic, 'kids/KIDS-T50A/cmd');
    assert.equal(publisher.published[0].payload.action, 'net.block');
    const job = await db.pgQuery ? null : null;
    const rows = await db.query('SELECT status, action FROM command_jobs WHERE id = $1', [ok.json().command_id]);
    assert.equal(rows.rows[0].status, 'sent');
    assert.equal(rows.rows[0].action, 'net.block');

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/device/actions',
      headers: auth(tokenA),
      payload: { device_id: 'KIDS-T50B', action: 'net.block' },
    });
    assert.equal(forbidden.statusCode, 403);

    const badAction = await app.inject({
      method: 'POST',
      url: '/api/device/actions',
      headers: auth(tokenA),
      payload: { device_id: 'KIDS-T50A', action: 'ota.update', params: {} },
    });
    assert.equal(badAction.statusCode, 400);

    const badParams = await app.inject({
      method: 'POST',
      url: '/api/device/actions',
      headers: auth(tokenA),
      payload: { device_id: 'KIDS-T50A', action: 'quiz.unlock', params: {} },
    });
    assert.equal(badParams.statusCode, 400);
    void job;
    void tokenB;
  });

  test('svc:ingest：MQTT 认证常量时间校验 + ACL 仅订阅 4 类主题、禁止 pub', async () => {
    const authOk = await app.inject({
      method: 'POST',
      url: '/mqtt/auth',
      remoteAddress: ALLOWED_REMOTE,
      payload: { username: 'svc:ingest', password: INGEST_PASSWORD, clientid: 'svc:ingest' },
    });
    assert.equal(authOk.json().result, 'allow');

    const authBad = await app.inject({
      method: 'POST',
      url: '/mqtt/auth',
      remoteAddress: ALLOWED_REMOTE,
      payload: { username: 'svc:ingest', password: 'wrong-password', clientid: 'svc:ingest' },
    });
    assert.equal(authBad.json().result, 'deny');

    const allowedTopics = ['kids/KIDS-T50A/telemetry', 'kids/KIDS-T50A/event', 'kids/KIDS-T50A/status', 'kids/KIDS-T50A/cmd/result', 'kids/+/telemetry', 'kids/+/event', 'kids/+/status', 'kids/+/cmd/result'];
    for (const topic of allowedTopics) {
      const response = await app.inject({
        method: 'POST',
        url: '/mqtt/acl',
        remoteAddress: ALLOWED_REMOTE,
        payload: { username: 'svc:ingest', action: 'subscribe', topic, clientid: 'svc:ingest', qos: 1 },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().result, 'allow', topic);
    }
    for (const [action, topic] of [['publish', 'usr/u10001/events'], ['subscribe', 'kids/+/cmd'], ['subscribe', 'kids/#'], ['subscribe', 'kids/KIDS-T50A/cmd']]) {
      const response = await app.inject({
        method: 'POST',
        url: '/mqtt/acl',
        remoteAddress: ALLOWED_REMOTE,
        payload: { username: 'svc:ingest', action, topic, clientid: 'svc:ingest', qos: 1 },
      });
      assert.equal(response.json().result, 'deny', `${action} ${topic}`);
    }
  });

  test('GET /api/events：仅自己设备事件 + since 过滤', async () => {
    const now = Date.now();
    await db.query(
      `INSERT INTO telemetry_raw (device_id, family_id, kind, event_id, ts, event_type, payload)
       VALUES ('KIDS-T50A','u10001','event','evt-own-1', $1, 'portal.enter', $2::jsonb),
              ('KIDS-T50B','u20002','event','evt-other-1', $1, 'portal.enter', $2::jsonb)`,
      [new Date(now - 60_000), JSON.stringify({ severity: 'info', data: { mac: 'aa' } })],
    );
    const response = await app.inject({ method: 'GET', url: '/api/events?since=' + encodeURIComponent(new Date(now - 3600_000).toISOString()), headers: auth(tokenA) });
    assert.equal(response.statusCode, 200, response.payload);
    const events = response.json().events;
    assert.ok(events.some((event) => event.device_id === 'KIDS-T50A'));
    assert.ok(events.every((event) => event.device_id === 'KIDS-T50A'));
    assert.equal(response.json().next_since.length > 0, true);

    const future = await app.inject({ method: 'GET', url: '/api/events?since=' + encodeURIComponent(new Date(now + 60_000).toISOString()), headers: auth(tokenA) });
    assert.equal(future.json().events.length, 0);
  });

  test('GET /api/events：limit 分页 has_more/next_since；家长 ack 幂等 + 越权 404 + 审计', async () => {
    const now = Date.now();
    await db.query(
      `INSERT INTO telemetry_raw (device_id, family_id, kind, event_id, ts, event_type, payload)
       VALUES ('KIDS-T50A','u10001','event','evt-page-1', $1, 'portal.enter', '{}'::jsonb),
              ('KIDS-T50A','u10001','event','evt-page-2', $2, 'portal.enter', '{}'::jsonb),
              ('KIDS-T50A','u10001','event','evt-page-3', $3, 'portal.enter', '{}'::jsonb)
       ON CONFLICT (device_id, event_id) WHERE kind = 'event' DO NOTHING`,
      [new Date(now - 300_000), new Date(now - 240_000), new Date(now - 180_000)],
    );
    const first = await app.inject({ method: 'GET', url: '/api/events?limit=2&since=' + encodeURIComponent(new Date(now - 3600_000).toISOString()), headers: auth(tokenA) });
    assert.equal(first.statusCode, 200, first.payload);
    assert.equal(first.json().events.length, 2);
    assert.equal(first.json().has_more, true);
    assert.ok(first.json().next_since);
    const second = await app.inject({ method: 'GET', url: '/api/events?limit=2&since=' + encodeURIComponent(first.json().next_since), headers: auth(tokenA) });
    assert.ok(second.json().events.length >= 1);
    assert.ok(second.json().events.every((event) => event.ts > first.json().events[1].ts));

    const acked = await app.inject({ method: 'POST', url: '/api/events/evt-page-1/ack', headers: auth(tokenA) });
    assert.equal(acked.statusCode, 200, acked.payload);
    assert.equal(acked.json().idempotent, false);
    assert.equal(acked.json().event_id, 'evt-page-1');
    const again = await app.inject({ method: 'POST', url: '/api/events/evt-page-1/ack', headers: auth(tokenA) });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().idempotent, true);
    assert.equal(again.json().acked_at, acked.json().acked_at, '幂等返回同一 acked_at');

    const listed = await app.inject({ method: 'GET', url: '/api/events?since=' + encodeURIComponent(new Date(now - 3600_000).toISOString()), headers: auth(tokenA) });
    assert.equal(listed.json().events.find((event) => event.event_id === 'evt-page-1').acked, true);

    const otherParent = await app.inject({ method: 'POST', url: '/api/events/evt-page-1/ack', headers: auth(tokenB) });
    assert.equal(otherParent.statusCode, 404);
    const unknown = await app.inject({ method: 'POST', url: '/api/events/evt-does-not-exist/ack', headers: auth(tokenA) });
    assert.equal(unknown.statusCode, 404);
    const auditRows = await db.query("SELECT count(*)::int AS c FROM audit_log WHERE action = 'events.ack' AND actor_id = 'u10001'");
    assert.ok(auditRows.rows[0].c >= 2);
  });

  test('POST /api/events/{event_id}/ack：越权 404、未知 404、未登录 401', async () => {
    const otherParent = await app.inject({ method: 'POST', url: '/api/events/evt-page-1/ack', headers: auth(tokenB) });
    assert.equal(otherParent.statusCode, 404);
    const unknown = await app.inject({ method: 'POST', url: '/api/events/evt-not-found/ack', headers: auth(tokenA) });
    assert.equal(unknown.statusCode, 404);
    const noAuth = await app.inject({ method: 'POST', url: '/api/events/evt-page-1/ack' });
    assert.equal(noAuth.statusCode, 401);
  });

  test('GET /api/telemetry/summary：apps/categories 按 key 累加并仅返回本人设备', async () => {
    const day = new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10);
    await db.query(
      `INSERT INTO telemetry_daily (device_id, family_id, day, traffic_rx_bytes, traffic_tx_bytes, online_minutes, event_count, top_apps, top_categories)
       VALUES ('KIDS-T50A','u10001',$1,0,0,0,0,'{"youtube":50,"tiktok":30}'::jsonb,'{"education":40,"cartoons":20}'::jsonb)
       ON CONFLICT (device_id, day) DO UPDATE SET top_apps = EXCLUDED.top_apps, top_categories = EXCLUDED.top_categories`,
      [day],
    );
    const response = await app.inject({ method: 'GET', url: '/api/telemetry/summary?days=7', headers: auth(tokenA) });
    assert.equal(response.statusCode, 200, response.payload);
    const body = response.json();
    assert.ok(body.apps.youtube >= 50);
    assert.equal(Object.hasOwn(body.apps, 'game'), false, '不得混入他人设备 apps');
    assert.ok(body.categories.education >= 40);
    assert.ok(body.categories.cartoons >= 20);
    assert.equal(Object.hasOwn(body.categories, 'games'), false, '不得混入他人设备 categories');
  });

  test('迁移 006：top_categories + event_acks 幂等（重复执行不报错）', async () => {
    const sql = readFileSync(fileURLToPath(new URL('../../admin-api/sql/006_telemetry_categories.sql', import.meta.url)), 'utf8');
    await db.pglite.exec(sql);
    await db.pglite.exec(sql);
    const columns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'telemetry_daily' AND column_name = 'top_categories'");
    assert.equal(columns.rows.length, 1);
    const tables = await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'event_acks'");
    assert.equal(tables.rows.length, 1);
  });

  test('GET /api/telemetry/summary：自家设备日聚合 totals/daily/devices', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await db.query(
      `INSERT INTO telemetry_daily (device_id, family_id, day, traffic_rx_bytes, traffic_tx_bytes, online_minutes, event_count, top_apps, top_categories)
       VALUES ('KIDS-T50A','u10001',$1,1000,500,120,2,'{"youtube":600,"wechat":100}'::jsonb,'{"education":300}'::jsonb),
              ('KIDS-T50B','u20002',$1,9000,9000,300,9,'{"game":9000}'::jsonb,'{"games":9000}'::jsonb)
       ON CONFLICT (device_id, day) DO UPDATE SET traffic_rx_bytes = EXCLUDED.traffic_rx_bytes, top_apps = EXCLUDED.top_apps, top_categories = EXCLUDED.top_categories`,
      [day],
    );
    const response = await app.inject({ method: 'GET', url: '/api/telemetry/summary?days=7', headers: auth(tokenA) });
    assert.equal(response.statusCode, 200, response.payload);
    const body = response.json();
    assert.equal(body.range_days, 7);
    assert.equal(body.totals.traffic_rx_bytes, 1000);
    assert.equal(body.totals.traffic_tx_bytes, 500);
    assert.equal(body.totals.online_minutes, 120);
    assert.ok(body.devices.some((device) => device.device_id === 'KIDS-T50A'));
    assert.ok(!body.devices.some((device) => device.device_id === 'KIDS-T50B'));
    assert.ok(body.apps.youtube >= 600, 'summary 返回应用 Top10');
    assert.ok(body.apps.wechat >= 100);
    assert.ok(body.categories.education >= 300, 'summary 返回分类 Top10');
    assert.equal(Object.hasOwn(body.apps, 'game'), false, '不得混入他人设备 apps');
    assert.equal(Object.hasOwn(body.categories, 'games'), false);

    const invalid = await app.inject({ method: 'GET', url: '/api/telemetry/summary?days=99', headers: auth(tokenA) });
    assert.equal(invalid.statusCode, 400);
  });

  test('GET /api/app/version（公开）：published/灰度/强更/无更新', async () => {
    const sha = 'b'.repeat(64);
    await db.query(
      `INSERT INTO app_versions (platform, channel, version_code, version_name, min_version_code, url, sha256, size_bytes, changelog, status, gray_percent, force)
       VALUES ('android','release',120,'1.2.0',100,'https://cdn.example/app-1.2.0.apk',$1,123456,'修复若干问题','published',100,false),
              ('android','internal',130,'1.3.0-internal',100,'https://cdn.example/app-1.3.0.apk',$1,123456,'内测','gray',10,false)
       ON CONFLICT (platform, channel, version_code) DO NOTHING`,
      [sha],
    );
    const latest = await app.inject({ method: 'GET', url: '/api/app/version?platform=android&channel=release&code=100' });
    assert.equal(latest.statusCode, 200);
    assert.equal(latest.json().latest.version_code, 120);
    assert.equal(latest.json().latest.force, false);

    const force = await app.inject({ method: 'GET', url: '/api/app/version?platform=android&channel=release&code=90' });
    assert.equal(force.json().latest.force, true, 'code < min_version_code 应强更');

    const noUpdate = await app.inject({ method: 'GET', url: '/api/app/version?platform=android&channel=release&code=120' });
    assert.equal(noUpdate.json().latest, null);

    const grayMiss = await app.inject({ method: 'GET', url: '/api/app/version?platform=android&channel=internal&code=15' });
    assert.equal(grayMiss.json().latest, null, 'gray 10% 且 code%100=15 未命中');
  });

  test('GET /api/device/ota/manifest：设备 JWT aud=ota、分配任务、字段/404/错 aud', async () => {
    await seedDevice(db, { deviceId: 'KIDS-OTA01' });
    const secret = deviceSecret('KIDS-OTA01');
    const { rows: fwRows } = await db.query(
      `INSERT INTO firmware (version, model, sha256, url, size_bytes, signature, min_version, channel, status)
       VALUES ('1.3.1', 'all', repeat('a', 64), 'https://fw.example/1.3.1.img.gz', 1234, 'test-signature', '1.3.0', 'release', 'published')
       RETURNING id`,
    );
    const { rows: jobRows } = await db.query(
      `INSERT INTO ota_jobs (firmware_id, target_json, status) VALUES ($1, '{"type":"all"}', 'queued') RETURNING id`,
      [fwRows[0].id],
    );
    await db.query("INSERT INTO ota_devices (job_id, device_id, status) VALUES ($1, 'KIDS-OTA01', 'pending')", [jobRows[0].id]);

    const tokenRes = await app.inject({ method: 'POST', url: '/api/device/token', payload: { device_id: 'KIDS-OTA01', secret, aud: 'ota' } });
    assert.equal(tokenRes.statusCode, 200, tokenRes.payload);
    const otaToken = tokenRes.json().token;
    const manifest = await app.inject({ method: 'GET', url: '/api/device/ota/manifest', headers: auth(otaToken) });
    assert.equal(manifest.statusCode, 200, manifest.payload);
    const body = manifest.json();
    assert.equal(body.version, '1.3.1');
    assert.equal(body.model, 'all');
    assert.equal(body.sha256, 'a'.repeat(64));
    assert.equal(body.signature, 'test-signature');
    assert.equal(body.url, 'https://fw.example/1.3.1.img.gz');

    const wrongAud = await app.inject({ method: 'POST', url: '/api/device/token', payload: { device_id: 'KIDS-T50A', secret, aud: 'exam-api' } });
    const wrongAudManifest = await app.inject({ method: 'GET', url: '/api/device/ota/manifest', headers: auth(wrongAud.json().token) });
    assert.ok([401, 403].includes(wrongAudManifest.statusCode), '错 aud 必须拒绝');

    const noToken = await app.inject({ method: 'GET', url: '/api/device/ota/manifest' });
    assert.equal(noToken.statusCode, 401);
  });

  test('v1.8 ACL：设备 telemetry/event 仅本设备可 pub；家长 usr/{uid}/events 仅本人可 sub', async () => {
    const acl = async (username, action, topic) => {
      const res = await app.inject({
        method: 'POST', url: '/mqtt/acl', remoteAddress: ALLOWED_REMOTE,
        payload: { username, action, topic, clientid: 'test-acl', qos: 1, retain: false },
      });
      assert.equal(res.statusCode, 200);
      return res.json().result;
    };
    assert.equal(await acl('dev:KIDS-T50A', 'publish', 'kids/KIDS-T50A/telemetry'), 'allow');
    assert.equal(await acl('dev:KIDS-T50A', 'publish', 'kids/KIDS-T50A/event'), 'allow');
    assert.equal(await acl('dev:KIDS-T50A', 'publish', 'kids/OTHER-DEVICE/telemetry'), 'deny');
    assert.equal(await acl('dev:KIDS-T50A', 'pubish', 'kids/KIDS-T50A/event'), 'deny');
    assert.equal(await acl('usr:u10001', 'subscribe', 'usr/u10001/events'), 'allow');
    assert.equal(await acl('usr:u10001', 'subscribe', 'usr/u20002/events'), 'deny');
    assert.equal(await acl('usr:u10001', 'publish', 'usr/u10001/events'), 'deny');
    assert.equal(await acl('usr:u10001', 'subscribe', 'kids/KIDS-T50A/telemetry'), 'deny');
  });
});
