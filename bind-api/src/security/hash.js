/**
 * security/hash.js — argon2id 哈希封装（契约 §2.2）。
 * 参数显式固定为 OWASP 基线：m=19456 KiB、t=2、p=1、argon2id，
 * 避免依赖库默认值漂移；校验失败一律 false（fail-closed，不区分原因）。
 */

import { Algorithm, hash, verify } from '@node-rs/argon2';

export const ARGON2_OPTIONS = Object.freeze({
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
});

/** 计算 argon2id 哈希（设备 secret / 家长密码 / bind_code 共用）。 */
export async function hashSecret(plain) {
  if (typeof plain !== 'string' || plain.length === 0) {
    throw new TypeError('hashSecret expects a non-empty string');
  }
  return hash(plain, ARGON2_OPTIONS);
}

/**
 * 校验哈希；非法 hash/库异常/空输入一律 false。
 * 注意：调用方不得把「行不存在」「密码错」「disabled」区分返回给客户端（契约 §2.2）。
 */
export async function verifySecret(storedHash, plain) {
  if (typeof storedHash !== 'string' || storedHash.length === 0) return false;
  if (typeof plain !== 'string' || plain.length === 0) return false;
  try {
    return await verify(storedHash, plain, { algorithm: Algorithm.Argon2id });
  } catch {
    return false;
  }
}

let dummyHashPromise = null;

/**
 * 用户/设备不存在时执行等耗时校验，防用户名枚举（契约 §2.2「校验耗时 >30ms 本身即防枚举」）。
 * 始终返回 false。
 */
export async function verifyDummy(plain) {
  if (dummyHashPromise === null) {
    dummyHashPromise = hash('timing-equalization-dummy-secret', ARGON2_OPTIONS);
  }
  const dummyHash = await dummyHashPromise;
  try {
    await verify(dummyHash, typeof plain === 'string' ? plain : '', { algorithm: Algorithm.Argon2id });
  } catch {
    // 忽略：结果恒为 false
  }
  return false;
}

/** 启动预热：提前生成 dummy hash，避免首个「不存在用户」登录请求多出一次 hash 耗时。 */
export async function warmUpDummyHash() {
  await verifyDummy('warmup');
}
