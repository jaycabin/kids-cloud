/**
 * config.js — admin-api 环境变量解析与启动期校验（docs/14 §8）。
 * 原则：快速失败；错误信息只含变量名不含密钥值；所有阈值显式化。
 * 与 bind-api 同库：DB 连接支持 ADMIN_DB_URL 或 PG_xxx / DB_xxx 分项。
 */

import { createHash } from 'node:crypto';

import { z } from 'zod';

import { ConfigError } from './errors.js';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  ADMIN_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  ADMIN_HOST: z.string().min(1).default('127.0.0.1'),
  SERVICE_VERSION: z.string().min(1).max(64).default('0.1.0'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  ADMIN_LOG_HTTP: z.string().default('false'),
  /** nginx → admin-api 的代理信任（生产填 edge 网段；默认 false 不信任 XFF）。 */
  ADMIN_TRUST_PROXY: z.string().default('false'),
  /** 静态站点目录（默认由 index.js 计算为仓库根/admin-web）。 */
  ADMIN_STATIC_DIR: z.string().min(1).optional(),
  /** 数据库驱动：pg（生产默认）| pglite（本地 dev/验收，无需 postgres）。 */
  ADMIN_DB_DRIVER: z.enum(['pg', 'pglite']).default('pg'),
  /** PGlite 持久化目录（可选；缺省内存库，进程退出即丢）。 */
  ADMIN_PGLITE_DATA_DIR: z.string().min(1).optional(),
  /** 启动时写入种子数据（本地 dev 用；生产默认关闭）。 */
  ADMIN_SEED: z.string().default('false'),
  ADMIN_SEED_PASSWORD: z.string().min(6).max(128).optional(),

  ADMIN_JWT_SECRET: z.string().min(32),
  /** SMTP 密码加密 key（base64 32B；缺省仅非生产从 ADMIN_JWT_SECRET 派生，见 docs/31）。 */
  SMTP_CONFIG_KEY: z.string().optional(),
  ADMIN_SESSION_TTL_HOURS: z.coerce.number().min(1).max(168).default(12),
  ADMIN_COOKIE_SECURE: z.string().default('false'),
  ADMIN_ALLOWED_ORIGIN: z.string().optional(),

  ADMIN_DB_URL: z.string().min(1).optional(),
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
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  ADMIN_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
  ADMIN_DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),

  ADMIN_LOGIN_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  ADMIN_LOGIN_MAX_FAILS: z.coerce.number().int().min(1).max(100).default(5),
  ADMIN_LOGIN_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),

  /** 设备心跳接口 token（POST /api/admin/internal/heartbeat，x-heartbeat-token）；未配置则接口 404。 */
  ADMIN_HEARTBEAT_TOKEN: z.string().min(16).max(256).optional(),
  /** TOTP otpauth:// 的 issuer（展示名）。 */
  ADMIN_TOTP_ISSUER: z.string().min(1).max(64).default('kids-cloud-admin'),

  ADMIN_EMQX_API_URL: z.string().optional(),
  ADMIN_EMQX_API_KEY: z.string().optional(),
  ADMIN_EMQX_API_SECRET: z.string().optional(),
  ADMIN_EMQX_TIMEOUT_MS: z.coerce.number().int().min(100).max(10000).default(2000),
  ADMIN_EMQX_USERNAME_PREFIX: z.string().default('dev:'),
});

const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off', '']);

function parseBoolean(value, name, issues) {
  const normalized = String(value).trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  issues.push(`${name} must be a boolean (true/false)`);
  return false;
}

function parseTrustProxy(value, issues) {
  const normalized = String(value).trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  const parts = String(value)
    .split(/[\s,]+/)
    .filter((part) => part.length > 0);
  if (parts.length === 1 && /^\d{1,2}$/.test(parts[0])) return Number(parts[0]);
  if (parts.length === 0) {
    issues.push('ADMIN_TRUST_PROXY must be false, true, a hop count, or an IP/CIDR list');
    return false;
  }
  return parts;
}

function buildPgConfig(env, issues, driver) {
  if (driver === 'pglite') {
    // pglite 模式不使用 pg 连接池；仅保留占位（不影响启动）
    return { host: 'pglite', port: 0, database: 'pglite', user: 'pglite', password: '', max: 1, connectionTimeoutMillis: 1000, idleTimeoutMillis: 1000 };
  }
  if (env.ADMIN_DB_URL) {
    return {
      connectionString: env.ADMIN_DB_URL,
      max: env.DB_POOL_MAX,
      connectionTimeoutMillis: env.ADMIN_DB_CONNECTION_TIMEOUT_MS,
      idleTimeoutMillis: 30000,
    };
  }
  const password = env.DB_APP_PASSWORD || env.DB_PASSWORD || '';
  if (password.length === 0) {
    issues.push('DB_APP_PASSWORD (or DB_PASSWORD / ADMIN_DB_URL) is required');
  }
  return {
    host: env.PG_HOST || env.DB_HOST || 'postgres',
    port: env.PG_PORT || env.DB_PORT || 5432,
    database: env.PG_DATABASE || env.DB_NAME || 'kids',
    user: env.PG_APP_USER || env.DB_USER || 'kids_app',
    password,
    max: env.DB_POOL_MAX,
    connectionTimeoutMillis: env.ADMIN_DB_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: 30000,
  };
}

