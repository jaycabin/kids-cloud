/**
 * routes/bind.js — P5 绑定、P6 解绑（契约 §6.2）。
 * 关键安全点：
 *   - bind_code 仅 6 位：device 级 10min/5 次锁 30min，user 级 60min/10 次锁 60min，成功清零；
 *   - 设备不存在/已禁用/码错统一 400 invalid_bind_code（防枚举），并走等耗时 argon2；
 *   - 并发绑定用条件 UPDATE（owner_user IS NULL），仅一人成功，其余 409/403；
 *   - 解绑/绑定写 audit 与业务 UPDATE 同事务；解绑后踢会话并清授权缓存（失败仅告警）。
 */

import { z } from 'zod';

import { AppError, lockedError } from '../errors.js';
import { SCOPE, longestRetryAfter } from '../lockout.js';
import { ID_RE } from '../policy.js';
import { verifyDummy, verifySecret } from '../security/hash.js';

const BIND_CODE_RE = /^\d{6}$/;

const bindSchema = z.object({
  device_id: z.string().min(1).max(64),
  bind_code: z.string().min(1).max(32),
});

const unbindSchema = z.object({ device_id: z.string().min(1).max(64) });

export function registerBindRoutes(app, deps) {
  const { db, audit, lockout, lockoutPolicies, emqx } = deps;

  // P5 POST /api/bind
  app.post('/api/bind', { preHandler: deps.requireParent }, async (request, reply) => {
    const parsed = bindSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError(400, 'invalid_request');
    const { device_id: deviceId, bind_code: bindCode } = parsed.data;
    const userId = request.parent.userId;
    if (!ID_RE.test(deviceId) || !BIND_CODE_RE.test(bindCode)) throw new AppError(400, 'invalid_bind_code');

    // 双 key 锁定检查（device 级 + user 级）
    const [deviceLock, userLock] = await Promise.all([
      lockout.getStatus(SCOPE.BIND, deviceId),
      lockout.getStatus(SCOPE.BIND, userId),
    ]);
    const retryAfter = longestRetryAfter([deviceLock, userLock]);
    if (retryAfter > 0) throw lockedError(retryAfter);

    const { rows } = await db.query(
      'SELECT device_id, bind_code_hash, owner_user, status FROM devices WHERE device_id = $1',
      [deviceId],
    );
    const device = rows[0];
    const codeVerified =
      device && device.status === 'active' ? await verifySecret(device.bind_code_hash, bindCode) : await verifyDummy(bindCode);

    if (!device || device.status !== 'active' || !codeVerified) {
      await Promise.all([
        lockout.recordFailure({ scope: SCOPE.BIND, subject: deviceId, policy: lockoutPolicies.bindDevice }),
        lockout.recordFailure({ scope: SCOPE.BIND, subject: userId, policy: lockoutPolicies.bindUser }),
      ]);
      request.log.info(
        { event: 'device.bind', result: 'deny', reason: 'invalid_bind_code', user_id: userId, device_id: deviceId },
        'bind denied',
      );
      // 契约 A12：设备现已归属他人时返回 403；码错/不存在统一 400（防枚举）
      throw new AppError(400, 'invalid_bind_code');
    }

    if (device.owner_user) {
      if (device.owner_user === userId) throw new AppError(409, 'already_bound');
      throw new AppError(403, 'forbidden');
    }

    const bound = await db.withTransaction(async (tx) => {
      const update = await tx.query(
        `UPDATE devices SET owner_user = $1, bound_at = now(), updated_at = now()
          WHERE device_id = $2 AND owner_user IS NULL AND status = 'active'
          RETURNING device_id, bound_at`,
        [userId, deviceId],
      );
      if (update.rowCount === 0) return { conflict: true };
      await audit.write(
        {
          actorType: 'parent',
          actorId: userId,
          action: 'device.bind',
          deviceId,
          result: 'ok',
          ip: request.ip,
          detail: {},
        },
        tx,
      );
      return { conflict: false, deviceId: update.rows[0].device_id, boundAt: update.rows[0].bound_at };
    });

    if (bound.conflict) {
      // 并发绑定：重新读取 owner 决定 409（自己已绑）还是 403（他人抢先）
      const recheck = await db.query('SELECT owner_user FROM devices WHERE device_id = $1', [deviceId]);
      const owner = recheck.rows[0] ? recheck.rows[0].owner_user : null;
      throw owner === userId ? new AppError(409, 'already_bound') : new AppError(403, 'forbidden');
    }

    await Promise.all([lockout.reset(SCOPE.BIND, deviceId), lockout.reset(SCOPE.BIND, userId)]);
    request.log.info({ event: 'device.bind', result: 'allow', user_id: userId, device_id: deviceId }, 'bind ok');
    return reply.send({
      ok: true,
      device_id: bound.deviceId,
      bound_at: bound.boundAt.toISOString(),
      request_id: request.id,
    });
  });

  // P6 POST /api/unbind
  app.post('/api/unbind', { preHandler: deps.requireParent }, async (request, reply) => {
    const parsed = unbindSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new AppError(400, 'invalid_request');
    const deviceId = parsed.data.device_id;
    const userId = request.parent.userId;
    // 非 owner/不存在/非法 ID 统一 403 forbidden，避免设备枚举
    if (!ID_RE.test(deviceId)) throw new AppError(403, 'forbidden');

    const result = await db.withTransaction(async (tx) => {
      const update = await tx.query(
        `UPDATE devices SET owner_user = NULL, bound_at = NULL, updated_at = now()
          WHERE device_id = $1 AND owner_user = $2
          RETURNING device_id`,
        [deviceId, userId],
      );
      if (update.rowCount === 0) return { ok: false };
      await audit.write(
        {
          actorType: 'parent',
          actorId: userId,
          action: 'device.unbind',
          deviceId,
          result: 'ok',
          ip: request.ip,
          detail: {},
        },
        tx,
      );
      return { ok: true };
    });

    if (!result.ok) throw new AppError(403, 'forbidden');

    // 契约 §6.3/§6.4：写库 → 踢设备与相关家长会话 → 清授权缓存；失败仅告警
    await Promise.all([emqx.kickUsername(`dev:${deviceId}`), emqx.kickUsername(`usr:${userId}`)]);
    request.log.info({ event: 'device.unbind', result: 'allow', user_id: userId, device_id: deviceId }, 'unbind ok');
    return reply.code(204).send();
  });
}
