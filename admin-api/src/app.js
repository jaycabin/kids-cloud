/**
 * app.js — admin-api 应用工厂（依赖注入；不监听端口、不创建真实外部连接）。
 *
 * 约定（docs/14 §5）：成功 {ok:true,...}；错误 {ok:false,error:{code,message?},request_id}。
 * 认证：cookie JWT + CSRF（写方法）+ token_version；RBAC 由各路由 preHandler/权限断言执行。
 */

import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { pino } from 'pino';

import { createAudit } from './audit.js';
import { createAuth, createLoginLimiter, createTokenService } from './auth.js';
import { createDbService } from './db.js';
import { AppError } from './errors.js';
import { registerActivationCodeRoutes } from './routes/activation-codes.js';
import { registerAlertRoutes } from './routes/alerts.js';
import { registerAuditRoutes } from './routes/audit.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerContentRoutes } from './routes/content.js';
import { registerDeviceRoutes } from './routes/devices.js';
import { registerQuestionBankRoutes } from './routes/exam-question-bank.js';
import { registerExamRecordsRoutes } from './routes/exam-records.js';
import { registerT50bRoutes } from './routes/t50b.js';
import { registerSettingsEmailRoutes } from './routes/settings-email.js';
import { createSmtpService } from './services/smtp.js';
import { registerExamTemplateRoutes } from './routes/exam-templates.js';
import { registerFirmwareRoutes } from './routes/firmware.js';
import { registerHeartbeatRoutes } from './routes/heartbeat.js';
import { registerOtaJobRoutes } from './routes/ota-jobs.js';
import { registerTicketRoutes } from './routes/tickets.js';
import { registerFamilyRoutes } from './routes/families.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerOperatorRoutes } from './routes/operators.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerServiceRoutes } from './routes/service.js';
import { warmUpDummyHash } from './security/hash.js';

export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const WRITE_METHODS = new Set(['POST', 'PATCH', 'DELETE', 'PUT']);

function sanitizeRequestId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return REQUEST_ID_RE.test(trimmed) ? trimmed : null;
}

export function buildLoggerOptions(config) {
  return {
    level: config.logLevel,
    base: { service: 'admin-api', version: config.serviceVersion, env: config.nodeEnv },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-admin-csrf"]',
        'password',
        '*.password',
        'body.password',
        'csrf',
        '*.csrf',
      ],
      censor: '[redacted]',
    },
  };
}

export function createLogger(config) {
  return pino(buildLoggerOptions(config));
}

/**
 * 构建 Fastify 应用（不监听；测试用 app.inject）。
 * @param {{config: object, db: object, commandPublisher: object, logger?: object}} deps
 */
