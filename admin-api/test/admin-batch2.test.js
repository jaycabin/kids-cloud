/**
 * admin-batch2.test.js — 批次2 P1：A02/A03/A06/A17/A18/A19/A20/A21（PGlite + inject）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  api,
  createTestApp,
  loginAs,
  seedAdmin,
  seedDevice,
  seedFamilyService,
  seedOrder,
  seedParent,
} from './helpers/harness.js';

let h;
let root;
let operator;

const ACTIVE_FAMILIES = ['u02a', 'u02d', 'u02e', 'u03a', 'u04c', 'u06a'];
const GRACE_FAMILIES = ['u02b', 'u03b', 'u03d', 'u04a', 'u04b'];
const EXPIRED_FAMILIES = ['u02c', 'u03c', 'u04d'];

before(async () => {
  h = await createTestApp();
  const rootRow = await seedAdmin(h.db, { username: 'root', password: 'RootPass123', role: 'superadmin' });
  await seedAdmin(h.db, { username: 'oper', password: 'OperPass123', role: 'operator' });
  await seedAdmin(h.db, { username: 'totpuser', password: 'TotpPass123', role: 'operator', totpSecret: 'JBSWY3DPEHPK3PXP', totpEnabled: false });

  const families = [
    ['u02a', 10, 'active'],
    ['u02b', -3, 'active'], // 存储 active 但已过期 3 天 → effective grace
    ['u02c', -10, 'active'], // 存储 active 但已过期 10 天 → effective expired
    ['u02d', 29, 'active'],
    ['u02e', 5, 'expired'], // 存储 expired 但尚未到期（异常数据）→ effective active，但不得进入 A02 列表
    ['u03a', 10, 'active'],
    ['u03b', -3, 'active'],
    ['u03c', -10, 'expired'],
    ['u03d', -2, 'grace'],
    ['u04a', -1 / 24, 'active'], // 已过期 1 小时（不足 24h）
    ['u04b', -3, 'active'],
    ['u04c', 0.5, 'active'],
    ['u04d', -10, 'expired'],
    ['u06a', 10, 'active'],
  ];
  for (const [familyId, expiresInDays, status] of families) {
    await seedParent(h.db, familyId);
    await seedFamilyService(h.db, { familyId, expiresInDays, status });
  }

  await seedDevice(h.db, { deviceId: 'KIDS-B2-DASH', ownerUserId: 'u02a' });
  await seedDevice(h.db, { deviceId: 'KIDS-B2-ACT', ownerUserId: null });
  await seedOrder(h.db, { orderNo: 'XY-B2-TREND', kind: 'hardware', buyerNick: '趋势买家', familyId: 'u02a', status: 'pending' });
  await seedOrder(h.db, { orderNo: 'XY-B2-PEND', kind: 'service_fee', buyerNick: '待付服务费', familyId: 'u06a', status: 'pending' });
  await seedOrder(h.db, { orderNo: 'XY-B2-CANC', kind: 'service_fee', buyerNick: '已取消', familyId: 'u06a', status: 'cancelled' });
  await seedOrder(h.db, { orderNo: 'XY-B2-SHIP', kind: 'service_fee', buyerNick: '已发货', familyId: 'u06a', status: 'shipped' });
  await seedOrder(h.db, { orderNo: 'XY-B2-PAID', kind: 'service_fee', buyerNick: '已付款', familyId: 'u06a', status: 'paid' });
  await h.db.query(
    "INSERT INTO renewals (family_id, amount_cents, period_start, period_end, operator_id, paid_at) VALUES ('u02a', 2000, now(), now() + interval '1 year', $1, now())",
    [rootRow.id],
  );

  root = await loginAs(h.app, 'root', 'RootPass123');
  operator = await loginAs(h.app, 'oper', 'OperPass123');
});

after(async () => {
  await h.app.close();
});

function as(session, method, url, body) {
  return api(h.app, method, url, { cookie: session.cookie, csrf: session.csrf, body });
}

describe('A02/A19 仪表盘：到期列表与趋势', () => {
  test('A02：“30 天内到期”仅 active 且未到期，与统计一致（过期/异常状态不出现）', async () => {
    const response = await as(root, 'GET', '/api/admin/dashboard');
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json();
    const ids = body.expiring.map((row) => row.family_id);
    assert.ok(ids.includes('u02a') && ids.includes('u02d') && ids.includes('u04c'), `应含 active 未到期家庭：${ids}`);
    for (const stale of ['u02b', 'u02c', 'u02e', 'u03b', 'u03c', 'u03d', 'u04a', 'u04b', 'u04d']) {
      assert.equal(ids.includes(stale), false, `到期列表不得包含 ${stale}`);
    }
    assert.equal(body.stats.services_expiring_30d, ids.length, '统计与列表同口径');
    assert.equal(ids.length, 5, 'u02a/u02d/u03a/u04c/u06a 共 5 个');
    assert.ok(body.expiring.every((row) => row.days_left >= 1));
  });

  test('A19：trend 返回近 14 天（按日补零，含设备/订单/续费）', async () => {
    const body = (await as(root, 'GET', '/api/admin/dashboard')).json();
    assert.ok(Array.isArray(body.trend));
    assert.equal(body.trend.length, 14);
    const today = new Date();
    const localDay = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    assert.equal(body.trend[13].day, localDay);
    for (let i = 1; i < body.trend.length; i += 1) assert.ok(body.trend[i].day > body.trend[i - 1].day, '按日期升序');
    for (const row of body.trend) {
      assert.equal(typeof row.devices, 'number');
      assert.equal(typeof row.orders, 'number');
      assert.equal(typeof row.renewals, 'number');
    }
    assert.ok(body.trend[13].devices >= 1, '今日新增设备');
    assert.ok(body.trend[13].orders >= 1, '今日新增订单');
    assert.ok(body.trend[13].renewals >= 1, '今日续费');
    assert.equal(body.trend[0].devices, 0, '14 天前无数据补 0');
  });
});

describe('A03 家庭列表：service 筛选按到期时间推导 effective status', () => {
  test('active/grace/expired 筛选与展示一致（宽限期=过期≤7天；忽略不翻转的 fs.status）', async () => {
    const active = (await as(root, 'GET', '/api/admin/families?service=active&page_size=100')).json();
    assert.deepEqual(active.items.map((row) => row.user_id).sort(), ACTIVE_FAMILIES);
    assert.ok(active.items.every((row) => row.status === 'active'));

    const grace = (await as(root, 'GET', '/api/admin/families?service=grace&page_size=100')).json();
    assert.deepEqual(grace.items.map((row) => row.user_id).sort(), GRACE_FAMILIES);
    assert.ok(grace.items.every((row) => row.status === 'grace'));

    const expired = (await as(root, 'GET', '/api/admin/families?service=expired&page_size=100')).json();
    assert.deepEqual(expired.items.map((row) => row.user_id).sort(), EXPIRED_FAMILIES);
    assert.ok(expired.items.every((row) => row.status === 'expired'));

    // 存储状态与有效状态可能不同：u02b 存储 active、实际 grace；u02e 存储 expired、实际 active
    const all = (await as(root, 'GET', '/api/admin/families?page_size=100')).json();
    const u02b = all.items.find((row) => row.user_id === 'u02b');
    assert.equal(u02b.status, 'grace');
    assert.equal(u02b.stored_status, 'active');
    const u02e = all.items.find((row) => row.user_id === 'u02e');
    assert.equal(u02e.status, 'active');
    assert.equal(u02e.stored_status, 'expired');

    const detail = (await as(root, 'GET', '/api/admin/families/u02b')).json();
    assert.equal(detail.service.status, 'grace');
    assert.equal(detail.service.stored_status, 'active');
    assert.equal(detail.family.status, 'grace');
  });
});

describe('A20 到期/已过期天数与状态', () => {
  test('已过期不足 24h：days_left=-1、expired=true、status=grace；不再为 0', async () => {
    const body = (await as(root, 'GET', '/api/admin/service/expiring?days=30&page_size=100')).json();
    const byId = new Map(body.items.map((row) => [row.family_id, row]));

    const hourAgo = byId.get('u04a');
    assert.equal(hourAgo.days_left, -1, '过期 1 小时应为 -1');
    assert.equal(hourAgo.expired, true);
    assert.equal(hourAgo.status, 'grace');
    assert.equal(hourAgo.stored_status, 'active');

    const threeDays = byId.get('u04b');
    assert.ok(threeDays.days_left <= -3 && threeDays.days_left >= -4, `过期约 3 天（实际 ${threeDays.days_left}）`);
    assert.equal(threeDays.expired, true);
    assert.equal(threeDays.status, 'grace');

    const future = byId.get('u04c');
    assert.equal(future.expired, false);
    assert.equal(future.days_left, 1, '未到期 12 小时向上取整为 1');
    assert.equal(future.status, 'active');

    const old = byId.get('u04d');
    assert.ok(old.days_left <= -10 && old.days_left >= -11, `过期约 10 天（实际 ${old.days_left}）`);
    assert.equal(old.expired, true);
    assert.equal(old.status, 'expired');

    for (const row of body.items) {
      if (row.expired) assert.ok(row.days_left < 0, `${row.family_id} 过期 days_left 必须为负`);
    }
  });
});

describe('A21 激活码批次：设备校验/占用检查与插入同事务 + 行锁', () => {
  test('并发同设备两批：仅一批成功；不产生第二张 unused 码', async () => {
    const [first, second] = await Promise.all([
      as(operator, 'POST', '/api/admin/activation-codes/batch', { count: 1, batch: 'B2-CONC-A', device_ids: ['KIDS-B2-ACT'] }),
      as(operator, 'POST', '/api/admin/activation-codes/batch', { count: 1, batch: 'B2-CONC-B', device_ids: ['KIDS-B2-ACT'] }),
    ]);
    assert.deepEqual([first.statusCode, second.statusCode].sort(), [201, 400], `并发结果：${first.statusCode}/${second.statusCode}`);
    const loser = first.statusCode === 400 ? first : second;
    assert.equal(loser.json().error.code, 'invalid_device');
    assert.match(loser.json().error.message, /device_has_code/);
    const codes = await h.db.query("SELECT count(*)::int AS c FROM activation_codes WHERE device_id = 'KIDS-B2-ACT'");
    assert.equal(codes.rows[0].c, 1, '同一设备只能有一张未使用/已绑定码');

    const again = await as(operator, 'POST', '/api/admin/activation-codes/batch', { count: 1, batch: 'B2-CONC-C', device_ids: ['KIDS-B2-ACT'] });
    assert.equal(again.statusCode, 400);
    assert.match(again.json().error.message, /device_has_code/);
  });

  test('设备不存在/已绑定仍在事务内校验（保持 400 invalid_device）', async () => {
    const missing = await as(operator, 'POST', '/api/admin/activation-codes/batch', { count: 1, batch: 'B2-MISS', device_ids: ['KIDS-B2-NOPE'] });
    assert.equal(missing.statusCode, 400);
    assert.match(missing.json().error.message, /device_not_found/);
    const bound = await as(operator, 'POST', '/api/admin/activation-codes/batch', { count: 1, batch: 'B2-BOUND', device_ids: ['KIDS-B2-DASH'] });
    assert.equal(bound.statusCode, 400);
    assert.match(bound.json().error.message, /device_already_bound/);
  });
});

describe('A18 2FA 状态使用 totp_enabled', () => {
  test('setup 未验证（totp_secret 有值 / totp_enabled=false）→ 列表显示未启用；启用后显示已启用', async () => {
    const before = (await as(root, 'GET', '/api/admin/operators?page_size=100')).json();
    const item = before.items.find((row) => row.username === 'totpuser');
    assert.ok(item);
    assert.equal(item.totp_enabled, false, '有 totp_secret 但未验证启用应为 false');
    assert.equal(Object.hasOwn(item, 'totp_secret'), false, '不得返回 totp_secret');

    await h.db.query("UPDATE admins SET totp_enabled = true WHERE username = 'totpuser'");
    const after = (await as(root, 'GET', '/api/admin/operators?page_size=100')).json();
    assert.equal(after.items.find((row) => row.username === 'totpuser').totp_enabled, true);
  });
});

describe('A17 APP 版本 PATCH 置 published 时补 published_at', () => {
  test('PATCH status=published → published_at 非空；后续 PATCH 保留原值', async () => {
    const sha = 'f'.repeat(64);
    const created = await as(operator, 'POST', '/api/admin/app-versions', {
      platform: 'android',
      channel: 'staging',
      version_code: 200,
      version_name: '2.0.0',
      min_version_code: 100,
      url: 'https://cdn.example/app-2.0.0.apk',
      sha256: sha,
      status: 'gray',
      gray_percent: 10,
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().app_version.id;
    assert.equal(created.json().app_version.published_at, null);

    const published = await as(operator, 'PATCH', `/api/admin/app-versions/${id}`, { status: 'published' });
    assert.equal(published.statusCode, 200, published.body);
    const publishedAt = published.json().app_version.published_at;
    assert.ok(publishedAt, 'PATCH 改 published 必须写 published_at');

    const second = await as(operator, 'PATCH', `/api/admin/app-versions/${id}`, { status: 'published', changelog: '再次保存' });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().app_version.published_at, publishedAt, '已有 published_at 不被覆盖');
    const unchanged = await as(operator, 'PATCH', `/api/admin/app-versions/${id}`, { changelog: '仅改文案' });
    assert.equal(unchanged.json().app_version.published_at, publishedAt);
  });
});

describe('A06 续费订单状态校验与并发', () => {
  test('cancelled/shipped/paid 订单不可续费（不改为 paid、不产生 renewal）', async () => {
    const beforeDetail = (await as(root, 'GET', '/api/admin/families/u06a')).json();
    for (const [orderNo, status] of [['XY-B2-CANC', 'cancelled'], ['XY-B2-SHIP', 'shipped'], ['XY-B2-PAID', 'paid']]) {
      const response = await as(root, 'POST', '/api/admin/families/u06a/renew', { years: 1, order_no: orderNo });
      assert.equal(response.statusCode, 400, `${orderNo}: ${response.body}`);
      assert.equal(response.json().error.code, 'invalid_order');
      assert.match(response.json().error.message, new RegExp(`order_status_${status}_not_payable`));
      const order = await h.db.query('SELECT status, family_id FROM orders WHERE order_no = $1', [orderNo]);
      assert.equal(order.rows[0].status, status, `${orderNo} 状态不得被改写`);
    }
    const afterDetail = (await as(root, 'GET', '/api/admin/families/u06a')).json();
    assert.equal(afterDetail.renewals.length, beforeDetail.renewals.length);
    assert.equal(afterDetail.service.service_expires_at, beforeDetail.service.service_expires_at);
  });

  test('并发使用同一 pending 订单续费：仅一次成功，订单只置 paid 一次，服务期只顺延一年', async () => {
    const before = (await as(root, 'GET', '/api/admin/families/u06a')).json();
    const oldExpires = new Date(before.service.service_expires_at).getTime();
    const [first, second] = await Promise.all([
      as(root, 'POST', '/api/admin/families/u06a/renew', { years: 1, order_no: 'XY-B2-PEND' }),
      as(root, 'POST', '/api/admin/families/u06a/renew', { years: 1, order_no: 'XY-B2-PEND' }),
    ]);
    assert.deepEqual([first.statusCode, second.statusCode].sort(), [200, 400], `并发续费：${first.statusCode}/${second.statusCode}`);
    const failed = first.statusCode === 400 ? first : second;
    assert.equal(failed.json().error.code, 'invalid_order');
    const order = await h.db.query("SELECT status, family_id FROM orders WHERE order_no = 'XY-B2-PEND'");
    assert.equal(order.rows[0].status, 'paid');
    assert.equal(order.rows[0].family_id, 'u06a');
    const renewals = await h.db.query("SELECT count(*)::int AS c FROM renewals WHERE order_id = (SELECT id FROM orders WHERE order_no = 'XY-B2-PEND')");
    assert.equal(renewals.rows[0].c, 1, '同一订单只产生一条续费记录');
    const after = (await as(root, 'GET', '/api/admin/families/u06a')).json();
    const deltaDays = (new Date(after.service.service_expires_at).getTime() - oldExpires) / 86_400_000;
    assert.ok(deltaDays > 364 && deltaDays < 367, `服务期只应顺延约 1 年（实际 ${deltaDays} 天）`);
    assert.equal(after.service.renewal_count, before.service.renewal_count + 1);
  });
});
