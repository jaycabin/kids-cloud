/**
 * app.js — Fastify 应用工厂（依赖注入入口，不监听端口）。
 *
 * 依赖注入重构（docs/04 §1/§6）：
 *   buildApp({ config, db, emqxClient, logger })
 *     config      loadConfig() 产物（不可变）
 *     db          数据库适配器：query/connect/close（生产 = createDb 的 pg Pool 适配器；
 *                 测试 = PGlite 适配器），在内部经 createDbService 补齐事务/探活门面
 *     emqxClient  { enabled, kickUsername(username) }（生产 = clients/emqx.js；测试 = 存根）
 *     logger      可选 pino 实例；缺省时按 config 生成（测试可传 silent logger）
 *
 * 入口 index.js 只负责真实装配（pg Pool / EMQX REST 客户端 / logger / 监听 / 优雅关闭）；
 * 这里不打开网络监听、不创建真实外部连接，便于 fastify.inject 集成测试。
 *
 * 安全约定：
 *   - 5xx 响应不泄堆栈/DB 细节；日志禁止密码/token 明文（logger.redact 双保险）；
 *   - request_id 回显（x-request-id），成功响应带 request_id（契约 §6.1）；
 *   - bodyLimit 16 KiB、trustProxy 只信任 edge 网络 nginx，/mqtt/* 永不使用代理头；
 *   - app.close() 关闭注入的数据库（onClose），供优雅关闭与测试清理复用。
 */

import { randomUUID } from 'node:crypto';

import Fastify, { LogController } from 'fastify';
import { pino } from 'pino';

import { createAudit } from './audit.js';
import { createRequireInternalToken, createRequireParent } from './authn.js';
import { createDbService } from './db.js';
import { createEmailService } from './email.js';
import { AppError } from './errors.js';
import { createLockoutStore } from './lockout.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBindRoutes } from './routes/bind.js';
import { registerDeviceRoutes } from './routes/devices.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerInternalRoutes } from './routes/internal.js';
import { registerMqttRoutes } from './routes/mqtt.js';
import { registerAppVersionRoutes } from './routes/app-version.js';
import { registerDeviceTokenRoutes } from './routes/device-token.js';
import { registerOtaDeviceRoutes } from './routes/ota-device.js';
import { registerEventRoutes } from './routes/events.js';
import { registerTelemetryRoutes } from './routes/telemetry.js';
import { registerActionRoutes } from './routes/actions.js';
import { warmUpDummyHash } from './security/hash.js';
import { createTokenService } from './security/jwt.js';

export const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** 校验客户端 x-request-id（防日志注入）；非法/缺失返回 null。 */
export function sanitizeRequestId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return REQUEST_ID_RE.test(trimmed) ? trimmed : null;
}

/** 结构化日志配置（pino JSON）；redact 是敏感信息第二道防线。 */
export function buildLoggerOptions(config) {
  return {
    level: config.logLevel,
    base: { service: 'bind-api', version: config.serviceVersion, env: config.nodeEnv },
    // 防御性脱敏：即使未来误把 req/body 传给 logger 也不会泄露凭据
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers["x-internal-token"]',
        'req.headers.cookie',
        'password',
        '*.password',
        '*.old_password',
        '*.new_password',
        '*.mqtt_password',
        'body.password',
        'body.old_password',
        'body.new_password',
      ],
      censor: '[redacted]',
    },
  };
}

/**
 * 创建独立 pino logger（组合根用）。
 * Fastify 之外需要日志的装配件（pg Pool 空闲连接错误、EMQX 客户端）与 app.log 用同一实例。
 */
export function createLogger(config) {
  return pino(buildLoggerOptions(config));
}

/**
 * 组装依赖上下文（DB 门面/审计/JWT/锁定/EMQX 客户端/守卫）。
 * @param {{config: object, db: object, emqxClient: object, logger: object}} deps
 */
export async function createContext({ config, db, emqxClient, logger, commandPublisher = null, emailService = null }) {
  const database = createDbService(db);
  const tokens = createTokenService({ secret: config.apiTokenSecret, ttlHours: config.tokenTtlHours });
  const lockout = createLockoutStore(database);
  const audit = createAudit(database, logger);
  const requireParent = createRequireParent({ db: database, tokens });
  const requireInternalToken = createRequireInternalToken({ internalToken: config.internalToken });
  // 邮箱验证码/SMTP 发信（配置来自 system_settings('smtp')，缓存 30s；测试可注入 fake emailService）
  const mailer = emailService ?? createEmailService({ db: database, config, logger });
  // 预热 dummy argon2 hash：消除「用户不存在」首个请求的额外耗时差（防枚举，契约 §2.2）
  await warmUpDummyHash();
  return {
    config,
    db: database,
    tokens,
    lockout,
    lockoutPolicies: config.lockoutPolicies,
    audit,
    emqx: emqxClient,
    // 命令发布器：生产 = EMQX REST（clients/emqx.js publishCommand）；测试可注入存根；未配置时降级为 pending 由 worker 重试
    commandPublisher: commandPublisher ?? { publish: async () => ({ ok: false, skipped: true, reason: 'command_publisher_unavailable' }) },
    requireParent,
    requireInternalToken,
    emailService: mailer,
    logger,
  };
}

