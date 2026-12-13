/**
 * test/v15-2fa-heartbeat-alerts.test.js — V1.5 2FA / 设备心跳 / 告警自动生成（docs/15 §2.4、§2.5）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { computeTotp } from '../src/auth.js';

import {
  api,
  countAudit,
  createTestApp,
  lastAudit,
  loginAs,
  seedAdmin,
  seedAlert,
  seedDevice,
  seedDeviceMeta,
  seedFamilyService,
  seedParent,
  testConfig,
} from './helpers/harness.js';

const HEARTBEAT_TOKEN = 'test-heartbeat-token-0123456789abcdef';
const HEARTBEAT_HEADER = 'x-heartbeat-token';

let h;
let hbApp;
let rootSession;
let viewerSession;
let supportSession;
let rootSecret = null;

before(async () => {
  h = await createTestApp();
  await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'supp', password: 'SuppPass123', role: 'support' });
  await seedAdmin(h.db, { username: 'view', password: 'ViewPass123', role: 'viewer' });
  await seedParent(h.db, 'u001');
  await seedParent(h.db, 'u002');
  await seedFamilyService(h.db, { familyId: 'u001', expiresInDays: 5, status: 'active' });
  await seedFamilyService(h.db, { familyId: 'u002', expiresInDays: -2, status: 'expired' });

  await seedDevice(h.db, { deviceId: 'KIDS-HB01', ownerUserId: 'u001' });
  await seedDevice(h.db, { deviceId: 'KIDS-HB02', ownerUserId: 'u002' });
  await seedDevice(h.db, { deviceId: 'KIDS-HBOFF', ownerUserId: null });
  // HB02：online=true 但 10 分钟无心跳 → dashboard 视为离线；HBOFF：25h 未心跳 → 告警候选
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-HB02', online: true, lastSeenAt: new Date(Date.now() - 10 * 60_000) });
  await seedDeviceMeta(h.db, { deviceId: 'KIDS-HBOFF', online: false, lastSeenAt: new Date(Date.now() - 25 * 3600_000) });

  rootSession = await loginAs(h.app, 'root', 'RootPass123');
  viewerSession = await loginAs(h.app, 'view', 'ViewPass123');
  supportSession = await loginAs(h.app, 'supp', 'SuppPass123');

  // 心跳接口需要显式配置 token（默认未配置 → 404）
  hbApp = await createTestApp({ config: testConfig({ ADMIN_HEARTBEAT_TOKEN: HEARTBEAT_TOKEN }), db: h.db });
});

after(async () => {
  await hbApp.app.close(); // 关闭共享 db（幂等）
  await h.app.close();
});

describe('2FA（当前账号）', () => {
  test('setup：返回 32 字符 base32 secret + otpauth_url，暂不启用', async () => {
    const response = await api(h.app, 'POST', '/api/admin/auth/2fa/setup', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.match(body.secret, /^[A-Z2-7]{32}$/);
    assert.match(body.otpauth_url, /^otpauth:\/\/totp\//);
    assert.match(body.otpauth_url, new RegExp(`secret=${body.secret}`));
    assert.match(body.otpauth_url, /algorithm=SHA1/);
    assert.match(body.otpauth_url, /digits=6/);
    assert.match(body.otpauth_url, /period=30/);
    assert.equal(body.totp_enabled, false);
    rootSecret = body.secret;

    const me = await api(h.app, 'GET', '/api/admin/auth/me', { cookie: rootSession.cookie });
    assert.equal(me.json().profile.totp_enabled, false);

    const row = await h.db.query('SELECT totp_enabled, totp_secret FROM admins WHERE username = $1', ['root']);
    assert.equal(row.rows[0].totp_enabled, false);
    assert.equal(row.rows[0].totp_secret, body.secret);
    assert.ok((await countAudit(h.db, 'auth.2fa_setup')) >= 1);
  });

  test('enable：错码 401 invalid_totp；未 setup 400 totp_not_setup；正确码 → enabled + 审计', async () => {
    const wrong = await api(h.app, 'POST', '/api/admin/auth/2fa/enable', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
      body: { code: '000000' },
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, 'invalid_totp');

    const operSetup = await seedAdmin(h.db, { username: 'nosetup', password: 'NoSetup123', role: 'viewer' });
    const operLogin = await loginAs(h.app, 'nosetup', 'NoSetup123');
    const notSetup = await api(h.app, 'POST', '/api/admin/auth/2fa/enable', {
      cookie: operLogin.cookie,
      csrf: operLogin.csrf,
      body: { code: computeTotp('JBSWY3DPEHPK3PXP') },
    });
    assert.equal(notSetup.statusCode, 400);
    assert.equal(notSetup.json().error.code, 'totp_not_setup');
    void operSetup;

    const validCode = computeTotp(rootSecret);
    const enabled = await api(h.app, 'POST', '/api/admin/auth/2fa/enable', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
      body: { code: validCode },
    });
    assert.equal(enabled.statusCode, 200);
    assert.equal(enabled.json().totp_enabled, true);

    const me = await api(h.app, 'GET', '/api/admin/auth/me', { cookie: rootSession.cookie });
    assert.equal(me.json().profile.totp_enabled, true);
    assert.ok((await countAudit(h.db, 'auth.2fa_enable')) >= 1);
  });

  test('登录强制 TOTP：缺码 400 totp_required、错码 401 invalid_totp、正确码 200', async () => {
    const missing = await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'root', password: 'RootPass123' },
    });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.json().error.code, 'totp_required');

    const wrong = await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'root', password: 'RootPass123', totp: '999999' },
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, 'invalid_totp');

    const ok = await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'root', password: 'RootPass123', totp: computeTotp(rootSecret) },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().profile.role, 'superadmin');
    assert.equal(ok.json().profile.totp_enabled, true, 'login profile 应带 totp_enabled');
  });

  test('disable：错密码 401、正确密码 → 关闭 + 审计；之后登录无需 code', async () => {
    const wrong = await api(h.app, 'POST', '/api/admin/auth/2fa/disable', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
      body: { password: 'wrong-password' },
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, 'invalid_credentials');

    const disabled = await api(h.app, 'POST', '/api/admin/auth/2fa/disable', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
      body: { password: 'RootPass123' },
    });
    assert.equal(disabled.statusCode, 200);
    assert.equal(disabled.json().totp_enabled, false);
    assert.ok((await countAudit(h.db, 'auth.2fa_disable')) >= 1);

    const login = await api(h.app, 'POST', '/api/admin/auth/login', {
      body: { username: 'root', password: 'RootPass123' },
    });
    assert.equal(login.statusCode, 200);
  });

  test('setup 已启用 → 400 already_enabled；缺 CSRF → 403；未启用 disable → 400 not_enabled', async () => {
    const setup = await api(h.app, 'POST', '/api/admin/auth/2fa/setup', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
    });
    const secret = setup.json().secret;
    const enable = await api(h.app, 'POST', '/api/admin/auth/2fa/enable', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
      body: { code: computeTotp(secret) },
    });
    assert.equal(enable.statusCode, 200);

    const again = await api(h.app, 'POST', '/api/admin/auth/2fa/setup', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
    });
    assert.equal(again.statusCode, 400);
    assert.equal(again.json().error.code, 'already_enabled');

    const noCsrf = await api(h.app, 'POST', '/api/admin/auth/2fa/setup', { cookie: rootSession.cookie });
    assert.equal(noCsrf.statusCode, 403);

    // 清理：关闭 2FA，避免影响后续用例/其他文件无影响（本文件独立 DB）
    const disabled = await api(h.app, 'POST', '/api/admin/auth/2fa/disable', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
      body: { password: 'RootPass123' },
    });
    assert.equal(disabled.statusCode, 200);

    const notEnabled = await api(h.app, 'POST', '/api/admin/auth/2fa/disable', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
      body: { password: 'RootPass123' },
    });
    assert.equal(notEnabled.statusCode, 400);
    assert.equal(notEnabled.json().error.code, 'not_enabled');
  });
});

describe('设备心跳（internal）', () => {
  test('未配置 ADMIN_HEARTBEAT_TOKEN → 404（接口表现为不存在）', async () => {
    const response = await api(h.app, 'POST', '/api/admin/internal/heartbeat', {
      body: { device_id: 'KIDS-HB01', online: true },
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, 'not_found');
  });

  test('token 鉴权：缺失/错误 401，正确 200（无需 cookie/CSRF）', async () => {
    const missing = await api(hbApp.app, 'POST', '/api/admin/internal/heartbeat', {
      body: { device_id: 'KIDS-HB01', online: true },
    });
    assert.equal(missing.statusCode, 401);

    const wrong = await api(hbApp.app, 'POST', '/api/admin/internal/heartbeat', {
      headers: { [HEARTBEAT_HEADER]: 'wrong-token-0123456789' },
      body: { device_id: 'KIDS-HB01', online: true },
    });
    assert.equal(wrong.statusCode, 401);
    assert.equal(wrong.json().error.code, 'unauthorized');

    const ok = await api(hbApp.app, 'POST', '/api/admin/internal/heartbeat', {
      headers: { [HEARTBEAT_HEADER]: HEARTBEAT_TOKEN },
      body: { device_id: 'KIDS-HB01', fw_version: '1.2.3', online: true },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().online, true);
    assert.ok(ok.json().last_seen_at);
  });

  test('心跳更新 devices_admin_meta.last_seen/online + devices.fw_version + 审计 system', async () => {
    const meta = await h.db.query(
      'SELECT online, last_seen_at FROM devices_admin_meta WHERE device_id = $1',
      ['KIDS-HB01'],
    );
    assert.equal(meta.rows[0].online, true);
    assert.ok(Date.now() - new Date(meta.rows[0].last_seen_at).getTime() < 5000);

    const device = await h.db.query('SELECT fw_version FROM devices WHERE device_id = $1', ['KIDS-HB01']);
    assert.equal(device.rows[0].fw_version, '1.2.3');

    const audit = await lastAudit(h.db, 'device.heartbeat');
    assert.equal(audit.target_type, 'device');
    assert.equal(audit.target_id, 'KIDS-HB01');
    assert.equal(audit.operator_name, 'system');
    assert.equal(audit.detail.online, true);
  });

  test('设备不存在 404', async () => {
    const response = await api(hbApp.app, 'POST', '/api/admin/internal/heartbeat', {
      headers: { [HEARTBEAT_HEADER]: HEARTBEAT_TOKEN },
      body: { device_id: 'KIDS-GHOST', online: true },
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, 'device_not_found');
  });

  test('online=false 只置 offline，保留 last_seen', async () => {
    const before = await h.db.query('SELECT last_seen_at FROM devices_admin_meta WHERE device_id = $1', ['KIDS-HB01']);
    const response = await api(hbApp.app, 'POST', '/api/admin/internal/heartbeat', {
      headers: { [HEARTBEAT_HEADER]: HEARTBEAT_TOKEN },
      body: { device_id: 'KIDS-HB01', online: false },
    });
    assert.equal(response.statusCode, 200);
    const afterRow = await h.db.query('SELECT online, last_seen_at FROM devices_admin_meta WHERE device_id = $1', ['KIDS-HB01']);
    assert.equal(afterRow.rows[0].online, false);
    assert.equal(
      new Date(afterRow.rows[0].last_seen_at).getTime(),
      new Date(before.rows[0].last_seen_at).getTime(),
      'online=false 不应改写 last_seen_at',
    );
  });

  test('dashboard devices_online 采用 5 分钟心跳窗口（online=true 但 10 分钟无心跳不算在线）', async () => {
    // 重新上报在线，让 HB01 进入窗口；HB02 仍是 10 分钟前（窗口外）
    await api(hbApp.app, 'POST', '/api/admin/internal/heartbeat', {
      headers: { [HEARTBEAT_HEADER]: HEARTBEAT_TOKEN },
      body: { device_id: 'KIDS-HB01', online: true },
    });
    const dashboard = await api(h.app, 'GET', '/api/admin/dashboard', { cookie: rootSession.cookie });
    assert.equal(dashboard.statusCode, 200);
    assert.equal(dashboard.json().stats.devices_online, 1);

    const raw = await h.db.query("SELECT count(*)::int AS c FROM devices_admin_meta WHERE online = true");
    assert.ok(raw.rows[0].c >= 2, '原始 online=true 数量应多于 dashboard 有效在线数（验证 5 分钟窗口）');
  });
});

describe('告警自动生成（alerts/refresh）', () => {
  test('RBAC：viewer 403；缺 CSRF 403；support 可 refresh', async () => {
    const viewer = await api(h.app, 'POST', '/api/admin/alerts/refresh', {
      cookie: viewerSession.cookie,
      csrf: viewerSession.csrf,
    });
    assert.equal(viewer.statusCode, 403);

    const noCsrf = await api(h.app, 'POST', '/api/admin/alerts/refresh', { cookie: supportSession.cookie });
    assert.equal(noCsrf.statusCode, 403);
    assert.equal(noCsrf.json().error.code, 'csrf_invalid');
  });

  test('首次 refresh：生成 service_expiring/service_expired/offline 三类，返回 created/skipped', async () => {
    const response = await api(h.app, 'POST', '/api/admin/alerts/refresh', {
      cookie: supportSession.cookie,
      csrf: supportSession.csrf,
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.ok(body.created >= 3, `created=${body.created}`);
    assert.equal(body.skipped, 0);
    assert.ok(body.audit_id);

    const alerts = await h.db.query('SELECT type, level, device_id, family_id, status, payload FROM alerts ORDER BY type');
    const types = alerts.rows.map((row) => row.type);
    assert.ok(types.includes('service_expiring'));
    assert.ok(types.includes('service_expired'));
    assert.ok(types.includes('offline'));
    assert.ok(alerts.rows.every((row) => row.status === 'open'));
    const expiring = alerts.rows.find((row) => row.type === 'service_expiring');
    assert.ok(expiring.payload.days_left >= 1 && expiring.payload.days_left <= 5);
    const offline = alerts.rows.find((row) => row.type === 'offline');
    assert.equal(offline.device_id, 'KIDS-HBOFF');
    assert.ok(offline.payload.last_seen_at);
    assert.ok((await countAudit(h.db, 'alert.refresh')) >= 1);
  });

  test('幂等：重复 refresh created=0、skipped>0，不重复插入', async () => {
    const countBefore = await h.db.query("SELECT count(*)::int AS c FROM alerts WHERE status = 'open'");
    const response = await api(h.app, 'POST', '/api/admin/alerts/refresh', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().created, 0);
    assert.ok(response.json().skipped >= 3);
    const countAfter = await h.db.query("SELECT count(*)::int AS c FROM alerts WHERE status = 'open'");
    assert.equal(countAfter.rows[0].c, countBefore.rows[0].c);
  });

  test('同 type+target 已有 open 告警（人工插入）→ 跳过不重复', async () => {
    await seedAlert(h.db, { type: 'offline', level: 'warning', deviceId: 'KIDS-HB02' });
    const response = await api(h.app, 'POST', '/api/admin/alerts/refresh', {
      cookie: rootSession.cookie,
      csrf: rootSession.csrf,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().created, 0);
    const rows = await h.db.query(
      "SELECT count(*)::int AS c FROM alerts WHERE type = 'offline' AND device_id = 'KIDS-HB02' AND status = 'open'",
    );
    assert.equal(rows.rows[0].c, 1);
  });
});
