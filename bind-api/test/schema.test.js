/**
 * schema.test.js — 用 PGlite（进程内真 PostgreSQL 16 WASM）逐字执行
 * postgres/init/002_schema.sql，验证 5 张表 / 索引 / CHECK / FK / PK 的真实 DB 行为。
 *
 * 为什么不用 testcontainers：本环境无 docker/postgres/psql（见 docs/04 §6）；
 * PGlite 是真实 Postgres 引擎（非模拟），DDL/约束语义与 postgres:16 一致。
 * 兼容性结论（本轮实测）：schema 全文（含 inet、部分索引、bigserial、正则 CHECK）
 * 在 PGlite 0.6 可完整执行，**无需跳过任何语句、未弱化任何断言**。
 * 注意：schema 文件禁止出现 `\set` 等 psql 元命令（PGlite 不支持），下方有显式断言。
 */

import assert from 'node:assert/strict';
import { before, after, describe, test } from 'node:test';

import { PGlite } from '@electric-sql/pglite';

import { readSchemaSql } from './helpers/pglite.js';

const EXPECTED_TABLES = ['audit_log', 'auth_failures', 'device_members', 'devices', 'parents'];

// PostgreSQL SQLSTATE
const CHECK_VIOLATION = '23514';
const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
const INVALID_TEXT_REPRESENTATION = '22P02';

/** 断言数据库拒绝执行且 SQLSTATE 符合预期（真实约束行为，而非测试侧假校验）。 */
function assertSqlState(promise, sqlState, label) {
  return assert.rejects(promise, (error) => {
    assert.equal(error.code, sqlState, `${label}: expected SQLSTATE ${sqlState}, got ${error.code} (${error.message})`);
    return true;
  });
}

