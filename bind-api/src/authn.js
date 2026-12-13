/**
 * authn.js — HTTP 认证守卫。
 *   requireParent       : Bearer JWT（契约 §6.1：每次校验签名/exp/token_version/status=active/用户存在）
 *   requireInternalToken: /internal/* 的 x-internal-token 常数时间比较（契约 §6.3）
 */

import { AppError } from './errors.js';
import { TokenError } from './security/jwt.js';
import { timingSafeStringEqual } from './policy.js';

/** 解析 `Authorization: Bearer <token>`；非法/缺失返回 null。 */
export function extractBearerToken(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const match = /^Bearer[ ]+([^\s]+)$/i.exec(headerValue.trim());
  return match ? match[1] : null;
}

/**
 * @param {{db: {query: Function}, tokens: {verify: Function}}} deps
 * @returns {(request: import('fastify').FastifyRequest) => Promise<void>}
 */
export function createRequireParent({ db, tokens }) {
  return async function requireParent(request) {
    const token = extractBearerToken(request.headers.authorization);
    if (!token) throw new AppError(401, 'invalid_token');

    let claims;
    try {
      claims = tokens.verify(token);
    } catch (error) {
      if (error instanceof TokenError) {
        throw new AppError(401, 'invalid_token', { cause: error, message: `token_${error.reason}` });
      }
      throw error;
    }

    const { rows } = await db.query(
      'SELECT user_id, token_version, status FROM parents WHERE user_id = $1',
      [claims.userId],
    );
    const parent = rows[0];
    if (!parent || parent.status !== 'active' || parent.token_version !== claims.tokenVersion) {
      throw new AppError(401, 'invalid_token');
    }
    request.parent = { userId: parent.user_id, tokenVersion: parent.token_version, jti: claims.jti };
  };
}

/**
 * @param {{internalToken: string}} options
 * @returns {(request: import('fastify').FastifyRequest) => Promise<void>}
 */
export function createRequireInternalToken({ internalToken }) {
  return async function requireInternalToken(request) {
    const provided = request.headers['x-internal-token'];
    if (typeof provided !== 'string' || !timingSafeStringEqual(provided, internalToken)) {
      throw new AppError(401, 'unauthorized');
    }
  };
}
