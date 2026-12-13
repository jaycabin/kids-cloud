/**
 * db.js — PostgreSQL 访问层（契约 §7）与可注入的数据库服务门面。
 *
 * 分层（依赖注入重构，见 docs/04 §1/§6）：
 *   createDb(config, logger)     真实 pg Pool 适配器：{ query, connect, close }（生产装配用）。
 *   createDbService(rawDb)       门面：补齐 withTransaction / ping / close，路由只依赖该门面；
 *                                测试注入 PGlite 适配器（实现 query/connect/close 即可），
 *                                运行时绝不引用 PGlite（devDependency only，docs/04 §6）。
 *
 * 约定：
 *   - 只用 kids_app 最小权限角色（SELECT/INSERT/UPDATE/DELETE，无 DDL）；
 *   - 语句超时（默认 3s）保证 /mqtt/* 在 DB 卡死时快速 fail-closed（EMQX 回调 5s 超时）；
 *   - 所有访问错误包装成 DbError → HTTP 503 service_unavailable（/mqtt/* fail-closed）。
 */

import pg from 'pg';

import { DbError } from './errors.js';

const { Pool } = pg;

function dbError(error, fallbackMessage) {
  return new DbError(fallbackMessage, { cause: error, causeCode: error && error.code });
}

/** 把任意 client（pg PoolClient / 测试替身）包装成事务内可用的 query 接口。 */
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
 * 真实 PostgreSQL 连接池适配器。只暴露 query/connect/close 三个原语，
 * 事务与探活由 createDbService 组合（便于测试注入 PGlite 适配器）。
 *
 * @param {{pg: object, statementTimeoutMs: number}} config
 * @param {{warn?: Function}} [logger] 可选；空闲连接报错只告警不退出进程
 */
export function createDb(config, logger = null) {
  const pool = new Pool({
    ...config.pg,
    max: config.pg.max,
    connectionTimeoutMillis: config.pg.connectionTimeoutMillis,
    idleTimeoutMillis: config.pg.idleTimeoutMillis,
    statement_timeout: config.statementTimeoutMs,
    application_name: 'bind-api',
  });

  // 空闲连接错误必须消费，否则 Node 进程会因未捕获 error 事件退出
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

  /** 获取一条连接（事务用）；连接失败包装为 DbError → 503。 */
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

/**
 * 事务封装：UPDATE + audit 等需要原子生效的写操作（绑定/解绑）。
 * @param {{connect: Function}} db 具备 connect() 的数据库适配器
 * @param {(tx: {query: (text:string, params?:unknown[]) => Promise<any>}) => Promise<any>} fn
 */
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

/**
 * /healthz 探活：DB ping，超时或失败返回 false（不抛异常）。
 * @param {{query: Function}} db
 */
export async function ping(db, timeoutMs = 2000) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });
  // 先接住 query 的 rejection，避免 Promise.race 之后出现 unhandledRejection
  const probing = db.query('SELECT 1 AS ok').catch(() => null);
  try {
    const result = await Promise.race([probing, timeout]);
    return Boolean(result && !result.timedOut && result.rows && result.rows[0] && result.rows[0].ok === 1);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 数据库服务门面：路由只依赖 { query, withTransaction, ping, close }。
 * 注入的 db 若已实现 withTransaction/ping 则直接复用（便于测试替身/未来换驱动），
 * 否则用 connect()/query() 组合出通用实现。
 *
 * @param {{query: Function, connect?: Function, withTransaction?: Function,
 *          ping?: Function, close?: Function}} rawDb
 */
export function createDbService(rawDb) {
  if (!rawDb || typeof rawDb.query !== 'function') {
    throw new TypeError('createDbService: db must implement query(text, params)');
  }
  const query = (text, params = []) => rawDb.query(text, params);

  const runTransaction =
    typeof rawDb.withTransaction === 'function'
      ? (fn) => rawDb.withTransaction(fn)
      : async (fn) => {
          if (typeof rawDb.connect !== 'function') {
            throw new DbError('db_transaction_unsupported');
          }
          return withTransaction(rawDb, fn);
        };

  const pingDb =
    typeof rawDb.ping === 'function'
      ? (timeoutMs) => rawDb.ping(timeoutMs)
      : (timeoutMs) => ping(rawDb, timeoutMs);

  const close = typeof rawDb.close === 'function' ? () => rawDb.close() : async () => {};

  return Object.freeze({ query, withTransaction: runTransaction, ping: pingDb, close });
}
