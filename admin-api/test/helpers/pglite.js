/**
 * test/helpers/pglite.js — 测试 PGlite 适配器（复用 src/pglite.js，与 dev 模式同一实现）。
 * 建库顺序与生产一致：postgres/init/002_schema.sql → sql/001_admin.sql → sql/002_v15.sql。
 */

import { fileURLToPath } from 'node:url';

import { createPgliteDb as createAdapter } from '../../src/pglite.js';

const CORE_SCHEMA_PATH = fileURLToPath(new URL('../../../postgres/init/002_schema.sql', import.meta.url));
const ADMIN_SCHEMA_PATH = fileURLToPath(new URL('../../sql/001_admin.sql', import.meta.url));
const ADMIN_V15_SCHEMA_PATH = fileURLToPath(new URL('../../sql/002_v15.sql', import.meta.url));

/**
 * @param {{withSchema?: boolean}} [options]
 */
export async function createPgliteDb({ withSchema = true } = {}) {
  return createAdapter({ schemaFiles: withSchema ? [CORE_SCHEMA_PATH, ADMIN_SCHEMA_PATH, ADMIN_V15_SCHEMA_PATH] : [] });
}
