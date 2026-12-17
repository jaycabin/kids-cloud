/**
 * policy.js — 角色权限矩阵与设备动作边界（纯函数，零 IO，可单测）。
 * 契约 docs/14 §3.2（角色）与 §3.3（设备动作白名单）。
 *
 * 权限点（permission）命名：<resource>:<verb>
 *   dashboard:read, devices:read, devices:action, families:read, families:renew,
 *   orders:read, orders:write, codes:read, codes:write, service:read,
 *   alerts:read, alerts:ack, audit:read, operators:read, operators:write
 */

export const ROLES = Object.freeze(['superadmin', 'operator', 'support', 'tech', 'viewer']);
export const ADMIN_STATUS = Object.freeze(['active', 'disabled']);
export const OPERATOR_ROLES = ROLES; // POST/PATCH 允许的 role 值

/** 设备动作白名单：仅 router-agent 已支持的 MQTT 动作 + 管理侧 disable/enable（§3.3）。 */
export const MQTT_DEVICE_ACTIONS = Object.freeze([
  'net.block',
  'net.allow',
  'quiz.enable',
  'quiz.disable',
  'quiz.unlock',
  'quiz.extend',
  'quiz.policy.set',
  'net.whitelist.set',
  'device.reboot',
  'config.resend',
  'ota.check',
  'ota.update',
]);
export const ADMIN_DEVICE_ACTIONS = Object.freeze(['device.disable', 'device.enable']);
export const DEVICE_ACTIONS = Object.freeze([...MQTT_DEVICE_ACTIONS, ...ADMIN_DEVICE_ACTIONS]);

/** support 仅允许"断网 / 恢复 / 解锁"（§3.2）。 */
export const SUPPORT_DEVICE_ACTIONS = Object.freeze(['net.block', 'net.allow', 'quiz.unlock']);

const ALL_PERMISSIONS = Object.freeze([
  'dashboard:read',
  'devices:read',
  'devices:action',
  'families:read',
  'families:renew',
  'orders:read',
  'orders:write',
  'codes:read',
  'codes:write',
  'service:read',
  'alerts:read',
  'alerts:ack',
  'alerts:refresh',
  'audit:read',
  'operators:read',
  'operators:write',
  // V1.5（docs/15）
  'firmware:read',
  'firmware:write',
  'ota:read',
  'ota:write',
  'content:read',
  'content:write',
  'tickets:read',
  'tickets:write',
  // V1.8（docs/02 §6.5 / docs/16 §4.6）
  'exam:read',
  'exam:write',
  // T50b（docs/02 v1.8 §6.5）
  'telemetry:read',
  'events:read',
  'events:manage',
  'remote:execute',
  'appver:read',
  'appver:write',
]);

/** 角色 → 权限集合（§3.2）。dashboard:read 对所有可登录角色开放（只读总览，便于登录后首屏）。 */
const ROLE_MATRIX = Object.freeze({
  superadmin: new Set(ALL_PERMISSIONS),
  operator: new Set([
    'dashboard:read',
    'devices:read',
    'devices:action',
    'families:read',
    'families:renew',
    'orders:read',
    'orders:write',
    'codes:read',
    'codes:write',
    'service:read',
    'alerts:read',
    'alerts:ack',
    'alerts:refresh',
    'audit:read',
    'firmware:read',
    'firmware:write',
    'ota:read',
    'ota:write',
    'content:read',
    'content:write',
    'tickets:read',
    'tickets:write',
    'exam:read',
    'exam:write',
    'telemetry:read',
    'events:read',
    'events:manage',
    'remote:execute',
    'appver:read',
    'appver:write',
  ]),
  support: new Set([
    'dashboard:read',
    'devices:read',
    'devices:action', // 动作范围由 canDeviceAction 再限制为 SUPPORT_DEVICE_ACTIONS
    'families:read',
    'families:renew',
    'orders:read',
    'service:read',
    'alerts:read',
    'alerts:ack',
    'alerts:refresh',
    'audit:read',
    'firmware:read',
    'ota:read',
    'content:read',
    'tickets:read',
    'tickets:write',
    'exam:read',
    'telemetry:read',
    'events:read',
    'events:manage',
    'appver:read',
  ]),
  tech: new Set([
    'dashboard:read',
    'devices:read',
    'devices:action',
    'alerts:read',
    'alerts:ack',
    'alerts:refresh',
    'audit:read',
    'firmware:read',
    'firmware:write',
    'ota:read',
    'ota:write',
    'content:read',
    'tickets:read',
    'exam:read',
    'telemetry:read',
    'events:read',
    'remote:execute',
    'appver:read',
  ]),
  viewer: new Set([
    'dashboard:read',
    'devices:read',
    'families:read',
    'orders:read',
    'service:read',
    'alerts:read',
    'audit:read',
    'firmware:read',
    'ota:read',
    'content:read',
    'tickets:read',
    'exam:read',
    'telemetry:read',
    'events:read',
    'appver:read',
  ]),
});

/** 角色是否拥有某权限。未知角色/权限一律 false（fail-closed）。 */
export function can(role, permission) {
  const set = ROLE_MATRIX[role];
  return Boolean(set && set.has(permission));
}

/** 列出角色的全部权限（测试/前端菜单可用）。 */
export function permissionsOf(role) {
  return [...(ROLE_MATRIX[role] ?? [])];
}

/** 角色是否允许某设备动作（support 有限动作；其余有 devices:action 的角色可用全部白名单）。 */
export function canDeviceAction(role, action) {
  if (!DEVICE_ACTIONS.includes(action)) return false;
  if (!can(role, 'devices:action')) return false;
  if (role === 'support') return SUPPORT_DEVICE_ACTIONS.includes(action);
  return true;
}

/** 动作是否属于 MQTT 动作（false = device.disable/enable 管理动作）。 */
export function isMqttAction(action) {
  return MQTT_DEVICE_ACTIONS.includes(action);
}

/** 角色显示名（错误信息/审计用）。 */
export const ROLE_LABEL = Object.freeze({
  superadmin: '超管',
  operator: '运营',
  support: '客服',
  tech: '技术',
  viewer: '只读',
});
