/**
 * policy.js 纯函数单元测试 —— 零依赖，`node --test` 即可运行（无需 npm install）。
 * 覆盖契约 docs/02-contracts.md §2.1 / §4 / §5.1 / §6.2 P2 与 CIDR 白名单。
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  PASSWORD_POLICY,
  buildMqttLockoutSubject,
  checkPasswordStrength,
  classifyDeviceClientId,
  classifyParentClientId,
  createIpMatcher,
  decideAcl,
  decideAclMatrix,
  decideAuth,
  decideBareIdentity,
  normalizeRemoteAddress,
  parseCidrList,
  parseRetain,
  precheckAclRequest,
  resolveUsername,
  serializeAclResponse,
  serializeAuthResponse,
  timingSafeStringEqual,
} from '../src/policy.js';

const DEVICE_ID = 'KIDS-TEST01';
const OTHER_DEVICE_ID = 'KIDS-OTHER02';
const USER_ID = 'u10001';
const OTHER_USER_ID = 'u20002';

const TOPICS = Object.freeze({
  cmd: `kids/${DEVICE_ID}/cmd`,
  result: `kids/${DEVICE_ID}/cmd/result`,
  status: `kids/${DEVICE_ID}/status`,
});
const owner = { type: 'parent', id: USER_ID, isOwnerOrMember: true };
const stranger = { type: 'parent', id: OTHER_USER_ID, isOwnerOrMember: false };
const selfDevice = { type: 'device', id: DEVICE_ID };
const otherDevice = { type: 'device', id: OTHER_DEVICE_ID };

/** 结构预检 + 矩阵判定联合入口，断言主题结构合法后返回判定。 */
function decideMatrix(action, topic, principal, retain = false) {
  const pre = precheckAclRequest({ action, topic });
  assert.equal(pre.ok, true, `fixture topic should pass precheck: ${topic} (${pre.reason})`);
  return decideAclMatrix({
    action: pre.action,
    kind: pre.topic.kind,
    topicDeviceId: pre.topic.deviceId,
    principal,
    retain,
  });
}

function assertResult(decision, expected, label) {
  assert.equal(decision.result, expected, `${label} → expected ${expected}, got ${decision.result} (${decision.reason})`);
}

// ---------------------------------------------------------------------------
// §2.1 username 双模式
// ---------------------------------------------------------------------------

describe('resolveUsername 双模式解析（契约 §2.1）', () => {
  test('dev: 前缀 → 设备 principal', () => {
    assert.deepEqual(resolveUsername(`dev:${DEVICE_ID}`), {
      ok: true,
      mode: 'prefixed',
      principalType: 'device',
      id: DEVICE_ID,
      normalizedUsername: `dev:${DEVICE_ID}`,
    });
  });

  test('usr: 前缀 → 家长 principal', () => {
    assert.deepEqual(resolveUsername(`usr:${USER_ID}`), {
      ok: true,
      mode: 'prefixed',
      principalType: 'parent',
      id: USER_ID,
      normalizedUsername: `usr:${USER_ID}`,
    });
  });

  test('裸 ID → 需要查表定归属（principalType 未知）', () => {
    const result = resolveUsername(DEVICE_ID);
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'bare');
    assert.equal(result.principalType, null);
    assert.equal(result.id, DEVICE_ID);
  });

  test('裸 ID 长度边界：3 与 64 合法，2 与 65 非法', () => {
    assert.equal(resolveUsername('abc').ok, true);
    assert.equal(resolveUsername('A'.repeat(64)).ok, true);
    assert.equal(resolveUsername('ab').ok, false);
    assert.equal(resolveUsername('A'.repeat(65)).ok, false);
  });

  test('合法字符集：字母/数字/下划线/连字符；空格、斜杠、点、中文均拒绝', () => {
    assert.equal(resolveUsername('dev:A_b-9').ok, true);
    for (const bad of ['dev:bad id', 'dev:KIDS/1', 'dev:KIDS.TEST', 'dev:设备一', 'KIDS TEST', 'KIDS/TEST']) {
      assert.equal(resolveUsername(bad).ok, false, `should reject ${JSON.stringify(bad)}`);
    }
  });

  test('缺省/非法类型拒绝', () => {
    for (const bad of [undefined, null, '', 'dev:', 'usr:', 'dev:ab', 'usr:ab']) {
      assert.equal(resolveUsername(bad).ok, false, `should reject ${JSON.stringify(bad)}`);
    }
    assert.equal(resolveUsername(123).reason, 'username_not_string');
  });

  test('前缀大小写敏感，未知前缀拒绝（不猜测归属）', () => {
    assert.equal(resolveUsername('DEV:ABCDEF').ok, false);
    assert.equal(resolveUsername('USR:u10001').ok, false);
    assert.equal(resolveUsername('foo:ABCDEF').ok, false);
    // 无冒号的单词是合法旧端裸 ID
    assert.equal(resolveUsername('dev').ok, true);
  });
});

