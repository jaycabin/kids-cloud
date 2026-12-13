/**
 * lockout.js — 登录/绑定失败计数与锁定（契约 §6.2 P1/P5、§7 auth_failures）。
 *
 * 设计：纯逻辑函数（computeLockStatus / nextFailureState …）零依赖、可单测；
 * DB 访问封装由 createLockoutStore(db) 注入（db 只需实现 query(text, params)），
 * 这样 test/lockout.test.js 无需安装 pg 也能跑。
 *
 * 计数语义（契约）：
 *   login : 15 分钟窗口内 5 次失败 → 锁 15 分钟；成功清零。key = login:{user_id}
 *   bind  : 10 分钟窗口内 5 次失败 → 锁 30 分钟（device 级，key = bind:{device_id}）
 *           60 分钟窗口内 10 次失败 → 锁 60 分钟（user 级，key = bind:{user_id}）
 *   mqtt  : 契约未定义锁定策略，只计数不锁定（scope 承载于 auth_failures，观测用）
 */

/** 失败计数作用域（与 §7 auth_failures.scope CHECK 约束一致）。 */
export const SCOPE = Object.freeze({ LOGIN: 'login', BIND: 'bind', MQTT: 'mqtt' });

/**
 * 默认锁定参数（秒）。环境变量可在 config.js 覆盖分钟数后换算。
 * maxFails=Infinity 表示「永不锁定」，仅累计观测。
 */
export const LOCKOUT_DEFAULTS = Object.freeze({
  login: Object.freeze({ windowSeconds: 15 * 60, maxFails: 5, lockSeconds: 15 * 60 }),
  bindDevice: Object.freeze({ windowSeconds: 10 * 60, maxFails: 5, lockSeconds: 30 * 60 }),
  bindUser: Object.freeze({ windowSeconds: 60 * 60, maxFails: 10, lockSeconds: 60 * 60 }),
  mqtt: Object.freeze({ windowSeconds: 15 * 60, maxFails: Number.POSITIVE_INFINITY, lockSeconds: 0 }),
});

/** 时间统一转毫秒；非法/空返回 null。 */
export function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** 把 DB 行（snake_case / Date）或纯对象归一成纯逻辑输入。 */
export function normalizeRecord(row) {
  if (!row) return null;
  const failCount = Number(row.fail_count ?? row.failCount ?? 0);
  const firstFailedAtMs = toMs(row.first_failed_at ?? row.firstFailedAtMs ?? null);
  const lockedUntilMs = toMs(row.locked_until ?? row.lockedUntilMs ?? null);
  if (!Number.isFinite(failCount)) return null;
  return { failCount, firstFailedAtMs, lockedUntilMs };
}

/** 锁定剩余秒数，向上取整且至少 1 秒（用于 Retry-After）。 */
export function retryAfterSeconds(lockedUntilMs, nowMs) {
  if (!Number.isFinite(lockedUntilMs) || lockedUntilMs <= nowMs) return 0;
  return Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000));
}

/**
 * 当前记录是否处于锁定期。
 * @param {object|null} record normalizeRecord 产物（或原始行）
 * @param {number} nowMs
 * @returns {{locked:boolean, retryAfterSeconds:number}}
 */
export function computeLockStatus(record, nowMs = Date.now()) {
  const normalized = record && 'failCount' in record ? record : normalizeRecord(record);
  if (!normalized || !Number.isFinite(normalized.lockedUntilMs)) {
    return { locked: false, retryAfterSeconds: 0 };
  }
  const retry = retryAfterSeconds(normalized.lockedUntilMs, nowMs);
  return { locked: retry > 0, retryAfterSeconds: retry };
}

/**
 * 一次失败后的新状态（纯函数，镜像 createLockoutStore.recordFailure 的 SQL 语义）。
 * 窗口过期（first_failed_at + window <= now）则计数重置为 1 并开启新窗口。
 * @param {object|null} prev 归一化前的记录
 * @param {number} nowMs
 * @param {{windowSeconds:number, maxFails:number, lockSeconds:number}} policy
 * @returns {{failCount:number, firstFailedAtMs:number, lockedUntilMs:number|null, justLocked:boolean}}
 */
