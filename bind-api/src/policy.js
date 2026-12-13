/**
 * policy.js — 纯函数安全策略层（零 npm 依赖，仅 Node 标准库，可直接 `node --test`）。
 *
 * 覆盖契约 docs/02-contracts.md：
 *   §2.1 username 双模式解析、clientid 约定
 *   §4   MQTT 认证判定（退回给调用方补充 DB 行）
 *   §5.1 ACL 判定矩阵（按顺序：action → 反通配 → 主题格式 → principal 矩阵 → retain）
 *   §2.2 密码强度（P2/I4/I5 共用）
 * 本模块不做 IO、不读环境变量、不抛异常（非法输入一律返回 deny），便于单测与复用。
 */

import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

/** 契约 §0：device_id / user_id 正则 */
export const ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
/** 主题设备段提取（契约 §5.1 第 4 条；v1.8 增加 telemetry/event；不含通配） */
const TOPIC_RE = /^kids\/([A-Za-z0-9_-]{3,64})\/(cmd|cmd\/result|status|telemetry|event)$/;
/** 家庭事件推送主题（v1.8） */
const USR_EVENT_RE = /^usr\/([A-Za-z0-9_-]{3,64})\/events$/;
/** MQTT 协议主题长度上限（EMQX 实际限制 65535 字节，此处只防异常输入） */
const MAX_TOPIC_LENGTH = 65535;

export const PRINCIPAL_DEVICE = 'device';
export const PRINCIPAL_PARENT = 'parent';

const ALLOW = (reason) => ({ result: 'allow', reason });
const DENY = (reason) => ({ result: 'deny', reason });

// ---------------------------------------------------------------------------
// §2.1 username 双模式解析
// ---------------------------------------------------------------------------

/**
 * 解析 MQTT username，只做**格式与模式**判定；裸 ID 的归属需要调用方查 DB。
 *
 * 规则（契约 §2.1）：
 *   `dev:{device_id}` → 设备；`usr:{user_id}` → 家长；`{裸ID}` → 先 devices 后 parents，
 *   两表同名 → 拒绝并 audit（安全优先，见 decideBareIdentity）。前缀大小写敏感。
 *
 * @param {unknown} raw
 * @returns {{ok:true, mode:'prefixed', principalType:'device'|'parent', id:string, normalizedUsername:string}
 *          |{ok:true, mode:'bare', principalType:null, id:string, normalizedUsername:string}
 *          |{ok:false, reason:string}}
 */
export function resolveUsername(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'username_not_string' };
  if (raw.length === 0) return { ok: false, reason: 'username_missing' };
  if (raw.length > 128) return { ok: false, reason: 'username_too_long' };

  if (raw.startsWith('dev:')) {
    const id = raw.slice(4);
    if (!ID_RE.test(id)) return { ok: false, reason: 'invalid_device_id' };
    return { ok: true, mode: 'prefixed', principalType: PRINCIPAL_DEVICE, id, normalizedUsername: raw };
  }
  if (raw.startsWith('usr:')) {
    const id = raw.slice(4);
    if (!ID_RE.test(id)) return { ok: false, reason: 'invalid_user_id' };
    return { ok: true, mode: 'prefixed', principalType: PRINCIPAL_PARENT, id, normalizedUsername: raw };
  }
  // 旧端裸 ID：先 devices 后 parents，必须查表定归属
  if (!ID_RE.test(raw)) return { ok: false, reason: 'invalid_username_format' };
  return { ok: true, mode: 'bare', principalType: null, id: raw, normalizedUsername: raw };
}

/**
 * 裸 ID 的双表查询结果 → principal 归属（契约 §2.1「两表都存在同名则拒绝」）。
 * @param {{device?:object|null, parent?:object|null}} rows
 * @returns {{ok:true, principalType:'device'|'parent', row:object}|{ok:false, reason:string}}
 */