/**
 * 构建 Fastify 应用（不监听端口）。
 *
 * @param {{config: object, db: object, emqxClient: object, logger?: object}} deps
 * @returns {Promise<import('fastify').FastifyInstance>}
 */
export async function buildApp({ config, db, emqxClient, logger, commandPublisher = null, emailService = null } = {}) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('buildApp requires config (loadConfig() output)');
  }
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('buildApp requires db implementing query(text, params)');
  }
  if (!emqxClient || typeof emqxClient.kickUsername !== 'function') {
    throw new TypeError('buildApp requires emqxClient implementing kickUsername(username)');
  }

  const app = Fastify({
    ...(logger ? { loggerInstance: logger } : { logger: buildLoggerOptions(config) }),
    // 回调/探针流量大：关闭 Fastify 内置逐请求日志，改由下方 onResponse 只记录 /api/*
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: config.bodyLimit,
    // 不配置 requestIdHeader，统一在 genReqId 内校验客户端 x-request-id 后回显，防日志注入
    genReqId: (request) => sanitizeRequestId(request.headers['x-request-id']) ?? randomUUID(),
    trustProxy: config.trustProxy,
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // 仅对 /api/* 记一条完成日志（/mqtt/* 各自有结构化日志，/healthz 探针不刷屏）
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

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({ error: 'not_found', request_id: request.id }),
  );

  app.setErrorHandler((error, request, reply) => {
    // 契约 §6.1 统一错误形状；5xx 绝不带 message/stack
    if (error instanceof AppError) {
      if (error.headers) {
        for (const [name, value] of Object.entries(error.headers)) reply.header(name, value);
      }
      if (error.statusCode >= 500) {
        request.log.error(
          { event: 'http.error', status: error.statusCode, code: error.code, request_id: request.id },
          'request failed',
        );
      } else {
        request.log.info(
          { event: 'http.error', status: error.statusCode, code: error.code, request_id: request.id },
          'request rejected',
        );
      }
      const body = { error: error.code, request_id: request.id };
      if (error.expose && error.message && error.message !== error.code) body.message = error.message;
      return reply.code(error.statusCode).send(body);
    }

    if (error && error.isDbError) {
      request.log.error(
        {
          event: 'http.error',
          status: 503,
          code: 'service_unavailable',
          err: error.causeCode || error.name,
          request_id: request.id,
        },
        'database unavailable (fail-closed)',
      );
      return reply.code(503).send({ error: 'service_unavailable', request_id: request.id });
    }

    const statusCode = Number.isInteger(error && error.statusCode) ? error.statusCode : 500;
    if (statusCode === 413) {
      return reply.code(413).send({ error: 'payload_too_large', request_id: request.id });
    }
    if (statusCode >= 400 && statusCode < 500) {
      request.log.warn(
        {
          event: 'http.error',
          status: statusCode,
          code: (error && error.code) || 'invalid_request',
          request_id: request.id,
        },
        'invalid request',
      );
      return reply.code(statusCode).send({ error: 'invalid_request', request_id: request.id });
    }
    request.log.error(
      { event: 'http.error', status: 500, code: 'internal_error', err: error && error.name, request_id: request.id },
      'unhandled error',
    );
    return reply.code(500).send({ error: 'internal_error', request_id: request.id });
  });

  const context = await createContext({ config, db, emqxClient, logger: app.log, commandPublisher, emailService });

  registerHealthRoutes(app, context);
  registerAuthRoutes(app, context);
  registerDeviceRoutes(app, context);
  registerBindRoutes(app, context);
  registerInternalRoutes(app, context);
  registerDeviceTokenRoutes(app, context);
  registerOtaDeviceRoutes(app, context);
  registerActionRoutes(app, context);
  registerEventRoutes(app, context);
  registerTelemetryRoutes(app, context);
  registerAppVersionRoutes(app, context);
  registerMqttRoutes(app, context);

  app.addHook('onClose', async () => {
    if (context.db && typeof context.db.close === 'function') await context.db.close();
  });

  return app;
}
