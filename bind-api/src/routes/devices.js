/**
 * routes/devices.js — P4 GET /api/devices（契约 §6.2）。
 * 授权模型：owner_user 优先；device_members 为「一台设备多家长」预留（MVP 不写入）。
 */

export function registerDeviceRoutes(app, deps) {
  const { db } = deps;

  app.get('/api/devices', { preHandler: deps.requireParent }, async (request, reply) => {
    const userId = request.parent.userId;
    const { rows } = await db.query(
      `SELECT d.device_id,
              d.display_name,
              d.bound_at,
              CASE WHEN d.owner_user = $1 THEN 'owner' ELSE 'member' END AS role,
              (COALESCE(meta.online, false) AND meta.last_seen_at > now() - interval '5 minutes') AS online,
              meta.last_seen_at
         FROM devices d
         LEFT JOIN device_members m ON m.device_id = d.device_id AND m.user_id = $1
         LEFT JOIN devices_admin_meta meta ON meta.device_id = d.device_id
        WHERE d.owner_user = $1 OR m.user_id IS NOT NULL
        ORDER BY d.bound_at DESC NULLS LAST, d.device_id ASC`,
      [userId],
    );
    return reply.send({
      devices: rows.map((row) => ({
        device_id: row.device_id,
        display_name: row.display_name,
        bound_at: row.bound_at ? row.bound_at.toISOString() : null,
        role: row.role,
        online: row.online === true,
        last_seen_at: row.last_seen_at ? row.last_seen_at.toISOString() : null,
      })),
      request_id: request.id,
    });
  });
}