describe('decideBareIdentity 裸 ID 双表归属（契约 §2.1）', () => {
  test('仅 devices 命中 → 设备', () => {
    const result = decideBareIdentity({ device: { device_id: 'ABC' }, parent: null });
    assert.equal(result.ok, true);
    assert.equal(result.principalType, 'device');
  });

  test('仅 parents 命中 → 家长', () => {
    const result = decideBareIdentity({ device: null, parent: { user_id: 'u1x' } });
    assert.equal(result.ok, true);
    assert.equal(result.principalType, 'parent');
  });

  test('两表同名 → 拒绝（安全优先，供 audit）', () => {
    const result = decideBareIdentity({ device: { device_id: 'SAME' }, parent: { user_id: 'SAME' } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'ambiguous_identity');
  });

  test('两表都未命中 → 未知 principal', () => {
    assert.deepEqual(decideBareIdentity({ device: null, parent: null }), { ok: false, reason: 'unknown_principal' });
    assert.deepEqual(decideBareIdentity(), { ok: false, reason: 'unknown_principal' });
  });
});

describe('clientid 约定（契约 §2.1）', () => {
  test('设备 clientid：dev:{id} 标准，裸 {id} 旧端兼容需 audit', () => {
    assert.deepEqual(classifyDeviceClientId(`dev:${DEVICE_ID}`, DEVICE_ID), { ok: true, legacy: false });
    assert.deepEqual(classifyDeviceClientId(DEVICE_ID, DEVICE_ID), { ok: true, legacy: true });
    assert.deepEqual(classifyDeviceClientId('something-else', DEVICE_ID), { ok: false, legacy: false });
    assert.deepEqual(classifyDeviceClientId(`dev:${OTHER_DEVICE_ID}`, DEVICE_ID), { ok: false, legacy: false });
    assert.deepEqual(classifyDeviceClientId(undefined, DEVICE_ID), { ok: false, legacy: false });
  });

  test('家长 clientid：app:{user_id}:{8-32位随机}', () => {
    assert.deepEqual(classifyParentClientId(`app:${USER_ID}:a1b2c3d4`, USER_ID), { ok: true });
    assert.deepEqual(classifyParentClientId(`app:${USER_ID}:${'x'.repeat(32)}`, USER_ID), { ok: true });
    assert.deepEqual(classifyParentClientId(`app:${USER_ID}:short`, USER_ID), { ok: false });
    assert.deepEqual(classifyParentClientId(`app:${USER_ID}:${'x'.repeat(33)}`, USER_ID), { ok: false });
    assert.deepEqual(classifyParentClientId(`app:${OTHER_USER_ID}:a1b2c3d4`, USER_ID), { ok: false });
    assert.deepEqual(classifyParentClientId(undefined, USER_ID), { ok: false });
  });
});

// ---------------------------------------------------------------------------
// §4 MQTT 认证判定
// ---------------------------------------------------------------------------

describe('decideAuth MQTT 认证判定（契约 §4）', () => {
  const verified = { passwordProvided: true, passwordVerified: true };

  test('设备/家长 status=active 且校验通过 → allow', () => {
    for (const principalType of ['device', 'parent']) {
      const decision = decideAuth({ principalType, id: DEVICE_ID, status: 'active', ...verified });
      assert.equal(decision.result, 'allow');
      assert.equal(decision.is_superuser, false);
    }
  });

  test('密码未提供 → deny', () => {
    const decision = decideAuth({ principalType: 'device', id: DEVICE_ID, status: 'active', passwordProvided: false, passwordVerified: false });
    assert.equal(decision.result, 'deny');
    assert.equal(decision.reason, 'missing_credentials');
  });

  test('密码错误与「行不存在」不可区分：均为 invalid_credentials deny', () => {
    const wrongPassword = decideAuth({ principalType: 'parent', id: 'unknown', status: null, ...verified, passwordVerified: false });
    const missingRow = decideAuth({ principalType: null, id: null, status: null, ...verified, passwordVerified: false });
    assert.equal(wrongPassword.result, 'deny');
    assert.equal(wrongPassword.reason, 'invalid_credentials');
    assert.equal(missingRow.result, 'deny');
    assert.equal(missingRow.is_superuser, false);
  });

  test('status 非 active（disabled/缺失）→ deny，即使密码正确', () => {
    for (const status of ['disabled', undefined, null]) {
      const decision = decideAuth({ principalType: 'device', id: DEVICE_ID, status, ...verified });
      assert.equal(decision.result, 'deny');
      assert.equal(decision.reason, 'account_not_active');
    }
  });

  test('principal 未知 → deny', () => {
    assert.equal(decideAuth({}).result, 'deny');
    assert.equal(decideAuth({ principalType: 'admin', id: 'x', ...verified, status: 'active' }).result, 'deny');
  });
});

// ---------------------------------------------------------------------------
// §5.1 ACL 结构预检（第 2–4 条）
// ---------------------------------------------------------------------------

describe('precheckAclRequest 结构预检（契约 §5.1 第 2–4 条）', () => {
  test('三类精确主题与两种 action 均合法，kind 映射正确', () => {
    const expected = { cmd: 'cmd', result: 'cmd_result', status: 'status' };
    for (const [key, topic] of Object.entries(TOPICS)) {
      for (const action of ['publish', 'subscribe']) {
        const result = precheckAclRequest({ action, topic });
        assert.equal(result.ok, true, `${action} ${topic}`);
        assert.equal(result.action, action);
        assert.equal(result.topic.deviceId, DEVICE_ID);
        assert.equal(result.topic.kind, expected[key]);
      }
    }
  });

  test('action 非 publish|subscribe → deny（优先于主题校验）', () => {
    for (const action of [undefined, null, '', 'get', 'PUBLISH', 'publish ', 'subscribe\n']) {
      const result = precheckAclRequest({ action, topic: TOPICS.cmd });
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'invalid_action');
    }
  });

  test('反通配：+/#/$ 与 $SYS/$share 全部 deny', () => {
    const cases = [
      ['kids/+/cmd', 'wildcard_or_reserved_topic'],
      ['kids/#', 'wildcard_or_reserved_topic'],
      ['#', 'wildcard_or_reserved_topic'],
      ['+', 'wildcard_or_reserved_topic'],
      ['$SYS/brokers/+/uptime', 'wildcard_or_reserved_topic'],
      [`$share/group/kids/${DEVICE_ID}/cmd`, 'shared_subscription'],
      [`$queue/kids/${DEVICE_ID}/cmd`, 'wildcard_or_reserved_topic'],
      [`kids/${DEVICE_ID}/cmd/result/#`, 'wildcard_or_reserved_topic'],
      [`kids/${DEVICE_ID}/st+atus`, 'wildcard_or_reserved_topic'],
      [`kids/${DEVICE_ID}/$cmd`, 'wildcard_or_reserved_topic'],
    ];
    for (const [topic, reason] of cases) {
      const result = precheckAclRequest({ action: 'subscribe', topic });
      assert.equal(result.ok, false, `should reject ${topic}`);
      assert.equal(result.reason, reason, topic);
    }
  });

  test('主题格式不匹配 → deny（精确正则，不做宽松解析）', () => {
    const cases = [
      'kids/ab/cmd',
      `kids/${'A'.repeat(65)}/cmd`,
      `kids/${DEVICE_ID}/CMD`,
      `kids/${DEVICE_ID}/cmd/x`,
      `kids/${DEVICE_ID}/cmd/result/x`,
      `other/${DEVICE_ID}/cmd`,
      'kids//cmd',
      `kids/${DEVICE_ID}`,
      `kids/${DEVICE_ID}/cmd/`,
      `kids/${DEVICE_ID}/status/`,
      `kids/${DEVICE_ID}/cmd\n`,
      'kids/kid test/cmd',
      '',
      123,
      null,
      undefined,
    ];
    for (const topic of cases) {
      const result = precheckAclRequest({ action: 'publish', topic });
      assert.equal(result.ok, false, `should reject ${JSON.stringify(topic)}`);
      assert.equal(result.reason, 'invalid_topic', JSON.stringify(topic));
    }
  });
});

