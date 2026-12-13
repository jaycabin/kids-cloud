/**
 * lockout.js 失败计数/锁定逻辑单元测试。
 * 纯函数部分零依赖；DB 封装用假 db（只实现 query）验证 SQL 调用契约，无需 PostgreSQL。
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  LOCKOUT_DEFAULTS,
  SCOPE,
  computeLockStatus,
  createLockoutStore,
  longestRetryAfter,
  nextFailureState,
  normalizeRecord,
  retryAfterHeaderValue,
  retryAfterSeconds,
  toMs,
} from '../src/lockout.js';

const MINUTE = 60 * 1000;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0); // 2026-12-12T12:00:00Z

/** 记录调用参数的假 db（与 pg Pool 的 query 子集一致）。 */
function createFakeDb(rowsFactory) {
  const calls = [];
  return {
    calls,
    async query(text, params) {
      calls.push({ text, params });
      return { rows: typeof rowsFactory === 'function' ? rowsFactory(text, params) : (rowsFactory ?? []) };
    },
  };
}

describe('默认参数与契约 §6.2 P1/P5 一致', () => {
  test('login 15 分钟窗口 / 5 次 / 锁 15 分钟', () => {
    assert.deepEqual(LOCKOUT_DEFAULTS.login, { windowSeconds: 15 * 60, maxFails: 5, lockSeconds: 15 * 60 });
  });

  test('bind 设备级 10 分钟窗口 / 5 次 / 锁 30 分钟', () => {
    assert.deepEqual(LOCKOUT_DEFAULTS.bindDevice, { windowSeconds: 10 * 60, maxFails: 5, lockSeconds: 30 * 60 });
  });

  test('bind 用户级 60 分钟窗口 / 10 次 / 锁 60 分钟', () => {
    assert.deepEqual(LOCKOUT_DEFAULTS.bindUser, { windowSeconds: 60 * 60, maxFails: 10, lockSeconds: 60 * 60 });
  });

  test('mqtt 只计数不锁定（契约未定义 MQTT 锁定策略）', () => {
    assert.equal(LOCKOUT_DEFAULTS.mqtt.maxFails, Number.POSITIVE_INFINITY);
    assert.equal(LOCKOUT_DEFAULTS.mqtt.lockSeconds, 0);
  });

  test('SCOPE 与 §7 auth_failures.scope CHECK 约束一致', () => {
    assert.deepEqual(Object.values(SCOPE).sort(), ['bind', 'login', 'mqtt']);
  });
});

describe('toMs / normalizeRecord 时间与行归一化', () => {
  test('Date/ISO 字符串/毫秒数均可转换，非法值返回 null', () => {
    assert.equal(toMs(new Date(NOW)), NOW);
    assert.equal(toMs(new Date(NOW).toISOString()), NOW);
    assert.equal(toMs(NOW), NOW);
    for (const bad of [null, undefined, '', 'garbage', new Date(Number.NaN)]) {
      assert.equal(toMs(bad), null, String(bad));
    }
  });

  test('DB snake_case 行 → 纯逻辑 camelCase 记录', () => {
    const record = normalizeRecord({
      fail_count: 3,
      first_failed_at: new Date(NOW - MINUTE),
      locked_until: new Date(NOW + MINUTE),
    });
    assert.deepEqual(record, { failCount: 3, firstFailedAtMs: NOW - MINUTE, lockedUntilMs: NOW + MINUTE });
  });

  test('缺 locked_until / null 行', () => {
    assert.deepEqual(normalizeRecord({ fail_count: 1, first_failed_at: new Date(NOW) }), {
      failCount: 1,
      firstFailedAtMs: NOW,
      lockedUntilMs: null,
    });
    assert.equal(normalizeRecord(null), null);
    assert.equal(normalizeRecord(undefined), null);
  });
});

describe('retryAfterSeconds / retryAfterHeaderValue（429 Retry-After）', () => {
  test('向上取整且至少 1 秒；已过期返回 0', () => {
    assert.equal(retryAfterSeconds(NOW + 1500, NOW), 2);
    assert.equal(retryAfterSeconds(NOW + 1, NOW), 1);
    assert.equal(retryAfterSeconds(NOW + 60 * MINUTE, NOW), 3600);
    assert.equal(retryAfterSeconds(NOW, NOW), 0);
    assert.equal(retryAfterSeconds(NOW - 1, NOW), 0);
    assert.equal(retryAfterSeconds(null, NOW), 0);
  });

  test('响应头值至少为 1', () => {
    assert.equal(retryAfterHeaderValue(0), '1');
    assert.equal(retryAfterHeaderValue(12.9), '12');
    assert.equal(retryAfterHeaderValue(5), '5');
  });
});

