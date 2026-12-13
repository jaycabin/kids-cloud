/**
 * pglite.js — PGlite 适配器（本地 dev / 测试专用；生产用 pg Pool）。
 *
 * - 单连接 + 异步互斥：事务（BEGIN..COMMIT）独占连接，期间其他 query 排队（模拟 pg Pool 租借语义）。
 * - 可选 dataDir：目录持久化（ADMIN_PGLITE_DATA_DIR）；缺省内存库（进程退出即丢）。
 * - 建库时可自动执行 schemaFiles（按顺序；dev 用 002_schema.sql + 001_admin.sql，均幂等）。
 * - close() 幂等（测试多 app 共享/重复关闭安全）。
 *
 * 注意：PGlite 为 devDependency，仅供本地/CI；生产 index.js 不 import 本模块（动态 import 分支）。
 */

import { mkdirSync, readFileSync } from 'node:fs';

import { DbError } from './errors.js';

function createMutex() {
  let tail = Promise.resolve();
  return function acquire() {
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const previous = tail;
    tail = tail.then(() => held);
    return previous.then(() => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release();
      };
    });
  };
}

/**
 * @param {{dataDir?: string|null, schemaFiles?: string[], logger?: {info?:Function,warn?:Function}|null}} [options]
 * @returns {Promise<{query:Function,connect:Function,close:Function,exec:Function,pglite:object,driver:'pglite',dataDir:string|null}>}
 */
export async function createPgliteDb({ dataDir = null, schemaFiles = [], logger = null } = {}) {
  // 动态 import：生产 pg 模式不会加载 WASM（PGlite 只在 devDependency）
  const { PGlite } = await import('@electric-sql/pglite');
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const pglite = await new PGlite(dataDir ?? undefined);
  const acquire = createMutex();
  let closed = false;

  async function run(text, params = []) {
    try {
      return await pglite.query(text, params);
    } catch (error) {
      throw new DbError('db_query_failed', { cause: error, causeCode: error && error.code });
    }
  }

  // 建库 schema（002 非幂等：持久化 dataDir 二次启动时容忍"已存在"错误；001 本身幂等）
  const ALREADY_EXISTS_CODES = new Set(['42P07', '42710', '42P06', '23505']);
  for (const schemaFile of schemaFiles) {
    try {
      await pglite.exec(readFileSync(schemaFile, 'utf8'));
    } catch (error) {
      if (error && ALREADY_EXISTS_CODES.has(error.code)) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn({ event: 'pglite_schema_skip', file: schemaFile.split('/').pop(), code: error.code }, 'schema already applied (persistent dataDir)');
        }
        continue;
      }
      throw new DbError('db_schema_failed', { cause: error, causeCode: error && error.code });
    }
  }
  if (schemaFiles.length > 0 && logger && typeof logger.info === 'function') {
    logger.info(
      { event: 'pglite_schema_ready', files: schemaFiles.map((file) => file.split('/').pop()), data_dir: dataDir ? 'file' : 'memory' },
      'pglite schema applied',
    );
  }

  return {
    driver: 'pglite',
    dataDir: dataDir ?? null,
    pglite,
    async query(text, params = []) {
      const release = await acquire();
      try {
        return await run(text, params);
      } finally {
        release();
      }
    },
    async connect() {
      const release = await acquire();
      return { query: (text, params = []) => run(text, params), release };
    },
    async exec(sql) {
      try {
        return await pglite.exec(sql);
      } catch (error) {
        throw new DbError('db_query_failed', { cause: error, causeCode: error && error.code });
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      await pglite.close();
    },
  };
}