export function decideBareIdentity(rows = {}) {
  const { device = null, parent = null } = rows;
  if (device && parent) return { ok: false, reason: 'ambiguous_identity' };
  if (device) return { ok: true, principalType: PRINCIPAL_DEVICE, row: device };
  if (parent) return { ok: true, principalType: PRINCIPAL_PARENT, row: parent };
  return { ok: false, reason: 'unknown_principal' };
}

/**
 * 设备 clientid 约定（契约 §2.1）：`dev:{id}` 标准；旧端 `{id}` 接受但需 audit。
 * @returns {{ok:boolean, legacy:boolean}}
 */
export function classifyDeviceClientId(clientId, deviceId) {
  if (clientId === `dev:${deviceId}`) return { ok: true, legacy: false };
  if (clientId === deviceId) return { ok: true, legacy: true };
  return { ok: false, legacy: false };
}

/**
 * 家长 clientid 约定：`app:{user_id}:{8-32位随机}`（契约 §2.1）。
 * 仅用于审计提示，契约未要求拒绝不合约定的 clientid，故不参与 allow/deny。
 * @returns {{ok:boolean}}
 */
export function classifyParentClientId(clientId, userId) {
  if (typeof clientId !== 'string') return { ok: false };
  const prefix = `app:${userId}:`;
  if (!clientId.startsWith(prefix)) return { ok: false };
  const suffix = clientId.slice(prefix.length);
  return { ok: /^[A-Za-z0-9_-]{8,32}$/.test(suffix) };
}

// ---------------------------------------------------------------------------
// §4 MQTT 认证判定
// ---------------------------------------------------------------------------

/**
 * 认证判定（调用方已完成 username 解析、DB 查询与 argon2 校验）。
 * 契约 §4：缺凭据 deny；status='active' 且校验通过 allow；其余 deny。
 * 注意：不得区分「用户不存在 / 密码错」，两者都返回同一 reason 供日志使用，
 * 响应体只有 {"result":"deny"}。
 *
 * @param {{principalType?:'device'|'parent'|null, id?:string|null, status?:string|null,
 *          passwordProvided?:boolean, passwordVerified?:boolean}} input
 * @returns {{result:'allow'|'deny', is_superuser:false, reason:string}}
 */
export function decideAuth(input = {}) {
  const principalType = input.principalType ?? null;
  const id = input.id ?? null;
  if ((principalType !== PRINCIPAL_DEVICE && principalType !== PRINCIPAL_PARENT) || !id) {
    return { ...DENY('unknown_principal'), is_superuser: false };
  }
  if (input.passwordProvided !== true) return { ...DENY('missing_credentials'), is_superuser: false };
  if (input.passwordVerified !== true) return { ...DENY('invalid_credentials'), is_superuser: false };
  if (input.status !== 'active') return { ...DENY('account_not_active'), is_superuser: false };
  return { result: 'allow', is_superuser: false, reason: 'ok' };
}

// ---------------------------------------------------------------------------
// §5.1 ACL 判定
// ---------------------------------------------------------------------------

/**
 * retain 字段归一化。EMQX 可能发字符串 "true"/"false"，也可能因占位符不支持而缺失。
 * @param {unknown} raw
 * @returns {true|false|null|'invalid'} null = 字段缺失（EMQX 降级，按 false 处理并告警）；
 *          'invalid' = 存在但无法识别 → publish 收敛为 deny（fail-closed）。
 */
export function parseRetain(raw) {
  if (raw === true || raw === 'true' || raw === 1 || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === 0 || raw === '0') return false;
  if (raw === undefined || raw === null || raw === '') return null;
  // EMQX 未替换占位符时可能原样透传，按「缺失」处理，避免 ACL 全量拒绝
  if (typeof raw === 'string' && (raw === 'undefined' || raw === 'null' || raw.startsWith('${'))) return null;
  return 'invalid';
}