// ---------------------------------------------------------------------------
// §5.1 判定矩阵（第 6–7 条）
// ---------------------------------------------------------------------------

describe('ACL 矩阵 · device principal（契约 §5.1 矩阵）', () => {
  test('设备自己的 cmd：可订阅、不可发布（A9 防伪造家长）', () => {
    assertResult(decideMatrix('subscribe', TOPICS.cmd, selfDevice), 'allow', 'device sub own cmd');
    assertResult(decideMatrix('publish', TOPICS.cmd, selfDevice), 'deny', 'device pub own cmd');
  });

  test('设备自己的 cmd/result：可发布、不可订阅', () => {
    assertResult(decideMatrix('publish', TOPICS.result, selfDevice), 'allow', 'device pub result');
    assertResult(decideMatrix('subscribe', TOPICS.result, selfDevice), 'deny', 'device sub result');
  });

  test('设备自己的 status：可发布、不可订阅', () => {
    assertResult(decideMatrix('publish', TOPICS.status, selfDevice), 'allow', 'device pub status');
    assertResult(decideMatrix('subscribe', TOPICS.status, selfDevice), 'deny', 'device sub status');
  });

  test('跨设备（A5）：六个方向全部 deny', () => {
    for (const topic of Object.values(TOPICS)) {
      for (const action of ['publish', 'subscribe']) {
        assertResult(decideMatrix(action, topic, otherDevice), 'deny', `cross-device ${action} ${topic}`);
      }
    }
  });

  test('未绑定设备（owner_user IS NULL）：矩阵只看 device_id，不依赖绑定状态', () => {
    // ACL 判定不读取 owner 字段，故未绑定设备同样只能操作自己的三条主题
    assertResult(decideMatrix('subscribe', TOPICS.cmd, selfDevice), 'allow', 'unbound device sub own cmd');
    assertResult(decideMatrix('publish', TOPICS.result, selfDevice), 'allow', 'unbound device pub own result');
    assertResult(decideMatrix('subscribe', TOPICS.cmd, otherDevice), 'deny', 'unbound device cross deny');
  });

  test('retain 投毒：device 发布 cmd/result 带 retain 或未知 retain → deny', () => {
    for (const retain of [true, 'true', 1, '1', 'maybe']) {
      assertResult(decideMatrix('publish', TOPICS.result, selfDevice, retain), 'deny', `device result retain=${JSON.stringify(retain)}`);
    }
    for (const retain of [false, 'false', 0, '0']) {
      assertResult(decideMatrix('publish', TOPICS.result, selfDevice, retain), 'allow', `device result retain=${JSON.stringify(retain)}`);
    }
    // EMQX 未下发 retain 字段（降级模式）：按 false 处理，不阻断设备上行
    assertResult(decideMatrix('publish', TOPICS.result, selfDevice, undefined), 'allow', 'device result retain missing');
  });

  test('设备订阅 cmd 时 retain 字段无意义，不影响 allow', () => {
    assertResult(decideMatrix('subscribe', TOPICS.cmd, selfDevice, true), 'allow', 'device sub cmd with retain');
  });
});

