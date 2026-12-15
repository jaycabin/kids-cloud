/**
 * config.js — 环境变量解析与启动期校验（契约 §8 密钥清单 + §6/§7 参数）。
 * 原则：快速失败、错误信息只含变量名不含值；所有阈值显式化，默认值与契约一致。
 * 环境变量名与 infra-ops 的 compose/.env 对接，见 docs/04 §环境变量。
 */

import { createHash } from 'node:crypto';

import { z } from 'zod';

import { ConfigError } from './errors.js';
import { LOCKOUT_DEFAULTS } from './lockout.js';
import { PASSWORD_POLICY, parseCidrList } from './policy.js';

/** 契约 §6.1：body 上限 16 KiB（不开放环境变量，避免误配放大攻击面）。 */
const BODY_LIMIT = 16 * 1024;

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  SERVICE_VERSION: z.string().min(1).max(64).default('0.1.0'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
  /** false 关闭；true 全信任；否则 IP/CIDR 列表或跳数（默认只信任 edge 网络里的 nginx）。 */
  TRUST_PROXY: z.string().default('172.28.0.0/24'),

  DATABASE_URL: z.string().min(1).optional(),
  // 兼容两套命名：PG_*/DB_APP_PASSWORD 与 compose 使用的 DB_*（见 docs/04 §9）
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
  JWT_TTL_HOURS: z.coerce.number().min(1).max(8760).optional(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(3000),

  API_TOKEN_SECRET: z.string().min(32),
  /** 设备 JWT 签名密钥（T50b；与 exam-api/ingest-worker 共享；缺省回退 API_TOKEN_SECRET）。 */
  DEVICE_JWT_SECRET: z.string().min(32).optional(),
  /** 设备 token 有效期（分钟，契约 30–120）。 */
  DEVICE_TOKEN_TTL_MINUTES: z.coerce.number().int().min(30).max(120).default(60),
  DEVICE_TOKEN_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  DEVICE_TOKEN_MAX_FAILS: z.coerce.number().int().min(1).max(100).default(5),
  DEVICE_TOKEN_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  /** ingest-worker MQTT 内部身份（svc:ingest）密码；未配置则拒绝该身份。 */
  INGEST_MQTT_PASSWORD: z.string().min(16).max(256).optional(),
  TOKEN_TTL_HOURS: z.coerce.number().min(1).max(8760).optional(),
  INTERNAL_TOKEN: z.string().min(32),
  /** SMTP 密码加密 key（base64 32B；缺省仅非生产从 API_TOKEN_SECRET 派生，见 docs/31）。 */
  SMTP_CONFIG_KEY: z.string().optional(),

  MQTT_CALLBACK_ALLOW_CIDR: z.string().min(1).default('172.29.0.0/24'),
  STRICT_DEVICE_CLIENTID: z.string().default('false'),

  EMQX_API_URL: z.string().optional(),
  EMQX_API_KEY: z.string().optional(),
  EMQX_API_SECRET: z.string().optional(),
  EMQX_TIMEOUT_MS: z.coerce.number().int().min(100).max(10000).default(2000),

  LOGIN_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  LOGIN_MAX_FAILS: z.coerce.number().int().min(1).max(100).default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  BIND_DEVICE_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(10),
  BIND_DEVICE_MAX_FAILS: z.coerce.number().int().min(1).max(100).default(5),
  BIND_DEVICE_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
  BIND_USER_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  BIND_USER_MAX_FAILS: z.coerce.number().int().min(1).max(100).default(10),
  BIND_USER_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  /** v1.1 MQTT 撞库锁定（契约未给阈值，按实现默认值，见 docs/04）。 */
  MQTT_AUTH_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(5),
  MQTT_AUTH_MAX_FAILS: z.coerce.number().int().min(1).max(1000).default(10),
  MQTT_AUTH_LOCK_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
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

/** trustProxy: false | true | 跳数 | proxy-addr 可接受的 IP/CIDR 数组。 */
function parseTrustProxy(value, issues) {
  const normalized = String(value).trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  const parts = String(value)
    .split(/[\s,]+/)
    .filter((part) => part.length > 0);
  if (parts.length === 1 && /^\d{1,2}$/.test(parts[0])) return Number(parts[0]);
  if (parts.length === 0) {
    issues.push('TRUST_PROXY must be false, true, a hop count, or an IP/CIDR list');
    return false;
  }
  return parts;
}

function loadEnv(env = process.env) {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`);
    throw new ConfigError(issues);
  }
  return parsed.data;
}

function buildPgConfig(env, issues) {
  if (env.DATABASE_URL) {
    return {
      connectionString: env.DATABASE_URL,
      max: env.DB_POOL_MAX,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
    };
  }
  // compose 使用 DB_*；本地/排障可使用 PG_*（优先 PG_*）
  const password = env.DB_APP_PASSWORD || env.DB_PASSWORD || '';
  if (password.length === 0) {
    issues.push('DB_APP_PASSWORD (or DB_PASSWORD) is required when DATABASE_URL is not set');
  }
  return {
    host: env.PG_HOST || env.DB_HOST || 'postgres',
    port: env.PG_PORT || env.DB_PORT || 5432,
    database: env.PG_DATABASE || env.DB_NAME || 'kids',
    user: env.PG_APP_USER || env.DB_USER || 'kids_app',
    password,
    max: env.DB_POOL_MAX,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  };
}

function buildEmqxConfig(env, issues) {
  const nonEmpty = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : null);
  const url = nonEmpty(env.EMQX_API_URL);
  const key = nonEmpty(env.EMQX_API_KEY);
  const secret = nonEmpty(env.EMQX_API_SECRET);

  // 凭据成对缺失 → 视为未配置，降级为仅告警（compose 默认 EMQX_API_KEY=""）；
  // 只配置一半则视为部署错误，启动快速失败。
  if ((key && !secret) || (!key && secret)) {
    issues.push('EMQX_API_KEY and EMQX_API_SECRET must be configured together');
  }
  if ((key || secret) && !url) {
    issues.push('EMQX_API_URL is required when EMQX API credentials are set');
  }
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        issues.push('EMQX_API_URL must be an http(s) URL');
      }
    } catch {
      issues.push('EMQX_API_URL must be a valid URL');
    }
  }
  const enabled = Boolean(url && key && secret);
  return {
    enabled,
    url: enabled ? url.replace(/\/+$/, '') : null,
    key: enabled ? key : null,
    secret: enabled ? secret : null,
    timeoutMs: env.EMQX_TIMEOUT_MS,
  };
}

/**
 * @param {Record<string, string|undefined>} env
 * @returns {Readonly<object>}
 */
export function loadConfig(env = process.env) {
  const parsed = loadEnv(env);
  const issues = [];

  const cidrResult = parseCidrList(parsed.MQTT_CALLBACK_ALLOW_CIDR);
  if (!cidrResult.ok) issues.push(`MQTT_CALLBACK_ALLOW_CIDR invalid: ${cidrResult.invalid.join(', ')}`);

  if (parsed.API_TOKEN_SECRET === parsed.INTERNAL_TOKEN) {
    issues.push('API_TOKEN_SECRET and INTERNAL_TOKEN must differ');
  }

  // SMTP 配置加密 key：优先 env SMTP_CONFIG_KEY（base64 32B）；非生产缺省从 API_TOKEN_SECRET 派生（仅 dev/test）。
  // 生产未配置 → 不启动失败（SMTP 可选），但写/读 SMTP 配置的接口会明确返回 503。
  let smtpConfigKey = null;
  if (parsed.SMTP_CONFIG_KEY) {
    try {
      const key = Buffer.from(parsed.SMTP_CONFIG_KEY, 'base64');
      if (key.length !== 32) issues.push('SMTP_CONFIG_KEY must be base64-encoded 32 bytes');
      else smtpConfigKey = key;
    } catch {
      issues.push('SMTP_CONFIG_KEY must be base64-encoded 32 bytes');
    }
  } else if (parsed.NODE_ENV !== 'production') {
    smtpConfigKey = createHash('sha256').update(parsed.API_TOKEN_SECRET, 'utf8').digest();
  }

  const pg = buildPgConfig(parsed, issues);
  const emqx = buildEmqxConfig(parsed, issues);
  const tokenTtlHours = parsed.TOKEN_TTL_HOURS ?? parsed.JWT_TTL_HOURS ?? 168;
  const strictDeviceClientId = parseBoolean(parsed.STRICT_DEVICE_CLIENTID, 'STRICT_DEVICE_CLIENTID', issues);
  const trustProxy = parseTrustProxy(parsed.TRUST_PROXY, issues);

  const minutesToSeconds = (minutes) => minutes * 60;
  const lockoutPolicies = Object.freeze({
    login: Object.freeze({
      windowSeconds: minutesToSeconds(parsed.LOGIN_WINDOW_MINUTES),
      maxFails: parsed.LOGIN_MAX_FAILS,
      lockSeconds: minutesToSeconds(parsed.LOGIN_LOCK_MINUTES),
    }),
    bindDevice: Object.freeze({
      windowSeconds: minutesToSeconds(parsed.BIND_DEVICE_WINDOW_MINUTES),
      maxFails: parsed.BIND_DEVICE_MAX_FAILS,
      lockSeconds: minutesToSeconds(parsed.BIND_DEVICE_LOCK_MINUTES),
    }),
    bindUser: Object.freeze({
      windowSeconds: minutesToSeconds(parsed.BIND_USER_WINDOW_MINUTES),
      maxFails: parsed.BIND_USER_MAX_FAILS,
      lockSeconds: minutesToSeconds(parsed.BIND_USER_LOCK_MINUTES),
    }),
    /** v1.1 MQTT 撞库锁定（subject = username|peerhost）。 */
    mqttAuth: Object.freeze({
      windowSeconds: minutesToSeconds(parsed.MQTT_AUTH_WINDOW_MINUTES),
      maxFails: parsed.MQTT_AUTH_MAX_FAILS,
      lockSeconds: minutesToSeconds(parsed.MQTT_AUTH_LOCK_MINUTES),
    }),
    /** 仅观测模式（永不锁定），保留 auth_failures.scope=mqtt 的扩展位。 */
    mqttObserveOnly: LOCKOUT_DEFAULTS.mqtt,
  });

  if (issues.length > 0) throw new ConfigError(issues);

  const config = {
    nodeEnv: parsed.NODE_ENV,
    isProduction: parsed.NODE_ENV === 'production',
    host: parsed.HOST,
    port: parsed.PORT,
    serviceVersion: parsed.SERVICE_VERSION,
    logLevel: parsed.LOG_LEVEL,
    bodyLimit: BODY_LIMIT,
    trustProxy,

    pg,
    statementTimeoutMs: parsed.DB_STATEMENT_TIMEOUT_MS,

    apiTokenSecret: parsed.API_TOKEN_SECRET,
    deviceJwtSecret: parsed.DEVICE_JWT_SECRET ?? parsed.API_TOKEN_SECRET,
    deviceToken: Object.freeze({
      ttlMinutes: parsed.DEVICE_TOKEN_TTL_MINUTES,
      windowSeconds: parsed.DEVICE_TOKEN_WINDOW_MINUTES * 60,
      maxFails: parsed.DEVICE_TOKEN_MAX_FAILS,
      lockSeconds: parsed.DEVICE_TOKEN_LOCK_MINUTES * 60,
    }),
    ingestMqttPassword: parsed.INGEST_MQTT_PASSWORD ?? null,
    tokenTtlHours,
    internalToken: parsed.INTERNAL_TOKEN,
    smtpConfigKey,

    mqttAllowCidrs: cidrResult.cidrs,
    strictDeviceClientId,
    emqx,

    lockoutPolicies,
    passwordPolicy: { minLength: PASSWORD_POLICY.minLength, maxLength: PASSWORD_POLICY.maxLength },
  };

  return Object.freeze(config);
}
