/**
 * index.js — exam-api 组合根：配置/日志/DB（pg 或本地 PGlite dev）/构建 app/监听 3002（内网）。
 * 生产：DB 来自 migrate 003；DEVICE_JWT_SECRET 与 bind-api 共享（或回退 API_TOKEN_SECRET）。
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildApp, createLogger } from './app.js';
import { loadConfig } from './config.js';
import { createDb, createPgliteDb } from './db.js';
import { seedExamDemo } from './seed.js';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SRC_DIR, '../..');
const SCHEMA_FILES = [
  path.join(REPO_ROOT, 'postgres/init/002_schema.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/001_admin.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/002_v15.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/003_exam.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/004_telemetry.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/005_ota_appver.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/006_telemetry_categories.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/007_parents_nickname.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/008_command_jobs_ota_job.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/009_register_rate.sql'),
  path.join(REPO_ROOT, 'admin-api/sql/010_email_auth.sql'),
];

/** 按驱动创建 DB（pglite 时自动执行 002→001→002_v15→003，均幂等）。 */
export async function createDatabase(config, logger) {
  if (config.dbDriver === 'pglite') {
    return createPgliteDb({ dataDir: config.pgliteDataDir, schemaFiles: SCHEMA_FILES, logger });
  }
  return createDb(config, logger);
}

export async function start(env = process.env) {
  const config = loadConfig(env);
  const logger = createLogger(config);
  const db = await createDatabase(config, logger);
  logger.info({ event: 'db_ready', driver: config.dbDriver, data_dir: config.pgliteDataDir ? 'file' : undefined }, 'exam-api database ready');

  let seedInfo = null;
  if (config.seedOnStart) {
    seedInfo = await seedExamDemo(db, { logger });
    logger.warn({ event: 'exam_seed', device_id: seedInfo.deviceId }, 'EXAM_SEED=1：已写入本地演示题库/模板/设备（仅本地）');
  }

  const app = await buildApp({ config, db, logger });
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ event: 'shutdown', signal }, 'graceful shutdown');
    try {
      await app.close();
      process.exitCode = 0;
    } catch (error) {
      logger.error({ event: 'shutdown_failed', err: error && error.name }, 'graceful shutdown failed');
      process.exitCode = 1;
    }
    setTimeout(() => process.exit(process.exitCode ?? 0), 10000).unref();
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void shutdown(signal));
  process.on('unhandledRejection', (error) => logger.error({ event: 'unhandled_rejection', err: error && error.name }, 'unhandled promise rejection'));

  await app.listen({ host: config.host, port: config.port });
  logger.info(
    { event: 'started', host: config.host, port: config.port, driver: config.dbDriver },
    'exam-api listening (internal only)',
  );
  return { app, config, seedInfo };
}

const isEntrypoint = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isEntrypoint) {
  start().catch((error) => {
    console.error(`[exam-api] failed to start: ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}