export function nextFailureState(prev, nowMs, policy) {
  const normalized = prev && 'failCount' in prev ? prev : normalizeRecord(prev);
  const windowMs = policy.windowSeconds * 1000;
  const lockMs = policy.lockSeconds * 1000;
  const windowExpired =
    !normalized || !Number.isFinite(normalized.firstFailedAtMs) || normalized.firstFailedAtMs + windowMs <= nowMs;

  const failCount = windowExpired ? 1 : normalized.failCount + 1;
  const firstFailedAtMs = windowExpired ? nowMs : normalized.firstFailedAtMs;
  const justLocked = failCount >= policy.maxFails && lockMs > 0;
  const lockedUntilMs = justLocked
    ? nowMs + lockMs
    : !windowExpired && Number.isFinite(normalized.lockedUntilMs) && normalized.lockedUntilMs > nowMs
      ? normalized.lockedUntilMs
      : null;

  return { failCount, firstFailedAtMs, lockedUntilMs, justLocked };
}

/** 多个锁定状态取最长 Retry-After（bind 同时受 device 级与 user 级限制）。 */
export function longestRetryAfter(statuses) {
  let longest = 0;
  for (const status of statuses) {
    if (status && Number.isFinite(status.retryAfterSeconds) && status.retryAfterSeconds > longest) {
      longest = status.retryAfterSeconds;
    }
  }
  return longest;
}

/** Infinity/0 等策略值转成 SQL 可用的 int（上限 2^31-1，等价于永不触发）。 */
function maxFailsForSql(policy) {
  if (!Number.isFinite(policy.maxFails)) return 2147483647;
  return Math.max(1, Math.trunc(policy.maxFails));
}

/**
 * DB 封装：失败计数查/写/清零。
 * 写入用单条原子 UPSERT（避免并发丢计数），并顺带清理 7 天前记录（契约 §7 数据保留）。
 * @param {{query: (text:string, params?:unknown[]) => Promise<{rows:object[]}>}} db
 */
export function createLockoutStore(db) {
  return {
    /** 读取当前锁定状态。 */
    async getStatus(scope, subject, nowMs = Date.now()) {
      const { rows } = await db.query(
        'SELECT fail_count, first_failed_at, locked_until FROM auth_failures WHERE scope = $1 AND subject = $2',
        [scope, subject],
      );
      const normalized = normalizeRecord(rows[0] ?? null);
      return { ...computeLockStatus(normalized, nowMs), record: normalized };
    },

    /** 记录一次失败，返回新状态。 */
    async recordFailure({ scope, subject, policy, nowMs = Date.now() }) {
      const { rows } = await db.query(
        `WITH upserted AS (
           INSERT INTO auth_failures AS af (scope, subject, fail_count, first_failed_at, locked_until, updated_at)
           VALUES ($1, $2, 1, now(),
                   CASE WHEN 1 >= $4::int THEN now() + ($5::int * interval '1 second') ELSE NULL END, now())
           ON CONFLICT (scope, subject) DO UPDATE SET
             fail_count = CASE
               WHEN af.first_failed_at <= now() - ($3::int * interval '1 second') THEN 1
               ELSE af.fail_count + 1 END,
             first_failed_at = CASE
               WHEN af.first_failed_at <= now() - ($3::int * interval '1 second') THEN now()
               ELSE af.first_failed_at END,
             locked_until = CASE
               WHEN (CASE WHEN af.first_failed_at <= now() - ($3::int * interval '1 second')
                          THEN 1 ELSE af.fail_count + 1 END) >= $4::int
                 THEN now() + ($5::int * interval '1 second')
               WHEN af.first_failed_at <= now() - ($3::int * interval '1 second') THEN NULL
               ELSE af.locked_until END,
             updated_at = now()
           RETURNING fail_count, first_failed_at, locked_until
         ), cleanup AS (
           DELETE FROM auth_failures
           WHERE updated_at < now() - interval '7 days' AND NOT (scope = $1 AND subject = $2)
         )
         SELECT fail_count, first_failed_at, locked_until FROM upserted`,
        [scope, subject, policy.windowSeconds, maxFailsForSql(policy), Math.max(0, Math.trunc(policy.lockSeconds))],
      );
      const normalized = normalizeRecord(rows[0] ?? null);
      const nowForStatus = nowMs;
      return {
        ...(normalized ?? { failCount: 0, firstFailedAtMs: nowForStatus, lockedUntilMs: null }),
        ...computeLockStatus(normalized, nowForStatus),
      };
    },

    /** 成功清零（契约 P1/P5「成功清零」）。 */
    async reset(scope, subject) {
      await db.query('DELETE FROM auth_failures WHERE scope = $1 AND subject = $2', [scope, subject]);
    },
  };
}

/** 构造 retryAfter 响应头用的整数秒（≥1）。 */
export function retryAfterHeaderValue(retryAfterSecond) {
  return String(Math.max(1, Math.trunc(retryAfterSecond)));
}
