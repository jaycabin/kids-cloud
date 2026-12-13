/** mqtt.js — MQTT 消费连接（内部身份 svc:ingest；QoS1；订阅 4 类主题，A31 只读）。 */
import mqtt from 'mqtt';

export const SUBSCRIBE_TOPICS = ['kids/+/telemetry', 'kids/+/event', 'kids/+/status', 'kids/+/cmd/result'];

export function createMqttConsumer({ url, username, password, clientId, onMessage, logger = console }) {
  const client = mqtt.connect(url, {
    username, password, clientId, clean: true, reconnectPeriod: 2000, connectTimeout: 5000, protocolVersion: 4,
  });
  client.on('connect', () => {
    client.subscribe(SUBSCRIBE_TOPICS, { qos: 1 }, (error) => {
      if (error) logger.error({ event: 'mqtt_subscribe_failed', err: error.message }, 'mqtt subscribe failed');
      else logger.info({ event: 'mqtt_connected', topics: SUBSCRIBE_TOPICS }, 'mqtt connected');
    });
  });
  client.on('message', (topic, payload) => { void onMessage(topic, payload); });
  client.on('error', (error) => logger.warn({ event: 'mqtt_error', err: error && error.message }, 'mqtt error'));
  return client;
}
