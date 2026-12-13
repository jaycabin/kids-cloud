/**
 * test/helpers/seed.js — 用真实 argon2id 写入测试数据（与生产 P1/P5/MQTT 认证同一路径）。
 *
 * 每个测试文件按需 seed 2–3 个凭据即可：argon2（m=19 MiB, t=2）单次约 20–30ms，可接受。
 */

import { hashSecret } from '../../src/security/hash.js';

/** 测试家长密码（满足 P2/I4/I5 策略：≥10 位且含字母+数字）。 */
export const PARENT_PASSWORD = 'ParentPass123';
export const PARENT_PASSWORD_2 = 'ParentPass456';

/** 设备 secret（生产为 64 hex；测试用等价长度的可读字符串即可）。 */
export function deviceSecret(deviceId) {
  return `test-device-secret-${deviceId}`;
}

/**
 * 插入家长（argon2id 真 hash）。
 * @returns {Promise<{userId: string, passwordHash: string}>}
 */
export async function seedParent(db, { userId, password = PARENT_PASSWORD, status = 'active', tokenVersion = 0 }) {
  const passwordHash = await hashSecret(password);
  await db.query(
    `INSERT INTO parents (user_id, password_hash, status, token_version)
     VALUES ($1, $2, $3, $4)`,
    [userId, passwordHash, status, tokenVersion],
  );
  return { userId, passwordHash };
}

/**
 * 插入设备（argon2id 真 hash：secret 与 bind_code）。
 * @returns {Promise<{deviceId: string, secret: string, bindCode: string}>}
 */
export async function seedDevice(
  db,
  { deviceId, secret = deviceSecret(deviceId), bindCode = '123456', ownerUserId = null, status = 'active' },
) {
  const [secretHash, bindCodeHash] = await Promise.all([hashSecret(secret), hashSecret(bindCode)]);
  await db.query(
    `INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at, status)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [deviceId, secretHash, bindCodeHash, ownerUserId, ownerUserId ? new Date() : null, status],
  );
  return { deviceId, secret, bindCode };
}
