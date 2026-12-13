/**
 * commands.js — 设备指令发布 / EMQX 会话踢除（docs/14 §3.3）。
 *
 * 生产：ADMIN_EMQX_API_URL/KEY/SECRET 配置后，发布 MQTT（EMQX REST /api/v5/publish，QoS1，不 retain）；
 *       device.disable/enable 通过 EMQX REST 踢会话（GET clients?username → DELETE clients/{id}）。
 * 未配置 / 测试：stub —— 仅返回"已提交"并记录（不伪造设备执行；V1 不等设备回执）。
 *
 * 结果统一：{ submitted:true, transport:'emqx'|'stub', topic, packet }；异常向上抛由路由转 502。
 */

import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

const MAX_CLIENTS_PER_KICK = 20;

/**
 * @param {object} config loadConfig() 产物
 * @param {{info:Function, warn:Function, error:Function}} logger
 */
export function createCommandPublisher(config, logger) {
  const emqx = config.emqx ?? { enabled: false, timeoutMs: 2000, usernamePrefix: 'dev:' };
  const enabled = Boolean(emqx.enabled && emqx.url && emqx.key && emqx.secret);
  const authHeader = enabled
    ? `Basic ${Buffer.from(`${emqx.key}:${emqx.secret}`, 'utf8').toString('base64')}`
    : null;
  const timeoutMs = Number.isFinite(emqx.timeoutMs) ? emqx.timeoutMs : 2000;
  let warnedDisabled = false;

  /** 构建与契约 §3.2 一致的命令 payload（ts=Unix 秒；id 32 hex）。 */
  function buildCommandPacket(action, params = {}) {
    return {
      v: 1,
      id: randomUUID().replace(/-/g, '').slice(0, 32),
      ts: Math.floor(Date.now() / 1000),
      action,
      params: params ?? {},
      ttl: 30,
    };
  }

  async function emqxRequest(method, path) {
    const response = await fetch(`${emqx.url}${path}`, {
      method,
      headers: { authorization: authHeader, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { ok: response.ok, status: response.status, body };
  }

  /**
   * 发布设备指令（MQTT QoS1；V1 只记录"已提交"，不等设备回执）。
   * @param {string} deviceId
   * @param {string} action 白名单 MQTT 动作
   * @param {object} params
   */
  async function publish(deviceId, action, params = {}) {
    const packet = buildCommandPacket(action, params);
    const topic = `kids/${deviceId}/cmd`;
    if (!enabled) {
      if (!warnedDisabled) {
        warnedDisabled = true;
        logger.warn(
          { event: 'command_publisher_stub', hint: 'ADMIN_EMQX_API_URL/KEY/SECRET 未配置：指令仅记录为已提交（stub）' },
          'command publisher running in stub mode',
        );
      }
      logger.info({ event: 'device.command', device_id: deviceId, action, transport: 'stub', topic }, 'command submitted (stub)');
      return { submitted: true, transport: 'stub', topic, packet };
    }
    const response = await fetch(`${emqx.url}/api/v5/publish`, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ topic, payload: JSON.stringify(packet), qos: 1, retain: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      logger.error({ event: 'device.command_failed', device_id: deviceId, action, status: response.status }, 'EMQX publish failed');
      throw Object.assign(new Error(`emqx_publish_${response.status}`), { statusCode: 502, body: text.slice(0, 200) });
    }
    logger.info({ event: 'device.command', device_id: deviceId, action, transport: 'emqx', topic }, 'command submitted');
    return { submitted: true, transport: 'emqx', topic, packet };
  }

  /** 踢除某 username 的 MQTT 会话（device.disable/I2 类）；失败仅告警（不阻塞主流程）。 */
  async function kickUsername(username) {
    if (!enabled) {
      logger.warn({ event: 'emqx_kick_skipped', username }, 'EMQX REST 未配置，跳过踢会话（stub）');
      return { ok: false, skipped: true, kicked: 0 };
    }
    try {
      const list = await emqxRequest('GET', `/api/v5/clients?username=${encodeURIComponent(username)}`);
      if (!list.ok) throw new Error(`emqx_list_clients_${list.status}`);
      const items = list.body && Array.isArray(list.body.data) ? list.body.data : [];
      const clientids = items
        .map((item) => (item && typeof item.clientid === 'string' ? item.clientid : null))
        .filter(Boolean)
        .slice(0, MAX_CLIENTS_PER_KICK);
      let kicked = 0;
      for (const clientid of clientids) {
        const response = await emqxRequest('DELETE', `/api/v5/clients/${encodeURIComponent(clientid)}`);
        if (response.ok) kicked += 1;
      }
      // 清授权缓存（契约 §6.4）：per-client 404/失败时降级清全局
      for (const clientid of clientids) {
        const response = await emqxRequest('DELETE', `/api/v5/clients/${encodeURIComponent(clientid)}/authorization/cache`);
        if (!response.ok) {
          await emqxRequest('DELETE', '/api/v5/authorization/cache').catch(() => null);
          break;
        }
      }
      logger.info({ event: 'emqx_kick', username, kicked }, 'MQTT sessions kicked');
      return { ok: true, skipped: false, kicked };
    } catch (error) {
      logger.warn({ event: 'emqx_kick_failed', username, err: error && error.message }, 'EMQX kick failed (business result unaffected)');
      return { ok: false, skipped: false, kicked: 0, error: error && error.message };
    }
  }

  return Object.freeze({
    enabled,
    transport: enabled ? 'emqx' : 'stub',
    publish,
    kickUsername,
    buildCommandPacket,
  });
}
