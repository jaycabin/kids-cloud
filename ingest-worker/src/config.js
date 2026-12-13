/** config.js — ingest-worker 环境配置（生产 pg / 本地 pglite；MQTT 内部身份 svc:ingest）。 */
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['production', 'development', 'test']).default('development'),
  SERVICE_VERSION: z.string().default('0.1.0'),
  LOG_LEVEL: z.string().default('info'),
  INGEST_DB_DRIVER: z.enum(['pg', 'pglite']).default('pg'),
  INGEST_DB_URL: z.string().optional(),
  PG_HOST: z.string().optional(), PG_PORT: z.coerce.number().optional(), PG_DATABASE: z.string().optional(),
  PG_USER: z.string().optional(), PG_PASSWORD: z.string().optional(),
  INGEST_PGLITE_DIR: z.string().optional(),
  INGEST_MQTT_URL: z.string().default('mqtt://mqtt:1883'),
  INGEST_MQTT_USERNAME: z.string().default('svc:ingest'),
  INGEST_MQTT_PASSWORD: z.string().min(16).optional(),
  INGEST_MQTT_CLIENT_ID: z.string().default('svc:ingest-worker'),
  EMQX_API_URL: z.string().optional(),
  EMQX_API_KEY: z.string().optional(),
  EMQX_API_SECRET: z.string().optional(),
  INGEST_PUMP_INTERVAL_MS: z.coerce.number().int().min(500).max(60000).default(5000),
  INGEST_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(3003),
  INGEST_HEALTH_HOST: z.string().default('127.0.0.1'),
});

export function loadConfig(env = process.env) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ');
    throw new Error(`ingest-worker config invalid: ${fields}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production' && c.INGEST_DB_DRIVER === 'pglite') throw new Error('INGEST_DB_DRIVER=pglite is not allowed in production');
  const dbUrl = c.INGEST_DB_URL ?? (c.PG_HOST ? `postgres://${c.PG_USER ?? ''}:${c.PG_PASSWORD ?? ''}@${c.PG_HOST}:${c.PG_PORT ?? 5432}/${c.PG_DATABASE ?? 'kids'}` : undefined);
  if (c.INGEST_DB_DRIVER === 'pg' && !dbUrl) throw new Error('INGEST_DB_URL (or PG_*) required for pg driver');
  return Object.freeze({
    nodeEnv: c.NODE_ENV, serviceVersion: c.SERVICE_VERSION, logLevel: c.LOG_LEVEL,
    dbDriver: c.INGEST_DB_DRIVER, dbUrl, pgliteDir: c.INGEST_PGLITE_DIR,
    mqttUrl: c.INGEST_MQTT_URL, mqttUsername: c.INGEST_MQTT_USERNAME, mqttPassword: c.INGEST_MQTT_PASSWORD ?? null,
    mqttClientId: c.INGEST_MQTT_CLIENT_ID,
    emqxApiUrl: c.EMQX_API_URL ?? null, emqxApiKey: c.EMQX_API_KEY ?? null, emqxApiSecret: c.EMQX_API_SECRET ?? null,
    pumpIntervalMs: c.INGEST_PUMP_INTERVAL_MS, healthPort: c.INGEST_HEALTH_PORT, healthHost: c.INGEST_HEALTH_HOST,
  });
}
