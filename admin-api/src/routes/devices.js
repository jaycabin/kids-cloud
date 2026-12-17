/**
 * routes/devices.js — 设备列表 / 详情 / 远程动作（docs/14 §5.3、§3.3）。
 *
 * 动作边界：
 *   - MQTT 动作白名单：net.block/net.allow/quiz.enable/quiz.disable/quiz.unlock/quiz.extend/net.whitelist.set
 *     → commandPublisher.publish（V1 记录"已提交"，不等回执）
 *   - 管理动作：device.disable/device.enable → DB status + EMQX kick（非 MQTT）
 *   - support 角色仅允许 net.block/net.allow/quiz.unlock；越权 403；动作不在白名单 400 invalid_action。
 */

import { z } from 'zod';

import { AppError } from '../errors.js';
import { ADMIN_DEVICE_ACTIONS, DEVICE_ACTIONS, MQTT_DEVICE_ACTIONS, can, canDeviceAction } from '../policy.js';
import { actor, parseBody, parseIpv4Cidr, parsePagination, parseQuery } from './helpers.js';

const listQuerySchema = z.object({
  q: z.string().max(64).optional(),
  status: z.enum(['all', 'active', 'disabled', 'unactivated']).optional(),
  online: z.enum(['true', 'false']).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const paramsSchema = z.object({
  minutes: z.number().int().min(1).max(240).optional(),
  mode: z.enum(['block', 'halve']).optional(),
  cidr: z.string().max(32).optional(),
  manifest_id: z.string().min(1).max(64).optional(),
  version: z.string().min(1).max(32).optional(),
});

const patchDeviceSchema = z.object({
  display_name: z.string().max(64),
});

const batchActionSchema = z.object({
  action: z.string().min(1).max(64),
  device_ids: z.array(z.string().min(1).max(64)).min(1).max(200),
  params: paramsSchema.optional(),
  reason: z.string().min(2).max(200),
});

const actionSchema = z.object({
  action: z.string().min(1).max(64),
  params: paramsSchema.optional(),
  reason: z.string().max(200).optional(),
});

const MINUTES_ACTIONS = new Set(['net.allow', 'quiz.unlock', 'quiz.extend']);

/** command_jobs 状态 → 商家页 result 文案（sent/已发送、pending/待发送、failed/失败；其余给可读值）。 */
const COMMAND_STATUS_RESULT = Object.freeze({
  sent: '已发送',
  pending: '待发送',
  failed: '失败',
  done: '已完成',
  expired: '已过期',
  cancelled: '已取消',
  offline: '离线待发',
});

/** caller_type → 来源展示（手机端家长动作标记 parent_app；其余来源也明确标注）。 */
const COMMAND_ORIGIN = Object.freeze({
  parent: Object.freeze({ operator_name: '手机端', source: 'parent_app' }),
  admin: Object.freeze({ operator_name: '商家后台', source: 'admin_console' }),
  system: Object.freeze({ operator_name: '系统', source: 'system' }),
  service: Object.freeze({ operator_name: '服务', source: 'service' }),
});

/**
 * command_jobs 行 → 与 admin_audit 行结构兼容的 recent_actions 条目。
 * 含 caller_type/caller_id/action/params/status/created_at/sent_at，source=parent_app，operator_name=手机端。
 */
function commandJobActionView(row) {
  const origin = COMMAND_ORIGIN[row.caller_type] ?? { operator_name: row.caller_type || '未知来源', source: 'unknown' };
  const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at;
  const sentAt = row.sent_at instanceof Date ? row.sent_at.toISOString() : row.sent_at ?? null;
  return {
    id: row.id,
    ts: createdAt,
    operator_name: origin.operator_name,
    operator: origin.operator_name,
    action: row.action,
    target_type: 'device',
    target_id: row.device_id,
    result: COMMAND_STATUS_RESULT[row.status] ?? row.status ?? '未知',
    detail: {
      source: origin.source,
      command_id: row.id,
      caller_type: row.caller_type,
      caller_id: row.caller_id ?? null,
      params: row.params ?? {},
      status: row.status,
      created_at: createdAt,
      sent_at: sentAt,
    },
    source: origin.source,
    caller_type: row.caller_type,
    caller_id: row.caller_id ?? null,
    params: row.params ?? {},
    status: row.status,
    created_at: createdAt,
    sent_at: sentAt,
  };
}

/** 设备列表/详情公共 SELECT（parent_nick 取该家庭最近订单买家昵称，缺失回退 user_id）。 */
const DEVICE_SELECT = `
  SELECT d.device_id, d.model, d.fw_version, d.display_name, d.owner_user,
         COALESCE(
           (SELECT o.buyer_nick FROM orders o WHERE o.family_id = d.owner_user ORDER BY o.created_at DESC LIMIT 1),
           d.owner_user
         ) AS parent_nick,
         d.status, d.bound_at,
         (COALESCE(m.online, false) AND m.last_seen_at >= now() - interval '5 minutes') AS online,
         m.last_seen_at,
         fs.service_expires_at
    FROM devices d
    LEFT JOIN devices_admin_meta m ON m.device_id = d.device_id
    LEFT JOIN families_service fs ON fs.family_id = d.owner_user
`;

export function registerDeviceRoutes(app, deps) {
  const { db, auth, audit, commandPublisher, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/devices', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'devices:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);

    const where = [];
    const values = [];
    if (query.q) {
      values.push(`%${query.q}%`);
      const idx = values.length;
      where.push(
        `(d.device_id ILIKE $${idx} OR d.display_name ILIKE $${idx} OR d.model ILIKE $${idx} OR d.owner_user ILIKE $${idx})`,
      );
    }
    if (query.status && query.status !== 'all') {
      if (query.status === 'unactivated') {
        where.push('d.owner_user IS NULL');
      } else {
        values.push(query.status);
        where.push(`d.status = $${values.length}`);
      }
    }
    if (query.online) {
      where.push(`(COALESCE(m.online, false) AND m.last_seen_at >= now() - interval '5 minutes') = $${values.length + 1}`);
      values.push(query.online === 'true');
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    const totalResult = await db.query(
      `SELECT count(*)::int AS total
         FROM devices d LEFT JOIN devices_admin_meta m ON m.device_id = d.device_id ${whereSql}`,
      values,
    );
    const pageValues = [...values, pageSize, offset];
    const { rows } = await db.query(
      `${DEVICE_SELECT} ${whereSql} ORDER BY d.device_id ASC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      pageValues,
    );
    return reply.send({ ok: true, items: rows, total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.get('/api/admin/devices/:device_id', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'devices:read')) throw new AppError(403, 'forbidden');
    const deviceId = request.params.device_id;
    const { rows } = await db.query(`${DEVICE_SELECT} WHERE d.device_id = $1`, [deviceId]);
    const device = rows[0];
    if (!device) throw new AppError(404, 'device_not_found');

    const [metaResult, familyResult, recentAudit, recentCommands] = await Promise.all([
      db.query('SELECT * FROM devices_admin_meta WHERE device_id = $1', [deviceId]),
      device.owner_user
        ? db.query(
            `SELECT p.user_id,
                    COALESCE(
                      (SELECT o.buyer_nick FROM orders o WHERE o.family_id = p.user_id ORDER BY o.created_at DESC LIMIT 1),
                      p.user_id
                    ) AS nick,
                    p.created_at,
                    fs.service_start_at, fs.service_expires_at, fs.status AS service_status
               FROM parents p
               LEFT JOIN families_service fs ON fs.family_id = p.user_id
              WHERE p.user_id = $1`,
            [device.owner_user],
          )
        : Promise.resolve({ rows: [] }),
      db.query(
        `SELECT id, ts, operator_name, action, target_type, target_id, result, detail
           FROM admin_audit
          WHERE target_type = 'device' AND target_id = $1
          ORDER BY ts DESC, id DESC LIMIT 20`,
        [deviceId],
      ),
      // 手机 APP 家长动作写入 command_jobs（bind-api /api/device/actions），admin_audit 不记录，
      // 这里额外取最近 20 条与商家审计合并展示（recent_audit 本身保持只查 admin_audit）。
      db.query(
        `SELECT id, caller_type, caller_id, device_id, action, params, status, created_at, sent_at
           FROM command_jobs
          WHERE device_id = $1
          ORDER BY created_at DESC, id DESC LIMIT 20`,
        [deviceId],
      ),
    ]);

    // 商家审计部分保持原过滤/原字段不变；与 command_jobs 混排后按时间倒序，上限 20。
    const auditActions = recentAudit.rows.filter(
      (entry) => entry.action.startsWith('device.') || entry.action === 'device.action',
    );
    const actionTime = (entry) => {
      const value = entry.ts ?? entry.created_at;
      const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
      return Number.isNaN(ms) ? 0 : ms;
    };
    const recentActions = [
      ...auditActions,
      ...recentCommands.rows.map(commandJobActionView),
    ]
      .sort((left, right) => {
        const delta = actionTime(right) - actionTime(left);
        if (delta !== 0) return delta;
        return String(right.id).localeCompare(String(left.id));
      })
      .slice(0, 20);

    const meta = metaResult.rows[0] ?? null;
    // 原始 meta.online 可能因没有收到 offline/LWT 而永久为 true；详情统一按 5 分钟 TTL 展示。
    if (meta) meta.online = device.online === true;
    return reply.send({
      ok: true,
      device,
      family: familyResult.rows[0] ?? null,
      meta,
      recent_audit: recentAudit.rows,
      recent_actions: recentActions,
    });
  });

  // 批量动作（M5）：逐台发布到各自 topic、逐台审计；不允许广播/批量停用。
  app.post('/api/admin/devices/batch-actions', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'devices:action')) throw new AppError(403, 'forbidden');
    const body = parseBody(batchActionSchema, request.body);
    if (!DEVICE_ACTIONS.includes(body.action)) throw new AppError(400, 'invalid_action');
    if (!MQTT_DEVICE_ACTIONS.includes(body.action)) {
      throw new AppError(400, 'invalid_action', { message: 'batch_action_must_be_mqtt_action' });
    }
    if (!canDeviceAction(request.admin.role, body.action)) {
      throw new AppError(403, 'forbidden', { message: `role_${request.admin.role}_cannot_${body.action}` });
    }
    const params = body.params ?? {};
    if (MINUTES_ACTIONS.has(body.action) && params.minutes === undefined) {
      throw new AppError(400, 'invalid_params', { message: 'minutes_required_1_240' });
    }
    if (body.action === 'quiz.policy.set' && !['block', 'halve'].includes(params.mode)) {
      throw new AppError(400, 'invalid_params', { message: 'mode_block_or_halve_required' });
    }
    if (body.action === 'net.whitelist.set') {
      const cidr = parseIpv4Cidr(params.cidr);
      if (!cidr) throw new AppError(400, 'invalid_params', { message: 'cidr_required_ipv4_cidr' });
      params.cidr = cidr;
    }
    if (body.action === 'ota.update') {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(params.manifest_id || '')) || !/^[A-Za-z0-9._-]{1,32}$/.test(String(params.version || ''))) {
        throw new AppError(400, 'invalid_params', { message: 'manifest_id_and_version_required' });
      }
    }
    const ids = [...new Set(body.device_ids)];
    const { rows } = await db.query(
      'SELECT device_id, status, owner_user FROM devices WHERE device_id = ANY($1::text[])',
      [ids],
    );
    const byId = new Map(rows.map((row) => [row.device_id, row]));
    const results = [];
    for (const deviceId of ids) {
      const device = byId.get(deviceId);
      if (!device) { results.push({ device_id: deviceId, ok: false, error: 'device_not_found' }); continue; }
      if (device.status !== 'active') { results.push({ device_id: deviceId, ok: false, error: 'device_disabled' }); continue; }
      try {
        const published = await commandPublisher.publish(deviceId, body.action, params);
        const auditId = await audit.write({
          ...actor(request),
          action: 'device.action',
          targetType: 'device',
          targetId: deviceId,
          result: 'ok',
          detail: { action: body.action, params, reason: body.reason, batch: true, transport: published && published.transport },
        });
        results.push({ device_id: deviceId, ok: true, audit_id: auditId });
      } catch (error) {
        await audit.write({
          ...actor(request),
          action: 'device.action',
          targetType: 'device',
          targetId: deviceId,
          result: 'failed',
          detail: { action: body.action, params, reason: body.reason, batch: true, error: error && error.code ? error.code : 'publish_failed' },
        }).catch(() => {});
        results.push({ device_id: deviceId, ok: false, error: error && error.code ? error.code : 'publish_failed' });
      }
    }
    const failed = results.filter((r) => !r.ok).length;
    logger.info({ event: 'device.batch_action', action: body.action, count: ids.length, success: results.length - failed, failed }, 'batch device action');
    return reply.send({ ok: true, action: body.action, count: ids.length, success: results.length - failed, failed, results });
  });

  // 设备别名：同型号/同固件批量到货时，商家必须有可读标识；只改 display_name，不改身份主键。
  app.patch('/api/admin/devices/:device_id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'devices:action')) throw new AppError(403, 'forbidden');
    const deviceId = request.params.device_id;
    const body = parseBody(patchDeviceSchema, request.body);
    const displayName = String(body.display_name || '').trim();
    if (displayName.length > 64) throw new AppError(400, 'invalid_params', { message: 'display_name_too_long' });
    const { rows } = await db.query(
      'UPDATE devices SET display_name = $1, updated_at = now() WHERE device_id = $2 RETURNING device_id, display_name',
      [displayName, deviceId],
    );
    if (!rows[0]) throw new AppError(404, 'device_not_found');
    const auditId = await audit.write({
      ...actor(request),
      action: 'device.update',
      targetType: 'device',
      targetId: deviceId,
      result: 'ok',
      detail: { display_name: displayName },
    });
    return reply.send({ ok: true, device_id: deviceId, display_name: rows[0].display_name, audit_id: auditId });
  });

  app.post(
    '/api/admin/devices/:device_id/actions',
    { preHandler: [requireAdmin, requireCsrf] },
    async (request, reply) => {
      if (!can(request.admin.role, 'devices:action')) throw new AppError(403, 'forbidden');
      const body = parseBody(actionSchema, request.body);
      const deviceId = request.params.device_id;

      if (!DEVICE_ACTIONS.includes(body.action)) throw new AppError(400, 'invalid_action');
      if (!canDeviceAction(request.admin.role, body.action)) {
        throw new AppError(403, 'forbidden', { message: `role_${request.admin.role}_cannot_${body.action}` });
      }
      const { rows } = await db.query('SELECT device_id, status, owner_user FROM devices WHERE device_id = $1', [deviceId]);
      const device = rows[0];
      if (!device) throw new AppError(404, 'device_not_found');

      // 动作参数校验（契约 §5.3）
      const params = body.params ?? {};
      if (MINUTES_ACTIONS.has(body.action) && params.minutes === undefined) {
        throw new AppError(400, 'invalid_params', { message: 'minutes_required_1_240' });
      }
      if (body.action === 'quiz.policy.set' && !['block', 'halve'].includes(params.mode)) {
        throw new AppError(400, 'invalid_params', { message: 'mode_block_or_halve_required' });
      }
      if (body.action === 'net.whitelist.set') {
        const cidr = parseIpv4Cidr(params.cidr);
        if (!cidr) throw new AppError(400, 'invalid_params', { message: 'cidr_required_ipv4_cidr' });
        params.cidr = cidr;
      }
      if (body.action === 'ota.update') {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(params.manifest_id || '')) || !/^[A-Za-z0-9._-]{1,32}$/.test(String(params.version || ''))) {
          throw new AppError(400, 'invalid_params', { message: 'manifest_id_and_version_required' });
        }
      }
      if (ADMIN_DEVICE_ACTIONS.includes(body.action) && (params.minutes !== undefined || params.cidr !== undefined)) {
        throw new AppError(400, 'invalid_params', { message: 'admin_action_takes_no_params' });
      }

      const auditBase = {
        ...actor(request),
        targetType: 'device',
        targetId: deviceId,
        detail: { action: body.action, params, reason: body.reason ?? null },
      };

      // ---- 管理动作：device.disable / device.enable（DB status + EMQX kick，非 MQTT）----
      if (ADMIN_DEVICE_ACTIONS.includes(body.action)) {
        const nextStatus = body.action === 'device.disable' ? 'disabled' : 'active';
        const auditId = await db.withTransaction(async (tx) => {
          await tx.query('UPDATE devices SET status = $1, updated_at = now() WHERE device_id = $2', [nextStatus, deviceId]);
          return audit.write({ ...auditBase, action: body.action, detail: { ...auditBase.detail, status: nextStatus } }, tx);
        });
        // 踢会话失败不阻塞主流程（仅告警）
        const kick = await commandPublisher.kickUsername(`dev:${deviceId}`).catch((error) => ({
          ok: false,
          error: error && error.message,
        }));
        logger.info({ event: 'device.admin_action', device_id: deviceId, action: body.action, status: nextStatus }, 'device status changed');
        return reply.send({ ok: true, submitted: true, action: body.action, status: nextStatus, audit_id: auditId, kicked: Boolean(kick && kick.ok) });
      }

      // ---- MQTT 动作：commandPublisher.publish（V1 记录已提交，不等设备回执）----
      try {
        const result = await commandPublisher.publish(deviceId, body.action, params);
        const auditId = await audit.write({
          ...auditBase,
          action: 'device.action',
          detail: {
            ...auditBase.detail,
            transport: result.transport,
            topic: result.topic,
            packet_id: result.packet ? result.packet.id : null,
          },
        });
        logger.info(
          { event: 'device.action', device_id: deviceId, action: body.action, transport: result.transport },
          'device command submitted',
        );
        return reply.send({ ok: true, submitted: true, action: body.action, topic: result.topic, transport: result.transport, audit_id: auditId });
      } catch (error) {
        await audit
          .write({ ...auditBase, action: 'device.action', result: 'failed', detail: { ...auditBase.detail, error: String(error && error.message).slice(0, 120) } })
          .catch(() => null);
        logger.error({ event: 'device.action_failed', device_id: deviceId, action: body.action, err: error && error.message }, 'device command failed');
        throw new AppError(502, 'command_publish_failed');
      }
    },
  );
}