/**
 * 契约 §5.1 第 2–4 条（不查 DB 即可拒绝的部分）：
 * action 合法 → 反通配（+/#/$/$share） → 主题精确格式。
 * @param {{action?:unknown, topic?:unknown}} request
 * @returns {{ok:true, action:'publish'|'subscribe',
 *            topic:{deviceId:string, kind:'cmd'|'cmd_result'|'status'}}
 *          |{ok:false, reason:string}}
 */
export function precheckAclRequest(request = {}) {
  const { action, topic } = request;
  if (action !== 'publish' && action !== 'subscribe') return { ok: false, reason: 'invalid_action' };
  if (typeof topic !== 'string' || topic.length === 0) return { ok: false, reason: 'invalid_topic' };
  if (topic.length > MAX_TOPIC_LENGTH) return { ok: false, reason: 'invalid_topic' };
  if (topic.startsWith('$share/')) return { ok: false, reason: 'shared_subscription' };
  if (topic.includes('+') || topic.includes('#') || topic.includes('$')) {
    return { ok: false, reason: 'wildcard_or_reserved_topic' };
  }
  const match = TOPIC_RE.exec(topic);
  if (match) {
    const kind =
      match[2] === 'cmd' ? 'cmd'
        : match[2] === 'cmd/result' ? 'cmd_result'
          : match[2] === 'telemetry' ? 'telemetry'
            : match[2] === 'event' ? 'event'
              : 'status';
    return { ok: true, action, topic: { deviceId: match[1], kind } };
  }
  const usrMatch = USR_EVENT_RE.exec(topic);
  if (usrMatch) {
    return { ok: true, action, topic: { userId: usrMatch[1], kind: 'usr_events' } };
  }
  return { ok: false, reason: 'invalid_topic' };
}

/**
 * 契约 §5.1 第 6–7 条判定矩阵（principal 已由调用方查 DB 解析）。
 *
 * retain 解释：
 *   - `null`（EMQX 未下发该字段，降级模式）按 false 处理，但由 route 记告警；
 *   - `'invalid'` 按 fail-closed，凡发布路径直接 deny；
 *   - 设备 status publish 的「必须 retain」是协议预期，契约第 7 条未列为 deny 条件，
 *     故不作为拒绝依据（见 docs/04 契约解释记录）。
 *
 * @param {{action?:'publish'|'subscribe', kind?:'cmd'|'cmd_result'|'status', topicDeviceId?:string,
 *          principal?:{type:'device'|'parent', id:string, isOwnerOrMember?:boolean}|null,
 *          retain?:unknown}} input
 * @returns {{result:'allow'|'deny', reason:string}}
 */
export function decideAclMatrix(input = {}) {
  const { action, kind, topicDeviceId, topicUserId, principal } = input;
  if (action !== 'publish' && action !== 'subscribe') return DENY('invalid_action');
  if (kind !== 'usr_events' && !topicDeviceId) return DENY('invalid_topic');
  if (!principal || !principal.id || !principal.type) return DENY('unknown_principal');

  const retain = parseRetain(input.retain);
  const retainPoisoned = retain === true || retain === 'invalid';

  if (kind === 'usr_events') {
    if (!topicUserId) return DENY('invalid_topic');
    if (principal.type === PRINCIPAL_PARENT) {
      if (principal.id !== topicUserId) return DENY('cross_user');
      return action === 'subscribe' ? ALLOW('parent_sub_usr_events') : DENY('parent_pub_usr_events');
    }
    return DENY('device_usr_events');
  }

  if (principal.type === PRINCIPAL_DEVICE) {
    if (principal.id !== topicDeviceId) return DENY('cross_device');
    if (kind === 'cmd') {
      return action === 'subscribe' ? ALLOW('device_sub_cmd') : DENY('device_pub_cmd');
    }
    if (kind === 'cmd_result') {
      if (action === 'subscribe') return DENY('device_sub_result');
      return retainPoisoned ? DENY('device_pub_result_retained') : ALLOW('device_pub_result');
    }
    if (kind === 'status') {
      return action === 'subscribe' ? DENY('device_sub_status') : ALLOW('device_pub_status');
    }
    if (kind === 'telemetry' || kind === 'event') {
      if (action === 'subscribe') return DENY(`device_sub_${kind}`);
      return retainPoisoned ? DENY(`device_pub_${kind}_retained`) : ALLOW(`device_pub_${kind}`);
    }
    return DENY('invalid_topic');
  }

  if (principal.type === PRINCIPAL_PARENT) {
    if (principal.isOwnerOrMember !== true) return DENY('not_owner_or_member');
    if (kind === 'cmd') {
      if (action === 'subscribe') return DENY('parent_sub_cmd');
      return retainPoisoned ? DENY('parent_pub_retained_cmd') : ALLOW('parent_pub_cmd');
    }
    if (kind === 'cmd_result') {
      return action === 'publish' ? DENY('parent_pub_result') : ALLOW('parent_sub_result');
    }
    if (kind === 'status') {
      return action === 'publish' ? DENY('parent_pub_status') : ALLOW('parent_sub_status');
    }
    // v1.8：家长不直接订阅设备 telemetry/event（由 worker 消费 → usr/{uid}/events）
    if (kind === 'telemetry' || kind === 'event') return DENY(`parent_${kind}_not_allowed`);
    return DENY('invalid_topic');
  }

  return DENY('unknown_principal');
}