describe('computeLockStatus 锁定状态', () => {
  test('无记录 / unlocked → 未锁定', () => {
    assert.deepEqual(computeLockStatus(null, NOW), { locked: false, retryAfterSeconds: 0 });
    assert.deepEqual(computeLockStatus({ failCount: 2, firstFailedAtMs: NOW - MINUTE, lockedUntilMs: null }, NOW), {
      locked: false,
      retryAfterSeconds: 0,
    });
  });

  test('locked_until 在未来 → 锁定并给出剩余秒数', () => {
    const status = computeLockStatus(
      { fail_count: 5, first_failed_at: new Date(NOW - MINUTE), locked_until: new Date(NOW + 15 * MINUTE) },
      NOW,
    );
    assert.equal(status.locked, true);
    assert.equal(status.retryAfterSeconds, 900);
  });

  test('locked_until 已过期 → 未锁定（窗口由下一次失败重算）', () => {
    const status = computeLockStatus({ locked_until: new Date(NOW - 1) }, NOW);
    assert.equal(status.locked, false);
  });
});

describe('nextFailureState 窗口与锁定（镜像 SQL UPSERT 语义）', () => {
  test('login：第 1–4 次只累计，第 5 次触发 15 分钟锁定', () => {
    let state = null;
    for (let count = 1; count <= 4; count += 1) {
      state = nextFailureState(state, NOW, LOCKOUT_DEFAULTS.login);
      assert.equal(state.failCount, count);
      assert.equal(state.firstFailedAtMs, NOW);
      assert.equal(state.lockedUntilMs, null);
      assert.equal(state.justLocked, false);
    }
    state = nextFailureState(state, NOW + MINUTE, LOCKOUT_DEFAULTS.login);
    assert.equal(state.failCount, 5);
    assert.equal(state.justLocked, true);
    assert.equal(state.firstFailedAtMs, NOW); // 窗口内不清零
    assert.equal(state.lockedUntilMs, NOW + MINUTE + 15 * MINUTE);
  });

  test('login：窗口内已有 4 次，第 5 次（14 分钟后）仍触发锁定', () => {
    const state = nextFailureState(
      { failCount: 4, firstFailedAtMs: NOW - 14 * MINUTE, lockedUntilMs: null },
      NOW,
      LOCKOUT_DEFAULTS.login,
    );
    assert.equal(state.failCount, 5);
    assert.equal(state.justLocked, true);
    assert.equal(state.lockedUntilMs, NOW + 15 * MINUTE);
  });

  test('login：窗口过期后失败计数重置为 1（不触发锁定）', () => {
    const prev = { failCount: 5, firstFailedAtMs: NOW - 16 * MINUTE, lockedUntilMs: null };
    const state = nextFailureState(prev, NOW, LOCKOUT_DEFAULTS.login);
    assert.equal(state.failCount, 1);
    assert.equal(state.firstFailedAtMs, NOW);
    assert.equal(state.lockedUntilMs, null);
    assert.equal(state.justLocked, false);
  });

  test('窗口边界：恰好满 15 分钟视为过期（窗口为左闭右开）', () => {
    const prev = { failCount: 4, firstFailedAtMs: NOW - 15 * MINUTE, lockedUntilMs: null };
    const state = nextFailureState(prev, NOW, LOCKOUT_DEFAULTS.login);
    assert.equal(state.failCount, 1);
  });

  test('锁定到期后的新失败：窗口也已过期 → 重新计数为 1', () => {
    const prev = { failCount: 5, firstFailedAtMs: NOW - 16 * MINUTE, lockedUntilMs: NOW - MINUTE };
    const state = nextFailureState(prev, NOW, LOCKOUT_DEFAULTS.login);
    assert.equal(state.failCount, 1);
    assert.equal(state.lockedUntilMs, null);
  });

  test('bind 设备级：10 分钟窗口第 5 次 → 锁 30 分钟', () => {
    let state = { failCount: 4, firstFailedAtMs: NOW - 9 * MINUTE, lockedUntilMs: null };
    state = nextFailureState(state, NOW, LOCKOUT_DEFAULTS.bindDevice);
    assert.equal(state.failCount, 5);
    assert.equal(state.justLocked, true);
    assert.equal(state.lockedUntilMs, NOW + 30 * MINUTE);
  });

  test('bind 用户级：60 分钟窗口第 9 次不锁、第 10 次 → 锁 60 分钟', () => {
    let state = { failCount: 8, firstFailedAtMs: NOW - 59 * MINUTE, lockedUntilMs: null };
    state = nextFailureState(state, NOW, LOCKOUT_DEFAULTS.bindUser);
    assert.equal(state.failCount, 9);
    assert.equal(state.justLocked, false);
    assert.equal(state.lockedUntilMs, null);
    state = nextFailureState(state, NOW + 30 * 1000, LOCKOUT_DEFAULTS.bindUser);
    assert.equal(state.failCount, 10);
    assert.equal(state.justLocked, true);
    assert.equal(state.lockedUntilMs, NOW + 30 * 1000 + 60 * MINUTE);
  });

  test('bind 用户级：超过 60 分钟窗口后计数重置', () => {
    const state = nextFailureState(
      { failCount: 9, firstFailedAtMs: NOW - 61 * MINUTE, lockedUntilMs: null },
      NOW,
      LOCKOUT_DEFAULTS.bindUser,
    );
    assert.equal(state.failCount, 1);
  });

  test('mqtt 策略永不锁定，仅累计', () => {
    let state = null;
    for (let i = 1; i <= 50; i += 1) state = nextFailureState(state, NOW + i, LOCKOUT_DEFAULTS.mqtt);
    assert.equal(state.failCount, 50);
    assert.equal(state.lockedUntilMs, null);
    assert.equal(state.justLocked, false);
  });

  test('lockSeconds=0 的策略不会产生锁定时间', () => {
    const state = nextFailureState(null, NOW, { windowSeconds: 60, maxFails: 1, lockSeconds: 0 });
    assert.equal(state.failCount, 1);
    assert.equal(state.justLocked, false);
    assert.equal(state.lockedUntilMs, null);
  });

  test('兼容直接传入 DB 原始行（snake_case + Date）', () => {
    const state = nextFailureState(
      { fail_count: 1, first_failed_at: new Date(NOW - MINUTE), locked_until: null },
      NOW,
      LOCKOUT_DEFAULTS.login,
    );
    assert.equal(state.failCount, 2);
    assert.equal(state.firstFailedAtMs, NOW - MINUTE);
  });
});

