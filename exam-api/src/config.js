/**
 * config.js — exam-api 环境变量（内网服务；docs/02 v1.8 §6.5）。
 * 设备 JWT 与 bind-api 共享：优先 DEVICE_JWT_SECRET，回退 API_TOKEN_SECRET（≥32B）。
 */

import { z } from 'zod';

export class ConfigError extends Error {
  constructor(issues) {
    super(`invalid configuration: ${issues.join('; ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  EXAM_HOST: z.string().min(1).default('127.0.0.1'),
  EXAM_PORT: z.coerce.number().int().min(1).max(65535).default(3002),
  SERVICE_VERSION: z.string().min(1).max(64).default('0.1.0'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  EXAM_TRUST_PROXY: z.string().default('false'),

  DEVICE_JWT_SECRET: z.string().min(32).optional(),
  API_TOKEN_SECRET: z.string().min(32).optional(),

  EXAM_DB_DRIVER: z.enum(['pg', 'pglite']).default('pg'),
  EXAM_PGLITE_DATA_DIR: z.string().min(1).optional(),
  EXAM_DB_URL: z.string().min(1).optional(),
  PG_HOST: z.string().min(1).optional(),
  PG_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  PG_DATABASE: z.string().min(1).optional(),
  PG_APP_USER: z.string().min(1).optional(),
  DB_APP_PASSWORD: z.string().optional(),
  DB_HOST: z.string().min(1).optional(),
  DB_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  DB_NAME: z.string().min(1).optional(),
  DB_USER: z.string().min(1).optional(),
  DB_PASSWORD: z.string().optional(),
  EXAM_DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  EXAM_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(5000),

  /** paper_token 额外有效期（超过答题时长的部分），秒。 */
  EXAM_PAPER_TTL_EXTRA_SECONDS: z.coerce.number().int().min(0).max(3600).default(300),
  /** 每设备每分钟请求上限（设备 JWT 接口）。 */
  EXAM_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(60),
  EXAM_SEED: z.string().default('false'),
});

function parseBoolean(value, name, issues) {
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off', ''].includes(normalized)) return false;
  issues.push(`${name} must be a boolean`);
  return false;
}

function buildDbConfig(env, issues) {
  if (env.EXAM_DB_DRIVER === 'pglite') {
    return { connectionString: null };
  }
  if (env.EXAM_DB_URL) {
    return {
      connectionString: env.EXAM_DB_URL,
      max: env.EXAM_DB_POOL_MAX,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
    };
  }
  const password = env.DB_APP_PASSWORD || env.DB_PASSWORD || '';
  if (!password) issues.push('DB_APP_PASSWORD (or DB_PASSWORD / EXAM_DB_URL) is required');
  return {
    host: env.PG_HOST || env.DB_HOST || 'postgres',
    port: env.PG_PORT || env.DB_PORT || 5432,
    database: env.PG_DATABASE || env.DB_NAME || 'kids',
    user: env.PG_APP_USER || env.DB_USER || 'kids_app',
    password,
    max: env.EXAM_DB_POOL_MAX,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  };
}

export function loadConfig(env = process.env) {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`));
  }
  const issues = [];
  const data = parsed.data;
  const deviceJwtSecret = data.DEVICE_JWT_SECRET ?? data.API_TOKEN_SECRET ?? null;
  if (!deviceJwtSecret) issues.push('DEVICE_JWT_SECRET (or API_TOKEN_SECRET) with >=32 bytes is required');
  if (data.EXAM_DB_DRIVER === 'pglite' && data.NODE_ENV === 'production') {
    issues.push('EXAM_DB_DRIVER=pglite is a local dev driver and must not be used with NODE_ENV=production');
  }
  const trustProxyRaw = String(data.EXAM_TRUST_PROXY).trim().toLowerCase();
  const trustProxy = ['true', '1', 'yes', 'on'].includes(trustProxyRaw) ? true : ['false', '0', 'no', 'off', ''].includes(trustProxyRaw) ? false : data.EXAM_TRUST_PROXY;
  const seedOnStart = parseBoolean(data.EXAM_SEED, 'EXAM_SEED', issues);
  const db = buildDbConfig(data, issues);
  if (issues.length > 0) throw new ConfigError(issues);
  return Object.freeze({
    nodeEnv: data.NODE_ENV,
    host: data.EXAM_HOST,
    port: data.EXAM_PORT,
    serviceVersion: data.SERVICE_VERSION,
    logLevel: data.LOG_LEVEL,
    trustProxy,
    deviceJwtSecret,
    dbDriver: data.EXAM_DB_DRIVER,
    pgliteDataDir: data.EXAM_PGLITE_DATA_DIR ?? null,
    db,
    statementTimeoutMs: data.EXAM_DB_STATEMENT_TIMEOUT_MS,
    paperTtlExtraSeconds: data.EXAM_PAPER_TTL_EXTRA_SECONDS,
    rateLimitPerMinute: data.EXAM_RATE_LIMIT_PER_MINUTE,
    seedOnStart,
  });
}