function buildEmqxConfig(env, issues) {
  const nonEmpty = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);
  const url = nonEmpty(env.ADMIN_EMQX_API_URL);
  const key = nonEmpty(env.ADMIN_EMQX_API_KEY);
  const secret = nonEmpty(env.ADMIN_EMQX_API_SECRET);
  if ((key && !secret) || (!key && secret)) {
    issues.push('ADMIN_EMQX_API_KEY and ADMIN_EMQX_API_SECRET must be configured together');
  }
  if ((key || secret) && !url) {
    issues.push('ADMIN_EMQX_API_URL is required when EMQX API credentials are set');
  }
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        issues.push('ADMIN_EMQX_API_URL must be an http(s) URL');
      }
    } catch {
      issues.push('ADMIN_EMQX_API_URL must be a valid URL');
    }
  }
  const enabled = Boolean(url && key && secret);
  return {
    enabled,
    url: enabled ? url.replace(/\/+$/, '') : null,
    key: enabled ? key : null,
    secret: enabled ? secret : null,
    timeoutMs: env.ADMIN_EMQX_TIMEOUT_MS,
    usernamePrefix: env.ADMIN_EMQX_USERNAME_PREFIX,
  };
}

/**
 * @param {Record<string, string|undefined>} env
 */
export function loadConfig(env = process.env) {
  let smtpConfigKey = null;
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`);
    throw new ConfigError(issues);
  }
  const issues = [];
  const pg = buildPgConfig(parsed.data, issues, parsed.data.ADMIN_DB_DRIVER);
  const emqx = buildEmqxConfig(parsed.data, issues);
  const trustProxy = parseTrustProxy(parsed.data.ADMIN_TRUST_PROXY, issues);
  const cookieSecure = parseBoolean(parsed.data.ADMIN_COOKIE_SECURE, 'ADMIN_COOKIE_SECURE', issues);
  const seedOnStart = parseBoolean(parsed.data.ADMIN_SEED, 'ADMIN_SEED', issues);
  if (parsed.data.ADMIN_DB_DRIVER === 'pglite' && parsed.data.NODE_ENV === 'production') {
    issues.push('ADMIN_DB_DRIVER=pglite is a local dev driver and must not be used with NODE_ENV=production');
  }
  // SMTP 配置加密 key：优先 SMTP_CONFIG_KEY（base64 32B）；非生产缺省从 ADMIN_JWT_SECRET 派生。
  // 生产未配置不阻断启动（SMTP 可选），但保存/测试 SMTP 配置会明确返回 503。
  if (process.env.SMTP_CONFIG_KEY || env.SMTP_CONFIG_KEY) {
    const rawKey = env.SMTP_CONFIG_KEY ?? process.env.SMTP_CONFIG_KEY;
    try {
      const key = Buffer.from(rawKey, 'base64');
      if (key.length !== 32) issues.push('SMTP_CONFIG_KEY must be base64-encoded 32 bytes');
      else smtpConfigKey = key;
    } catch {
      issues.push('SMTP_CONFIG_KEY must be base64-encoded 32 bytes');
    }
  } else if (parsed.data.NODE_ENV !== 'production') {
    smtpConfigKey = createHash('sha256').update(parsed.data.ADMIN_JWT_SECRET, 'utf8').digest();
  }

  if (issues.length > 0) throw new ConfigError(issues);

  const minutesToSeconds = (minutes) => minutes * 60;
  return Object.freeze({
    nodeEnv: parsed.data.NODE_ENV,
    isProduction: parsed.data.NODE_ENV === 'production',
    host: parsed.data.ADMIN_HOST,
    port: parsed.data.ADMIN_PORT,
    serviceVersion: parsed.data.SERVICE_VERSION,
    logLevel: parsed.data.LOG_LEVEL,
    logHttp: String(parsed.data.ADMIN_LOG_HTTP).trim().toLowerCase() === 'true',
    trustProxy,
    staticDir: parsed.data.ADMIN_STATIC_DIR ?? null,
    dbDriver: parsed.data.ADMIN_DB_DRIVER,
    pgliteDataDir: parsed.data.ADMIN_PGLITE_DATA_DIR ?? null,
    seedOnStart,
    seedAdminPassword: parsed.data.ADMIN_SEED_PASSWORD ?? null,

    jwtSecret: parsed.data.ADMIN_JWT_SECRET,
    smtpConfigKey,
    sessionTtlHours: parsed.data.ADMIN_SESSION_TTL_HOURS,
    cookieSecure,
    allowedOrigin: parsed.data.ADMIN_ALLOWED_ORIGIN ?? null,

    pg,
    statementTimeoutMs: parsed.data.ADMIN_DB_STATEMENT_TIMEOUT_MS,
    pgConnectionTimeoutMs: parsed.data.ADMIN_DB_CONNECTION_TIMEOUT_MS,

    loginLock: Object.freeze({
      windowSeconds: minutesToSeconds(parsed.data.ADMIN_LOGIN_WINDOW_MINUTES),
      maxFails: parsed.data.ADMIN_LOGIN_MAX_FAILS,
      lockSeconds: minutesToSeconds(parsed.data.ADMIN_LOGIN_LOCK_MINUTES),
    }),

    emqx,
    heartbeatToken: parsed.data.ADMIN_HEARTBEAT_TOKEN ?? null,
    totpIssuer: parsed.data.ADMIN_TOTP_ISSUER,
  });
}
