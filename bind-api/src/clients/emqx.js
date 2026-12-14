/**
 * clients/emqx.js — 调用 EMQX 5 REST 踢除 MQTT 会话并清授权缓存（契约 §6.4，v1.1 更新）。
 *
 * 流程（契约要求）：GET /api/v5/clients?username=... → DELETE /api/v5/clients/{clientid}
 *                  → DELETE /api/v5/clients/{clientid}/authorization/cache
 *                  （该端点 404 时降级 DELETE /api/v5/authorization/cache 清全局缓存）
 * 约束：单请求超时默认 2s、整体操作有总时限；任何失败只告警，绝不抛出影响主流程。
 * 未配置 EMQX_API_* 时降级为仅告警（生产必须配置，见 docs/04 §风险）。
 */

import { Buffer } from 'node:buffer';

/** 单次踢会话最多处理的会话数（防异常数据放大调用量）。 */
const MAX_CLIENTS_PER_KICK = 20;

/**
 * @param {{enabled:boolean, url:string|null, key:string|null, secret:string|null, timeoutMs:number}} config
 * @param {{info:Function, warn:Function}} logger
 */
export function createEmqxClient(config, logger) {
  const enabled = Boolean(config && config.enabled && config.url && config.key && config.secret);
  const authHeader = enabled
    ? `Basic ${Buffer.from(`${config.key}:${config.secret}`, 'utf8').toString('base64')}`
    : null;
  const timeoutMs = config && Number.isFinite(config.timeoutMs) ? config.timeoutMs : 2000;

  if (!enabled) {
    logger.warn(
      { event: 'emqx_api_disabled' },
      'EMQX_API_URL/KEY/SECRET not configured: kick session degraded to warning only (contract §6.3)',
    );
  }

  /**
   * 带超时的 EMQX REST 请求；返回 { ok, status, body }，网络/超时错误抛异常由调用方兜底。
   */
  async function request(method, path, deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('emqx_deadline_exceeded');
    const signal = AbortSignal.timeout(Math.min(timeoutMs, remaining));
    const response = await fetch(`${config.url}${path}`, {
      method,
      headers: { authorization: authHeader, accept: 'application/json' },
      signal,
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

  /** GET /api/v5/clients?username=...；返回 clientid 数组（最多 MAX_CLIENTS_PER_KICK）。 */
  async function listClients(username, deadline) {
    const { ok, status, body } = await request(
      'GET',
      `/api/v5/clients?username=${encodeURIComponent(username)}`,
      deadline,
    );
    if (!ok) throw new Error(`emqx_list_clients_${status}`);
    const items = body && Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : [];
    return items
      .map((item) => (item && typeof item.clientid === 'string' ? item.clientid : null))
      .filter((clientid) => clientid !== null)
      .slice(0, MAX_CLIENTS_PER_KICK);
  }

  /**
   * 踢除 username 对应的全部 MQTT 会话并清理授权缓存。
   * @param {string} username 例如 `usr:u10001` / `dev:KIDS-TEST01`
   * @returns {Promise<{ok:boolean, skipped:boolean, kicked:number, cacheCleared:boolean, error?:string}>}
   */
  async function kickUsername(username) {
    if (!enabled) {
      logger.warn({ event: 'emqx_kick_skipped', username }, 'EMQX REST not configured, skip kick session');
      return { ok: false, skipped: true, kicked: 0, cacheCleared: false };
    }
    const deadline = Date.now() + timeoutMs; // 整体操作总时限（含列会话+踢除+清缓存）
    let kicked = 0;
    let cacheCleared = false;
    let needGlobalCacheClear = false;

    try {
      const clientids = await listClients(username, deadline);
      for (const clientid of clientids) {
        try {
          await request('DELETE', `/api/v5/clients/${encodeURIComponent(clientid)}`, deadline);
          kicked += 1;
        } catch (error) {
          logger.warn(
            { event: 'emqx_kick_client_failed', username, clientid, err: error && error.message },
            'kick single client failed (continuing)',
          );
          continue;
        }
        // 清该会话的授权缓存；端点不存在（404）→ 记录，稍后清全局缓存
        try {
          const cache = await request(
            'DELETE',
            `/api/v5/clients/${encodeURIComponent(clientid)}/authorization/cache`,
            deadline,
          );
          if (cache.ok) cacheCleared = true;
          else if (cache.status === 404) needGlobalCacheClear = true;
          else needGlobalCacheClear = true;
        } catch (error) {
          needGlobalCacheClear = true;
          logger.warn(
            { event: 'emqx_authz_cache_failed', username, clientid, err: error && error.message },
            'clear per-client authorization cache failed',
          );
        }
      }

      // 降级：该 EMQX 版本无 per-client 缓存端点 → 清全局授权缓存
      if (needGlobalCacheClear) {
        try {
          const fallback = await request('DELETE', '/api/v5/authorization/cache', deadline);
          cacheCleared = fallback.ok || cacheCleared;
          if (!fallback.ok && fallback.status !== 404) {
            logger.warn({ event: 'emqx_authz_cache_global_failed', username, status: fallback.status }, 'global authz cache clear failed');
          }
        } catch (error) {
          logger.warn(
            { event: 'emqx_authz_cache_global_failed', username, err: error && error.message },
            'global authz cache clear failed',
          );
        }
      }

      logger.info({ event: 'emqx_kick', username, kicked, cache_cleared: cacheCleared }, 'MQTT sessions kicked');
      return { ok: true, skipped: false, kicked, cacheCleared };
    } catch (error) {
      logger.warn(
        { event: 'emqx_kick_failed', username, err: error && error.message },
        `EMQX kick session failed (business result unaffected, contract §6.4): ${error && error.message}`,
      );
      return { ok: false, skipped: false, kicked, cacheCleared, error: error && error.message };
    }
  }

  return Object.freeze({ enabled, kickUsername });
}

/**
 * EMQX 5 REST 命令发布器（bind-api 家长动作立即下发）。
 * 与 admin-api 的发布路径一致：POST /api/v5/publish，payload 为 JSON 字符串，qos 1。
 * 未配置 EMQX_API_* 时返回 {ok:false}，由 ingest-worker 的 command_jobs 泵送兜底。
 */
export function createEmqxPublisher(config, logger) {
  const enabled = Boolean(config && config.enabled && config.url && config.key && config.secret);
  const authHeader = enabled
    ? `Basic ${Buffer.from(`${config.key}:${config.secret}`, 'utf8').toString('base64')}`
    : null;
  const timeoutMs = config && Number.isFinite(Number(config.timeoutMs)) ? Number(config.timeoutMs) : 2000;
  return Object.freeze({
    enabled,
    async publish(topic, packet, options = {}) {
      if (!enabled) {
        logger.warn({ event: 'emqx_publish_skipped', topic }, 'EMQX REST not configured, leave command pending for ingest-worker');
        return { ok: false, skipped: true, reason: 'emqx_not_configured' };
      }
      try {
        const response = await fetch(`${config.url}/api/v5/publish`, {
          method: 'POST',
          headers: { authorization: authHeader, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            topic,
            payload: JSON.stringify(packet),
            qos: options.qos ?? 1,
            retain: Boolean(options.retain),
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await response.text();
        if (!response.ok) {
          logger.warn({ event: 'emqx_publish_failed', topic, status: response.status, body: text.slice(0, 160) }, 'EMQX publish failed');
          return { ok: false, status: response.status };
        }
        return { ok: true, status: response.status };
      } catch (error) {
        logger.warn({ event: 'emqx_publish_error', topic, err: error && error.message }, 'EMQX publish error');
        return { ok: false, error: error && error.message };
      }
    },
  });
}