export async function buildApp({ config, db, commandPublisher, logger, smtpTransportFactory = null } = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('buildApp requires config');
  if (!db || typeof db.query !== 'function') throw new TypeError('buildApp requires db implementing query(text, params)');
  if (!commandPublisher || typeof commandPublisher.publish !== 'function' || typeof commandPublisher.kickUsername !== 'function') {
    throw new TypeError('buildApp requires commandPublisher implementing publish()/kickUsername()');
  }

  const app = Fastify({
    ...(logger ? { loggerInstance: logger } : { logger: buildLoggerOptions(config) }),
    bodyLimit: 256 * 1024,
    // 显式管理 HEAD：static.js 同时注册 GET/HEAD；关闭自动 HEAD 暴露避免重复路由（Fastify 5 默认 true）
    exposeHeadRoutes: false,
    genReqId: (request) => sanitizeRequestId(request.headers['x-request-id']) ?? randomUUID(),
    trustProxy: config.trustProxy,
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    // Origin 校验（生产 ADMIN_ALLOWED_ORIGIN）：写请求若带 Origin 必须同源
    if (config.allowedOrigin && WRITE_METHODS.has(request.method) && request.url.startsWith('/api/admin/')) {
      const origin = request.headers.origin;
      if (typeof origin === 'string' && origin.length > 0) {
        let originHost = null;
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = null;
        }
        let allowedHost = null;
        try {
          allowedHost = new URL(config.allowedOrigin).host;
        } catch {
          allowedHost = config.allowedOrigin;
        }
        if (!originHost || originHost !== allowedHost) {
          throw new AppError(403, 'origin_not_allowed');
        }
      }
    }
  });

  if (config.logHttp) {
    app.addHook('onResponse', async (request, reply) => {
      if (!request.url.startsWith('/api/')) return;
      request.log.info(
        {
          event: 'http.request',
          method: request.method,
          route: (request.routeOptions && request.routeOptions.url) || request.url,
          status_code: reply.statusCode,
          duration_ms: Math.round(reply.elapsedTime || 0),
          request_id: request.id,
        },
        'request completed',
      );
    });
  }

  const dbService = createDbService(db);
  const tokens = createTokenService({ secret: config.jwtSecret, ttlHours: config.sessionTtlHours });
  const limiter = createLoginLimiter(dbService);
  const audit = createAudit(dbService, app.log);
  const auth = createAuth({ config, db: dbService, tokens, limiter, logger: app.log });
  // 预热 dummy argon2：不存在用户的登录也等耗时（防枚举）
  await warmUpDummyHash();

  const smtpService = createSmtpService({ config, db: dbService, logger: app.log, transportFactory: smtpTransportFactory });
  const deps = { config, db: dbService, auth, tokens, limiter, audit, commandPublisher, smtpService, logger: app.log };
  registerHealthRoutes(app, deps);
  registerAuthRoutes(app, deps);
  registerDashboardRoutes(app, deps);
  registerDeviceRoutes(app, deps);
  registerFamilyRoutes(app, deps);
  registerServiceRoutes(app, deps);
  registerOrderRoutes(app, deps);
  registerActivationCodeRoutes(app, deps);
  registerAlertRoutes(app, deps);
  registerAuditRoutes(app, deps);
  registerOperatorRoutes(app, deps);
  // V1.5（docs/15）
  registerFirmwareRoutes(app, deps);
  registerOtaJobRoutes(app, deps);
  registerContentRoutes(app, deps);
  registerTicketRoutes(app, deps);
  registerHeartbeatRoutes(app, deps);
  // V1.8（docs/02 §6.5 / docs/16 §4.6）
  registerQuestionBankRoutes(app, deps);
  registerExamTemplateRoutes(app, deps);
  registerExamRecordsRoutes(app, deps);
  registerT50bRoutes(app, deps);
  registerSettingsEmailRoutes(app, deps);

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ ok: false, error: { code: 'not_found' }, request_id: request.id });
    }
    return reply.code(404).type('text/plain; charset=utf-8').send('not found');
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      if (error.headers) {
        for (const [name, value] of Object.entries(error.headers)) reply.header(name, value);
      }
      const body = { ok: false, error: { code: error.code }, request_id: request.id };
      if (error.expose && error.message && error.message !== error.code) body.error.message = error.message;
      if (error.statusCode >= 500) {
        request.log.error({ event: 'http.error', status: error.statusCode, code: error.code, request_id: request.id }, 'request failed');
      }
      return reply.code(error.statusCode).send(body);
    }
    if (error && error.isDbError) {
      request.log.error(
        { event: 'http.error', status: 503, code: 'service_unavailable', err: error.causeCode || error.name, request_id: request.id },
        'database unavailable (fail-closed)',
      );
      return reply.code(503).send({ ok: false, error: { code: 'service_unavailable' }, request_id: request.id });
    }
    const statusCode = Number.isInteger(error && error.statusCode) ? error.statusCode : 500;
    if (statusCode === 413) {
      return reply.code(413).send({ ok: false, error: { code: 'payload_too_large' }, request_id: request.id });
    }
    if (statusCode >= 400 && statusCode < 500) {
      const code = (error && error.code) || 'invalid_request';
      request.log.info({ event: 'http.error', status: statusCode, code, request_id: request.id }, 'request rejected');
      return reply.code(statusCode).send({
        ok: false,
        error: { code: code === 'FST_ERR_CTP_INVALID_JSON_BODY' ? 'invalid_json' : 'invalid_request' },
        request_id: request.id,
      });
    }
    request.log.error(
      { event: 'http.error', status: 500, code: 'internal_error', err: error && error.name, request_id: request.id },
      'unhandled error',
    );
    return reply.code(500).send({ ok: false, error: { code: 'internal_error' }, request_id: request.id });
  });

  app.addHook('onClose', async () => {
    await dbService.close();
  });

  return app;
}
