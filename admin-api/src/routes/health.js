/**
 * routes/health.js — 健康检查（无认证；docs/14 §9.5：无 DB 时 degraded/503 而非崩溃）。
 * GET /api/admin/health 与 GET /healthz（infra/探针）同一实现。
 */

export function registerHealthRoutes(app, deps) {
  const { config, db } = deps;

  async function health(request, reply) {
    const dbOk = await db.ping();
    if (!dbOk) {
      return reply.code(503).send({
        ok: false,
        status: 'degraded',
        db: 'error',
        version: config.serviceVersion,
        request_id: request.id,
      });
    }
    return reply.send({ ok: true, status: 'ok', db: 'ok', version: config.serviceVersion, request_id: request.id });
  }

  app.get('/api/admin/health', health);
  app.get('/healthz', health);
}
