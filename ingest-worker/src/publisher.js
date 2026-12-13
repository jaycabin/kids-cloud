/** publisher.js — EMQX REST 发布（usr/{uid}/events 推送；A31：worker 不直连 MQTT 发布）。 */
export function createEmqxPublisher({ url, apiKey, apiSecret }) {
  const base = (url || '').replace(/\/$/, '');
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
  return {
    async publish(topic, payload, { qos = 1, retain = false } = {}) {
      if (!base) return { ok: false, skipped: true };
      const response = await fetch(`${base}/api/v5/publish`, {
        method: 'POST',
        headers: { authorization: `Basic ${auth}`, 'content-type': 'application/json' },
        body: JSON.stringify({ topic, payload: JSON.stringify(payload), qos, retain }),
      });
      return { ok: response.ok, skipped: false, status: response.status };
    },
  };
}

export function createStubPublisher(handler = async () => ({ ok: true })) {
  const calls = [];
  return {
    calls,
    async publish(topic, payload, options = {}) { calls.push({ topic, payload, options }); return handler(topic, payload, options); },
  };
}
