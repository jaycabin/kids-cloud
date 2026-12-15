/**
 * test/helpers/pglite.js — PGlite（进程内真 PostgreSQL WASM）数据库适配器。
 *
 * 仅测试使用（@electric-sql/pglite 是 devDependency，运行时绝不引用，见 docs/04 §6）。
 * 适配器只实现 db.js 约定的原语 { query, connect, close }：
 *   - createDbService 会用它们组合出 withTransaction / ping 门面；
 *   - 错误按生产语义包装为 DbError（fail-closed → HTTP 503）。
 *
 * PGlite 单连接特性：query 串行执行（内部排队），事务期间不得穿插其它查询；
 * 测试都是顺序 fastify.inject，业务事务内也只顺序查询，满足该约束。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';

import { DbError } from '../../src/errors.js';

/** 仓库根 postgres/init/002_schema.sql（测试直接执行真 DDL，绝不复制/改写）。 */
export const SCHEMA_PATH = fileURLToPath(new URL('../../../postgres/init/002_schema.sql', import.meta.url));
/** V1.5/V1.8 迁移链（与生产 scripts/admin-migrate.sh 顺序一致；均幂等）。 */
export const MIGRATION_PATHS = ['001_admin.sql', '002_v15.sql', '003_exam.sql', '004_telemetry.sql', '005_ota_appver.sql', '006_telemetry_categories.sql', '007_parents_nickname.sql', '008_command_jobs_ota_job.sql', '009_register_rate.sql', '010_email_auth.sql'].map(
  (file) => fileURLToPath(new URL(`../../../admin-api/sql/${file}`, import.meta.url)),
);

export function readSchemaSql() {
  return readFileSync(SCHEMA_PATH, 'utf8');
}

function dbError(cause) {
  return new DbError('db_query_failed', { cause, causeCode: cause && cause.code });
}

/**
 * 创建已应用 002_schema.sql 的内存数据库适配器。
 * @param {{withSchema?: boolean}} [options]
 * @returns {Promise<{pglite: PGlite, query: Function, connect: Function, close: Function}>}
 */
export async function createPgliteDb({ withSchema = true } = {}) {
  const pglite = new PGlite();
  if (withSchema) {
    // exec() 支持多语句 DDL；schema 文件是纯 SQL（无 \set 等 psql 元命令）
    await pglite.exec(readSchemaSql());
    // T50b：应用 admin/exam/telemetry/ota 迁移（幂等），使 bind-api 测试覆盖 command_jobs/app_versions 等表
    for (const migration of MIGRATION_PATHS) {
      await pglite.exec(readFileSync(migration, 'utf8'));
    }
  }

  async function run(text, params = []) {
    try {
      return await pglite.query(text, params);
    } catch (error) {
      throw dbError(error);
    }
  }

  // 多个测试 app 可共享同一 PGlite（例如不同配置的 app 工厂）；close 幂等便于各自 onClose
  let closed = false;

  return {
    pglite,
    query(text, params = []) {
      return run(text, params);
    },
    /**
     * 事务连接：PGlite 是单连接嵌入式实例，BEGIN/COMMIT/ROLLBACK 在同一连接上生效。
     * 返回 { query, release } 与 pg PoolClient 子集对齐。
     */
    async connect() {
      return {
        query(text, params = []) {
          return run(text, params);
        },
        release() {
          // 单连接无池化，nothing to release
        },
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      await pglite.close();
    },
  };
}

/** 直接执行非参数化 SQL（DDL 初始化等场景）。 */
export function execSql(db, sql) {
  return db.pglite.exec(sql);
}
