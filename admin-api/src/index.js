/**
 * index.js — admin-api 组合根：配置/日志/DB（pg 或本地 PGlite）/指令发布器 → buildApp → 静态 admin-web → 监听 → 优雅关闭。
 *
 * DB 驱动：
 *   ADMIN_DB_DRIVER=pg（默认，生产）：pg Pool 连接 Postgres（与 bind-api 同库，需先执行 002 + 001）。
 *   ADMIN_DB_DRIVER=pglite（本地 dev/验收，无需 postgres）：进程内 PGlite（内存或 ADMIN_PGLITE_DATA_DIR），
 *     自动执行 postgres/init/002_schema.sql + admin-api/sql/001_admin.sql（幂等），可配合 ADMIN_SEED=1 写种子。
 * 无 DB 时（pg 模式连不上）服务仍启动：/api/admin/health 返回 503 degraded（契约 §9.5），不影响进程存活。
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildApp, createLogger } from './app.js';
import { createCommandPublisher } from './commands.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { LOCAL_DEFAULT_PASSWORD, SEED_ADMIN_USERNAME, seedDatabase } from './seed.js';
import { registerStatic } from './static.js';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SRC_DIR, '../..');
const CORE_SCHEMA_PATH = path.join(REPO_ROOT, 'postgres/init/002_schema.sql');
const ADMIN_SCHEMA_PATH = path.join(SRC_DIR, '../sql/001_admin.sql');
const ADMIN_V15_SCHEMA_PATH = path.join(SRC_DIR, '../sql/002_v15.sql');
const ADMIN_EXAM_SCHEMA_PATH = path.join(SRC_DIR, '../sql/003_exam.sql');
const ADMIN_TELEMETRY_SCHEMA_PATH = path.join(SRC_DIR, '../sql/004_telemetry.sql');
const ADMIN_OTA_APPVER_SCHEMA_PATH = path.join(SRC_DIR, '../sql/005_ota_appver.sql');
const ADMIN_TELEMETRY_CATEGORIES_SCHEMA_PATH = path.join(SRC_DIR, '../sql/006_telemetry_categories.sql');
const ADMIN_PARENTS_NICKNAME_SCHEMA_PATH = path.join(SRC_DIR, '../sql/007_parents_nickname.sql');
const ADMIN_COMMAND_JOBS_OTA_SCHEMA_PATH = path.join(SRC_DIR, '../sql/008_command_jobs_ota_job.sql');
const ADMIN_REGISTER_RATE_SCHEMA_PATH = path.join(SRC_DIR, '../sql/009_register_rate.sql');
const ADMIN_EMAIL_AUTH_SCHEMA_PATH = path.join(SRC_DIR, '../sql/010_email_auth.sql');

/** 按 config.dbDriver 创建 DB（pg Pool / PGlite）。 */
export async function createDatabase(config, logger) {
  if (config.dbDriver === 'pglite') {
    // 动态 import：生产 pg 模式不加载 PGlite（devDependency）
    const { createPgliteDb } = await import('./pglite.js');
    return createPgliteDb({
      dataDir: config.pgliteDataDir,
      schemaFiles: [CORE_SCHEMA_PATH, ADMIN_SCHEMA_PATH, ADMIN_V15_SCHEMA_PATH, ADMIN_EXAM_SCHEMA_PATH, ADMIN_TELEMETRY_SCHEMA_PATH, ADMIN_OTA_APPVER_SCHEMA_PATH, ADMIN_TELEMETRY_CATEGORIES_SCHEMA_PATH, ADMIN_PARENTS_NICKNAME_SCHEMA_PATH, ADMIN_COMMAND_JOBS_OTA_SCHEMA_PATH, ADMIN_REGISTER_RATE_SCHEMA_PATH, ADMIN_EMAIL_AUTH_SCHEMA_PATH],
      logger,
    });
  }
  return createDb(config, logger);
}

/**
 * 启动服务（监听端口 + 同源静态托管）。
 * @param {Record<string,string|undefined>} [env]
 */
export async function start(env = process.env) {
  const config = loadConfig(env);
  const logger = createLogger(config);
  const db = await createDatabase(config, logger);
  logger.info(
    {
      event: 'db_ready',
      driver: config.dbDriver,
      ...(config.dbDriver === 'pglite' ? { data_dir: config.pgliteDataDir ? 'file' : 'memory' } : {}),
    },
    'database ready',
  );

  if (config.seedOnStart) {
    const adminPassword = config.seedAdminPassword || LOCAL_DEFAULT_PASSWORD;
    if (!config.seedAdminPassword) {
      logger.warn(
        { event: 'seed_default_password', username: SEED_ADMIN_USERNAME, password: LOCAL_DEFAULT_PASSWORD },
        'ADMIN_SEED=1 使用本地默认密码 admin/123456 —— 仅限本地 dev，生产必须 ADMIN_SEED_PASSWORD',
      );
    }
    await seedDatabase({ db, logger, adminPassword });
    logger.warn(
      { event: 'seed_admin_credentials', username: SEED_ADMIN_USERNAME, password_source: config.seedAdminPassword ? 'env' : 'local-default' },
      'seed data written (ADMIN_SEED=1)',
    );
  }

  const commandPublisher = createCommandPublisher(config, logger);
  const app = await buildApp({ config, db, commandPublisher, logger });
  const staticDir = config.staticDir ?? path.join(REPO_ROOT, 'admin-web');
  registerStatic(app, { dir: staticDir, logger });
  logger.info({ event: 'static_dir', dir: staticDir }, 'admin-web static directory');

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ event: 'shutdown', signal }, 'graceful shutdown started');
    try {
      await app.close();
      process.exitCode = 0;
    } catch (error) {
      logger.error({ event: 'shutdown', err: error && error.name }, 'graceful shutdown failed');
      process.exitCode = 1;
    }
    setTimeout(() => process.exit(process.exitCode ?? 0), 10000).unref();
  };
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      void shutdown(signal);
    });
  }
  process.on('unhandledRejection', (error) => {
    logger.error({ event: 'unhandled_rejection', err: error && error.name }, 'unhandled promise rejection');
  });

  await app.listen({ host: config.host, port: config.port });
  logger.info(
    {
      event: 'started',
      host: config.host,
      port: config.port,
      version: config.serviceVersion,
      driver: config.dbDriver,
      transport: commandPublisher.transport,
    },
    'admin-api listening',
  );
  return app;
}

const isEntrypoint = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isEntrypoint) {
  start().catch((error) => {
    console.error(`[admin-api] failed to start: ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}