describe('ACL 矩阵 · parent principal（契约 §5.1 矩阵）', () => {
  test('owner：发布 cmd allow（retain=false），订阅 cmd deny', () => {
    assertResult(decideMatrix('publish', TOPICS.cmd, owner, false), 'allow', 'owner pub cmd');
    assertResult(decideMatrix('publish', TOPICS.cmd, owner, 'false'), 'allow', 'owner pub cmd retain="false"');
    assertResult(decideMatrix('subscribe', TOPICS.cmd, owner), 'deny', 'owner sub cmd');
  });

  test('member 与 owner 权限一致（device_members 预留）', () => {
    const member = { type: 'parent', id: 'u30003', isOwnerOrMember: true };
    assertResult(decideMatrix('publish', TOPICS.cmd, member, false), 'allow', 'member pub cmd');
    assertResult(decideMatrix('subscribe', TOPICS.result, member), 'allow', 'member sub result');
  });

  test('parent 发布 retained cmd → deny（防 retained 指令投毒）', () => {
    for (const retain of [true, 'true']) {
      assertResult(decideMatrix('publish', TOPICS.cmd, owner, retain), 'deny', `owner pub retained cmd=${retain}`);
    }
    // 无法识别的 retain 值：fail-closed
    assertResult(decideMatrix('publish', TOPICS.cmd, owner, 'maybe'), 'deny', 'owner pub cmd retain=maybe');
    // 字段缺失（EMQX 降级为三字段）：放行并记告警，避免 ACL 全量拒绝
    assertResult(decideMatrix('publish', TOPICS.cmd, owner, undefined), 'allow', 'owner pub cmd retain missing');
  });

  test('parent 订阅 cmd/result、订阅 status allow；发布二者 deny', () => {
    assertResult(decideMatrix('subscribe', TOPICS.result, owner), 'allow', 'owner sub result');
    assertResult(decideMatrix('publish', TOPICS.result, owner), 'deny', 'owner pub result');
    assertResult(decideMatrix('subscribe', TOPICS.status, owner), 'allow', 'owner sub status');
    assertResult(decideMatrix('publish', TOPICS.status, owner), 'deny', 'owner pub status');
  });

  test('非 owner/member：六个方向全部 deny（A7）', () => {
    for (const topic of Object.values(TOPICS)) {
      for (const action of ['publish', 'subscribe']) {
        assertResult(decideMatrix(action, topic, stranger), 'deny', `stranger ${action} ${topic}`);
      }
    }
  });
});

