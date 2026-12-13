/**
 * routes/ota-device.js — GET /api/device/ota/manifest（docs/02 v1.8 §6.5、A32）
 *
 * 设备用 aud=ota 的短时设备 JWT 拉取签名 manifest；只返回该设备被分配的
 * ota_jobs（queued/running）对应的 published 固件，URL 仅来自固件记录（签名 manifest）。
 * 路由器侧仍需 Ed25519 验签/sha256/机型/防降级（不信任本接口）。
 */

import jwt from 'jsonwebtoken';

import { AppError } from '../errors.js';

export function registerOtaDeviceRoutes(app, deps) {
  const { config, db } = deps;

  app.get('/api/device/ota/manifest', async (request) => {
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) throw new AppError(401, 'unauthorized');

    let claims;
    try {
      claims = jwt.verify(token, config.deviceJwtSecret, { algorithms: ['HS256'] });
    } catch {
      throw new AppError(401, 'invalid_token');
    }
    if (claims.scope !== 'device' || claims.aud !== 'ota' || typeof claims.sub !== 'string') {
      throw new AppError(403, 'forbidden');
    }

    const { rows: devices } = await db.query(
      `SELECT device_id, model, fw_version, status, secret_version
         FROM devices WHERE device_id = $1`,
      [claims.sub],
    );
    const device = devices[0];
    if (!device || device.status !== 'active') throw new AppError(404, 'device_not_found');
    if (Number(claims.sec_ver) !== Number(device.secret_version)) throw new AppError(401, 'invalid_token');

    const { rows } = await db.query(
      `SELECT f.version, f.model, f.sha256, f.url, f.size_bytes, f.release_notes,
              f.signature, f.min_version, f.channel
         FROM ota_devices od
         JOIN ota_jobs oj ON oj.id = od.job_id
         JOIN firmware f ON f.id = oj.firmware_id
        WHERE od.device_id = $1
          AND oj.status IN ('queued','running')
          AND f.status = 'published'
        ORDER BY oj.created_at DESC
        LIMIT 1`,
      [device.device_id],
    );
    const fw = rows[0];
    if (!fw) throw new AppError(404, 'no_update');
    if (!fw.url || !fw.signature || !fw.sha256) throw new AppError(503, 'manifest_incomplete');

    return {
      ok: true,
      device_id: device.device_id,
      version: fw.version,
      model: fw.model,
      sha256: fw.sha256,
      url: fw.url,
      size: fw.size_bytes === null ? null : Number(fw.size_bytes),
      min_version: fw.min_version ?? '0',
      channel: fw.channel ?? 'release',
      signature: fw.signature,
      release_notes: fw.release_notes ?? '',
    };
  });
}
