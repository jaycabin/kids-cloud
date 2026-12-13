/**
 * routes/app-version.js — GET /api/app/version（docs/02 v1.8 §6.5，公开 APP 升级查询）。
 * 灰度：bucket = code % 100；published 必选，gray 仅命中灰度桶；强更 = force 或 code < min_version_code。
 */

export function registerAppVersionRoutes(app, deps) {
  const { db } = deps;

  app.get('/api/app/version', async (request, reply) => {
    const query = request.query ?? {};
    const platform = typeof query.platform === 'string' && /^[a-z]{3,16}$/.test(query.platform) ? query.platform : 'android';
    const channel = typeof query.channel === 'string' && /^[a-z]{3,16}$/.test(query.channel) ? query.channel : 'release';
    const currentCode = Number(query.code ?? 0);
    const code = Number.isInteger(currentCode) && currentCode >= 0 ? currentCode : 0;
    const bucket = code % 100;

    const { rows } = await db.query(
      `SELECT * FROM app_versions
        WHERE platform = $1 AND channel = $2 AND status IN ('gray','published') AND version_code > $3
        ORDER BY version_code DESC
        LIMIT 20`,
      [platform, channel, code],
    );
    const latest = rows.find((row) => row.status === 'published' || bucket < row.gray_percent) ?? null;
    if (!latest) {
      return reply.send({ platform, channel, current_code: code, latest: null, request_id: request.id });
    }
    const minVersionCode = Number(latest.min_version_code ?? 0);
    return reply.send({
      platform,
      channel,
      current_code: code,
      latest: {
        version_code: Number(latest.version_code),
        version_name: latest.version_name,
        min_version_code: minVersionCode,
        url: latest.url,
        sha256: latest.sha256,
        size_bytes: latest.size_bytes === null ? null : Number(latest.size_bytes),
        changelog: latest.changelog,
        force: Boolean(latest.force) || code < minVersionCode,
        published_at: latest.published_at instanceof Date ? latest.published_at.toISOString() : latest.published_at,
      },
      request_id: request.id,
    });
  });
}