/**
 * 完整 ACL 判定（便捷入口：结构预检 + 矩阵；route 为省 DB 用时先 precheck 再查 principal）。
 * @param {{action?:unknown, topic?:unknown, retain?:unknown, principal?:object|null}} input
 * @returns {{result:'allow'|'deny', reason:string}}
 */
export function decideAcl(input = {}) {
  const pre = precheckAclRequest({ action: input.action, topic: input.topic });
  if (!pre.ok) return DENY(pre.reason);
  return decideAclMatrix({
    action: pre.action,
    kind: pre.topic.kind,
    topicDeviceId: pre.topic.deviceId,
    topicUserId: pre.topic.userId,
    principal: input.principal ?? null,
    retain: input.retain,
  });
}

// ---------------------------------------------------------------------------
// 来源 CIDR 白名单（契约 §1/§8：/mqtt/* 仅接受 172.29.0.0/24）
// ---------------------------------------------------------------------------

/** 去掉 IPv6 方括号/zone，并把 IPv4-mapped 地址（::ffff:1.2.3.4）还原成 IPv4。 */
export function normalizeRemoteAddress(raw) {
  if (typeof raw !== 'string') return null;
  let ip = raw.trim();
  if (ip.length === 0) return null;
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1];
  return isIP(ip) ? ip : null;
}

/**
 * 解析 CIDR 列表（逗号/空白分隔，支持 IPv4/IPv6 与裸 IP）。配置校验用。
 * @returns {{ok:true, cidrs:string[]}|{ok:false, invalid:string[]}}
 */
export function parseCidrList(input) {
  if (input === undefined || input === null) return { ok: false, invalid: ['<empty>'] };
  const parts = String(input).split(/[\s,]+/).filter((part) => part.length > 0);
  if (parts.length === 0) return { ok: false, invalid: ['<empty>'] };
  const cidrs = [];
  const invalid = [];
  for (const part of parts) {
    const slash = part.indexOf('/');
    const address = slash === -1 ? part : part.slice(0, slash);
    const ip = normalizeRemoteAddress(address);
    const family = ip === null ? 0 : isIP(ip);
    if (!family) {
      invalid.push(part);
      continue;
    }
    const maxPrefix = family === 4 ? 32 : 128;
    let prefix = maxPrefix;
    if (slash !== -1) {
      const rawPrefix = part.slice(slash + 1);
      if (!/^\d{1,3}$/.test(rawPrefix)) {
        invalid.push(part);
        continue;
      }
      prefix = Number(rawPrefix);
      if (prefix < 0 || prefix > maxPrefix) {
        invalid.push(part);
        continue;
      }
    }
    cidrs.push(`${ip}/${prefix}`);
  }
  return invalid.length > 0 ? { ok: false, invalid } : { ok: true, cidrs };
}

