/**
 * app.js — exam-api 应用工厂（Fastify；依赖注入 db/config/logger，不监听端口）。
 * 错误格式遵循 docs/02 v1.8 §6.1：{error, message?, request_id}。
 */

import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { pino } from 'pino';

import { createDeviceAuth } from './auth.js';
import { AppError } from './db.js';
import { registerExamRoutes } from './routes/exam.js';
import { registerHealthRoutes } from './routes/health.js';

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function buildLoggerOptions(config) {
  return {
    level: config.logLevel,
    base: { service: 'exam-api', version: config.serviceVersion, env: config.nodeEnv },
    redact: { paths: ['req.headers.authorization', 'req.headers.cookie', '*.paper_token', '*.answers_cipher.key'], censor: '[redacted]' },
  };
}

export function createLogger(config) {
  return pino(buildLoggerOptions(config));
}

/**
 * @param {{config: object, db: object, logger?: object}} deps
 */
export async function buildApp({ config, db, logger } = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('buildApp requires config');
  if (!db || typeof db.query !== 'function') throw new TypeError('buildApp requires db with query()/ping()');
  const app = Fastify({
    ...(logger ? { loggerInstance: logger } : { logger: buildLoggerOptions(config) }),
    bodyLimit: 64 * 1024,
    trustProxy: config.trustProxy,
    genReqId: (request) => {
      const raw = request.headers['x-request-id'];
      return typeof raw === 'string' && REQUEST_ID_RE.test(raw.trim()) ? raw.trim() : randomUUID();
    },
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  const deviceAuth = createDeviceAuth({ secret: config.deviceJwtSecret, db, audience: 'exam-api', rateLimitPerMinute: config.rateLimitPerMinute });
  const deps = { config, db, deviceAuth, logger: app.log };
  registerHealthRoutes(app, deps);
  registerExamRoutes(app, deps);

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'not_found', request_id: request.id });
    }
    return reply.code(404).type('text/plain; charset=utf-8').send('not found');
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      if (error.headers) for (const [name, value] of Object.entries(error.headers)) reply.header(name, value);
      const body = { error: error.code, request_id: request.id };
      if (error.messageText) body.message = error.messageText;
      return reply.code(error.statusCode).send(body);
    }
    if (error && error.isDbError) {
      request.log.error({ event: 'http.error', code: 'service_unavailable', request_id: request.id, err: error.causeCode }, 'database unavailable (fail-closed)');
      return reply.code(503).send({ error: 'service_unavailable', request_id: request.id });
    }
    const statusCode = Number.isInteger(error && error.statusCode) ? error.statusCode : 500;
    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: 'invalid_request', request_id: request.id });
    }
    request.log.error({ event: 'http.error', code: 'internal_error', request_id: request.id, err: error && error.name }, 'unhandled error');
    return reply.code(500).send({ error: 'internal_error', request_id: request.id });
  });

  app.addHook('onClose', async () => {
    await db.close();
  });

  return app;
}