describe('ACL 矩阵 · 未知 principal / 缺字段（fail-closed）', () => {
  test('principal 为 null/{}/{admin} → deny', () => {
    assertResult(decideMatrix('publish', TOPICS.cmd, null), 'deny', 'null principal');
    assertResult(decideMatrix('publish', TOPICS.cmd, {}), 'deny', 'empty principal');
    assertResult(decideMatrix('publish', TOPICS.cmd, { type: 'admin', id: 'root' }), 'deny', 'admin principal');
    assertResult(decideMatrix('publish', TOPICS.cmd, { type: 'parent', id: USER_ID }), 'deny', 'missing isOwnerOrMember');
  });

  test('缺 kind/topicDeviceId/action → deny', () => {
    assert.equal(decideAclMatrix({ action: 'publish', topicDeviceId: DEVICE_ID, principal: owner }).result, 'deny');
    assert.equal(decideAclMatrix({ action: 'publish', kind: 'cmd', principal: owner }).result, 'deny');
    assert.equal(decideAclMatrix({ kind: 'cmd', topicDeviceId: DEVICE_ID, principal: owner }).result, 'deny');
  });
});

describe('decideAcl 完整入口（结构预检 + 矩阵）', () => {
  test('通配/非法 action 在结构层即被拒绝', () => {
    assert.equal(decideAcl({ action: 'subscribe', topic: 'kids/+/cmd' }).reason, 'wildcard_or_reserved_topic');
    assert.equal(decideAcl({ action: 'get', topic: TOPICS.cmd }).reason, 'invalid_action');
    assert.equal(decideAcl({ action: 'publish', topic: 'bad/topic' }).reason, 'invalid_topic');
  });

  test('合法主题走矩阵：owner 发布 cmd allow，跨设备 deny，未知 principal deny', () => {
    assert.equal(decideAcl({ action: 'publish', topic: TOPICS.cmd, retain: false, principal: owner }).result, 'allow');
    assert.equal(decideAcl({ action: 'publish', topic: TOPICS.cmd, retain: true, principal: owner }).result, 'deny');
    assert.equal(decideAcl({ action: 'publish', topic: TOPICS.cmd, retain: false, principal: otherDevice }).result, 'deny');
    assert.equal(decideAcl({ action: 'subscribe', topic: TOPICS.result }).result, 'deny');
  });
});

describe('parseRetain retain 字段归一化', () => {
  test('true 族 → true；false 族 → false', () => {
    for (const value of [true, 'true', 1, '1']) assert.equal(parseRetain(value), true, JSON.stringify(value));
    for (const value of [false, 'false', 0, '0']) assert.equal(parseRetain(value), false, JSON.stringify(value));
  });

  test('字段缺失/EMQX 占位符未替换 → null（视为 false 并告警）', () => {
    for (const value of [undefined, null, '', 'undefined', 'null', '${retain}']) {
      assert.equal(parseRetain(value), null, JSON.stringify(value));
    }
  });

  test('存在但无法识别 → invalid（fail-closed）', () => {
    for (const value of ['maybe', '2', 'TRUE', {}, []]) {
      assert.equal(parseRetain(value), 'invalid', JSON.stringify(value));
    }
  });
});