/**
 * 构造来源 IP 匹配器：只接受 CIDR 内的地址；无法解析的地址一律不通过（fail-closed）。
 * @param {string[]} cidrs parseCidrList 的产物
 * @returns {(rawIp:unknown) => boolean}
 */
export function createIpMatcher(cidrs) {
  const blockList = new BlockList();
  for (const cidr of cidrs) {
    const [address, prefix] = cidr.split('/');
    const family = isIP(address);
    if (family === 4) blockList.addSubnet(address, Number(prefix), 'ipv4');
    else if (family === 6) blockList.addSubnet(address, Number(prefix), 'ipv6');
  }
  return function isAllowed(rawIp) {
    const ip = normalizeRemoteAddress(rawIp);
    if (!ip) return false;
    const family = isIP(ip);
    if (family === 4) return blockList.check(ip, 'ipv4');
    if (family === 6) return blockList.check(ip, 'ipv6');
    return false;
  };
}

// ---------------------------------------------------------------------------
// §2.2 / §6.2 P2 密码强度
// ---------------------------------------------------------------------------

export const PASSWORD_POLICY = Object.freeze({ minLength: 10, maxLength: 128 });

/**
 * 新密码规则（契约 §6.2 P2）：≥10 位且同时含字母与数字。
 * maxLength 是防 argon2 资源滥用的实现上界（契约未规定，见 docs/04）。
 * @returns {{ok:boolean, reason:string}}
 */
export function checkPasswordStrength(password, policy = PASSWORD_POLICY) {
  if (typeof password !== 'string') return { ok: false, reason: 'invalid' };
  if (password.length < policy.minLength) return { ok: false, reason: 'too_short' };
  if (password.length > policy.maxLength) return { ok: false, reason: 'too_long' };
  if (!/[A-Za-z]/.test(password)) return { ok: false, reason: 'missing_letter' };
  if (!/[0-9]/.test(password)) return { ok: false, reason: 'missing_digit' };
  return { ok: true, reason: 'ok' };
}

/**
 * 常数时间字符串比较（op token / 内部令牌），长度不同直接 false 不泄露长度之外信息。
 */
export function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

// ---------------------------------------------------------------------------
// §4/§5 回调响应序列化（v1.1：ACL 必须 200 且永不为空/204）
// ---------------------------------------------------------------------------

/**
 * /mqtt/auth 响应体：allow 必须带 is_superuser:false，deny 只带 result。
 * @param {{result:string}} decision
 * @returns {{result:'allow'|'deny', is_superuser?:false}}
 */
export function serializeAuthResponse(decision) {
  if (decision && decision.result === 'allow') return { result: 'allow', is_superuser: false };
  return { result: 'deny' };
}

/**
 * /mqtt/acl 响应体：契约 v1.1 要求 HTTP 200 且 `result` 字段永远存在（204/空响应会被 EMQX 视为 allow）。
 * 未知/异常 decision 一律收敛为 deny（fail-closed）。
 * @param {{result:string}} decision
 * @returns {{result:'allow'|'deny'}}
 */
export function serializeAclResponse(decision) {
  if (decision && decision.result === 'allow') return { result: 'allow' };
  return { result: 'deny' };
}

/**
 * MQTT 撞库锁定的 auth_failures.subject（契约 v1.1 §4：peerhost 用于 MQTT 锁定与审计）。
 * 规则：peerhost 为合法 IP 时 `username|peerhost`（账号+来源组合，避免单一恶意 IP 触发账号级锁定）；
 * peerhost 缺失/非法时降级为仅 `username`，不得报错。
 * @param {string} username
 * @param {unknown} peerhost
 * @returns {string}
 */
export function buildMqttLockoutSubject(username, peerhost) {
  const name = typeof username === 'string' ? username.slice(0, 128) : '';
  const ip = normalizeRemoteAddress(peerhost);
  return ip ? `${name}|${ip}`.slice(0, 255) : name;
}

