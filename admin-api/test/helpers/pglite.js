/**
 * test/helpers/pglite.js — 测试 PGlite 适配器（复用 src/pglite.js，与 dev 模式同一实现）。
 * 建库顺序与生产一致：postgres/init/002_schema.sql → sql/001_admin.sql → sql/002_v15.sql → sql/003_exam.sql。
 */

import { fileURLToPath } from 'node:url';

import { createPgliteDb as createAdapter } from '../../src/pglite.js';

const CORE_SCHEMA_PATH = fileURLToPath(new URL('../../../postgres/init/002_schema.sql', import.meta.url));
const ADMIN_SCHEMA_PATH = fileURLToPath(new URL('../../sql/001_admin.sql', import.meta.url));
const ADMIN_V15_SCHEMA_PATH = fileURLToPath(new URL('../../sql/002_v15.sql', import.meta.url));
const ADMIN_EXAM_SCHEMA_PATH = fileURLToPath(new URL('../../sql/003_exam.sql', import.meta.url));
const ADMIN_TELEMETRY_SCHEMA_PATH = fileURLToPath(new URL('../../sql/004_telemetry.sql', import.meta.url));
const ADMIN_OTA_APPVER_SCHEMA_PATH = fileURLToPath(new URL('../../sql/005_ota_appver.sql', import.meta.url));
const ADMIN_TELEMETRY_CATEGORIES_SCHEMA_PATH = fileURLToPath(new URL('../../sql/006_telemetry_categories.sql', import.meta.url));
const ADMIN_PARENTS_NICKNAME_SCHEMA_PATH = fileURLToPath(new URL('../../sql/007_parents_nickname.sql', import.meta.url));
const ADMIN_COMMAND_JOBS_OTA_SCHEMA_PATH = fileURLToPath(new URL('../../sql/008_command_jobs_ota_job.sql', import.meta.url));
const ADMIN_REGISTER_RATE_SCHEMA_PATH = fileURLToPath(new URL('../../sql/009_register_rate.sql', import.meta.url));
const ADMIN_EMAIL_AUTH_SCHEMA_PATH = fileURLToPath(new URL('../../sql/010_email_auth.sql', import.meta.url));

/**
 * @param {{withSchema?: boolean}} [options]
 */
export async function createPgliteDb({ withSchema = true } = {}) {
  return createAdapter({ schemaFiles: withSchema ? [CORE_SCHEMA_PATH, ADMIN_SCHEMA_PATH, ADMIN_V15_SCHEMA_PATH, ADMIN_EXAM_SCHEMA_PATH, ADMIN_TELEMETRY_SCHEMA_PATH, ADMIN_OTA_APPVER_SCHEMA_PATH, ADMIN_TELEMETRY_CATEGORIES_SCHEMA_PATH, ADMIN_PARENTS_NICKNAME_SCHEMA_PATH, ADMIN_COMMAND_JOBS_OTA_SCHEMA_PATH, ADMIN_REGISTER_RATE_SCHEMA_PATH, ADMIN_EMAIL_AUTH_SCHEMA_PATH] : [] });
}
