import mqtt from 'mqtt';
import pg from 'pg';

const { Client } = pg;
const db = new Client({
  host: process.env.PGHOST || 'kids-admin-postgres',
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || 'kids',
  user: process.env.PGUSER || 'kids_app',
  password: process.env.PGPASSWORD,
});
await db.connect();

const broker = process.env.MQTT_URL || 'mqtt://kids-emqx-test:1883';
const client = mqtt.connect(broker, {
  clientId: 'svc:test-status-bridge',
  username: process.env.MQTT_USERNAME || 'svc:ingest',
  password: process.env.MQTT_PASSWORD,
  clean: true,
  reconnectPeriod: 3000,
  connectTimeout: 10000,
});
client.on('connect', () => {
  console.log(JSON.stringify({ event: 'connected', broker }));
  client.subscribe('kids/+/status', { qos: 1 }, (err) => {
    if (err) console.error(JSON.stringify({ event: 'subscribe_failed', error: err.message }));
  });
});
client.on('error', (err) => console.error(JSON.stringify({ event: 'mqtt_error', error: err.message })));
client.on('message', async (topic, buf) => {
  try {
    const m = /^kids\/([^/]+)\/status$/.exec(topic);
    if (!m) return;
    const deviceId = m[1];
    const p = JSON.parse(buf.toString('utf8'));
    const online = p.online === true;
    await db.query(
      `INSERT INTO devices_admin_meta (device_id, online, first_seen_at, last_seen_at)
       VALUES ($1, $2, CASE WHEN $2 THEN now() ELSE NULL END, CASE WHEN $2 THEN now() ELSE NULL END)
       ON CONFLICT (device_id) DO UPDATE SET
         online = EXCLUDED.online,
         last_seen_at = CASE WHEN EXCLUDED.online THEN now() ELSE devices_admin_meta.last_seen_at END`,
      [deviceId, online],
    );
    if (typeof p.fw === 'string' && p.fw.length <= 64) {
      await db.query('UPDATE devices SET fw_version=$1, updated_at=now() WHERE device_id=$2', [p.fw, deviceId]);
    }
    console.log(JSON.stringify({ event: 'status', device_id: deviceId, online, fw: p.fw || null, model: p.model || null }));
  } catch (err) {
    console.error(JSON.stringify({ event: 'status_failed', error: err.message }));
  }
});
process.on('SIGTERM', async () => { client.end(true); await db.end().catch(() => {}); process.exit(0); });
