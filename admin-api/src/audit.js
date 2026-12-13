/**
 * audit.js — admin_audit 写入（docs/14 §4/§5：所有写操作写审计）。
 * 敏感信息（密码/secret/token/cookie）绝不进入 detail；5xx 不改变业务结果时用 best-effort。
 */

import { isIP } from 'node:net';

/**
 * @param {{query: Function}} db
 * @param {{warn: Function}} logger
 */
export function createAudit(db, logger) {
  /**
   * @param {{operatorId?: number|null, operatorName?: string|null, action: string,
   *          targetType?: string|null, targetId?: string|null, detail?: object|null,
   *          ip?: string|null, result?: string}} entry
   * @param {{query: Function}} [queryable] 事务 client 或默认 db
   * @returns {Promise<number|null>} audit id
   */
  async function write(entry, queryable = db) {
    const ip = typeof entry.ip === 'string' && isIP(entry.ip) ? entry.ip : null;
    const detail = entry.detail === undefined || entry.detail === null ? null : JSON.stringify(entry.detail);
    const { rows } = await queryable.query(
      `INSERT INTO admin_audit (operator_id, operator_name, action, target_type, target_id, detail, ip, result)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        entry.operatorId ?? null,
        entry.operatorName ?? null,
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        detail,
        ip,
        entry.result ?? 'ok',
      ],
    );
    return rows[0] ? Number(rows[0].id) : null;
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
