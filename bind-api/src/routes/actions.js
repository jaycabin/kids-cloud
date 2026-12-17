/**
 * routes/actions.js — POST /api/device/actions（docs/02 v1.8 §6.5，家长云→MQTT 命令封装）。
 * 家长 JWT + 设备归属校验；写 command_jobs（离线重试由 ingest-worker 处理）+ 尝试立即发布；
 * 动作白名单与参数校验（家长可用 12 个动作；exam.begin/ota.update 仅云端服务）。
 */

import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import { AppError } from '../errors.js';

const PARENT_ACTIONS = new Set([
  'net.block', 'net.allow', 'quiz.enable', 'quiz.disable', 'quiz.unlock', 'quiz.extend', 'quiz.policy.set', 'net.whitelist.set',
  'app.block', 'app.allow', 'category.block', 'category.allow', 'apps.set',
]);

const bodySchema = z.object({
  device_id: z.string().min(3).max(64),
  action: z.string().min(1).max(64),
  params: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().max(200).optional(),
});

function validateParams(action, params = {}) {
  const minutes = params.minutes;
  if (action === 'quiz.policy.set') {
    if (!['block', 'halve'].includes(params.mode)) return 'mode_block_or_halve_required';
    if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 240)) return 'invalid_minutes';
  }
  if (['quiz.unlock', 'quiz.extend'].includes(action)) {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) return 'minutes_required_1_240';
  }
  if (['app.block', 'app.allow', 'category.block', 'category.allow'].includes(action)) {
    const lists = [params.apps, params.categories].filter((value) => value !== undefined);
    if (lists.length === 0) return 'apps_or_categories_required';
    for (const list of lists) {
      if (!Array.isArray(list) || list.length === 0 || list.length > 20 || list.some((item) => typeof item !== 'string' || item.length > 64)) {
        return 'invalid_app_list_max_20';
      }
    }
  }
  if (action === 'apps.set') {
    if (!['block', 'allow'].includes(params.mode)) return 'mode_block_or_allow_required';
    if (!Array.isArray(params.apps) && !Array.isArray(params.categories)) return 'apps_or_categories_required';
  }
  if (action === 'net.whitelist.set') {
    if (typeof params.cidr !== 'string' || params.cidr.length > 64) return 'cidr_required';
  }
  if (params.minutes !== undefined && (!Number.isInteger(params.minutes) || params.minutes < 1 || params.minutes > 240)) return 'invalid_minutes';
  return null;
}

export function registerActionRoutes(app, deps) {
  const { db, audit, commandPublisher, logger } = deps;
  const parentBuckets = new Map();

  function rateLimited(userId, nowMs) {
    const windowStart = nowMs - 60_000;
    const recent = (parentBuckets.get(userId) ?? []).filter((ts) => ts > windowStart);
    if (recent.length >= 60) return true;
    recent.push(nowMs);
    parentBuckets.set(userId, recent);
    if (parentBuckets.size > 10_000) {
      for (const [key, timestamps] of parentBuckets) if (timestamps.every((ts) => ts <= windowStart)) parentBuckets.delete(key);
    }
    return false;
  }

  app.post('/api/device/actions', { preHandler: deps.requireParent }, async (request, reply) => {
    const userId = request.parent.userId;
    const nowMs = Date.now();
    if (rateLimited(userId, nowMs)) {
      return reply.header('retry-after', '60').code(429).send({ error: 'too_many_requests', request_id: request.id });
    }
    const parsed = bodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(400, 'invalid_request', {
        message: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      });
    }
    const body = parsed.data;
    if (!PARENT_ACTIONS.has(body.action)) throw new AppError(400, 'invalid_action', { message: 'action_not_allowed_for_parent' });
    const paramError = validateParams(body.action, body.params ?? {});
    if (paramError) throw new AppError(400, 'invalid_params', { message: paramError });

    const { rows } = await db.query(
      `SELECT d.device_id, d.status,
              (d.owner_user = $2 OR EXISTS (SELECT 1 FROM device_members m WHERE m.device_id = d.device_id AND m.user_id = $2)) AS allowed
         FROM devices d WHERE d.device_id = $1`,
      [body.device_id, userId],
    );
    const device = rows[0];
    if (!device || device.allowed !== true) throw new AppError(403, 'forbidden');
    if (device.status !== 'active') throw new AppError(409, 'device_disabled');

    const commandId = randomBytes(8).toString('hex');
    const ttl = 30;
    const packet = { v: 1, id: commandId, ts: Math.floor(nowMs / 1000), action: body.action, params: body.params ?? {}, ttl };
    const topic = `kids/${body.device_id}/cmd`;
    const expiresAt = new Date(nowMs + 60_000);

    await db.query(
      `INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, expires_at)
       VALUES ($1, 'parent', $2, $3, $4, $5::jsonb, 'pending', $6)`,
      [commandId, userId, body.device_id, body.action, JSON.stringify(body.params ?? {}), expiresAt],
    );

    let published = false;
    let publishError = null;
    try {
      const result = await commandPublisher.publish(topic, packet, { qos: 1, retain: false });
      published = result && result.ok === true;
      if (published) {
        await db.query("UPDATE command_jobs SET status = 'sent', attempts = attempts + 1, sent_at = now(), updated_at = now() WHERE id = $1", [commandId]);
      }
    } catch (error) {
      publishError = error && error.message;
    }

    const status = published ? 'sent' : 'pending';
    audit.writeBestEffort({
      actorType: 'parent',
      actorId: userId,
      action: 'device.action',
      deviceId: body.device_id,
      result: 'allow',
      ip: request.ip,
      detail: { command_id: commandId, action: body.action, params: body.params ?? {}, published, reason: body.reason ?? null },
    });
    logger.info(
      { event: 'device.action', user_id: userId, device_id: body.device_id, action: body.action, command_id: commandId, published, publish_error: publishError },
      'parent device action queued',
    );
    return reply.status(published ? 200 : 202).send({
      ok: true,
      command_id: commandId,
      device_id: body.device_id,
      action: body.action,
      status,
      published,
      request_id: request.id,
    });
  });
}
