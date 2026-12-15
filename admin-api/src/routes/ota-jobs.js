/**
 * routes/ota-jobs.js — OTA 任务台（docs/15 §2.1）。
 * 规则：firmware 必须存在且 status=published（A12：draft/archived 不可建任务）；target type all/model/devices（model 需 model；devices 需设备存在）；
 * rollout_percent 1–100；创建后 status=queued（不真正下发：路由器 OTA 未实现，标 stub）；
 * cancel 仅 queued/running，否则 409。
 */

import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const STATUS_SCHEMA = z.enum(['queued', 'running', 'done', 'failed', 'cancelled']);
const TARGET_TYPES = ['all', 'model', 'devices'];

const listQuerySchema = z.object({
  status: STATUS_SCHEMA.optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});

const targetSchema = z.object({
  type: z.enum(TARGET_TYPES),
  model: z.string().max(32).optional(),
  device_ids: z.array(z.string().max(64)).max(500).optional(),
});

const createSchema = z.object({
  firmware_id: z.number().int().min(1),
  target: targetSchema,
  rollout_percent: z.number().int().min(1).max(100).default(100),
});

function jobView(row) {
  return {
    id: Number(row.id),
    firmware_id: Number(row.firmware_id),
    firmware_version: row.firmware_version ?? null,
    firmware_model: row.firmware_model ?? null,
    target: row.target_json,
    rollout_percent: row.rollout_percent,
    status: row.status,
    stats: row.stats_json,
    created_by: row.created_by ? Number(row.created_by) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const JOB_SELECT = `
  SELECT j.*, f.version AS firmware_version, f.model AS firmware_model
    FROM ota_jobs j JOIN firmware f ON f.id = j.firmware_id
`;

export function registerOtaJobRoutes(app, deps) {
  const { db, auth, audit, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  app.get('/api/admin/ota-jobs', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'ota:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(listQuerySchema, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.status) {
      values.push(query.status);
      where.push(`j.status = $${values.length}`);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalResult = await db.query(`SELECT count(*)::int AS total FROM ota_jobs j ${whereSql}`, values);
    const { rows } = await db.query(
      `${JOB_SELECT} ${whereSql}
        ORDER BY j.created_at DESC, j.id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(jobView), total: totalResult.rows[0].total, page, page_size: pageSize });
  });

  app.post('/api/admin/ota-jobs', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'ota:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(createSchema, request.body);

    const firmwareResult = await db.query('SELECT id, version, model, status FROM firmware WHERE id = $1', [body.firmware_id]);
    if (!firmwareResult.rows[0]) throw new AppError(404, 'firmware_not_found');
    if (firmwareResult.rows[0].status !== 'published') {
      throw new AppError(400, 'firmware_not_published', { message: `firmware_status_${firmwareResult.rows[0].status}_not_published` });
    }

    // 目标校验（契约 §2.1）
    let target = body.target;
    if (target.type === 'model') {
      if (!target.model) throw new AppError(400, 'invalid_target', { message: 'model_required_for_model_target' });
      target = { type: 'model', model: target.model };
    } else if (target.type === 'devices') {
      const deviceIds = Array.isArray(target.device_ids) ? [...new Set(target.device_ids)] : [];
      if (deviceIds.length === 0) throw new AppError(400, 'invalid_target', { message: 'device_ids_required_for_devices_target' });
      const placeholders = deviceIds.map((_, index) => `$${index + 1}`).join(', ');
      const { rows } = await db.query(`SELECT device_id FROM devices WHERE device_id IN (${placeholders})`, deviceIds);
      if (rows.length !== deviceIds.length) {
        const found = new Set(rows.map((row) => row.device_id));
        const missing = deviceIds.filter((id) => !found.has(id));
        throw new AppError(400, 'invalid_device', { message: `device_not_found:${missing.slice(0, 10).join(',')}` });
      }
      target = { type: 'devices', device_ids: deviceIds };
    } else {
      target = { type: 'all' };
    }

    // 解析实际目标设备（全量/按型号时排除 disabled；devices 已校验存在）
    let deviceRows;
    if (target.type === 'devices') {
      deviceRows = target.device_ids.map((deviceId) => ({ device_id: deviceId }));
    } else if (target.type === 'model') {
      ({ rows: deviceRows } = await db.query("SELECT device_id FROM devices WHERE model = $1 AND status = 'active' ORDER BY device_id", [target.model]));
    } else {
      ({ rows: deviceRows } = await db.query("SELECT device_id FROM devices WHERE status = 'active' ORDER BY device_id"));
    }
    if (deviceRows.length === 0) throw new AppError(400, 'no_target_devices', { message: 'no_active_devices_match_target' });

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query(
        `INSERT INTO ota_jobs (firmware_id, target_json, rollout_percent, status, executor_state, started_at, created_by)
         VALUES ($1, $2::jsonb, $3, 'running', 'running', now(), $4)
         RETURNING *`,
        [body.firmware_id, JSON.stringify(target), body.rollout_percent, request.admin.id],
      );
      const jobId = rows[0].id;
      const commandIds = [];
      // N19：按 rollout_percent 取前 N 台（至少 1 台）；100 时全量。
      const selectedDevices = deviceRows.slice(0, Math.max(1, Math.ceil((deviceRows.length * body.rollout_percent) / 100)));
      // 任务台真正下发：为每台目标设备生成 ota.update command_job（ingest 泵送、离线重试）与 ota_devices 进度行。
      for (const device of selectedDevices) {
        const commandId = randomBytes(8).toString('hex');
        commandIds.push(commandId);
        await tx.query(
          `INSERT INTO ota_devices (job_id, device_id, status, progress, updated_at)
           VALUES ($1, $2, 'pending', 0, now())
           ON CONFLICT (job_id, device_id) DO NOTHING`,
          [jobId, device.device_id],
        );
        await tx.query(
          `INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, expires_at, ota_job_id)
           VALUES ($1, 'admin', $2, $3, 'ota.update', $4::jsonb, 'pending', now() + interval '30 minutes', $5)`,
          [commandId, String(request.admin.id), device.device_id, JSON.stringify({ manifest_id: String(body.firmware_id), version: firmwareResult.rows[0].version, ota_job_id: String(jobId) }), jobId],
        );
      }
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'ota.create',
          targetType: 'ota_job',
          targetId: String(jobId),
          detail: {
            firmware_id: body.firmware_id,
            firmware_version: firmwareResult.rows[0].version,
            target,
            rollout_percent: body.rollout_percent,
            dispatch: 'command_jobs',
            devices: selectedDevices.length,
            rollout_percent: body.rollout_percent,
            command_ids: commandIds,
          },
        },
        tx,
      );
      return { job: rows[0], auditId, deviceCount: selectedDevices.length };
    });
    logger.info(
      { event: 'ota.create', id: Number(result.job.id), firmware_id: body.firmware_id, target_type: target.type, dispatch: 'command_jobs', devices: result.deviceCount },
      'OTA job created and dispatched to command_jobs',
    );
    return reply.code(201).send({
      ok: true,
      job: jobView({ ...result.job, firmware_version: firmwareResult.rows[0].version, firmware_model: firmwareResult.rows[0].model }),
      audit_id: result.auditId,
      dispatched: result.deviceCount,
    });
  });

  app.get('/api/admin/ota-jobs/:id', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'ota:read')) throw new AppError(403, 'forbidden');
    const jobId = Number(request.params.id);
    if (!Number.isInteger(jobId) || jobId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_ota_job_id' });
    const { rows } = await db.query(`${JOB_SELECT} WHERE j.id = $1`, [jobId]);
    if (!rows[0]) throw new AppError(404, 'ota_job_not_found');
    return reply.send({ ok: true, job: jobView(rows[0]) });
  });

  app.post('/api/admin/ota-jobs/:id/cancel', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'ota:write')) throw new AppError(403, 'forbidden');
    const jobId = Number(request.params.id);
    if (!Number.isInteger(jobId) || jobId < 1) throw new AppError(400, 'invalid_request', { message: 'invalid_ota_job_id' });

    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM ota_jobs WHERE id = $1 FOR UPDATE', [jobId]);
      const job = rows[0];
      if (!job) throw new AppError(404, 'ota_job_not_found');
      if (job.status !== 'queued' && job.status !== 'running') {
        throw new AppError(409, 'conflict', { message: `ota_job_status_${job.status}_cannot_cancel` });
      }
      const updated = await tx.query(
        "UPDATE ota_jobs SET status = 'cancelled', updated_at = now() WHERE id = $1 RETURNING *",
        [jobId],
      );
      // N20：取消任务时回收尚未发出的命令（pending/offline）；已 sent 的无法撤回，由设备/回执决定。
      await tx.query(
        "UPDATE command_jobs SET status = 'cancelled', updated_at = now() WHERE params->>'ota_job_id' = $1 AND status IN ('pending','offline')",
        [String(jobId)],
      );
      const auditId = await audit.write(
        {
          ...actor(request),
          action: 'ota.cancel',
          targetType: 'ota_job',
          targetId: String(jobId),
          detail: { status_before: job.status },
        },
        tx,
      );
      return { job: updated.rows[0], auditId };
    });
    return reply.send({ ok: true, job: jobView(result.job), audit_id: result.auditId });
  });
}
