/**
 * errors.js / db.js / pglite.js — exam-api 基础设施（与 admin-api 同风格的 pg + PGlite dev 适配）。
 */

import { mkdirSync, readFileSync } from 'node:fs';

import pg from 'pg';

export class AppError extends Error {
  constructor(statusCode, code, options = {}) {
    super(options.message ?? code, { cause: options.cause });
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.messageText = options.message ?? null;
    this.headers = options.headers ?? null;
  }
}

export class DbError extends Error {
  constructor(message = 'database_error', options = {}) {
    super(message, { cause: options.cause });
    this.name = 'DbError';
    this.causeCode = options.causeCode ?? null;
    this.isDbError = true;
  }
}

function wrapError(error, message) {
  return new DbError(message, { cause: error, causeCode: error && error.code });
}

/** pg Pool 适配器。 */
export function createDb(config, logger = null) {
  const pool = new pg.Pool({
    ...config.db,
    statement_timeout: config.statementTimeoutMs,
    application_name: 'exam-api',
  });
  if (logger && typeof logger.warn === 'function') {
    pool.on('error', (error) => logger.warn({ event: 'pg_pool_error', code: error && error.code }, 'idle database client error'));
  }
  async function query(text, params = []) {
    try {
      return await pool.query(text, params);
    } catch (error) {
      throw wrapError(error, 'db_query_failed');
    }
  }
  async function connect() {
    try {
      const client = await pool.connect();
      return {
        query: async (text, params = []) => {
          try {
            return await client.query(text, params);
          } catch (error) {
            throw wrapError(error, 'db_query_failed');
          }
        },
        release: () => client.release(),
      };
    } catch (error) {
      throw wrapError(error, 'db_connect_failed');
    }
  }
  return {
    driver: 'pg',
    query,
    connect,
    async ping() {
      try {
        const { rows } = await pool.query('SELECT 1 AS ok');
        return rows[0].ok === 1;
      } catch {
        return false;
      }
    },
    close: () => pool.end(),
  };
}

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

/** PGlite 适配器（仅本地 dev/测试；生产 pg）。 */
export async function createPgliteDb({ dataDir = null, schemaFiles = [], logger = null } = {}) {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const pglite = new PGlite(dataDir ?? undefined);
  const acquire = createMutex();
  let closed = false;
  async function run(text, params = []) {
    try {
      return await pglite.query(text, params);
    } catch (error) {
      throw wrapError(error, 'db_query_failed');
    }
  }
  const ALREADY = new Set(['42P07', '42710', '42P06', '23505']);
  for (const file of schemaFiles) {
    try {
      await pglite.exec(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error && ALREADY.has(error.code)) continue;
      throw new DbError('db_schema_failed', { cause: error, causeCode: error && error.code });
    }
  }
  if (logger && typeof logger.info === 'function') {
    logger.info({ event: 'pglite_ready', files: schemaFiles.map((file) => file.split('/').pop()), data_dir: dataDir ? 'file' : 'memory' }, 'pglite schema ready');
  }
  return {
    driver: 'pglite',
    dataDir,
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
    async ping() {
      try {
        await pglite.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      await pglite.close();
    },
  };
}

/** 事务封装（BEGIN..COMMIT/ROLLBACK）。 */
export async function withTransaction(db, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  } finally {
    client.release();
  }
}
