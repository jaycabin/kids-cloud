/**
 * routes/health.js — P7 GET /healthz（契约 §6.2 P7）。
 * DB ping 失败返回 503，供 compose healthcheck 与外部探针使用；不带任何敏感信息。
 */

export function registerHealthRoutes(app, deps) {
  const { config, db } = deps;

  app.get('/healthz', async (request, reply) => {
    const dbOk = await db.ping();
    return reply.code(dbOk ? 200 : 503).send({
      status: dbOk ? 'ok' : 'error',
      db: dbOk ? 'ok' : 'error',
      version: config.serviceVersion,
      request_id: request.id,
    });
  });
}
