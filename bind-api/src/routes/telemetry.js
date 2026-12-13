/**
 * routes/telemetry.js — GET /api/telemetry/summary?days=（docs/02 v1.8 §6.5，家长 APP 用量聚合）。
 * 数据来源 ingest-worker 产出的 telemetry_daily；仅返回自己家庭设备；不走 raw 大表。
 */

import { AppError } from '../errors.js';

const OWNED = `EXISTS (SELECT 1 FROM devices d WHERE d.device_id = t.device_id
               AND (d.owner_user = $1 OR EXISTS (SELECT 1 FROM device_members m WHERE m.device_id = d.device_id AND m.user_id = $1)))`;

/** 合并多日/多设备 apps|categories：按 key 累加，保留 Top N（默认 10）。 */
function mergeTopN(rows, column, n = 10) {
  const totals = new Map();
  for (const row of rows) {
    const source = row[column];
    if (!source || typeof source !== 'object') continue;
    for (const [key, value] of Object.entries(source)) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) totals.set(key, (totals.get(key) ?? 0) + numeric);
    }
  }
  return Object.fromEntries([...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, n));
}

export function registerTelemetryRoutes(app, deps) {
  const { db } = deps;

  app.get('/api/telemetry/summary', { preHandler: deps.requireParent }, async (request, reply) => {
    const userId = request.parent.userId;
    const rawDays = Number((request.query ?? {}).days ?? 7);
    const days = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 30 ? rawDays : 7;
    if ((request.query ?? {}).days !== undefined && days !== Number((request.query ?? {}).days)) {
      throw new AppError(400, 'invalid_request', { message: 'days must be 1..30' });
    }

    const usageRows = await db.query(
      `SELECT t.device_id, t.top_apps, t.top_categories FROM telemetry_daily t
        WHERE t.day >= (CURRENT_DATE - ($2::int - 1)) AND ${OWNED}`,
      [userId, days],
    );
    const apps = mergeTopN(usageRows.rows, 'top_apps');
    const categories = mergeTopN(usageRows.rows, 'top_categories');
    const daily = await db.query(
      `SELECT t.day, t.device_id,
              SUM(t.traffic_rx_bytes)::bigint AS traffic_rx_bytes,
              SUM(t.traffic_tx_bytes)::bigint AS traffic_tx_bytes,
              SUM(t.online_minutes)::int AS online_minutes,
              SUM(t.event_count)::int AS event_count
         FROM telemetry_daily t
        WHERE t.day >= (CURRENT_DATE - ($2::int - 1)) AND ${OWNED}
        GROUP BY t.day, t.device_id
        ORDER BY t.day ASC, t.device_id ASC`,
      [userId, days],
    );
    const totals = {
      traffic_rx_bytes: 0,
      traffic_tx_bytes: 0,
      online_minutes: 0,
      event_count: 0,
    };
    const byDevice = new Map();
    for (const row of daily.rows) {
      const rx = Number(row.traffic_rx_bytes ?? 0);
      const tx = Number(row.traffic_tx_bytes ?? 0);
      totals.traffic_rx_bytes += rx;
      totals.traffic_tx_bytes += tx;
      totals.online_minutes += Number(row.online_minutes ?? 0);
      totals.event_count += Number(row.event_count ?? 0);
      const current = byDevice.get(row.device_id) ?? { device_id: row.device_id, traffic_rx_bytes: 0, traffic_tx_bytes: 0, online_minutes: 0, event_count: 0 };
      current.traffic_rx_bytes += rx;
      current.traffic_tx_bytes += tx;
      current.online_minutes += Number(row.online_minutes ?? 0);
      current.event_count += Number(row.event_count ?? 0);
      byDevice.set(row.device_id, current);
    }
    return reply.send({
      range_days: days,
      totals,
      apps,
      categories,
      daily: daily.rows.map((row) => ({
        day: row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day),
        device_id: row.device_id,
        traffic_rx_bytes: Number(row.traffic_rx_bytes ?? 0),
        traffic_tx_bytes: Number(row.traffic_tx_bytes ?? 0),
        online_minutes: Number(row.online_minutes ?? 0),
        event_count: Number(row.event_count ?? 0),
      })),
      devices: [...byDevice.values()],
      request_id: request.id,
    });
  });
}