describe('longestRetryAfter（bind 同时受 device/user 双档限制）', () => {
  test('取最大值，忽略空值', () => {
    assert.equal(longestRetryAfter([]), 0);
    assert.equal(longestRetryAfter([{ locked: false, retryAfterSeconds: 0 }]), 0);
    assert.equal(
      longestRetryAfter([
        { locked: true, retryAfterSeconds: 300 },
        { locked: true, retryAfterSeconds: 1800 },
        { locked: false, retryAfterSeconds: 0 },
      ]),
      1800,
    );
    assert.equal(longestRetryAfter([null, undefined, { retryAfterSeconds: 42 }]), 42);
  });
});

describe('createLockoutStore（假 db 验证 SQL 调用，无需 postgres）', () => {
  test('getStatus 读锁定状态并归一化', async () => {
    const db = createFakeDb([
      { fail_count: 2, first_failed_at: new Date(NOW - MINUTE), locked_until: new Date(NOW + MINUTE) },
    ]);
    const store = createLockoutStore(db);
    const status = await store.getStatus(SCOPE.LOGIN, 'u10001', NOW);
    assert.equal(status.locked, true);
    assert.equal(status.retryAfterSeconds, 60);
    assert.equal(status.record.failCount, 2);
    assert.equal(db.calls.length, 1);
    assert.match(db.calls[0].text, /FROM auth_failures/);
    assert.deepEqual(db.calls[0].params, ['login', 'u10001']);
  });

  test('getStatus 无记录 → 未锁定', async () => {
    const db = createFakeDb([]);
    const status = await createLockoutStore(db).getStatus(SCOPE.BIND, 'KIDS-TEST01', NOW);
    assert.equal(status.locked, false);
    assert.equal(status.record, null);
  });

  test('recordFailure 使用原子 UPSERT + 7 天清理，参数顺序固定', async () => {
    const lockedUntil = new Date(NOW + 30 * MINUTE);
    const db = createFakeDb([{ fail_count: 5, first_failed_at: new Date(NOW), locked_until: lockedUntil }]);
    const result = await createLockoutStore(db).recordFailure({
      scope: SCOPE.BIND,
      subject: 'KIDS-TEST01',
      policy: LOCKOUT_DEFAULTS.bindDevice,
      nowMs: NOW,
    });
    assert.equal(result.failCount, 5);
    assert.equal(result.locked, true);
    assert.equal(result.retryAfterSeconds, 1800);
    const [call] = db.calls;
    assert.match(call.text, /INSERT INTO auth_failures/);
    assert.match(call.text, /ON CONFLICT \(scope, subject\) DO UPDATE/);
    assert.match(call.text, /DELETE FROM auth_failures/);
    assert.match(call.text, /interval '7 days'/);
    assert.deepEqual(call.params, ['bind', 'KIDS-TEST01', 600, 5, 1800]);
  });

  test('recordFailure 对永不锁定策略传 SQL 安全上限', async () => {
    const db = createFakeDb([{ fail_count: 3, first_failed_at: new Date(NOW), locked_until: null }]);
    await createLockoutStore(db).recordFailure({
      scope: SCOPE.MQTT,
      subject: 'dev:KIDS-TEST01',
      policy: LOCKOUT_DEFAULTS.mqtt,
      nowMs: NOW,
    });
    assert.deepEqual(db.calls[0].params, ['mqtt', 'dev:KIDS-TEST01', 900, 2147483647, 0]);
  });

  test('reset 成功清零（DELETE 对应行）', async () => {
    const db = createFakeDb([]);
    await createLockoutStore(db).reset(SCOPE.LOGIN, 'u10001');
    assert.match(db.calls[0].text, /DELETE FROM auth_failures/);
    assert.deepEqual(db.calls[0].params, ['login', 'u10001']);
  });
});
