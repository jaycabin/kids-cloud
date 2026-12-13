/**
 * db.js — PostgreSQL 访问层（与 bind-api 同库）+ 可注入门面（测试用 PGlite）。
 *
 * createDb(config, logger)  → 真实 pg Pool 适配器 { query, connect, close }（生产）
 * createDbService(rawDb)    → 路由使用的门面 { query, withTransaction, ping, close }
 * 测试注入实现 query/connect/close 的 PGlite 适配器（admin-api/test/helpers/pglite.js）。
 */

import pg from 'pg';

import { DbError } from './errors.js';

const { Pool } = pg;

function dbError(error, fallbackMessage) {
  return new DbError(fallbackMessage, { cause: error, causeCode: error && error.code });
}

function wrapClient(client) {
  return {
    async query(text, params = []) {
      try {
        return await client.query(text, params);
      } catch (error) {
        throw dbError(error, 'db_query_failed');
      }
    },
    release() {
      if (typeof client.release === 'function') client.release();
    },
  };
}

/**
 * 真实 PostgreSQL 连接池适配器。
 * @param {{pg: object, statementTimeoutMs: number}} config
 * @param {{warn?: Function}} [logger]
 */
export function createDb(config, logger = null) {
  const pool = new Pool({
    ...config.pg,
    max: config.pg.max,
    connectionTimeoutMillis: config.pg.connectionTimeoutMillis,
    idleTimeoutMillis: config.pg.idleTimeoutMillis,
    statement_timeout: config.statementTimeoutMs,
    application_name: 'admin-api',
  });
  if (logger && typeof logger.warn === 'function') {
    pool.on('error', (error) => {
      logger.warn({ event: 'pg_pool_error', err: error.name, code: error.code }, 'idle database client error');
    });
  }

  async function query(text, params = []) {
    try {
      return await pool.query(text, params);
    } catch (error) {
      throw dbError(error, 'db_query_failed');
    }
  }

  async function connect() {
    try {
      return wrapClient(await pool.connect());
    } catch (error) {
      throw dbError(error, 'db_connect_failed');
    }
  }

  async function close() {
    await pool.end();
  }

  return { pool, query, connect, close };
}

/** 事务封装：BEGIN..COMMIT/ROLLBACK，使用 db.connect() 租借连接。 */
export async function withTransaction(db, fn) {
  let client;
  try {
    client = await db.connect();
  } catch (error) {
    throw error instanceof DbError ? error : dbError(error, 'db_connect_failed');
  }
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // 连接已损坏时忽略回滚失败，原错误优先
    }
    throw error;
  } finally {
    client.release();
  }
}

/** /healthz：DB ping，失败返回 false（不抛异常）。 */
export async function ping(db, timeoutMs = 2000) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });
  const probing = db.query('SELECT 1 AS ok').catch(() => null);
  try {
    const result = await Promise.race([probing, timeout]);
    return Boolean(result && !result.timedOut && result.rows && result.rows[0] && result.rows[0].ok === 1);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 路由使用的 DB 门面。
 * @param {{query: Function, connect?: Function, close?: Function}} rawDb
 */
export function createDbService(rawDb) {
  if (!rawDb || typeof rawDb.query !== 'function') {
    throw new TypeError('createDbService: db must implement query(text, params)');
  }
  const query = (text, params = []) => rawDb.query(text, params);
  const runTransaction = async (fn) => {
    if (typeof rawDb.connect !== 'function') throw new DbError('db_transaction_unsupported');
    return withTransaction(rawDb, fn);
  };
  const close = typeof rawDb.close === 'function' ? () => rawDb.close() : async () => {};
  return Object.freeze({
    query,
    withTransaction: runTransaction,
    ping: (timeoutMs) => ping(rawDb, timeoutMs),
    close,
  });
}
