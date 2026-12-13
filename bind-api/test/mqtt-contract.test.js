/**
 * mqtt-contract.test.js — EMQX 认证/ACL HTTP 回调契约集成测试（契约 §4 / §5.1，v1.5）。
 *
 * 覆盖：
 *   /mqtt/auth  双模式 username、设备/家长凭据 allow/deny、disabled、裸 ID 两表同名、
 *               clientid 约定（legacy/mismatch/STRICT）、MQTT 撞库锁定（阈值/peerhost 降级）、
 *               来源 CIDR、DB 异常 503、响应形状（allow 带 is_superuser:false）。
 *   /mqtt/acl   判定矩阵（设备/家长 owner/member/越权、跨设备、未绑定设备、非法 action/topic）、
 *               反通配符（+ # $ $share）、retain 投毒与缺失降级、**恒 HTTP 200 且带 result（绝不 204）**、
 *               来源 CIDR 403、DB 异常 503。
 *
 * 真数据：PGlite 执行 postgres/init/002_schema.sql（devDependency，运行时零引用）；
 * 来源 IP 用 fastify.inject 的 remoteAddress 注入 socket 对端地址（与生产 request.socket.remoteAddress 同语义）。
 */

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { DbError } from '../src/errors.js';
import {
  ALLOWED_REMOTE_ADDRESS,
  DENIED_REMOTE_ADDRESS,
  createTestApp,
  testConfig,
  waitForAudit,
} from './helpers/harness.js';
import { createPgliteDb } from './helpers/pglite.js';
import { PARENT_PASSWORD, deviceSecret, seedDevice, seedParent } from './helpers/seed.js';

const D1 = 'KIDS-TEST01'; // 绑定 u10001
const D2 = 'KIDS-OTHER02'; // 绑定 u20002
const D3 = 'KIDS-FREE03'; // 未绑定
const D4 = 'KIDS-DIS04'; // disabled
const AMB = 'AMBIG01'; // devices 与 parents 同名
const U_OWNER = 'u10001';
const U_OTHER = 'u20002';
const U_STRANGER = 'u30003';
const U_DISABLED = 'u3dis';
const RETRY_PEERHOST = '172.29.0.77';

const SECRETS = Object.freeze({
  [D1]: deviceSecret(D1),
  [D2]: deviceSecret(D2),
  [D3]: deviceSecret(D3),
  [D4]: deviceSecret(D4),
  [AMB]: deviceSecret(AMB),
});

const TOPICS = Object.freeze({
  cmd: `kids/${D1}/cmd`,
  result: `kids/${D1}/cmd/result`,
  status: `kids/${D1}/status`,
  d2cmd: `kids/${D2}/cmd`,
  d3cmd: `kids/${D3}/cmd`,
  d3result: `kids/${D3}/cmd/result`,
  d3status: `kids/${D3}/status`,
});

let ctx; // 主 app（测试默认配置）
let db;
let app;
let emqx;
let strictApp; // STRICT_DEVICE_CLIENTID=true，共享同一 PGlite

/** 构造 /mqtt/* 请求；remoteAddress 模拟 EMQX 容器来源地址。 */
function injectMqtt(url, payload, { remoteAddress = ALLOWED_REMOTE_ADDRESS } = {}) {
  const options = { method: 'POST', url, remoteAddress };
  if (payload !== undefined) options.payload = payload;
  return app.inject(options);
}

/** 契约 §4/§5.1 v1.1：HTTP 200 且响应体必带 result，绝不 204/空响应。 */
function assertResultResponse(res, expectedStatus = 200) {
  assert.equal(res.statusCode, expectedStatus, `unexpected status: ${res.statusCode} ${res.payload}`);
  assert.notEqual(res.statusCode, 204, 'ACL/auth 回调绝不能返回 204（EMQX 视为 allow）');
  const body = res.json();
  assert.ok(
    Object.prototype.hasOwnProperty.call(body, 'result'),
    `response body must include result: ${res.payload}`,
  );
  assert.ok(body.result === 'allow' || body.result === 'deny', `invalid result: ${res.payload}`);
  return body;
}

async function mqttAuth(payload, options) {
  return assertResultResponse(await injectMqtt('/mqtt/auth', payload, options));
}

async function mqttAcl(payload, options) {
  return assertResultResponse(await injectMqtt('/mqtt/acl', payload, options));
}

async function aclResult(payload) {
  return (await mqttAcl(payload)).result;
}

