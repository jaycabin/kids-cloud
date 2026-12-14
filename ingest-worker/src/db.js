/** db.js — pg Pool / PGlite 适配（与 admin-api/exam-api 同库；测试用 PGlite 真 schema）。 */
import pg from 'pg';

export function createDb({ connectionString }) {
  const pool = new pg.Pool({ connectionString, max: 5, statement_timeout: 10000 });
  return {
    async query(text, params = []) { return pool.query(text, params); },
    async close() { await pool.end(); },
    async ping() { await pool.query('SELECT 1'); return true; },
  };
}

export async function createPgliteDb({ schemaFiles = [] } = {}) {
  // 生产镜像不装 devDependencies（PGlite）；只有测试/本地才动态加载。
  const { PGlite } = await import('@electric-sql/pglite');
  const pglite = new PGlite();
  for (const file of schemaFiles) {
    const { readFileSync } = await import('node:fs');
    await pglite.exec(readFileSync(file, 'utf8'));
  }
  return {
    pglite,
    async query(text, params = []) { return pglite.query(text, params); },
    async close() { await pglite.close().catch(() => null); },
    async ping() { await pglite.query('SELECT 1'); return true; },
  };
}
