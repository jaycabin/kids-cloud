/**
 * routes/health.js — exam-api 健康检查（DB ping；无认证，仅内网）。
 */

export function registerHealthRoutes(app, deps) {
  const { db, config } = deps;
  app.get('/api/exam/health', async (request, reply) => {
    const dbOk = await db.ping();
    if (!dbOk) {
      return reply.code(503).send({ ok: false, status: 'degraded', db: 'error', version: config.serviceVersion, request_id: request.id });
    }
    return reply.send({ ok: true, status: 'ok', db: 'ok', version: config.serviceVersion, request_id: request.id });
  });
}