function aclPayload({ username, topic, action = 'publish', retain, clientid = 'test-client', peerhost } = {}) {
  const body = { username, topic, action, clientid, qos: 1 };
  if (retain !== undefined) body.retain = retain;
  if (peerhost !== undefined) body.peerhost = peerhost;
  return body;
}

describe('MQTT 回调契约集成（PGlite 真 schema）', () => {
  before(async () => {
    db = await createPgliteDb();
    await seedParent(db, { userId: U_OWNER });
    await seedParent(db, { userId: U_OTHER });
    await seedParent(db, { userId: U_STRANGER });
    await seedParent(db, { userId: U_DISABLED, status: 'disabled' });
    await seedParent(db, { userId: AMB }); // 与 device AMBIG01 同名 → ambiguous

    await seedDevice(db, { deviceId: D1, secret: SECRETS[D1], bindCode: '111111', ownerUserId: U_OWNER });
    await seedDevice(db, { deviceId: D2, secret: SECRETS[D2], bindCode: '222222', ownerUserId: U_OTHER });
    await seedDevice(db, { deviceId: D3, secret: SECRETS[D3], bindCode: '333333' }); // 未绑定
    await seedDevice(db, { deviceId: D4, secret: SECRETS[D4], bindCode: '444444', ownerUserId: U_OWNER, status: 'disabled' });
    await seedDevice(db, { deviceId: AMB, secret: SECRETS[AMB], bindCode: '555555' }); // 与 parent AMBIG01 同名

    ctx = await createTestApp({ db });
    app = ctx.app;
    emqx = ctx.emqx;

    // STRICT_DEVICE_CLIENTID=true 的第二个 app 工厂（共享同一数据库，验证配置分支）
    strictApp = (await createTestApp({ db, config: testConfig({ STRICT_DEVICE_CLIENTID: 'true' }) })).app;
  });

  after(async () => {
    if (strictApp) await strictApp.close();
    if (app) await app.close();
  });

  // =========================================================================
  // §4 /mqtt/auth
  // =========================================================================
  describe('§4 /mqtt/auth 双模式与凭据判定', () => {
    test('设备正确凭据（dev: 前缀 + 标准 clientid）→ allow + is_superuser:false', async () => {
      const body = await mqttAuth({
        username: `dev:${D1}`,
        password: SECRETS[D1],
        clientid: `dev:${D1}`,
        peerhost: '172.29.0.11',
      });
      assert.deepEqual(body, { result: 'allow', is_superuser: false });
    });

    test('家长正确凭据（usr: 前缀 + clientid 约定）→ allow', async () => {
      const body = await mqttAuth({
        username: `usr:${U_OWNER}`,
        password: PARENT_PASSWORD,
        clientid: `app:${U_OWNER}:abcdefgh`,
        peerhost: '172.29.0.12',
      });
      assert.deepEqual(body, { result: 'allow', is_superuser: false });
    });

    test('裸 ID 双模式：devices 命中按设备、parents 命中按家长', async () => {
      assert.equal(
        (await mqttAuth({ username: D1, password: SECRETS[D1], clientid: `dev:${D1}` })).result,
        'allow',
        '裸 ID 命中 devices → 设备模式',
      );
      assert.equal(
        (await mqttAuth({ username: U_OWNER, password: PARENT_PASSWORD, clientid: `app:${U_OWNER}:abcdefgh` })).result,
        'allow',
        '裸 ID 命中 parents → 家长模式',
      );
    });

    test('错误密码 / 不存在用户 / 缺凭据 → deny（不区分原因）', async () => {
      assert.equal((await mqttAuth({ username: `dev:${D1}`, password: 'wrong-secret' })).result, 'deny');
      assert.equal((await mqttAuth({ username: `usr:${U_OWNER}`, password: 'wrong-password' })).result, 'deny');
      assert.equal((await mqttAuth({ username: `dev:${D1}` })).result, 'deny', '缺 password → deny');
      assert.equal((await mqttAuth({ password: 'x' })).result, 'deny', '缺 username → deny');
      assert.equal((await mqttAuth({ username: 'dev:NO-SUCH-DEVICE', password: 'x' })).result, 'deny');
      assert.equal((await mqttAuth({ username: 'usr:no-such-user', password: 'x' })).result, 'deny');
      assert.equal((await mqttAuth({})).result, 'deny', '空 body → deny 而非异常');
    });

    test('disabled 家长/设备 → deny', async () => {
      assert.equal(
        (await mqttAuth({ username: `usr:${U_DISABLED}`, password: PARENT_PASSWORD })).result,
        'deny',
      );
      assert.equal((await mqttAuth({ username: `dev:${D4}`, password: SECRETS[D4] })).result, 'deny');
    });

    test('裸 ID 两表同名 → deny + audit identity.ambiguous（安全优先）', async () => {
      assert.equal((await mqttAuth({ username: AMB, password: SECRETS[AMB] })).result, 'deny');
      const audit = await waitForAudit(db, 'identity.ambiguous');
      assert.ok(audit, '同名身份必须写 audit');
      assert.equal(audit.result, 'deny');
      assert.equal(audit.actor_type, 'system');
    });

    test('设备 clientid 约定：mismatch 放行（默认非严格）+ audit；legacy 旧端放行 + audit', async () => {
      assert.equal(
        (await mqttAuth({ username: `dev:${D1}`, password: SECRETS[D1], clientid: 'totally-wrong-clientid' })).result,
        'allow',
        'STRICT_DEVICE_CLIENTID=false 时 clientid 不一致仅 audit',
      );
      const mismatchAudit = await waitForAudit(db, 'mqtt.auth.clientid_mismatch');
      assert.ok(mismatchAudit);
      assert.equal(mismatchAudit.result, 'allow');

      assert.equal(
        (await mqttAuth({ username: `dev:${D1}`, password: SECRETS[D1], clientid: D1 })).result,
        'allow',
        '旧端裸 device_id clientid 兼容',
      );
      const legacyAudit = await waitForAudit(db, 'mqtt.auth.legacy_clientid');
      assert.ok(legacyAudit);
      assert.equal(legacyAudit.result, 'allow');
    });

    test('MQTT 撞库锁定：5min 窗口 10 次失败 → 第 11 次即使密码正确也 deny（v1.1 §4.7）', async () => {
      const payload = {
        username: `dev:${D1}`,
        password: 'definitely-wrong',
        clientid: `dev:${D1}`,
        peerhost: RETRY_PEERHOST,
      };
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        assert.equal((await mqttAuth(payload)).result, 'deny', `attempt ${attempt} should deny`);
      }
      const locked = await mqttAuth({
        username: `dev:${D1}`,
        password: SECRETS[D1], // 正确凭据也被锁定拦截
        clientid: `dev:${D1}`,
        peerhost: RETRY_PEERHOST,
      });
      assert.equal(locked.result, 'deny');

      const { rows } = await db.query(
        "SELECT fail_count, locked_until FROM auth_failures WHERE scope = 'mqtt' AND subject = $1",
        [`dev:${D1}|${RETRY_PEERHOST}`],
      );
      assert.equal(rows[0].fail_count, 10);
      assert.ok(rows[0].locked_until instanceof Date && rows[0].locked_until.getTime() > Date.now());

      const audit = await waitForAudit(db, 'mqtt.auth.lockout');
      assert.ok(audit, '触发 MQTT 锁定必须写 audit');
      assert.equal(audit.actor_type, 'system');
    });

    test('peerhost 缺失 → 锁定 subject 降级为仅 username（不报错）', async () => {
      assert.equal(
        (await mqttAuth({ username: `dev:${D2}`, password: 'definitely-wrong' })).result,
        'deny',
      );
      const { rows } = await db.query(
        "SELECT fail_count FROM auth_failures WHERE scope = 'mqtt' AND subject = $1",
        [`dev:${D2}`],
      );
      assert.equal(rows[0].fail_count, 1);
    });

    test('未绑定设备允许认证连接（出厂自检，契约 §2.1）', async () => {
      assert.equal(
        (await mqttAuth({ username: `dev:${D3}`, password: SECRETS[D3], clientid: `dev:${D3}` })).result,
        'allow',
      );
    });
  });

  // =========================================================================
  // §5.1 /mqtt/acl 判定矩阵
  // =========================================================================
  describe('§5.1 /mqtt/acl 判定矩阵', () => {
    test('设备：仅允许订阅自己的 cmd、发布自己的 cmd/result 与 status', async () => {
      const dev = { username: `dev:${D1}` };
      assert.equal(await aclResult(aclPayload({ ...dev, action: 'subscribe', topic: TOPICS.cmd })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...dev, action: 'publish', topic: TOPICS.cmd })), 'deny');
      assert.equal(await aclResult(aclPayload({ ...dev, action: 'publish', topic: TOPICS.result, retain: false })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...dev, action: 'subscribe', topic: TOPICS.result })), 'deny');
      assert.equal(await aclResult(aclPayload({ ...dev, action: 'publish', topic: TOPICS.status, retain: true })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...dev, action: 'subscribe', topic: TOPICS.status })), 'deny');
    });

    test('设备：跨设备主题一律 deny', async () => {
      const dev = { username: `dev:${D1}` };
      assert.equal(await aclResult(aclPayload({ ...dev, action: 'publish', topic: TOPICS.d2cmd })), 'deny');
      assert.equal(await aclResult(aclPayload({ ...dev, action: 'subscribe', topic: TOPICS.d2cmd })), 'deny');
    });

    test('家长 owner：发布 cmd allow、订阅 cmd deny；订阅 result/status allow、发布则 deny', async () => {
      const parent = { username: `usr:${U_OWNER}` };
      assert.equal(await aclResult(aclPayload({ ...parent, action: 'publish', topic: TOPICS.cmd, retain: false })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...parent, action: 'subscribe', topic: TOPICS.cmd })), 'deny');
      assert.equal(await aclResult(aclPayload({ ...parent, action: 'subscribe', topic: TOPICS.result })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...parent, action: 'publish', topic: TOPICS.result })), 'deny');
      assert.equal(await aclResult(aclPayload({ ...parent, action: 'subscribe', topic: TOPICS.status })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...parent, action: 'publish', topic: TOPICS.status })), 'deny');
    });

    test('家长非 owner → deny；device_members 中的 member → allow（预留多家长模型）', async () => {
      const stranger = { username: `usr:${U_STRANGER}` };
      assert.equal(await aclResult(aclPayload({ ...stranger, action: 'publish', topic: TOPICS.cmd })), 'deny');

      await db.query(
        "INSERT INTO device_members (user_id, device_id, role) VALUES ($1, $2, 'member')",
        [U_STRANGER, D1],
      );
      assert.equal(await aclResult(aclPayload({ ...stranger, action: 'publish', topic: TOPICS.cmd })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...stranger, action: 'subscribe', topic: TOPICS.status })), 'allow');
    });

    test('未绑定设备：可操作自己的主题；家长不能访问（无 owner）', async () => {
      const free = { username: `dev:${D3}` };
      assert.equal(await aclResult(aclPayload({ ...free, action: 'subscribe', topic: TOPICS.d3cmd })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...free, action: 'publish', topic: TOPICS.d3result, retain: false })), 'allow');
      assert.equal(await aclResult(aclPayload({ ...free, action: 'publish', topic: TOPICS.d3status, retain: true })), 'allow');
      assert.equal(
        await aclResult(aclPayload({ username: `usr:${U_OWNER}`, action: 'publish', topic: TOPICS.d3cmd })),
        'deny',
        '未绑定设备没有 owner/member → 家长无权',
      );
    });

    test('反通配符：+ / # / $ / $share 一律 deny', async () => {
      const dev = `dev:${D1}`;
      for (const topic of [
        'kids/+/cmd',
        'kids/#',
        '$SYS/brokers',
        '$share/group/kids/KIDS-TEST01/cmd',
        `kids/${D1}/+`,
        `kids/${D1}/cmd/#`,
      ]) {
        assert.equal(
          await aclResult(aclPayload({ username: dev, action: 'subscribe', topic })),
          'deny',
          `topic should be denied: ${topic}`,
        );
      }
    });

    test('非法 action / 非法主题格式 → deny', async () => {
      const dev = `dev:${D1}`;
      const invalid = [
        { action: 'broadcast', topic: TOPICS.cmd },
        { action: '', topic: TOPICS.cmd },
        { action: 'publish', topic: '' },
        { action: 'publish', topic: `kids/${D1}` },
        { action: 'publish', topic: 'kids/ab/cmd' }, // device_id 段 <3
        { action: 'publish', topic: `kids/${D1}/cmd/extra` },
        { action: 'publish', topic: 'kids/KIDS-TEST01/cmd ' },
      ];
      for (const { action, topic } of invalid) {
        assert.equal(await aclResult(aclPayload({ username: dev, action, topic })), 'deny', `invalid ${action} ${topic}`);
      }
    });

    test('retain 投毒防护：parent publish cmd retain=true、device publish cmd/result retain=true → deny', async () => {
      const parent = `usr:${U_OWNER}`;
      const dev = `dev:${D1}`;
      assert.equal(await aclResult(aclPayload({ username: parent, action: 'publish', topic: TOPICS.cmd, retain: true })), 'deny');
      assert.equal(await aclResult(aclPayload({ username: parent, action: 'publish', topic: TOPICS.cmd, retain: 'true' })), 'deny');
      assert.equal(await aclResult(aclPayload({ username: parent, action: 'publish', topic: TOPICS.cmd, retain: 'maybe' })), 'deny', '非法 retain 值 fail-closed');
      assert.equal(await aclResult(aclPayload({ username: dev, action: 'publish', topic: TOPICS.result, retain: true })), 'deny');
      assert.equal(await aclResult(aclPayload({ username: dev, action: 'publish', topic: TOPICS.result, retain: '1' })), 'deny');
      // device status retain=false 仅告警不拒绝（契约 §5.1 第 7 条 / docs/04 §10）
      assert.equal(await aclResult(aclPayload({ username: dev, action: 'publish', topic: TOPICS.status, retain: false })), 'allow');
      assert.equal(await aclResult(aclPayload({ username: dev, action: 'publish', topic: TOPICS.status, retain: true })), 'allow');
    });

    test('retain 字段缺失/占位符未替换 → 按 false 处理并放行（EMQX 降级路径）', async () => {
      const parent = `usr:${U_OWNER}`;
      assert.equal(
        await aclResult(aclPayload({ username: parent, action: 'publish', topic: TOPICS.cmd })), // 无 retain 字段
        'allow',
      );
      assert.equal(
        await aclResult(aclPayload({ username: parent, action: 'publish', topic: TOPICS.cmd, retain: '${retain}' })),
        'allow',
        'EMQX 未替换占位符时按缺失处理，避免 ACL 全量拒绝',
      );
    });

    test('disabled 家长/设备、未知 principal、裸 ID 两表同名 → deny', async () => {
      assert.equal(
        await aclResult(aclPayload({ username: `usr:${U_DISABLED}`, action: 'subscribe', topic: TOPICS.result })),
        'deny',
      );
      assert.equal(
        await aclResult(aclPayload({ username: `dev:${D4}`, action: 'subscribe', topic: `kids/${D4}/cmd` })),
        'deny',
      );
      assert.equal(await aclResult(aclPayload({ username: 'no-such-principal', action: 'subscribe', topic: TOPICS.cmd })), 'deny');
      assert.equal(await aclResult(aclPayload({ username: AMB, action: 'publish', topic: `kids/${AMB}/cmd` })), 'deny');
      const audit = await waitForAudit(db, 'identity.ambiguous');
      assert.ok(audit, 'ACL 同名身份必须 audit');
    });

    test('ACL 响应契约不变式：任何输入都是 HTTP 200 + 非空 result（绝无 204/空 body）', async () => {
      const payloads = [
        undefined, // 空 body
        {},
        { username: `dev:${D1}`, topic: TOPICS.cmd, action: 'publish' },
        { username: 123, topic: TOPICS.cmd, action: 'publish' },
        { username: `dev:${D1}`, topic: 42, action: 'publish' },
        { username: `dev:${D1}`, topic: TOPICS.cmd, action: ['publish'] },
        aclPayload({ username: 'x', topic: 'y', action: 'subscribe' }),
      ];
      for (const payload of payloads) {
        const res = await injectMqtt('/mqtt/acl', payload);
        const body = assertResultResponse(res); // 断言 200 / 非 204 / 有 result
        assert.ok(body.result === 'deny' || body.result === 'allow');
      }
      // 明确断言 Content-Type 为 JSON（EMQX 需要可解析响应）
      const res = await injectMqtt('/mqtt/acl', aclPayload({ username: `dev:${D1}`, topic: TOPICS.cmd, action: 'subscribe' }));
      assert.match(res.headers['content-type'], /^application\/json/);
    });
  });

  // =========================================================================
  // 来源 CIDR（§5.1 第 1 条：只信 socket 地址，不信 X-Forwarded-For）
  // =========================================================================
  describe('来源 CIDR 白名单', () => {
    test('白名单外来源 → /mqtt/auth 与 /mqtt/acl 均 403 fail-closed', async () => {
      const authRes = await injectMqtt(
        '/mqtt/auth',
        { username: `dev:${D1}`, password: SECRETS[D1] },
        { remoteAddress: DENIED_REMOTE_ADDRESS },
      );
      assert.equal(authRes.statusCode, 403);
      assert.equal(authRes.json().error, 'forbidden');

      const aclRes = await injectMqtt(
        '/mqtt/acl',
        aclPayload({ username: `dev:${D1}`, topic: TOPICS.cmd, action: 'subscribe' }),
        { remoteAddress: DENIED_REMOTE_ADDRESS },
      );
      assert.equal(aclRes.statusCode, 403);
    });

    test('伪造 X-Forwarded-For 不能绕过（来源只看 socket 地址）', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/mqtt/acl',
        remoteAddress: DENIED_REMOTE_ADDRESS,
        headers: { 'x-forwarded-for': ALLOWED_REMOTE_ADDRESS },
        payload: aclPayload({ username: `dev:${D1}`, topic: TOPICS.cmd, action: 'subscribe' }),
      });
      assert.equal(res.statusCode, 403, 'X-Forwarded-For 必须被忽略');
    });
  });

  // =========================================================================
  // STRICT_DEVICE_CLIENTID 配置分支（共享数据库的第二个 app）
  // =========================================================================
  describe('STRICT_DEVICE_CLIENTID=true', () => {
    test('clientid 不符合约定 → deny（200 + result:deny）+ audit；标准与旧端 clientid 仍 allow', async () => {
      const strictAuth = async (payload) => {
        const res = await strictApp.inject({
          method: 'POST',
          url: '/mqtt/auth',
          remoteAddress: ALLOWED_REMOTE_ADDRESS,
          payload,
        });
        return assertResultResponse(res);
      };
      const denied = await strictAuth({ username: `dev:${D1}`, password: SECRETS[D1], clientid: 'wrong-clientid' });
      assert.equal(denied.result, 'deny');
      assert.equal((await strictAuth({ username: `dev:${D1}`, password: SECRETS[D1], clientid: `dev:${D1}` })).result, 'allow');
      assert.equal((await strictAuth({ username: `dev:${D1}`, password: SECRETS[D1], clientid: D1 })).result, 'allow');
      const audit = await waitForAudit(db, 'mqtt.auth.clientid_mismatch');
      assert.ok(audit);
      assert.equal(audit.result, 'deny', '严格模式下 mismatch 的 audit result=deny');
    });
  });

  // =========================================================================
  // DB 异常 → 503 fail-closed（§4.6 / §5.1）
  // =========================================================================
  describe('DB 异常 fail-closed（503）', () => {
    test('DB 不可用：/mqtt/auth、/mqtt/acl、/healthz 均 503，绝不放行', async () => {
      const failingDb = {
        async query() {
          throw new DbError('db_query_failed');
        },
        async connect() {
          throw new DbError('db_connect_failed');
        },
        async close() {},
      };
      const failCtx = await createTestApp({ db: failingDb });
      try {
        const authRes = await failCtx.app.inject({
          method: 'POST',
          url: '/mqtt/auth',
          remoteAddress: ALLOWED_REMOTE_ADDRESS,
          payload: { username: `dev:${D1}`, password: 'whatever' },
        });
        assert.equal(authRes.statusCode, 503);
        assert.deepEqual(authRes.json(), { result: 'deny', error: 'service_unavailable' });

        const aclRes = await failCtx.app.inject({
          method: 'POST',
          url: '/mqtt/acl',
          remoteAddress: ALLOWED_REMOTE_ADDRESS,
          payload: aclPayload({ username: `dev:${D1}`, topic: TOPICS.cmd, action: 'subscribe' }),
        });
        assert.equal(aclRes.statusCode, 503);
        assert.equal(aclRes.json().result, 'deny');
        assert.equal(aclRes.json().error, 'service_unavailable');

        const health = await failCtx.app.inject({ method: 'GET', url: '/healthz' });
        assert.equal(health.statusCode, 503);
        assert.equal(health.json().db, 'error');

        // HTTP API 同样 fail-closed：DB 错误 → 503（不是 500/502）
        const loginRes = await failCtx.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { user_id: 'u10001', password: PARENT_PASSWORD },
        });
        assert.equal(loginRes.statusCode, 503);
        assert.equal(loginRes.json().error, 'service_unavailable');
      } finally {
        await failCtx.app.close();
      }
    });
  });
});
