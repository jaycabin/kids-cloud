/**
 * routes/t50b.js — T50b admin API：遥测看板 / 事件 / 命令 / OTA 执行器 / APP 版本（docs/02 v1.8 §6.5/§7.4）。
 * 权限：telemetry:read、events:read/manage、remote:execute、ota:write、appver:read/write；写操作全审计。
 */

import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import { AppError } from '../errors.js';
import { can } from '../policy.js';
import { actor, parseBody, parsePagination, parseQuery } from './helpers.js';

const DAYS_SCHEMA = z.object({ days: z.string().optional() });
const EVENTS_SCHEMA = z.object({
  type: z.string().max(64).optional(),
  device_id: z.string().max(64).optional(),
  acked: z.enum(['true', 'false']).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});
const COMMANDS_SCHEMA = z.object({
  status: z.enum(['pending', 'sent', 'done', 'failed', 'expired', 'cancelled', 'offline']).optional(),
  device_id: z.string().max(64).optional(),
  page: z.string().optional(),
  page_size: z.string().optional(),
});
const APP_STATUS = z.enum(['gray', 'published', 'archived']);
const appCreateSchema = z.object({
  platform: z.enum(['android']).default('android'),
  channel: z.enum(['release', 'internal', 'staging']).default('release'),
  version_code: z.number().int().min(1).max(2_000_000_000),
  version_name: z.string().regex(/^[0-9A-Za-z._-]{1,32}$/),
  min_version_code: z.number().int().min(0).default(0),
  url: z.string().url().max(512).refine((value) => value.startsWith('https://'), 'url must be https'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size_bytes: z.number().int().min(0).max(1024 * 1024 * 1024).optional(),
  changelog: z.string().max(4000).default(''),
  status: APP_STATUS.default('gray'),
  gray_percent: z.number().int().min(0).max(100).default(100),
  force: z.boolean().default(false),
});
const appPatchSchema = z
  .object({
    status: APP_STATUS.optional(),
    gray_percent: z.number().int().min(0).max(100).optional(),
    changelog: z.string().max(4000).optional(),
    force: z.boolean().optional(),
    min_version_code: z.number().int().min(0).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field required' });

function maskSensitive(value, role) {
  if (role === 'superadmin') return value;
  if (Array.isArray(value)) return value.map((item) => maskSensitive(item, role));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (/^(mac|mac_address|wan_ip|lan_ip|public_ip|private_ip|device_name|hostname)$/i.test(key)) {
      out[key] = '[masked]';
    } else {
      out[key] = maskSensitive(item, role);
    }
  }
  return out;
}

function deviceView(row, role = 'viewer') {
  return {
    id: row.id,
    device_id: row.device_id,
    event_type: row.event_type,
    ts: row.ts instanceof Date ? row.ts.toISOString() : row.ts,
    severity: row.payload && row.payload.severity ? row.payload.severity : 'info',
    data: row.payload && row.payload.data ? maskSensitive(row.payload.data, role) : {},
    acked: Boolean(row.acked_at),
    acked_at: row.acked_at instanceof Date ? row.acked_at.toISOString() : row.acked_at,
  };
}

function commandView(row) {
  return {
    id: row.id,
    caller_type: row.caller_type,
    caller_id: row.caller_id,
    device_id: row.device_id,
    action: row.action,
    params: row.params,
    status: row.status,
    attempts: row.attempts,
    max_attempts: row.max_attempts,
    result: row.result,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    sent_at: row.sent_at instanceof Date ? row.sent_at.toISOString() : row.sent_at,
    expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at,
  };
}

function appVersionView(row) {
  return {
    id: Number(row.id),
    platform: row.platform,
    channel: row.channel,
    version_code: Number(row.version_code),
    version_name: row.version_name,
    min_version_code: Number(row.min_version_code),
    url: row.url,
    sha256: row.sha256,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
    changelog: row.changelog,
    status: row.status,
    gray_percent: row.gray_percent,
    force: row.force,
    published_at: row.published_at instanceof Date ? row.published_at.toISOString() : row.published_at,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function resolveTargetDevices(db, job) {
  const target = job.target_json ?? {};
  let devices;
  if (target.type === 'all') {
    devices = await db.query("SELECT device_id, model FROM devices WHERE status = 'active'");
  } else if (target.type === 'model') {
    devices = await db.query("SELECT device_id, model FROM devices WHERE status = 'active' AND model = $1", [target.model]);
  } else {
    // 兼容契约的 `device_ids` 与历史/前端使用的 `devices`
    const rawIds = Array.isArray(target.device_ids)
      ? target.device_ids
      : Array.isArray(target.devices)
        ? target.devices
        : [];
    const ids = rawIds.filter((id) => typeof id === 'string');
    devices = ids.length === 0
      ? { rows: [] }
      : await db.query("SELECT device_id, model FROM devices WHERE status = 'active' AND device_id = ANY($1::text[])", [ids]);
  }
  const rollout = Number(job.rollout_percent ?? 100);
  return devices.rows.filter((device) => {
    let hash = 0;
    for (let i = 0; i < device.device_id.length; i += 1) hash = (hash * 31 + device.device_id.charCodeAt(i)) >>> 0;
    return hash % 100 < rollout;
  });
}

export function registerT50bRoutes(app, deps) {
  const { db, auth, audit, commandPublisher, logger } = deps;
  const { requireAdmin, requireCsrf } = auth;

  // ---------------------------------------------------------------- 遥测看板
  app.get('/api/admin/telemetry/overview', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'telemetry:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(DAYS_SCHEMA, request.query);
    const days = query.days === undefined ? 7 : Number(query.days);
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new AppError(400, 'invalid_request', { message: 'days must be 1..30' });
    const daily = await db.query(
      `SELECT day::text AS day,
              SUM(traffic_rx_bytes)::bigint AS traffic_rx_bytes,
              SUM(traffic_tx_bytes)::bigint AS traffic_tx_bytes,
              SUM(online_minutes)::int AS online_minutes,
              SUM(event_count)::int AS event_count,
              count(DISTINCT device_id)::int AS active_devices
         FROM telemetry_daily
        WHERE day >= CURRENT_DATE - ($1::int - 1)
        GROUP BY day ORDER BY day ASC`,
      [days],
    );
    const byDevice = await db.query(
      `SELECT device_id,
              SUM(traffic_rx_bytes)::bigint AS traffic_rx_bytes,
              SUM(traffic_tx_bytes)::bigint AS traffic_tx_bytes,
              SUM(online_minutes)::int AS online_minutes,
              SUM(event_count)::int AS event_count
         FROM telemetry_daily
        WHERE day >= CURRENT_DATE - ($1::int - 1)
        GROUP BY device_id ORDER BY SUM(traffic_rx_bytes) DESC LIMIT 10`,
      [days],
    );
    const totals = daily.rows.reduce(
      (acc, row) => ({
        traffic_rx_bytes: acc.traffic_rx_bytes + Number(row.traffic_rx_bytes ?? 0),
        traffic_tx_bytes: acc.traffic_tx_bytes + Number(row.traffic_tx_bytes ?? 0),
        online_minutes: acc.online_minutes + Number(row.online_minutes ?? 0),
        event_count: acc.event_count + Number(row.event_count ?? 0),
      }),
      { traffic_rx_bytes: 0, traffic_tx_bytes: 0, online_minutes: 0, event_count: 0 },
    );
    const unacked = await db.query("SELECT count(*)::int AS c FROM telemetry_raw WHERE kind = 'event' AND acked_at IS NULL AND ts > now() - interval '7 days'");
    return reply.send({
      ok: true,
      range_days: days,
      totals,
      daily: daily.rows.map((row) => ({
        day: row.day,
        traffic_rx_bytes: Number(row.traffic_rx_bytes),
        traffic_tx_bytes: Number(row.traffic_tx_bytes),
        online_minutes: Number(row.online_minutes),
        event_count: Number(row.event_count),
        active_devices: Number(row.active_devices),
      })),
      top_devices: byDevice.rows.map((row) => ({
        device_id: row.device_id,
        traffic_rx_bytes: Number(row.traffic_rx_bytes),
        traffic_tx_bytes: Number(row.traffic_tx_bytes),
        online_minutes: Number(row.online_minutes),
        event_count: Number(row.event_count),
      })),
      unacked_events_7d: unacked.rows[0].c,
    });
  });

  app.get('/api/admin/telemetry/devices/:device_id', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'telemetry:read')) throw new AppError(403, 'forbidden');
    const deviceId = String(request.params.device_id ?? '');
    const { rows: devices } = await db.query('SELECT device_id, model, fw_version, status, owner_user FROM devices WHERE device_id = $1', [deviceId]);
    if (devices.length === 0) throw new AppError(404, 'device_not_found');
    const query = parseQuery(DAYS_SCHEMA, request.query);
    const days = query.days === undefined ? 7 : Number(query.days);
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new AppError(400, 'invalid_request', { message: 'days must be 1..30' });
    const daily = await db.query(
      `SELECT day::text AS day, traffic_rx_bytes::bigint, traffic_tx_bytes::bigint, online_minutes, event_count, top_apps
         FROM telemetry_daily WHERE device_id = $1 AND day >= CURRENT_DATE - ($2::int - 1) ORDER BY day ASC`,
      [deviceId, days],
    );
    const latest = await db.query(
      "SELECT seq, ts, payload FROM telemetry_raw WHERE device_id = $1 AND kind = 'telemetry' ORDER BY seq DESC LIMIT 1",
      [deviceId],
    );
    return reply.send({
      ok: true,
      device: devices[0],
      daily: daily.rows.map((row) => ({
        day: row.day,
        traffic_rx_bytes: Number(row.traffic_rx_bytes),
        traffic_tx_bytes: Number(row.traffic_tx_bytes),
        online_minutes: row.online_minutes,
        event_count: row.event_count,
        top_apps: row.top_apps,
      })),
      latest: latest.rows[0]
        ? { seq: Number(latest.rows[0].seq), ts: latest.rows[0].ts instanceof Date ? latest.rows[0].ts.toISOString() : latest.rows[0].ts, payload: maskSensitive(latest.rows[0].payload, request.admin.role) }
        : null,
    });
  });

  // ---------------------------------------------------------------- 事件
  app.get('/api/admin/events', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'events:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(EVENTS_SCHEMA, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = ["r.kind = 'event'"];
    const values = [];
    if (query.type) { values.push(query.type); where.push(`r.event_type = $${values.length}`); }
    if (query.device_id) { values.push(query.device_id); where.push(`r.device_id = $${values.length}`); }
    if (query.acked) where.push(query.acked === 'true' ? 'r.acked_at IS NOT NULL' : 'r.acked_at IS NULL');
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const total = await db.query(`SELECT count(*)::int AS c FROM telemetry_raw r ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT r.*, d.model FROM telemetry_raw r LEFT JOIN devices d ON d.device_id = r.device_id
       ${whereSql} ORDER BY r.ts DESC, r.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({
      ok: true,
      items: rows.map((row) => ({ ...deviceView(row, request.admin.role), model: row.model })),
      total: total.rows[0].c,
      page,
      page_size: pageSize,
    });
  });

  app.post('/api/admin/events/:id/ack', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'events:manage')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new AppError(400, 'invalid_request');
    const result = await db.query(
      "UPDATE telemetry_raw SET acked_at = now(), acked_by = $1 WHERE id = $2 AND kind = 'event' AND acked_at IS NULL RETURNING id",
      [request.admin.id, id],
    );
    if (result.rows.length === 0) throw new AppError(404, 'event_not_found');
    const auditId = await audit.write({
      ...actor(request),
      action: 'event.ack',
      targetType: 'event',
      targetId: String(id),
      detail: { event_id: id },
    });
    return reply.send({ ok: true, id, audit_id: auditId });
  });

  // ---------------------------------------------------------------- 命令
  app.get('/api/admin/commands', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'events:read') && !can(request.admin.role, 'devices:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(COMMANDS_SCHEMA, request.query);
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.status) { values.push(query.status); where.push(`status = $${values.length}`); }
    if (query.device_id) { values.push(query.device_id); where.push(`device_id = $${values.length}`); }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = await db.query(`SELECT count(*)::int AS c FROM command_jobs ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT * FROM command_jobs ${whereSql} ORDER BY created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(commandView), total: total.rows[0].c, page, page_size: pageSize });
  });

  app.post('/api/admin/commands/:id/retry', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'remote:execute')) throw new AppError(403, 'forbidden');
    const id = String(request.params.id ?? '');

    // A14：先加行锁认领尝试（attempts+1）并提交，再发布；发布期间状态 pending，防止并发重复发布。
    // 发布失败保留已递增 attempts（不重置），成功后置 sent；并发第二次重试看到 pending 直接 409。
    const claim = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query('SELECT * FROM command_jobs WHERE id = $1 FOR UPDATE', [id]);
      const job = rows[0];
      if (!job) throw new AppError(404, 'command_not_found');
      if (!['failed', 'expired'].includes(job.status)) {
        throw new AppError(409, 'command_not_retryable', { message: `status_${job.status}` });
      }
      const attempts = Number(job.attempts) + 1;
      const { rows: claimedRows } = await tx.query(
        `UPDATE command_jobs SET status = 'pending', attempts = $2, next_retry_at = now() + interval '2 minutes',
             expires_at = now() + interval '1 hour', updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, attempts],
      );
      return { job: claimedRows[0], previousStatus: job.status, attempts };
    });

    let published = false;
    let publishError = null;
    try {
      await commandPublisher.publish(claim.job.device_id, claim.job.action, claim.job.params ?? {});
      published = true;
    } catch (error) {
      publishError = error && error.message;
      logger.warn({ event: 'command_retry_publish_failed', id, attempts: claim.attempts, err: publishError }, 'command retry publish failed');
    }

    // 成功 sent；失败 failed（attempts 保留）；用 attempts 乐观校验避免覆盖其他重试者。
    const { rows: finalRows } = await db.query(
      `UPDATE command_jobs SET
         status = $2,
         sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END,
         next_retry_at = NULL,
         expires_at = CASE WHEN $2 = 'sent' THEN now() + interval '1 hour' ELSE expires_at END,
         updated_at = now()
       WHERE id = $1 AND status = 'pending' AND attempts = $3
       RETURNING *`,
      [id, published ? 'sent' : 'failed', claim.attempts],
    );
    const finalJob = finalRows[0] ?? claim.job;
    const auditId = await audit.write({
      ...actor(request),
      action: 'command.retry',
      targetType: 'command',
      targetId: id,
      detail: { device_id: claim.job.device_id, action: claim.job.action, previous_status: claim.previousStatus, attempts: claim.attempts, published },
    });
    return reply.send({
      ok: true,
      id,
      status: finalJob.status,
      published,
      attempts: Number(finalJob.attempts),
      publish_error: publishError,
      audit_id: auditId,
    });
  });

  // ---------------------------------------------------------------- OTA 执行器
  app.post('/api/admin/ota-jobs/:id/execute', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'ota:write')) throw new AppError(403, 'forbidden');
    const jobId = Number(request.params.id);
    if (!Number.isInteger(jobId) || jobId <= 0) throw new AppError(400, 'invalid_request', { message: 'invalid_job_id' });

    // A13：仅 queued 可执行（running/failed/done/cancelled 一律 409）；行锁 + 同事务生成
    // ota_devices/command_jobs 并更新 job 状态，防止并发重复执行；ota_devices ON CONFLICT 保留。
    const result = await db.withTransaction(async (tx) => {
      const { rows } = await tx.query(
        `SELECT j.*, f.version AS firmware_version, f.model AS firmware_model
           FROM ota_jobs j JOIN firmware f ON f.id = j.firmware_id
          WHERE j.id = $1 FOR UPDATE OF j`,
        [jobId],
      );
      const job = rows[0];
      if (!job) throw new AppError(404, 'ota_job_not_found');
      if (job.status !== 'queued') {
        throw new AppError(409, 'ota_job_not_executable', { message: `status_${job.status}` });
      }
      const devices = await resolveTargetDevices(tx, job);
      if (devices.length === 0) throw new AppError(409, 'no_target_devices');
      const created = [];
      for (const device of devices) {
        const inserted = await tx.query(
          "INSERT INTO ota_devices (job_id, device_id, status) VALUES ($1, $2, 'pending') ON CONFLICT (job_id, device_id) DO NOTHING RETURNING device_id",
          [jobId, device.device_id],
        );
        if (inserted.rows.length === 0) continue; // 已有进度行（重跑去重保护）
        const commandId = randomBytes(8).toString('hex');
        await tx.query(
          `INSERT INTO command_jobs (id, caller_type, caller_id, device_id, action, params, status, expires_at)
           VALUES ($1, 'admin', $2, $3, 'ota.update', $4::jsonb, 'pending', now() + interval '1 hour')`,
          [commandId, String(request.admin.id), device.device_id, JSON.stringify({ manifest_id: Number(job.firmware_id), version: job.firmware_version })],
        );
        created.push({ device_id: device.device_id, command_id: commandId });
      }
      await tx.query(
        "UPDATE ota_jobs SET status = 'running', executor_state = 'running', started_at = COALESCE(started_at, now()), updated_at = now(), stats_json = $2::jsonb WHERE id = $1 AND status = 'queued'",
        [jobId, JSON.stringify({ total: devices.length, commands_created: created.length, updated_at: new Date().toISOString() })],
      );
      const auditId = await audit.write({
        ...actor(request),
        action: 'ota.execute',
        targetType: 'ota_job',
        targetId: String(jobId),
        detail: { firmware_version: job.firmware_version, targeted: devices.length, commands_created: created.length },
      }, tx);
      return { targeted: devices.length, created, auditId };
    });

    logger.info({ event: 'ota.execute', job_id: jobId, targeted: result.targeted, operator: request.admin.username }, 'ota job executed');
    return reply.send({
      ok: true,
      job_id: jobId,
      targeted: result.targeted,
      commands_created: result.created.length,
      devices: result.created,
      audit_id: result.auditId,
    });
  });

  app.post('/api/admin/ota-jobs/:id/pause', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'ota:write')) throw new AppError(403, 'forbidden');
    const jobId = Number(request.params.id);
    const result = await db.query(
      "UPDATE ota_jobs SET executor_state = 'paused', updated_at = now() WHERE id = $1 AND status = 'running' RETURNING id",
      [jobId],
    );
    if (result.rows.length === 0) throw new AppError(409, 'ota_job_not_running');
    const auditId = await audit.write({ ...actor(request), action: 'ota.pause', targetType: 'ota_job', targetId: String(jobId), detail: {} });
    return reply.send({ ok: true, job_id: jobId, executor_state: 'paused', audit_id: auditId });
  });

  app.get('/api/admin/ota-jobs/:id/progress', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'ota:read')) throw new AppError(403, 'forbidden');
    const jobId = Number(request.params.id);
    const { rows: jobs } = await db.query(
      'SELECT j.*, f.version AS firmware_version FROM ota_jobs j JOIN firmware f ON f.id = j.firmware_id WHERE j.id = $1',
      [jobId],
    );
    if (jobs.length === 0) throw new AppError(404, 'ota_job_not_found');
    const stats = await db.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'installed')::int AS installed,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE status IN ('sent','downloading','verifying','installing','reboot'))::int AS in_progress,
              count(*) FILTER (WHERE status = 'pending')::int AS pending
         FROM ota_devices WHERE job_id = $1`,
      [jobId],
    );
    const devices = await db.query(
      'SELECT device_id, status, progress, error, updated_at FROM ota_devices WHERE job_id = $1 ORDER BY updated_at DESC LIMIT 200',
      [jobId],
    );
    const s = stats.rows[0];
    return reply.send({
      ok: true,
      job: { id: Number(jobs[0].id), firmware_version: jobs[0].firmware_version, status: jobs[0].status, executor_state: jobs[0].executor_state },
      stats: {
        total: s.total,
        installed: s.installed,
        failed: s.failed,
        in_progress: s.in_progress,
        pending: s.pending,
        percent: s.total === 0 ? 0 : Math.round(((s.installed + s.failed) / s.total) * 100),
      },
      devices: devices.rows.map((row) => ({
        device_id: row.device_id,
        status: row.status,
        progress: row.progress,
        error: row.error,
        updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
      })),
    });
  });

  // ---------------------------------------------------------------- APP 版本
  app.get('/api/admin/app-versions', { preHandler: [requireAdmin] }, async (request, reply) => {
    if (!can(request.admin.role, 'appver:read')) throw new AppError(403, 'forbidden');
    const query = parseQuery(
      z.object({ platform: z.string().max(16).optional(), channel: z.string().max(16).optional(), status: APP_STATUS.optional(), page: z.string().optional(), page_size: z.string().optional() }),
      request.query,
    );
    const { page, pageSize, offset } = parsePagination(query);
    const where = [];
    const values = [];
    if (query.platform) { values.push(query.platform); where.push(`platform = $${values.length}`); }
    if (query.channel) { values.push(query.channel); where.push(`channel = $${values.length}`); }
    if (query.status) { values.push(query.status); where.push(`status = $${values.length}`); }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = await db.query(`SELECT count(*)::int AS c FROM app_versions ${whereSql}`, values);
    const { rows } = await db.query(
      `SELECT * FROM app_versions ${whereSql} ORDER BY version_code DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset],
    );
    return reply.send({ ok: true, items: rows.map(appVersionView), total: total.rows[0].c, page, page_size: pageSize });
  });

  app.post('/api/admin/app-versions', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'appver:write')) throw new AppError(403, 'forbidden');
    const body = parseBody(appCreateSchema, request.body);
    try {
      const { rows } = await db.query(
        `INSERT INTO app_versions (platform, channel, version_code, version_name, min_version_code, url, sha256, size_bytes, changelog, status, gray_percent, force, published_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, CASE WHEN $10 = 'published' THEN now() ELSE NULL END, $13) RETURNING *`,
        [body.platform, body.channel, body.version_code, body.version_name, body.min_version_code, body.url, body.sha256, body.size_bytes ?? null, body.changelog, body.status, body.gray_percent, body.force, request.admin.id],
      );
      const auditId = await audit.write({
        ...actor(request),
        action: 'appver.create',
        targetType: 'app_version',
        targetId: String(rows[0].id),
        detail: { version_code: body.version_code, version_name: body.version_name, status: body.status, force: body.force },
      });
      return reply.code(201).send({ ok: true, app_version: appVersionView(rows[0]), audit_id: auditId });
    } catch (error) {
      if (error && error.causeCode === '23505') throw new AppError(409, 'conflict', { message: 'app_version_exists' });
      throw error;
    }
  });

  app.patch('/api/admin/app-versions/:id', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'appver:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    const body = parseBody(appPatchSchema, request.body);
    const sets = [];
    const values = [];
    for (const [field, value] of Object.entries(body)) {
      values.push(value);
      sets.push(`${field} = $${values.length}`);
    }
    // A17：PATCH 直接把状态改为 published 时同步补 published_at（已有值不覆盖），与 publish 按钮结果一致。
    if (body.status === 'published') sets.push('published_at = COALESCE(published_at, now())');
    values.push(id);
    const { rows } = await db.query(
      `UPDATE app_versions SET ${sets.join(', ')}, updated_at = now() WHERE id = $${values.length} RETURNING *`,
      values,
    );
    if (rows.length === 0) throw new AppError(404, 'app_version_not_found');
    const auditId = await audit.write({ ...actor(request), action: 'appver.update', targetType: 'app_version', targetId: String(id), detail: body });
    return reply.send({ ok: true, app_version: appVersionView(rows[0]), audit_id: auditId });
  });

  app.post('/api/admin/app-versions/:id/publish', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'appver:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    const body = parseBody(z.object({ gray_percent: z.number().int().min(0).max(100).optional(), force: z.boolean().optional() }), request.body ?? {});
    const { rows } = await db.query(
      `UPDATE app_versions SET status = 'published', gray_percent = COALESCE($2, gray_percent), force = COALESCE($3, force),
         published_at = COALESCE(published_at, now()), updated_at = now() WHERE id = $1 RETURNING *`,
      [id, body.gray_percent ?? null, body.force ?? null],
    );
    if (rows.length === 0) throw new AppError(404, 'app_version_not_found');
    const auditId = await audit.write({ ...actor(request), action: 'appver.publish', targetType: 'app_version', targetId: String(id), detail: body });
    return reply.send({ ok: true, app_version: appVersionView(rows[0]), audit_id: auditId });
  });

  app.post('/api/admin/app-versions/:id/archive', { preHandler: [requireAdmin, requireCsrf] }, async (request, reply) => {
    if (!can(request.admin.role, 'appver:write')) throw new AppError(403, 'forbidden');
    const id = Number(request.params.id);
    const { rows } = await db.query("UPDATE app_versions SET status = 'archived', updated_at = now() WHERE id = $1 RETURNING *", [id]);
    if (rows.length === 0) throw new AppError(404, 'app_version_not_found');
    const auditId = await audit.write({ ...actor(request), action: 'appver.archive', targetType: 'app_version', targetId: String(id), detail: {} });
    return reply.send({ ok: true, app_version: appVersionView(rows[0]), audit_id: auditId });
  });
}
