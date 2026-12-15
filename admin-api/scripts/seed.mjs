#!/usr/bin/env node
/**
 * scripts/seed.mjs — 商家后台种子数据（本地/演示）。
 *
 * 用法：
 *   # 真实 postgres（与 bind-api 同库；需先执行 postgres/init/002_schema.sql）
 *   ADMIN_DB_URL=postgres://kids_app:***@127.0.0.1:5432/kids node scripts/seed.mjs
 *
 *   # 本地无 postgres：内存 PGlite 验证/演示（自动执行 002 + 001 schema）
 *   SEED_DRIVER=pglite node scripts/seed.mjs
 *   ADMIN_SEED_PASSWORD='StrongPass123' SEED_DRIVER=pglite node scripts/seed.mjs
 *
 * 安全：
 *   - 超管密码取 ADMIN_SEED_PASSWORD；未设置时仅本地默认 123456 并打印醒目警告（禁止生产使用）。
 *   - 不写入任何真实密钥；密码只存 argon2id hash。
 *   - 幂等：schema IF NOT EXISTS + 数据 ON CONFLICT；可重复执行。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db.js';
import { createPgliteDb } from '../src/pglite.js';
import { LOCAL_DEFAULT_PASSWORD, SEED_ADMIN_USERNAME, seedDatabase } from '../src/seed.js';

const CORE_SCHEMA_PATH = fileURLToPath(new URL('../../postgres/init/002_schema.sql', import.meta.url));
const ADMIN_SCHEMA_PATH = fileURLToPath(new URL('../sql/001_admin.sql', import.meta.url));
const ADMIN_V15_SCHEMA_PATH = fileURLToPath(new URL('../sql/002_v15.sql', import.meta.url));
const ADMIN_EXAM_SCHEMA_PATH = fileURLToPath(new URL('../sql/003_exam.sql', import.meta.url));
const ADMIN_TELEMETRY_SCHEMA_PATH = fileURLToPath(new URL('../sql/004_telemetry.sql', import.meta.url));
const ADMIN_OTA_APPVER_SCHEMA_PATH = fileURLToPath(new URL('../sql/005_ota_appver.sql', import.meta.url));
const ADMIN_TELEMETRY_CATEGORIES_SCHEMA_PATH = fileURLToPath(new URL('../sql/006_telemetry_categories.sql', import.meta.url));
const ADMIN_PARENTS_NICKNAME_SCHEMA_PATH = fileURLToPath(new URL('../sql/007_parents_nickname.sql', import.meta.url));
const ADMIN_COMMAND_JOBS_OTA_SCHEMA_PATH = fileURLToPath(new URL('../sql/008_command_jobs_ota_job.sql', import.meta.url));
const ADMIN_REGISTER_RATE_SCHEMA_PATH = fileURLToPath(new URL('../sql/009_register_rate.sql', import.meta.url));
const ADMIN_EMAIL_AUTH_SCHEMA_PATH = fileURLToPath(new URL('../sql/010_email_auth.sql', import.meta.url));

const env = { ...process.env };
if (env.SEED_DRIVER === 'pglite') env.ADMIN_DB_DRIVER = 'pglite';
env.ADMIN_DB_DRIVER = env.ADMIN_DB_DRIVER ?? 'pg';
if (env.ADMIN_DB_DRIVER === 'pglite') env.NODE_ENV = env.NODE_ENV ?? 'development';
if (!env.ADMIN_JWT_SECRET) env.ADMIN_JWT_SECRET = 'seed-script-local-only-secret-0123456789abcdef'; // seed 不签发 JWT
if (env.ADMIN_DB_DRIVER === 'pg' && !env.ADMIN_DB_URL && !env.DB_APP_PASSWORD && !env.DB_PASSWORD) {
  env.DB_APP_PASSWORD = 'kids_app_dev_password';
}
const config = loadConfig(env);

const logger = {
  info: (payload, msg) => console.log(`[seed] ${msg ?? ''}`, typeof payload === 'object' ? JSON.stringify(payload) : payload),
  warn: (payload, msg) => console.warn(`[seed][WARN] ${msg ?? ''}`, typeof payload === 'object' ? JSON.stringify(payload) : payload),
  error: (payload, msg) => console.error(`[seed][ERROR] ${msg ?? ''}`, typeof payload === 'object' ? JSON.stringify(payload) : payload),
};

const seedPassword = process.env.ADMIN_SEED_PASSWORD || LOCAL_DEFAULT_PASSWORD;
if (!process.env.ADMIN_SEED_PASSWORD) {
  logger.warn(
    { username: SEED_ADMIN_USERNAME, password: LOCAL_DEFAULT_PASSWORD },
    '使用本地默认密码 admin/123456 —— 仅限本地开发！生产必须设置 ADMIN_SEED_PASSWORD 强密码',
  );
}
if (seedPassword.length < 6) {
  console.error('[seed] ADMIN_SEED_PASSWORD 至少 6 位');
  process.exit(1);
}

async function createSeedDatabase() {
  if (config.dbDriver === 'pglite') {
    logger.warn('driver=pglite：本地内存库（可用 ADMIN_PGLITE_DATA_DIR 持久化）；数据不写入真实 postgres');
    return createPgliteDb({
      dataDir: config.pgliteDataDir,
      schemaFiles: [CORE_SCHEMA_PATH, ADMIN_SCHEMA_PATH, ADMIN_V15_SCHEMA_PATH, ADMIN_EXAM_SCHEMA_PATH, ADMIN_TELEMETRY_SCHEMA_PATH, ADMIN_OTA_APPVER_SCHEMA_PATH, ADMIN_TELEMETRY_CATEGORIES_SCHEMA_PATH, ADMIN_PARENTS_NICKNAME_SCHEMA_PATH, ADMIN_COMMAND_JOBS_OTA_SCHEMA_PATH, ADMIN_REGISTER_RATE_SCHEMA_PATH, ADMIN_EMAIL_AUTH_SCHEMA_PATH],
      logger,
    });
  }
  const db = createDb(config, logger);
  logger.info('loading admin schema (sql/001_admin.sql → 002_v15.sql → 003_exam.sql, idempotent; 前提：002_schema.sql 已执行)');
  await db.query(readFileSync(ADMIN_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_V15_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_EXAM_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_TELEMETRY_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_OTA_APPVER_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_TELEMETRY_CATEGORIES_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_PARENTS_NICKNAME_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_COMMAND_JOBS_OTA_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_REGISTER_RATE_SCHEMA_PATH, 'utf8'));
  await db.query(readFileSync(ADMIN_EMAIL_AUTH_SCHEMA_PATH, 'utf8'));
  return db;
}

const db = await createSeedDatabase();
try {
  await seedDatabase({ db, logger, adminPassword: seedPassword });
  logger.info(
    {
      admin: `${SEED_ADMIN_USERNAME}/${process.env.ADMIN_SEED_PASSWORD ? '<ADMIN_SEED_PASSWORD>' : `${LOCAL_DEFAULT_PASSWORD}（本地默认）`}`,
      seed: 'families=2 devices=4 orders=2 codes=4 alert=1 renewal=1',
    },
    'seed done',
  );
} finally {
  await db.close();
}
