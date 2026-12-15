/**
 * worker.js — ingest-worker 核心逻辑（可单测/可被 aedes 集成测试驱动）。
 *
 * 输入：MQTT 主题 kids/{id}/(telemetry|event|cmd/result)、处理函数 processMessage(topic, payload)。
 * 输出：telemetry_raw/hourly/daily 幂等写入、event_rules→alerts、usr/{uid}/events 推送、
 *       command_jobs 状态更新/重试、ota_devices/job 进度。全部 DB 操作幂等/可重放（QoS1 去重）。
 */

import { z } from 'zod';

const TELEMETRY_RE = /^kids\/([A-Za-z0-9_-]{3,64})\/(telemetry|event|cmd\/result)$/;

const telemetrySchema = z.object({
  v: z.number().optional(),
  seq: z.number().int().min(0),
  ts: z.number().int().min(0).optional(),
  uptime: z.number().int().min(0).optional(),
  fw: z.string().max(64).optional(),
  wan: z.object({ state: z.string().max(16).optional() }).passthrough().optional(),
  clients: z.object({ total: z.number().int().min(0).optional() }).passthrough().optional(),
  traffic: z.object({ rx_bytes: z.number().int().min(0).optional(), tx_bytes: z.number().int().min(0).optional() }).passthrough().optional(),
  apps: z.record(z.string(), z.number()).optional(),
  categories: z.record(z.string(), z.number()).optional(),
});
const eventSchema = z.object({
  event_id: z.string().min(1).max(128),
  type: z.string().min(1).max(64),
  ts: z.number().int().min(0).optional(),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
const resultSchema = z.object({
  id: z.string().min(8).max(64),
  code: z.number().int(),
  msg: z.string().max(200).optional(),
  ts: z.number().int().min(0).optional(),
  device_id: z.string().max(64).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

function topN(input, n = 10) {
  if (!input || typeof input !== 'object') return {};
  return Object.fromEntries(
    Object.entries(input)
      .filter(([, value]) => Number.isFinite(Number(value)))
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, n)
      .map(([key, value]) => [key, Number(value)]),
  );
}

function tsOf(value) {
  if (Number.isInteger(value) && value > 1_000_000_000) return new Date(value * 1000);
  return new Date();
}

export function createIngestWorker({ db, publisher, logger = console, now = () => Date.now() } = {}) {
  if (!db || typeof db.query !== 'function') throw new TypeError('createIngestWorker requires db.query');
  if (!publisher || typeof publisher.publish !== 'function') throw new TypeError('createIngestWorker requires publisher.publish');
  const recentPushes = new Map();

  async function familyOf(deviceId) {
    const { rows } = await db.query('SELECT owner_user FROM devices WHERE device_id = $1', [deviceId]);
    return rows[0] ? rows[0].owner_user : null;
  }

  async function insertTelemetry(deviceId, frame) {
    const parsed = telemetrySchema.safeParse(frame);
    if (!parsed.success) return { status: 'invalid', error: parsed.error.issues[0]?.message ?? 'invalid_telemetry' };
    const data = parsed.data;
    const familyId = await familyOf(deviceId);
    const existing = await db.query('SELECT 1 FROM telemetry_raw WHERE device_id = $1 AND kind = $2 AND seq = $3 LIMIT 1', [deviceId, 'telemetry', data.seq]);
    if (existing.rows.length > 0) return { status: 'duplicate', seq: data.seq };
    const last = await db.query('SELECT max(seq)::bigint AS max_seq FROM telemetry_raw WHERE device_id = $1 AND kind = $2', [deviceId, 'telemetry']);
    const lastSeq = last.rows[0] && last.rows[0].max_seq !== null ? Number(last.rows[0].max_seq) : -1;
    if (data.seq <= lastSeq) return { status: 'stale', last_seq: lastSeq };
    const ts = tsOf(data.ts);
    const { rowCount } = await db.query(
      `INSERT INTO telemetry_raw (device_id, family_id, kind, seq, ts, payload)
       VALUES ($1, $2, 'telemetry', $3, $4, $5::jsonb)
       ON CONFLICT (device_id, seq) WHERE kind = 'telemetry' DO NOTHING`,
      [deviceId, familyId, data.seq, ts, JSON.stringify(data)],
    );
    if (rowCount === 0) return { status: 'duplicate', seq: data.seq };

    const rx = Number(data.traffic?.rx_bytes ?? 0);
    const tx = Number(data.traffic?.tx_bytes ?? 0);
    const clients = Number(data.clients?.total ?? 0);
    await db.query(
      `INSERT INTO telemetry_hourly (device_id, family_id, hour_start, traffic_rx_bytes, traffic_tx_bytes, online_clients, event_count)
       VALUES ($1, $2, date_trunc('hour', $3::timestamptz), $4, $5, $6, 0)
       ON CONFLICT (device_id, hour_start) DO UPDATE SET
         traffic_rx_bytes = telemetry_hourly.traffic_rx_bytes + EXCLUDED.traffic_rx_bytes,
         traffic_tx_bytes = telemetry_hourly.traffic_tx_bytes + EXCLUDED.traffic_tx_bytes,
         online_clients = GREATEST(telemetry_hourly.online_clients, EXCLUDED.online_clients),
         updated_at = now()`,
      [deviceId, familyId, ts, rx, tx, clients],
    );
    await db.query(
      `INSERT INTO telemetry_daily (device_id, family_id, day, traffic_rx_bytes, traffic_tx_bytes, online_minutes, event_count, top_apps, top_categories)
       VALUES ($1, $2, $3::date, $4, $5, 0, 0, $6::jsonb, $7::jsonb)
       ON CONFLICT (device_id, day) DO UPDATE SET
         traffic_rx_bytes = telemetry_daily.traffic_rx_bytes + EXCLUDED.traffic_rx_bytes,
         traffic_tx_bytes = telemetry_daily.traffic_tx_bytes + EXCLUDED.traffic_tx_bytes,
         online_minutes = telemetry_daily.online_minutes,
         top_apps = CASE WHEN EXCLUDED.top_apps = '{}'::jsonb THEN telemetry_daily.top_apps ELSE (
           SELECT COALESCE(jsonb_object_agg(key, total), '{}'::jsonb) FROM (
             SELECT key, SUM(value::numeric) AS total
               FROM (SELECT key, value FROM jsonb_each_text(COALESCE(telemetry_daily.top_apps, '{}'::jsonb))
                     UNION ALL SELECT key, value FROM jsonb_each_text(EXCLUDED.top_apps)) merged
              GROUP BY key ORDER BY total DESC LIMIT 10
           ) ranked
         ) END,
         top_categories = CASE WHEN EXCLUDED.top_categories = '{}'::jsonb THEN telemetry_daily.top_categories ELSE (
           SELECT COALESCE(jsonb_object_agg(key, total), '{}'::jsonb) FROM (
             SELECT key, SUM(value::numeric) AS total
               FROM (SELECT key, value FROM jsonb_each_text(COALESCE(telemetry_daily.top_categories, '{}'::jsonb))
                     UNION ALL SELECT key, value FROM jsonb_each_text(EXCLUDED.top_categories)) merged
              GROUP BY key ORDER BY total DESC LIMIT 10
           ) ranked
         ) END,
         updated_at = now()`,
      [deviceId, familyId, ts, rx, tx, JSON.stringify(topN(data.apps)), JSON.stringify(topN(data.categories))],
    );
    return { status: 'inserted', seq: data.seq, family_id: familyId };
  }

  async function insertEvent(deviceId, frame) {
    const parsed = eventSchema.safeParse(frame);
    if (!parsed.success) return { status: 'invalid', error: parsed.error.issues[0]?.message ?? 'invalid_event' };
    const data = parsed.data;
    const familyId = await familyOf(deviceId);
    const ts = tsOf(data.ts);
    const insert = await db.query(
      `INSERT INTO telemetry_raw (device_id, family_id, kind, event_id, ts, event_type, payload)
       VALUES ($1, $2, 'event', $3, $4, $5, $6::jsonb)
       ON CONFLICT (device_id, event_id) WHERE kind = 'event' DO NOTHING
       RETURNING id`,
      [deviceId, familyId, data.event_id, ts, data.type, JSON.stringify({ severity: data.severity ?? 'info', data: data.data ?? {} })],
    );
    if (insert.rows.length === 0) return { status: 'duplicate', event_id: data.event_id };

    const { rows: rules } = await db.query('SELECT * FROM event_rules WHERE type = $1 AND enabled = true', [data.type]);
    const rule = rules[0] ?? null;
    let alertCreated = false;
    let pushed = false;
    if (rule) {
      const dedupeKey = `${data.type}:${deviceId}`;
      const existing = await db.query(
        "SELECT 1 FROM alerts WHERE type = $1 AND dedupe_key = $2 AND status = 'open' LIMIT 1",
        [data.type, dedupeKey],
      );
      if (existing.rows.length === 0) {
        const alertType = data.type === 'night.connect' ? 'night_connect'
          : data.type === 'quiz.pass' ? 'quiz_pass'
            : data.type === 'quiz.fail' ? 'quiz_fail'
              : data.type === 'fw.update_failed' ? 'fw_failed'
                : data.type === 'device.offline' ? 'offline'
                  : data.type === 'device.online' ? 'device_online'
                    : null;
        if (alertType) {
          await db.query(
            `INSERT INTO alerts (type, level, device_id, family_id, payload, status, dedupe_key)
             VALUES ($1, $2, $3, $4, $5::jsonb, 'open', $6)`,
            [alertType, rule.level, deviceId, familyId, JSON.stringify({ event_id: data.event_id, type: data.type, data: data.data ?? {} }), dedupeKey],
          );
          alertCreated = true;
        }
      }
      const pushKey = `${data.type}:${deviceId}`;
      const lastPush = recentPushes.get(pushKey) ?? 0;
      const windowMs = Number(rule.dedupe_window_seconds) * 1000;
      if (rule.notify_mqtt && familyId && now() - lastPush >= windowMs) {
        try {
          const result = await publisher.publish(`usr/${familyId}/events`, {
            v: 1,
            event_id: data.event_id,
            device_id: deviceId,
            ts: Math.floor(ts.getTime() / 1000),
            type: data.type,
            severity: data.severity ?? 'info',
            data: data.data ?? {},
          });
          pushed = Boolean(result && result.ok !== false);
          if (pushed) recentPushes.set(pushKey, now());
        } catch (error) {
          logger.warn({ event: 'event_push_failed', type: data.type, err: error && error.message }, 'event push failed');
        }
      }
    }
    return { status: 'inserted', event_id: data.event_id, alert_created: alertCreated, pushed, rule_enabled: Boolean(rule) };
  }

  async function recordCommandResult(deviceId, frame) {
    const parsed = resultSchema.safeParse(frame);
    if (!parsed.success) return { status: 'invalid', error: parsed.error.issues[0]?.message ?? 'invalid_result' };
    const data = parsed.data;
    let status = data.code === 0 ? 'done' : 'failed';
    const updated = await db.query(
      `UPDATE command_jobs
          SET status = $2, result = $3::jsonb, result_at = now(), updated_at = now()
        WHERE id = $1 AND status IN ('pending','sent','offline')
        RETURNING id, action, device_id, params, ota_job_id`,
      [data.id, status, JSON.stringify(data)],
    );
    if (updated.rows.length === 0) return { status: 'ignored', id: data.id };

    const job = updated.rows[0];
    let otaProgress = null;
    // OTA 升级成功后设备会重启；QoS1 重投的同一 ota.update 在 1.3.2 上再次执行会被防降级/校验拒绝（1005），
    // 从而把已成功的升级误报 failed。以设备当前版本 == 目标版本为准，回写 installed/100 并把命令改 done。
    if (job.action === 'ota.update' && data.code !== 0) {
      const targetVersion = job.params && job.params.version ? String(job.params.version) : '';
      const { rows: deviceRows } = await db.query('SELECT fw_version FROM devices WHERE device_id = $1', [deviceId]);
      const runningVersion = deviceRows[0] ? String(deviceRows[0].fw_version ?? '') : '';
      if (targetVersion && runningVersion === targetVersion) {
        status = 'done';
        data.code = 0;
        data.msg = 'installed_after_reboot';
        await db.query(
          "UPDATE command_jobs SET status = 'done', result = $2::jsonb, updated_at = now() WHERE id = $1",
          [data.id, JSON.stringify(data)],
        );
      }
    }
    if (job.action === 'ota.update') {
      const progress = data.code === 0 && data.msg === 'installed_after_reboot' ? 100 : Number(data.data?.progress ?? 0);
      const otaStatus = String(data.data?.status ?? (data.code === 0 ? 'installed' : 'failed'));
      // N18/N21：优先按 command_jobs.params.ota_job_id 归属到具体任务；旧命令无该字段才退回按设备最新任务。
      const jobIdFromParams = job.ota_job_id ? Number(job.ota_job_id) : (job.params && job.params.ota_job_id ? Number(job.params.ota_job_id) : null);
      const { rows: otaJob } = jobIdFromParams
        ? await db.query(
            `SELECT d.job_id, j.firmware_id FROM ota_devices d JOIN ota_jobs j ON j.id = d.job_id WHERE d.job_id = $1 AND d.device_id = $2 LIMIT 1`,
            [jobIdFromParams, deviceId],
          )
        : await db.query(
            `SELECT d.job_id, j.firmware_id FROM ota_devices d JOIN ota_jobs j ON j.id = d.job_id WHERE d.device_id = $1 ORDER BY d.updated_at DESC LIMIT 1`,
            [deviceId],
          );
      const targetJob = otaJob[0] ?? null;
      if (targetJob) {
        await db.query(
          `UPDATE ota_devices SET status = $3, progress = $4, error = $5, updated_at = now() WHERE job_id = $1 AND device_id = $2`,
          [targetJob.job_id, deviceId, otaStatus, Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : 0, data.msg ?? null],
        );
        const stats = await db.query(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE status = 'installed')::int AS installed,
                  count(*) FILTER (WHERE status IN ('failed','rollback'))::int AS failed
             FROM ota_devices WHERE job_id = $1`,
          [targetJob.job_id],
        );
        const s = stats.rows[0];
        const done = s.installed + s.failed >= s.total && s.total > 0;
        await db.query(
          `UPDATE ota_jobs SET stats_json = $2::jsonb, executor_state = $3,
                  status = CASE WHEN $3 = 'done' THEN 'done' ELSE status END,
                  updated_at = now(), finished_at = CASE WHEN $3 = 'done' THEN now() ELSE finished_at END
            WHERE id = $1`,
          [targetJob.job_id, JSON.stringify({ total: s.total, installed: s.installed, failed: s.failed, updated_at: new Date().toISOString() }), done ? 'done' : 'running'],
        );
        otaProgress = { job_id: Number(targetJob.job_id), status: otaStatus, progress };
      }
    }
    return { status: status, id: job.id, action: job.action, ota: otaProgress };
  }

  async function markDeviceOnline(deviceId) {
    const { rowCount } = await db.query(
      "UPDATE command_jobs SET status = 'pending', next_retry_at = now(), updated_at = now() WHERE device_id = $1 AND status = 'offline'",
      [deviceId],
    );
    return { flushed: rowCount ?? 0 };
  }

  async function pumpCommands({ limit = 20 } = {}) {
    await db.query("UPDATE command_jobs SET status = 'failed', updated_at = now() WHERE status IN ('pending','offline') AND attempts >= max_attempts");
    const { rows } = await db.query(
      `SELECT * FROM command_jobs
        WHERE status IN ('pending','offline') AND expires_at > now()
          AND attempts < max_attempts
          AND (next_retry_at IS NULL OR next_retry_at <= now())
        ORDER BY created_at ASC LIMIT $1`,
      [limit],
    );
    const summary = { sent: 0, failed: 0, expired: 0 };
    for (const job of rows) {
      if (new Date(job.expires_at).getTime() <= now()) {
        await db.query("UPDATE command_jobs SET status = 'expired', updated_at = now() WHERE id = $1", [job.id]);
        summary.expired += 1;
        continue;
      }
      const packet = { v: 1, id: job.id, ts: Math.floor(now() / 1000), action: job.action, params: job.params ?? {}, ttl: 30 };
      try {
        const result = await publisher.publish(`kids/${job.device_id}/cmd`, packet, { qos: 1, retain: false });
        if (result && result.ok === false && result.skipped) throw new Error('publisher unavailable');
        await db.query(
          `UPDATE command_jobs SET status = 'sent', attempts = attempts + 1, sent_at = now(), updated_at = now(), next_retry_at = NULL WHERE id = $1`,
          [job.id],
        );
        summary.sent += 1;
      } catch (error) {
        const attempts = Number(job.attempts) + 1;
        const delaySeconds = Math.min(300, 5 * 2 ** attempts);
        await db.query(
          `UPDATE command_jobs SET attempts = $2, next_retry_at = now() + ($3::int * interval '1 second'), updated_at = now(),
             status = CASE WHEN $2 >= max_attempts THEN 'failed' ELSE status END
           WHERE id = $1`,
          [job.id, attempts, delaySeconds],
        );
        summary.failed += 1;
        logger.warn({ event: 'command_publish_failed', id: job.id, attempts, err: error && error.message }, 'command publish failed');
      }
    }
    const expired = await db.query("UPDATE command_jobs SET status = 'expired', updated_at = now() WHERE status IN ('pending','offline') AND expires_at <= now() RETURNING id");
    summary.expired += expired.rows.length;
    return summary;
  }

  async function processMessage(topic, payloadBuffer) {
    const match = TELEMETRY_RE.exec(String(topic));
    if (!match) return { status: 'ignored', topic };
    const deviceId = match[1];
    const kind = match[2];
    let payload;
    try {
      payload = JSON.parse(Buffer.isBuffer(payloadBuffer) ? payloadBuffer.toString('utf8') : String(payloadBuffer));
    } catch (error) {
      await db.query('INSERT INTO telemetry_dlq (device_id, topic, error) VALUES ($1, $2, $3)', [deviceId, String(topic), 'invalid_json']).catch(() => null);
      return { status: 'invalid_json' };
    }
    try {
      if (kind === 'telemetry') {
        const result = await insertTelemetry(deviceId, payload);
        // 空闲设备在线保活：telemetry 是设备存活证据，刷新 last_seen_at（不改 online；LWT/status 决定 online）。
        await db.query('UPDATE devices_admin_meta SET last_seen_at = now() WHERE device_id = $1', [deviceId]).catch(() => null);
        return result;
      }
      if (kind === 'event') return await insertEvent(deviceId, payload);
      return await recordCommandResult(deviceId, payload);
    } catch (error) {
      await db.query('INSERT INTO telemetry_dlq (device_id, topic, payload, error) VALUES ($1, $2, $3::jsonb, $4)', [deviceId, String(topic), JSON.stringify(payload), String(error && error.message).slice(0, 300)]).catch(() => null);
      logger.error({ event: 'ingest_failed', topic, err: error && error.message }, 'ingest failed');
      return { status: 'error', error: error && error.message };
    }
  }


  /**
   * OTA 对账（不依赖回执到达顺序）：设备重启后 fw_version 已等于任务固件版本，
   * 即使 QoS1 重投的 ota.update 回执为 1005/失败，也把 ota_devices 置 installed、任务收口。
   */
  async function reconcileOtaJobs() {
    const { rows } = await db.query(
      `SELECT d.job_id, d.device_id, f.version, d.status, d.error
         FROM ota_devices d
         JOIN ota_jobs j ON j.id = d.job_id
         JOIN firmware f ON f.id = j.firmware_id
         JOIN devices dev ON dev.device_id = d.device_id
        WHERE d.status <> 'installed' AND dev.fw_version = f.version
          AND (d.status <> 'failed' OR COALESCE(d.error, '') IN ('internal_error','timeout','reboot_lost','installed_after_reboot'))
          AND d.job_id = (SELECT max(d2.job_id) FROM ota_devices d2 JOIN ota_jobs j2 ON j2.id = d2.job_id
                           WHERE d2.device_id = d.device_id AND j2.firmware_id = j.firmware_id)`,
    );
    const touched = new Set();
    for (const row of rows) {
      await db.query(
        "UPDATE ota_devices SET status = 'installed', progress = 100, error = NULL, updated_at = now() WHERE job_id = $1 AND device_id = $2",
        [row.job_id, row.device_id],
      );
      // 只修当前 job 的命令（旧命令无 ota_job_id 时退回按设备/版本）。
      await db.query(
        `UPDATE command_jobs
            SET status = 'done',
                result = COALESCE(result, '{}'::jsonb) || '{"code":0,"msg":"installed_after_reboot"}'::jsonb,
                updated_at = now()
          WHERE device_id = $1 AND action = 'ota.update' AND params->>'version' = $2
            AND (ota_job_id = $3 OR (ota_job_id IS NULL AND (params->>'ota_job_id' = $3 OR params->>'ota_job_id' IS NULL)))
            AND status IN ('pending','sent','offline','failed')`,
        [row.device_id, row.version, String(row.job_id)],
      );
      touched.add(String(row.job_id));
    }
    for (const jobId of touched) {
      const stats = await db.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE status = 'installed')::int AS installed,
                count(*) FILTER (WHERE status IN ('failed','rollback'))::int AS failed
           FROM ota_devices WHERE job_id = $1`,
        [jobId],
      );
      const s2 = stats.rows[0];
      const allDone = s2.installed + s2.failed >= s2.total && s2.total > 0;
      await db.query(
        `UPDATE ota_jobs SET stats_json = $2::jsonb, executor_state = $3,
                status = CASE WHEN $3 = 'done' THEN 'done' ELSE status END,
                updated_at = now(), finished_at = CASE WHEN $3 = 'done' THEN now() ELSE finished_at END
          WHERE id = $1`,
        [jobId, JSON.stringify({ total: s2.total, installed: s2.installed, failed: s2.failed, updated_at: new Date().toISOString() }), allDone ? 'done' : 'running'],
      );
    }
    return touched.size;
  }

  return { processMessage, insertTelemetry, insertEvent, recordCommandResult, markDeviceOnline, pumpCommands, reconcileOtaJobs };
}
