/**
 * routes/heartbeat.js — 设备心跳（docs/15 §2.5）。
 * POST /api/admin/internal/heartbeat，无 cookie 会话；鉴权 header `x-heartbeat-token`
 * （config.heartbeatToken；未配置 → 404；比对常数时间，失败 401）。
 * online=true：last_seen_at=now()；online=false：只置 online=false（保留上次在线时间）。
 * 同时更新 devices.fw_version（提供时）并写审计（action=device.heartbeat，operator=system）。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { timingSafeStringEqual } from '../auth.js';
import { parseBody } from './helpers.js';

export const HEARTBEAT_TOKEN_HEADER = 'x-heartbeat-token';

const heartbeatSchema = z.object({
  device_id: z.string().min(1).max(64),
  fw_version: z.string().min(1).max(64).optional(),
  online: z.boolean(),
});

export function registerHeartbeatRoutes(app, deps) {
  const { config, db, audit, logger } = deps;

  app.post('/api/admin/internal/heartbeat', async (request, reply) => {
    // 未配置：路由表现为不存在（404），避免暴露内部接口
    if (!config.heartbeatToken) throw new AppError(404, 'not_found');
    const provided = request.headers[HEARTBEAT_TOKEN_HEADER];
    if (typeof provided !== 'string' || !timingSafeStringEqual(provided, config.heartbeatToken)) {
      throw new AppError(401, 'unauthorized', { message: 'invalid_heartbeat_token' });
    }
    const body = parseBody(heartbeatSchema, request.body);

    const { rows } = await db.query('SELECT device_id, fw_version FROM devices WHERE device_id = $1', [body.device_id]);
    if (!rows[0]) throw new AppError(404, 'device_not_found');
    const previousFw = rows[0].fw_version;

    if (body.fw_version !== undefined) {
      await db.query('UPDATE devices SET fw_version = $1, updated_at = now() WHERE device_id = $2', [body.fw_version, body.device_id]);
    }
    const meta = await db.query(
      `INSERT INTO devices_admin_meta (device_id, last_seen_at, online, first_seen_at)
       VALUES ($1, CASE WHEN $2 THEN now() ELSE NULL END, $2, CASE WHEN $2 THEN now() ELSE NULL END)
       ON CONFLICT (device_id) DO UPDATE SET
         online = EXCLUDED.online,
         last_seen_at = CASE WHEN EXCLUDED.online THEN now() ELSE devices_admin_meta.last_seen_at END
       RETURNING online, last_seen_at`,
      [body.device_id, body.online],
    );

    await audit.write({
      operatorId: null,
      operatorName: 'system',
      action: 'device.heartbeat',
      targetType: 'device',
      targetId: body.device_id,
      detail: {
        online: body.online,
        fw_version: body.fw_version ?? null,
        previous_fw_version: previousFw,
      },
      ip: request.ip,
      result: 'ok',
    });
    logger.info(
      { event: 'device.heartbeat', device_id: body.device_id, online: body.online, fw_version: body.fw_version ?? null },
      'device heartbeat recorded',
    );
    return reply.send({
      ok: true,
      device_id: body.device_id,
      online: meta.rows[0].online,
      last_seen_at: meta.rows[0].last_seen_at,
      fw_version: body.fw_version ?? previousFw ?? null,
    });
  });
}
