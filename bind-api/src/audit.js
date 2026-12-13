/**
 * audit.js — audit_log 写入（契约 §7 表结构、§6.2 P5/P6、§4.4 clientid 审计）。
 * 规则：
 *   - 敏感明文（密码、secret、bind_code、token）绝不进入 detail / 日志；
 *   - 主流程写 audit 失败不得改变业务结果：事务内写入失败回滚业务动作，
 *     事务外使用 writeBestEffort（仅告警）。
 */

import { isIP } from 'node:net';

const ACTOR_TYPES = new Set(['parent', 'device', 'admin', 'system']);

/**
 * @param {{query: Function}} db
 * @param {{warn: Function}} logger
 */
export function createAudit(db, logger) {
  /**
   * @param {{actorType:string, actorId?:string|null, action:string, deviceId?:string|null,
   *          result?:string, ip?:string|null, detail?:object|null}} entry
   * @param {{query: Function}} [queryable] 事务 client（tx）或默认 db
   */
  async function write(entry, queryable = db) {
    const actorType = ACTOR_TYPES.has(entry.actorType) ? entry.actorType : 'system';
    const ip = typeof entry.ip === 'string' && isIP(entry.ip) ? entry.ip : null;
    const detail = entry.detail === undefined || entry.detail === null ? null : JSON.stringify(entry.detail);
    await queryable.query(
      `INSERT INTO audit_log (actor_type, actor_id, action, device_id, result, ip, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [actorType, entry.actorId ?? null, entry.action, entry.deviceId ?? null, entry.result ?? 'ok', ip, detail],
    );
  }

  /** 事务外审计：失败仅结构化告警，不影响业务响应。 */
  function writeBestEffort(entry) {
    write(entry).catch((error) => {
      logger.warn(
        { event: 'audit_write_failed', action: entry.action, err: error && error.name },
        'audit log write failed (best effort)',
      );
    });
  }

  return { write, writeBestEffort };
}
