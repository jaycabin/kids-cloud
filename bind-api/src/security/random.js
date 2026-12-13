/**
 * security/random.js — 密码学安全随机值（设备 secret / bind_code）。
 * 契约 §2.2、§6.3 I1：secret = 32 字节随机 hex（64 字符）；bind_code = 6 位十进制。
 */

import { randomBytes, randomInt } from 'node:crypto';

/** 生成 len 字节随机数的 hex 字符串（设备 secret 用 32 → 64 字符）。 */
export function randomHex(byteLength = 32) {
  if (!Number.isInteger(byteLength) || byteLength < 16 || byteLength > 64) {
    throw new RangeError('randomHex byteLength must be an integer between 16 and 64');
  }
  return randomBytes(byteLength).toString('hex');
}

/** 6 位十进制 bind_code（允许前导 0，均匀分布，用 randomInt 而非 Math.random）。 */
export function randomBindCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}