describe('002_schema.sql · PGlite 真 Postgres 执行', () => {
  /** @type {PGlite} */
  let db;

  before(async () => {
    const sql = readSchemaSql();
    // 前置断言：schema 必须是纯 SQL（无 psql 元命令），否则 PGlite 无法执行且测试应显式失败
    const metaCommands = sql.split('\n').filter((line) => /^\s*\\/.test(line));
    assert.deepEqual(metaCommands, [], 'schema file must not contain psql meta-commands (\\set, \\i ...)');
    db = new PGlite();
    await db.exec(sql); // 全文执行；任何 DDL 不兼容都会在此失败（禁止 try/catch 跳过）
  });

  after(async () => {
    if (db) await db.close();
  });

  test('DDL 全文执行成功且恰好创建 5 张业务表', async () => {
    const { rows } = await db.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    assert.deepEqual(
      rows.map((row) => row.tablename),
      EXPECTED_TABLES,
      'contract §7 defines exactly 5 tables',
    );
  });

  test('索引齐全：owner 索引、部分唯一索引、锁定索引、审计索引 + 主键', async () => {
    const { rows } = await db.query("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'");
    const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));
    for (const name of [
      'devices_owner_idx',
      'device_members_one_owner',
      'auth_failures_locked_idx',
      'audit_log_ts_idx',
      'audit_log_actor_idx',
      'parents_pkey',
      'devices_pkey',
      'device_members_pkey',
      'auth_failures_pkey',
      'audit_log_pkey',
    ]) {
      assert.ok(byName.has(name), `missing index ${name}`);
    }
    // 部分索引必须带 WHERE 条件（否则会把所有行都纳入唯一约束）
    assert.match(byName.get('device_members_one_owner'), /WHERE \(role = 'owner'::text\)/);
    assert.match(byName.get('auth_failures_locked_idx'), /WHERE \(locked_until IS NOT NULL\)/);
    // devices.owner_user 普通索引（一家长多设备，不是唯一索引）
    assert.match(byName.get('devices_owner_idx'), /ON public\.devices USING btree \(owner_user\)/);
  });

  test('parents：user_id 正则 CHECK、status 枚举 CHECK、默认值', async () => {
    const { rows } = await db.query(
      `INSERT INTO parents (user_id, password_hash) VALUES ('u_schema01', 'hash') RETURNING token_version, status, created_at`,
    );
    assert.equal(rows[0].token_version, 0);
    assert.equal(rows[0].status, 'active');
    assert.ok(rows[0].created_at instanceof Date);

    for (const badId of ['ab', 'bad id!', 'x'.repeat(65)]) {
      await assertSqlState(
        db.query('INSERT INTO parents (user_id, password_hash) VALUES ($1, $2)', [badId, 'hash']),
        CHECK_VIOLATION,
        `parents.user_id CHECK should reject ${JSON.stringify(badId)}`,
      );
    }
    await assertSqlState(
      db.query("INSERT INTO parents (user_id, password_hash, status) VALUES ('u_schema02', 'hash', 'banned')"),
      CHECK_VIOLATION,
      'parents.status CHECK',
    );
  });

  test('devices：CHECK/默认值/owner FK/display_name 长度', async () => {
    const { rows } = await db.query(
      `INSERT INTO devices (device_id, secret_hash, bind_code_hash)
       VALUES ('KIDS-SCHEMA01', 'secret-hash', 'code-hash')
       RETURNING bind_code_version, status, owner_user, bound_at, created_at`,
    );
    assert.equal(rows[0].bind_code_version, 1, 'bind_code_version default = 1');
    assert.equal(rows[0].status, 'active', 'status default = active');
    assert.equal(rows[0].owner_user, null, 'unbound device has no owner');
    assert.equal(rows[0].bound_at, null);
    assert.ok(rows[0].created_at instanceof Date);

    for (const badId of ['ab', 'bad id!', 'x'.repeat(65)]) {
      await assertSqlState(
        db.query('INSERT INTO devices (device_id, secret_hash, bind_code_hash) VALUES ($1, $2, $3)', [
          badId,
          's',
          'b',
        ]),
        CHECK_VIOLATION,
        `devices.device_id CHECK should reject ${JSON.stringify(badId)}`,
      );
    }
    await assertSqlState(
      db.query(
        "INSERT INTO devices (device_id, secret_hash, bind_code_hash, display_name) VALUES ('KIDS-SCHEMA02', 's', 'b', $1)",
        ['x'.repeat(65)],
      ),
      CHECK_VIOLATION,
      'devices.display_name CHECK (<=64 chars)',
    );
    await assertSqlState(
      db.query(
        "INSERT INTO devices (device_id, secret_hash, bind_code_hash, status) VALUES ('KIDS-SCHEMA03', 's', 'b', 'banned')",
      ),
      CHECK_VIOLATION,
      'devices.status CHECK',
    );
    await assertSqlState(
      db.query(
        "INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user) VALUES ('KIDS-SCHEMA04', 's', 'b', 'ghost-user')",
      ),
      FK_VIOLATION,
      'devices.owner_user FK → parents(user_id)',
    );
  });

  test('devices.owner_user ON DELETE SET NULL：删家长后设备变为未绑定', async () => {
    await db.query("INSERT INTO parents (user_id, password_hash) VALUES ('u_schema03', 'hash')");
    await db.query(
      `INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at)
       VALUES ('KIDS-SCHEMA05', 's', 'b', 'u_schema03', now())`,
    );
    await db.query("DELETE FROM parents WHERE user_id = 'u_schema03'");
    const { rows } = await db.query("SELECT owner_user FROM devices WHERE device_id = 'KIDS-SCHEMA05'");
    assert.equal(rows[0].owner_user, null, 'FK action must keep the device row and clear owner');
  });

  test('device_members：复合主键 + 同一设备仅允许一个 owner（部分唯一索引）', async () => {
    await db.query("INSERT INTO parents (user_id, password_hash) VALUES ('u_schema04', 'hash'), ('u_schema05', 'hash')");
    await db.query(
      `INSERT INTO devices (device_id, secret_hash, bind_code_hash) VALUES ('KIDS-SCHEMA06', 's', 'b')`,
    );
    await db.query(
      "INSERT INTO device_members (user_id, device_id, role) VALUES ('u_schema04', 'KIDS-SCHEMA06', 'owner')",
    );
    // 第二个 owner → 部分唯一索引冲突
    await assertSqlState(
      db.query(
        "INSERT INTO device_members (user_id, device_id, role) VALUES ('u_schema05', 'KIDS-SCHEMA06', 'owner')",
      ),
      UNIQUE_VIOLATION,
      'device_members_one_owner partial unique index',
    );
    // 成员（member）数量不受限制；同一 (user_id, device_id) 重复插入 → 复合主键冲突
    await db.query(
      "INSERT INTO device_members (user_id, device_id, role) VALUES ('u_schema05', 'KIDS-SCHEMA06', 'member')",
    );
    await assertSqlState(
      db.query(
        "INSERT INTO device_members (user_id, device_id, role) VALUES ('u_schema05', 'KIDS-SCHEMA06', 'member')",
      ),
      UNIQUE_VIOLATION,
      'device_members composite PRIMARY KEY (user_id, device_id)',
    );
    // role 枚举 CHECK
    await assertSqlState(
      db.query("INSERT INTO device_members (user_id, device_id, role) VALUES ('u_schema04', 'KIDS-SCHEMA01', 'boss')"),
      CHECK_VIOLATION,
      'device_members.role CHECK',
    );
  });

  test('auth_failures：复合主键唯一、scope CHECK、UPSERT 计数语义', async () => {
    await db.query("INSERT INTO auth_failures (scope, subject, fail_count) VALUES ('login', 'u_schema06', 1)");
    await assertSqlState(
      db.query("INSERT INTO auth_failures (scope, subject) VALUES ('login', 'u_schema06')"),
      UNIQUE_VIOLATION,
      'auth_failures PRIMARY KEY (scope, subject)',
    );
    // 原子 UPSERT（lockout.js recordFailure 的 SQL 语义）
    await db.query(
      `INSERT INTO auth_failures AS af (scope, subject, fail_count, first_failed_at, locked_until, updated_at)
       VALUES ('login', 'u_schema06', 1, now(), NULL, now())
       ON CONFLICT (scope, subject) DO UPDATE SET fail_count = af.fail_count + 1, updated_at = now()
       RETURNING fail_count`,
    );
    const { rows } = await db.query(
      "SELECT fail_count FROM auth_failures WHERE scope = 'login' AND subject = 'u_schema06'",
    );
    assert.equal(rows[0].fail_count, 2, 'ON CONFLICT increments in place (single row)');
    await assertSqlState(
      db.query("INSERT INTO auth_failures (scope, subject) VALUES ('register', 'u_schema06')"),
      CHECK_VIOLATION,
      'auth_failures.scope CHECK only login/bind/mqtt',
    );
  });

  test('audit_log：可插入（bigserial/inet/jsonb）、actor_type CHECK、非法 IP 被拒', async () => {
    const { rows } = await db.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, device_id, result, ip, detail)
       VALUES ('parent', 'u_schema01', 'device.bind', 'KIDS-SCHEMA01', 'ok', '172.29.0.10', '{"binding":"ok"}'::jsonb)
       RETURNING id, ts, ip::text AS ip_text, detail`,
    );
    assert.equal(Number(rows[0].id), 1, 'bigserial starts at 1');
    assert.ok(rows[0].ts instanceof Date);
    // inet 的文本表示随 PG 版本不同可能带 /32 主机掩码（PGlite 0.6/PG19 会带），两者都接受
    assert.match(rows[0].ip_text, /^172\.29\.0\.10(\/32)?$/, 'inet stores a valid IPv4');
    assert.deepEqual(rows[0].detail, { binding: 'ok' }, 'jsonb round-trip');

    // system/admin 等合法 actor_type 可写（MQTT 审计与运维接口使用）
    await db.query(
      "INSERT INTO audit_log (actor_type, action, result) VALUES ('system', 'mqtt.auth.lockout', 'deny'), ('admin', 'device.provision', 'allow')",
    );
    await assertSqlState(
      db.query("INSERT INTO audit_log (actor_type, action, result) VALUES ('robot', 'x', 'ok')"),
      CHECK_VIOLATION,
      'audit_log.actor_type CHECK',
    );
    await assertSqlState(
      db.query("INSERT INTO audit_log (actor_type, action, result, ip) VALUES ('system', 'x', 'ok', 'not-an-ip')"),
      INVALID_TEXT_REPRESENTATION,
      'audit_log.ip is inet (invalid IP rejected)',
    );
  });
});
