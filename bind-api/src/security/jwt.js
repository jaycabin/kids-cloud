/**
 * security/jwt.js — 家长 JWT 签发/校验（契约 §6.1：HS256，API_TOKEN_SECRET ≥32 字节）。
 * claims：sub=user_id、ver=token_version、iat、exp、jti。
 * 校验只接受 HS256，显式限定算法防算法混淆；签名/时效之外的存在性、
 * status=active、token_version 一致性由 authn.js 查库完成（契约 §6.1「每次请求校验」）。
 */

import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

export class TokenError extends Error {
  /** @param {'invalid'|'expired'|'malformed'} reason */
  constructor(reason) {
    super(`token_${reason}`);
    this.name = 'TokenError';
    this.reason = reason;
  }
}

/**
 * @param {{secret: string, ttlHours: number}} options
 */
export function createTokenService({ secret, ttlHours }) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('API_TOKEN_SECRET must be at least 32 characters');
  }
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) {
    throw new Error('TOKEN_TTL_HOURS must be a positive number');
  }
  const ttlSeconds = Math.floor(ttlHours * 3600);

  return Object.freeze({
    ttlSeconds,

    /**
     * 签发 access token。
     * @param {{userId: string, tokenVersion: number}} claims
     * @returns {{token: string, expiresAt: Date, jti: string, issuedAt: Date}}
     */
    issue({ userId, tokenVersion }) {
      const jti = randomUUID();
      const token = jwt.sign({ sub: userId, ver: tokenVersion, jti }, secret, {
        algorithm: 'HS256',
        expiresIn: ttlSeconds,
      });
      const decoded = jwt.decode(token);
      return {
        token,
        jti,
        issuedAt: new Date(decoded.iat * 1000),
        expiresAt: new Date(decoded.exp * 1000),
      };
    },

    /**
     * 校验签名与 exp，返回 claims；任何异常统一抛 TokenError（不泄露细节）。
     * @param {string} token
     */
    verify(token) {
      if (typeof token !== 'string' || token.length === 0) throw new TokenError('invalid');
      let payload;
      try {
        payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
      } catch (error) {
        const expired = error && error.name === 'TokenExpiredError';
        throw new TokenError(expired ? 'expired' : 'invalid');
      }
      if (
        typeof payload !== 'object' ||
        typeof payload.sub !== 'string' ||
        payload.sub.length === 0 ||
        !Number.isInteger(payload.ver) ||
        !Number.isFinite(payload.exp) ||
        typeof payload.jti !== 'string'
      ) {
        throw new TokenError('malformed');
      }
      return {
        userId: payload.sub,
        tokenVersion: payload.ver,
        jti: payload.jti,
        issuedAt: new Date(payload.iat * 1000),
        expiresAt: new Date(payload.exp * 1000),
      };
    },
  });
}