// ---------------------------------------------------------------------------
// §1/§8 来源 CIDR 白名单
// ---------------------------------------------------------------------------

describe('来源 CIDR 白名单（契约 §1/§8，默认 172.29.0.0/24）', () => {
  test('normalizeRemoteAddress：IPv4-mapped/IPv6 括号/zone 归一', () => {
    assert.equal(normalizeRemoteAddress('172.29.0.5'), '172.29.0.5');
    assert.equal(normalizeRemoteAddress('::ffff:172.29.0.5'), '172.29.0.5');
    assert.equal(normalizeRemoteAddress('::FFFF:172.29.0.5'), '172.29.0.5');
    assert.equal(normalizeRemoteAddress('[::1]'), '::1');
    assert.equal(normalizeRemoteAddress('fe80::1%eth0'), 'fe80::1');
    assert.equal(normalizeRemoteAddress('  172.29.0.5  '), '172.29.0.5');
    for (const bad of ['', 'not-an-ip', '172.29.0.999', null, 123]) {
      assert.equal(normalizeRemoteAddress(bad), null, JSON.stringify(bad));
    }
  });

  test('parseCidrList 支持多网段/裸 IP/IPv6，拒绝非法配置', () => {
    assert.deepEqual(parseCidrList('172.29.0.0/24'), { ok: true, cidrs: ['172.29.0.0/24'] });
    assert.deepEqual(parseCidrList('172.29.0.0/24, 172.30.0.0/24'), {
      ok: true,
      cidrs: ['172.29.0.0/24', '172.30.0.0/24'],
    });
    assert.deepEqual(parseCidrList('10.1.2.3'), { ok: true, cidrs: ['10.1.2.3/32'] });
    assert.deepEqual(parseCidrList('fd00::/8'), { ok: true, cidrs: ['fd00::/8'] });
    for (const bad of [undefined, null, '', '   ', 'nonsense', '172.29.0.0/33', '172.29.0.0/', '::1/129']) {
      const result = parseCidrList(bad);
      assert.equal(result.ok, false, `should reject ${JSON.stringify(bad)}`);
    }
  });

  test('createIpMatcher：CIDR 内放行、CIDR 外拒绝、无法解析拒绝（fail-closed）', () => {
    const parsed = parseCidrList('172.29.0.0/24');
    const isAllowed = createIpMatcher(parsed.cidrs);
    for (const ip of ['172.29.0.1', '172.29.0.254', '::ffff:172.29.0.9']) assert.equal(isAllowed(ip), true, ip);
    for (const ip of ['172.29.1.1', '172.30.0.2', '127.0.0.1', 'nonsense', null]) assert.equal(isAllowed(ip), false, String(ip));
  });

  test('IPv6 网段匹配', () => {
    const parsed = parseCidrList('fd00::/8');
    const isAllowed = createIpMatcher(parsed.cidrs);
    assert.equal(isAllowed('fd00::1'), true);
    assert.equal(isAllowed('fdff:ffff::1'), true);
    assert.equal(isAllowed('fe80::1'), false);
  });
});

// ---------------------------------------------------------------------------
// §2.2/§6.2 密码强度与常数时间比较
// ---------------------------------------------------------------------------

describe('checkPasswordStrength 新密码规则（契约 §6.2 P2：≥10 位且含字母+数字）', () => {
  test('合法：10 位以上字母+数字组合', () => {
    for (const password of ['abc1234567', 'Abcdef12345', 'p@ssw0rd!!x', 'k1'.repeat(10)]) {
      assert.deepEqual(checkPasswordStrength(password), { ok: true, reason: 'ok' }, password);
    }
  });

  test('非法：过短/纯字母/纯数字/超长/非字符串', () => {
    assert.equal(checkPasswordStrength('abc12345').reason, 'too_short');
    assert.equal(checkPasswordStrength('abcdefghij').reason, 'missing_digit');
    assert.equal(checkPasswordStrength('1234567890').reason, 'missing_letter');
    assert.equal(checkPasswordStrength(`${'a1'.repeat(64)}a`).reason, 'too_long');
    assert.equal(checkPasswordStrength(null).reason, 'invalid');
    assert.equal(checkPasswordStrength(12345678).reason, 'invalid');
  });

  test('PASSWORD_POLICY 边界与契约一致（min 10）', () => {
    assert.equal(PASSWORD_POLICY.minLength, 10);
    assert.equal(PASSWORD_POLICY.maxLength, 128);
  });
});

