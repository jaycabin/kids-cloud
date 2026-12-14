/** index.js — ingest-worker 入口：DB + MQTT 订阅 + 命令泵 + 健康检查（/healthz）。 */
import { createServer } from 'node:http';

import { pino } from 'pino';

import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createMqttConsumer } from './mqtt.js';
import { createEmqxPublisher } from './publisher.js';
import { createIngestWorker } from './worker.js';

export async function start(env = process.env) {
  const config = loadConfig(env);
  const logger = pino({ level: config.logLevel, base: { service: 'ingest-worker', version: config.serviceVersion } });
  const db = createDb({ connectionString: config.dbUrl });
  const publisher = createEmqxPublisher({ url: config.emqxApiUrl, apiKey: config.emqxApiKey, apiSecret: config.emqxApiSecret });
  const worker = createIngestWorker({ db, publisher, logger });
  const client = createMqttConsumer({
    url: config.mqttUrl, username: config.mqttUsername, password: config.mqttPassword ?? undefined,
    clientId: config.mqttClientId, logger,
    onMessage: (topic, payload) => worker.processMessage(topic, payload),
  });
  const pump = setInterval(() => {
    void worker.pumpCommands()
      .then(() => worker.reconcileOtaJobs())
      .catch((error) => logger.error({ event: 'pump_failed', err: error && error.message }, 'pump failed'));
  }, config.pumpIntervalMs);
  pump.unref();
  const health = createServer((request, response) => {
    if (request.url !== '/healthz') { response.writeHead(404).end('not found'); return; }
    db.ping().then(() => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, status: 'ok', mqtt: client.connected })))
      .catch(() => response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, status: 'degraded' })));
  });
  await new Promise((resolve) => health.listen(config.healthPort, config.healthHost, resolve));
  logger.info({ event: 'started', port: config.healthPort, mqtt: config.mqttUrl }, 'ingest-worker listening');
  let stopping = false;
  async function shutdown(signal) {
    if (stopping) return; stopping = true;
    logger.info({ event: 'shutdown', signal }, 'shutting down');
    clearInterval(pump);
    await new Promise((resolve) => health.close(resolve));
    await new Promise((resolve) => client.end(true, {}, resolve));
    await db.close();
  }
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void shutdown(signal); });
  return { config, logger, db, worker, client, health, shutdown };
}

const isEntrypoint = process.argv[1] && process.argv[1].endsWith('index.js');
if (isEntrypoint) {
  start().catch((error) => { console.error(`[ingest-worker] failed to start: ${error && error.message ? error.message : error}`); process.exit(1); });
}
