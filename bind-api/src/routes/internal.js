/**
 * routes/internal.js — 运维内部接口 I1–I6（契约 §6.3）。
 * 信任边界：仅容器网络 + `x-internal-token`（常数时间比较，失败 401）。
 * 一次性明文（device secret / bind_code）只在创建/轮换响应中出现一次，禁止入库/日志。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { SCOPE } from '../lockout.js';
import { checkPasswordStrength, ID_RE } from '../policy.js';
import { hashSecret } from '../security/hash.js';
import { randomBindCode, randomHex } from '../security/random.js';

const createDeviceSchema = z.object({
  device_id: z.string().min(3).max(64),
  model: z.string().max(64).optional(),
  display_name: z.string().max(64).optional(),
});
const createParentSchema = z.object({
  user_id: z.string().min(3).max(64),
  password: z.string().min(1).max(256),
});
const resetPasswordSchema = z.object({ new_password: z.string().min(1).max(256) });

const AUDIT_ACTOR = Object.freeze({ actorType: 'admin', actorId: 'op-token' });

export function registerInternalRoutes(app, deps) {
  const { db, audit, lockout, emqx } = deps;
  const preHandler = deps.requireInternalToken;

  // I1 POST /internal/devices
  app.post('/internal/devices', { preHandler }, async (request, reply) => {
    const parsed = createDeviceSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError(400, 'invalid_request');
    const { device_id: deviceId, model = null, display_name: displayName = null } = parsed.data;
    if (!ID_RE.test(deviceId)) throw new AppError(400, 'invalid_request', { message: 'invalid_device_id' });

    const secret = randomHex(32); // 32 字节 = 64 hex，契约 §2.1
    const bindCode = randomBindCode(); // 6 位十进制，契约 §2.1
    const [secretHash, bindCodeHash] = await Promise.all([hashSecret(secret), hashSecret(bindCode)]);

    // device_id 不得与既有 user_id 同名（契约 §6.3 I1 参数校验）
    const { rows } = await db.query(
      `INSERT INTO devices (device_id, secret_hash, bind_code_hash, bind_code_version, model, display_name, status)
       SELECT $1, $2, $3, 1, $4, $5, 'active'
       WHERE NOT EXISTS (SELECT 1 FROM parents WHERE user_id = $1)
       ON CONFLICT (device_id) DO NOTHING
       RETURNING device_id, bind_code_version`,
      [deviceId, secretHash, bindCodeHash, model, displayName],
    );
    if (rows.length === 0) {
      const conflict = await db.query(
        `SELECT (SELECT 1 FROM devices WHERE device_id = $1) AS device_exists,
                (SELECT 1 FROM parents WHERE user_id = $1) AS parent_exists`,
        [deviceId],
      );
      const detail = conflict.rows[0] && conflict.rows[0].parent_exists ? 'device_id_conflicts_with_user_id' : 'device_exists';
      throw new AppError(409, 'conflict', { message: detail });
    }

    audit.writeBestEffort({ ...AUDIT_ACTOR, action: 'device.provision', deviceId, result: 'allow', detail: { model } });
    request.log.info({ event: 'internal.device_provision', device_id: deviceId }, 'device provisioned');
    return reply.code(201).send({
      device_id: deviceId,
      mqtt_username: `dev:${deviceId}`,
      mqtt_password: secret,
      bind_code: bindCode,
      bind_code_version: rows[0].bind_code_version,
      request_id: request.id,
    });
  });

  // I2 POST /internal/devices/{device_id}/rotate-secret
  app.post('/internal/devices/:device_id/rotate-secret', { preHandler }, async (request, reply) => {
    const deviceId = request.params.device_id;
    if (typeof deviceId !== 'string' || !ID_RE.test(deviceId)) throw new AppError(400, 'invalid_request');
    const secret = randomHex(32);
    const secretHash = await hashSecret(secret);
    const { rows } = await db.query(
      'UPDATE devices SET secret_hash = $1, secret_version = secret_version + 1, updated_at = now() WHERE device_id = $2 RETURNING device_id, secret_version',
      [secretHash, deviceId],
    );
    if (!rows[0]) throw new AppError(404, 'device_not_found');
    audit.writeBestEffort({ ...AUDIT_ACTOR, action: 'device.rotate_secret', deviceId, result: 'allow' });
    // 旧 secret 立即失效 + 踢旧会话 + 清授权缓存（失败仅告警）
    await emqx.kickUsername(`dev:${deviceId}`);
    request.log.info({ event: 'internal.device_rotate_secret', device_id: deviceId }, 'device secret rotated');
    return reply.send({ mqtt_password: secret, sec_ver: rows[0].secret_version, request_id: request.id });
  });

  // I3 POST /internal/devices/{device_id}/rotate-bind-code
  app.post('/internal/devices/:device_id/rotate-bind-code', { preHandler }, async (request, reply) => {
    const deviceId = request.params.device_id;
    if (typeof deviceId !== 'string' || !ID_RE.test(deviceId)) throw new AppError(400, 'invalid_request');
    const bindCode = randomBindCode();
    const bindCodeHash = await hashSecret(bindCode);
    const { rows } = await db.query(
      `UPDATE devices SET bind_code_hash = $1, bind_code_version = bind_code_version + 1, updated_at = now()
        WHERE device_id = $2
        RETURNING device_id, bind_code_version`,
      [bindCodeHash, deviceId],
    );
    if (!rows[0]) throw new AppError(404, 'device_not_found');
    // 转售/补货复位：清该设备的绑定失败锁定
    await lockout.reset(SCOPE.BIND, deviceId);
    audit.writeBestEffort({
      ...AUDIT_ACTOR,
      action: 'device.rotate_bind_code',
      deviceId,
      result: 'allow',
      detail: { bind_code_version: rows[0].bind_code_version },
    });
    request.log.info(
      { event: 'internal.device_rotate_bind_code', device_id: deviceId, bind_code_version: rows[0].bind_code_version },
      'bind code rotated',
    );
    return reply.send({ bind_code: bindCode, request_id: request.id });
  });

  // I4 POST /internal/parents
  app.post('/internal/parents', { preHandler }, async (request, reply) => {
    const parsed = createParentSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError(400, 'invalid_request');
    const { user_id: userId, password } = parsed.data;
    if (!ID_RE.test(userId)) throw new AppError(400, 'invalid_request', { message: 'invalid_user_id' });
    const strength = checkPasswordStrength(password);
    if (!strength.ok) throw new AppError(400, 'weak_password', { message: `password_${strength.reason}` });

    const passwordHash = await hashSecret(password);
    // user_id 不得与既有 device_id 同名（与 I1 对称）
    const { rows } = await db.query(
      `INSERT INTO parents (user_id, password_hash, status)
       SELECT $1, $2, 'active'
       WHERE NOT EXISTS (SELECT 1 FROM devices WHERE device_id = $1)
       ON CONFLICT (user_id) DO NOTHING
       RETURNING user_id`,
      [userId, passwordHash],
    );
    if (rows.length === 0) {
      const conflict = await db.query(
        `SELECT (SELECT 1 FROM parents WHERE user_id = $1) AS parent_exists,
                (SELECT 1 FROM devices WHERE device_id = $1) AS device_exists`,
        [userId],
      );
      const detail = conflict.rows[0] && conflict.rows[0].device_exists ? 'user_id_conflicts_with_device_id' : 'parent_exists';
      throw new AppError(409, 'conflict', { message: detail });
    }
    audit.writeBestEffort({ ...AUDIT_ACTOR, action: 'parent.provision', result: 'allow', detail: { user_id: userId } });
    request.log.info({ event: 'internal.parent_provision', user_id: userId }, 'parent provisioned');
    return reply.code(201).send({ user_id: userId, request_id: request.id });
  });

  // I5 POST /internal/parents/{user_id}/reset-password
  app.post('/internal/parents/:user_id/reset-password', { preHandler }, async (request, reply) => {
    const userId = request.params.user_id;
    if (typeof userId !== 'string' || !ID_RE.test(userId)) throw new AppError(400, 'invalid_request');
    const parsed = resetPasswordSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError(400, 'invalid_request');
    const strength = checkPasswordStrength(parsed.data.new_password);
    if (!strength.ok) throw new AppError(400, 'weak_password', { message: `password_${strength.reason}` });

    const passwordHash = await hashSecret(parsed.data.new_password);
    const { rows } = await db.query(
      `UPDATE parents SET password_hash = $1, token_version = token_version + 1, updated_at = now()
        WHERE user_id = $2
        RETURNING user_id`,
      [passwordHash, userId],
    );
    if (!rows[0]) throw new AppError(404, 'parent_not_found');
    audit.writeBestEffort({ ...AUDIT_ACTOR, action: 'parent.reset_password', result: 'allow', detail: { user_id: userId } });
    await emqx.kickUsername(`usr:${userId}`);
    request.log.info({ event: 'internal.parent_reset_password', user_id: userId }, 'parent password reset');
    return reply.code(204).send();
  });

  // I6 GET /internal/stats
  app.get('/internal/stats', { preHandler }, async (request, reply) => {
    const { rows } = await db.query(
      `SELECT (SELECT count(*)::int FROM devices) AS devices,
              (SELECT count(*)::int FROM devices WHERE owner_user IS NOT NULL) AS bound_devices,
              (SELECT count(*)::int FROM parents) AS parents`,
    );
    return reply.send({ ...rows[0], active_devices_5m: null, request_id: request.id });
  });
}
