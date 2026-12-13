/**
 * security/hash.js — admin 密码 argon2id 哈希（与 bind-api 参数一致）。
 * m=19456 KiB、t=2、p=1、argon2id；校验失败一律 false（不区分原因）。
 */

import { Algorithm, hash, verify } from '@node-rs/argon2';

export const ARGON2_OPTIONS = Object.freeze({
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
});

export async function hashPassword(plain) {
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new TypeError('hashPassword expects a non-empty string');
  }
  return hash(plain, ARGON2_OPTIONS);
}

export async function verifyPassword(storedHash, plain) {
  if (typeof storedHash !== 'string' || storedHash.length === 0) return false;
  if (typeof plain !== 'string' || plain.length === 0) return false;
  try {
    return await verify(storedHash, plain, { algorithm: Algorithm.Argon2id });
  } catch {
    return false;
  }
}

let dummyHashPromise = null;

/** 不存在用户也执行一次等耗时校验，防账号枚举。始终 false。 */
export async function verifyDummyPassword(plain) {
  if (dummyHashPromise === null) {
    dummyHashPromise = hash('admin-timing-equalization-dummy-secret', ARGON2_OPTIONS);
  }
  const dummyHash = await dummyHashPromise;
  try {
    await verify(dummyHash, typeof plain === 'string' ? plain : '', { algorithm: Algorithm.Argon2id });
  } catch {
    // 结果恒 false
  }
  return false;
}

/** 启动预热：避免首个"不存在用户"登录请求多出一次 hash 耗时。 */
export async function warmUpDummyHash() {
  await verifyDummyPassword('warmup');
}