describe('timingSafeStringEqual 常数时间比较（internal op token）', () => {
  test('相等/不等/长度不同/非字符串', () => {
    assert.equal(timingSafeStringEqual('abc', 'abc'), true);
    assert.equal(timingSafeStringEqual('abc', 'abd'), false);
    assert.equal(timingSafeStringEqual('abc', 'abcd'), false);
    assert.equal(timingSafeStringEqual(undefined, 'abc'), false);
    assert.equal(timingSafeStringEqual('abc', null), false);
    assert.equal(timingSafeStringEqual(123, 123), false);
  });
});

// ---------------------------------------------------------------------------
// v1.1：回调响应序列化必须永远带 result（ACL 禁 204/空响应）+ MQTT 锁定 subject
// ---------------------------------------------------------------------------

describe('serializeAclResponse / serializeAuthResponse（契约 v1.1）', () => {
  test('ACL：任何 decision 序列化后都非空且必带 result 字段', () => {
    const inputs = [
      { result: 'allow', reason: 'parent_pub_cmd' },
      { result: 'deny', reason: 'cross_device' },
      { result: 'deny' },
      { result: 'weird' },
      {},
      null,
      undefined,
    ];
    for (const decision of inputs) {
      const body = serializeAclResponse(decision);
      assert.equal(typeof body, 'object');
      assert.ok(Object.hasOwn(body, 'result'), `missing result for ${JSON.stringify(decision)}`);
      assert.ok(body.result === 'allow' || body.result === 'deny');
      const serialized = JSON.stringify(body);
      assert.ok(serialized.includes('"result"'));
      assert.equal(Object.keys(body).length, 1, 'ACL 响应只允许 result 字段');
    }
  });

  test('ACL：真实判定矩阵产物全部可安全序列化（无 204/空响应）', () => {
    const cases = [
      ['subscribe', TOPICS.cmd, selfDevice],
      ['publish', TOPICS.result, selfDevice],
      ['publish', TOPICS.cmd, owner],
      ['publish', TOPICS.cmd, stranger],
      ['subscribe', 'kids/+/cmd', owner],
    ];
    for (const [action, topic, principal] of cases) {
      const decision = decideAcl({ action, topic, retain: false, principal });
      const body = serializeAclResponse(decision);
      assert.equal(body.result, decision.result, `${action} ${topic}`);
    }
  });

  test('auth：allow 必带 is_superuser:false，deny 只有 result', () => {
    assert.deepEqual(serializeAuthResponse({ result: 'allow', reason: 'ok' }), { result: 'allow', is_superuser: false });
    assert.deepEqual(serializeAuthResponse({ result: 'deny', reason: 'invalid_credentials' }), { result: 'deny' });
    assert.deepEqual(serializeAuthResponse(null), { result: 'deny' });
    assert.deepEqual(serializeAuthResponse(undefined), { result: 'deny' });
    assert.deepEqual(serializeAuthResponse({ result: 'weird' }), { result: 'deny' });
  });
});

describe('buildMqttLockoutSubject MQTT 撞库锁定 subject（契约 v1.1 §4）', () => {
  test('peerhost 合法 → username|peerhost；IPv4-mapped 归一', () => {
    assert.equal(buildMqttLockoutSubject('dev:KIDS-TEST01', '1.2.3.4'), 'dev:KIDS-TEST01|1.2.3.4');
    assert.equal(buildMqttLockoutSubject('usr:u10001', '::ffff:1.2.3.4'), 'usr:u10001|1.2.3.4');
    assert.equal(buildMqttLockoutSubject('usr:u10001', 'fd00::1'), 'usr:u10001|fd00::1');
  });

  test('peerhost 缺失/非法 → 降级为仅 username（不报错）', () => {
    for (const peerhost of [undefined, null, '', 'not-an-ip', 123]) {
      assert.equal(buildMqttLockoutSubject('dev:KIDS-TEST01', peerhost), 'dev:KIDS-TEST01');
    }
  });

  test('subject 长度受控（≤255），username 非字符串不抛错', () => {
    const subject = buildMqttLockoutSubject('u'.repeat(500), '10.0.0.1');
    assert.ok(subject.length <= 255);
    assert.equal(buildMqttLockoutSubject(undefined, undefined), '');
  });
});
