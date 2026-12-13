/**
 * tls-cases.mjs — TLS 模式端到端用例（近似契约 §10 A15/A1/A4；T21）。
 *
 * 与 cases.mjs 的明文用例共用同一 aedes broker / bind-api / PGlite：
 *   - aedes TLS server：`tls.createServer({ key, cert, ca, minVersion:'TLSv1.2' }, broker.handle)`
 *   - 服务器证书：openssl 运行时生成的自签 CA 签发，SAN=IP:127.0.0.1,DNS:localhost
 *   - MQTT 客户端：`mqtts://127.0.0.1:{tlsPort}` + `ca=<测试 CA>` + `rejectUnauthorized:true`
 *
 * 覆盖：
 *   TLS-1.2 / TLS-1.3  连接成功 + 完成一次 cmd→result，且全过程仍由 bind-api /mqtt/auth、/mqtt/acl 判定；
 *   TLS-OLD            独立 openssl s_client 实测服务端拒绝 TLS1.0/1.1（协议版本告警），TLS1.2 对照成功；
 *                      客户端显式 -cipher DEFAULT@SECLEVEL=0，确保拒绝只能来自服务端 minVersion（T24）
 *   TLS-CLIENT-MIN     Node/OpenSSL 客户端库自身拒绝 <TLS1.2（不触达 bind-api）；
 *   TLS-CA             错误 CA / 默认系统信任库校验失败；rejectUnauthorized:false 对照可连但 authorized=false；
 *   TLS-SAN            证书 SAN 含 IP:127.0.0.1 + DNS:localhost；servername=localhost 成功、错误主机名被拒；
 *   TLS-PLAINTEXT      明文 TCP 连 TLS 端口被关闭且无 MQTT CONNACK（近似 A4：明文端口不存在）。
 *
 * 证书/私钥只存在于 os.tmpdir() 临时目录并在 harness.teardown() 删除；不入库。
 */

import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';

import { SEED, TOPIC, USERNAME } from './harness.mjs';

const U1 = SEED.parents.U1;
const D1 = SEED.devices.D1;
const DEV1 = USERNAME.device.D1;
const PARENT1 = USERNAME.parent.U1;

/** 证书校验失败类错误码（不同 Node/OpenSSL 版本措辞可能不同，取常见集合 + 消息兜底）。 */
const CERT_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_UNTRUSTED',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function isCertError(error) {
  if (error && CERT_ERROR_CODES.has(error.code)) return true;
  return /unable to verify|certificate|altname/i.test(String(error && error.message));
}

/**
 * TLS 下完成一次「家长 publish cmd → 设备收到 → 设备 publish cmd/result → 家长收到」，
 * 并断言协议协商结果与 bind-api 回调链路（auth allow + 4 次 acl allow）。
 */
async function tlsCommandRoundTrip(ctx, { minVersion, maxVersion, expectedProtocol, cmdId }) {
  const authMarker = ctx.authCalls.length;
  const aclMarker = ctx.aclCalls.length;

  const device = await ctx.connectTls({
    username: DEV1,
    password: D1.secret,
    clientId: DEV1,
    tls: { minVersion, maxVersion },
  });
  const parent = await ctx.connectTls({
    username: PARENT1,
    password: U1.password,
    clientId: `app:${U1.userId}:tls`,
    tls: { minVersion, maxVersion },
  });
  try {
    // 1) TLS 协商结果（客户端 TLSSocket）
    assert.equal(device.stream.getProtocol(), expectedProtocol);
    assert.equal(parent.stream.getProtocol(), expectedProtocol);
    assert.equal(device.stream.authorized, true, '客户端应完成证书链校验（authorized=true）');

    // 2) 全链路仍走 bind-api：两条 MQTT 认证均 allow，且 peerhost 是 TLS 连接对端
    const newAuth = ctx.authCalls.slice(authMarker);
    assert.equal(newAuth.length, 2, 'TLS 连接也应触发 /mqtt/auth 回调');
    for (const entry of newAuth) {
      assert.equal(entry.status, 200);
      assert.equal(entry.result, 'allow');
      assert.equal(entry.peerhost, '127.0.0.1');
    }

    // 3) 订阅 + cmd→result（与明文台同一套 bind-api ACL 判定）
    await Promise.all([
      ctx.subscribe(device, TOPIC.cmd(D1.deviceId)),
      ctx.subscribe(parent, TOPIC.result(D1.deviceId)),
    ]);

    const deviceReceived = ctx.waitForMessage(device, TOPIC.cmd(D1.deviceId));
    await ctx.publish(
      parent,
      TOPIC.cmd(D1.deviceId),
      JSON.stringify({ v: 1, id: cmdId, ts: 1765500000, action: 'net.block', params: { domain: 'example.com' } }),
    );
    const cmd = await deviceReceived;
    assert.equal(cmd.json.id, cmdId, '设备应经 TLS 收到家长 cmd');

    const parentReceived = ctx.waitForMessage(parent, TOPIC.result(D1.deviceId));
    await ctx.publish(
      device,
      TOPIC.result(D1.deviceId),
      JSON.stringify({ v: 1, id: cmdId, device_id: D1.deviceId, code: 0, msg: 'ok', ts: 1765500002, data: {} }),
    );
    const result = await parentReceived;
    assert.equal(result.json.id, cmdId, 'cmd 与 result 必须按 id 配对');
    assert.equal(result.json.code, 0);

    // 4) bind-api 收到 4 次 ACL 回调且全部 allow（subscribe cmd/result、publish cmd/result）
    const newAcl = ctx.aclCalls.slice(aclMarker);
    for (const [action, topic] of [
      ['subscribe', TOPIC.cmd(D1.deviceId)],
      ['subscribe', TOPIC.result(D1.deviceId)],
      ['publish', TOPIC.cmd(D1.deviceId)],
      ['publish', TOPIC.result(D1.deviceId)],
    ]) {
      const entry = newAcl.find((item) => item.action === action && item.topic === topic);
      assert.ok(entry, `bind-api 应收到 ACL 回调：${action} ${topic}`);
      assert.equal(entry.status, 200);
      assert.equal(entry.result, 'allow', `${action} ${topic} 应 allow`);
    }
  } finally {
    await ctx.disconnect(device);
    await ctx.disconnect(parent);
  }
}

export const TLS_CASES = [
  // =========================================================================
  // TLS 1.2 连接成功 + cmd→result 全链路
  // =========================================================================
  {
    id: 'TLS-1.2',
    title: 'TLSv1.2 客户端连接成功（mqtts + 测试 CA 严格校验）并完成 cmd→result，全链路走 bind-api',
    async run(ctx) {
      await tlsCommandRoundTrip(ctx, {
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        expectedProtocol: 'TLSv1.2',
        cmdId: 'tls12-cmd-0001',
      });
    },
  },

  // =========================================================================
  // TLS 1.3 连接成功 + cmd→result 全链路
  // =========================================================================
  {
    id: 'TLS-1.3',
    title: 'TLSv1.3 客户端连接成功（mqtts + 测试 CA 严格校验）并完成 cmd→result，全链路走 bind-api',
    async run(ctx) {
      await tlsCommandRoundTrip(ctx, {
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        expectedProtocol: 'TLSv1.3',
        cmdId: 'tls13-cmd-0001',
      });
    },
  },

  // =========================================================================
  // 服务端拒绝 TLS1.0/1.1（独立 openssl s_client 真实握手）
  //
  // T24（QA P1-1）：宿主 OpenSSL 3 默认 SECLEVEL=1 本身就会拒绝 <TLS1.2，若服务端不显式放开 ciphers，
  // 本用例即使把 minVersion 降为 TLSv1 也会「假绿」。harness 已显式 ciphers=DEFAULT@SECLEVEL=0 并在启动时
  // 做配置/行为自检；本用例客户端也显式 -cipher DEFAULT@SECLEVEL=0，使拒绝只能来自服务端 minVersion。
  // =========================================================================
  {
    id: 'TLS-OLD',
    title: '服务端 minVersion=TLSv1.2 是唯一闸门：s_client(客户端 SECLEVEL=0) TLS1.0/1.1 被协议版本拒绝，TLS1.2 对照成功',
    async run(ctx) {
      // 先做行为断言（负向验证：把 server minVersion 降级后必须在此 FAIL），再做配置自检断言
      // 对照：TLS1.2（客户端同样 SECLEVEL=0）必须成功
      const ok12 = await ctx.tls.sClient(['-tls1_2', '-cipher', 'DEFAULT@SECLEVEL=0']);
      assert.equal(ok12.code, 0, `TLS1.2 s_client 应成功: ${ok12.stderr}`);
      assert.match(`${ok12.stderr}${ok12.stdout}`, /Protocol version:\s*TLSv1\.2/, '应协商到 TLSv1.2');

      // TLS1.0/1.1：客户端显式放开安全级别后仍必须被服务端以 protocol version alert 拒绝
      for (const [label, args] of [
        ['TLS1.1', ['-tls1_1', '-cipher', 'DEFAULT@SECLEVEL=0']],
        ['TLS1.0', ['-tls1', '-cipher', 'DEFAULT@SECLEVEL=0']],
      ]) {
        const result = await ctx.tls.sClient(args);
        assert.notEqual(result.code, 0, `${label} 客户端握手应失败（服务端 minVersion=TLSv1.2）`);
        const output = `${result.stdout}\n${result.stderr}`;
        assert.match(
          output,
          /protocol version|version too low|no protocols|alert number 70/i,
          `${label} 应被服务端以协议版本拒绝，实际: ${output.slice(0, 200)}`,
        );
      }

      // 配置自检（运行时断言 server 选项，防以后把 minVersion/ciphers 改回默认）
      assert.equal(ctx.tls.minVersion, 'TLSv1.2', 'server minVersion 必须为 TLSv1.2');
      assert.equal(ctx.tls.maxVersion, 'TLSv1.3');
      assert.equal(
        ctx.tls.ciphers,
        'DEFAULT@SECLEVEL=0',
        'server ciphers 必须显式 SECLEVEL=0，否则 OpenSSL 默认安全级别会掩盖 minVersion 回归',
      );
    },
  },

  // =========================================================================
  // 客户端库自身拒绝 <TLS1.2（不触达 bind-api）
  // =========================================================================
  {
    id: 'TLS-CLIENT-MIN',
    title: '仅支持 TLSv1.0/1.1 的客户端（maxVersion=TLSv1.1）无法建立连接，且在 TLS 层失败、不触达 bind-api',
    async run(ctx) {
      const authMarker = ctx.authCalls.length;

      // MQTT 客户端显式限制最高 TLSv1.1：Node/OpenSSL 3 直接拒绝该协议版本（客户端侧失败）
      await assert.rejects(
        ctx.connectTls({
          username: DEV1,
          password: D1.secret,
          clientId: DEV1,
          tls: { minVersion: 'TLSv1.0', maxVersion: 'TLSv1.1' },
        }),
        (error) =>
          ['ERR_TLS_INVALID_PROTOCOL_VERSION', 'ERR_SSL_NO_PROTOCOLS_AVAILABLE'].includes(error.code) ||
          /protocol version/i.test(String(error.message)),
      );

      // 原始 TLS 握手同样在客户端侧被拒绝（说明为协议栈/版本限制，而非服务端放行）
      const raw = await ctx.tls.probe({ minVersion: 'TLSv1.0', maxVersion: 'TLSv1.1' });
      assert.equal(raw.ok, false);
      assert.match(
        `${raw.errorCode ?? ''} ${raw.errorMessage ?? ''}`,
        /ERR_TLS_INVALID_PROTOCOL_VERSION|ERR_SSL_NO_PROTOCOLS_AVAILABLE|protocol version/i,
      );

      // TLS 层就失败 → 不应产生 /mqtt/auth 回调
      assert.equal(ctx.authCalls.slice(authMarker).length, 0, 'TLS 层失败不得触达 bind-api');
    },
  },

  // =========================================================================
  // 证书校验：错误 CA / 默认信任库 / rejectUnauthorized:false 对照
  // =========================================================================
  {
    id: 'TLS-CA',
    title: '错误 CA / 默认系统 CA 校验失败（严格模式）；rejectUnauthorized:false 可连但 authorized=false，证明失败源于证书校验',
    async run(ctx) {
      const authMarker = ctx.authCalls.length;

      // a) 显式信任一张无关 CA → 服务器证书链校验失败
      await assert.rejects(
        ctx.connectTls({ username: DEV1, password: D1.secret, clientId: DEV1, tls: { ca: ctx.tls.wrongCa } }),
        isCertError,
        '错误 CA 应导致证书链校验失败',
      );

      // b) 不提供测试 CA（用系统信任库）→ 测试自签 CA 不受信任，同样失败
      await assert.rejects(
        ctx.connectTls({ username: DEV1, password: D1.secret, clientId: DEV1, tls: { ca: undefined } }),
        isCertError,
        '默认系统信任库不应信任测试 CA',
      );

      assert.equal(ctx.authCalls.slice(authMarker).length, 0, '证书校验失败发生在 MQTT 之前，不得触达 bind-api');

      // c) 对照：关闭校验 + 错误 CA → 原始 TLS 可连接，但 authorized=false（证书本身未被验证）
      const relaxed = await ctx.tls.probe({ ca: ctx.tls.wrongCa, rejectUnauthorized: false });
      assert.equal(relaxed.ok, true, 'rejectUnauthorized:false 时应能完成 TLS 握手（对照）');
      assert.notEqual(relaxed.authorized, true, '关闭校验时不应报告 authorized=true');

      // d) mqtts 关闭校验也可连接；MQTT 认证仍严格走 bind-api（allow）
      const client = await ctx.connectTls({
        username: DEV1,
        password: D1.secret,
        clientId: DEV1,
        tls: { ca: ctx.tls.wrongCa, rejectUnauthorized: false },
      });
      try {
        assert.equal(ctx.lastAuth(DEV1).result, 'allow', 'TLS 放松校验时 MQTT 认证仍由 bind-api 判定');
      } finally {
        await ctx.disconnect(client);
      }
    },
  },

  // =========================================================================
  // 证书 SAN / 主机名校验
  // =========================================================================
  {
    id: 'TLS-SAN',
    title: '证书 SAN=IP:127.0.0.1,DNS:localhost：IP/DNS 主机名均可连接，错误主机名被拒（ERR_TLS_CERT_ALTNAME_INVALID）',
    async run(ctx) {
      // 证书 SAN 内容（直接解析服务器证书）
      const cert = new X509Certificate(ctx.tls.serverCert);
      assert.match(cert.subjectAltName, /IP Address:127\.0\.0\.1/, '服务器证书必须含 IP:127.0.0.1 SAN');
      assert.match(cert.subjectAltName, /DNS:localhost/, '服务器证书必须含 DNS:localhost SAN');

      // a) DNS SAN：servername=localhost（连 127.0.0.1、校验证书 DNS SAN）→ 成功
      const dnsProbe = await ctx.tls.probe({ servername: 'localhost' });
      assert.equal(dnsProbe.ok, true, 'servername=localhost 应命中 DNS SAN');
      assert.equal(dnsProbe.authorized, true);
      const dnsClient = await ctx.connectTls({
        username: DEV1,
        password: D1.secret,
        clientId: DEV1,
        tls: { servername: 'localhost' },
      });
      try {
        assert.match(dnsClient.stream.getProtocol(), /^TLSv1\.[23]$/);
      } finally {
        await ctx.disconnect(dnsClient);
      }

      // b) 错误主机名：SNI/hostname 与证书 SAN 不匹配 → 失败
      const mismatch = await ctx.tls.probe({ servername: 'wrong.example' });
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.errorCode, 'ERR_TLS_CERT_ALTNAME_INVALID', '主机名不匹配应为 altname 校验错误');

      // c) mqtt 客户端同样严格校验主机名，失败发生在 TLS 层（不触达 bind-api）
      const authMarker = ctx.authCalls.length;
      await assert.rejects(
        ctx.connectTls({
          username: DEV1,
          password: D1.secret,
          clientId: DEV1,
          tls: { servername: 'wrong.example' },
        }),
        (error) =>
          error.code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /altname|does not match|Hostname/i.test(String(error.message)),
      );
      assert.equal(ctx.authCalls.slice(authMarker).length, 0, '主机名校验失败不得触达 bind-api');
    },
  },

  // =========================================================================
  // 明文连 TLS 端口 → 失败（近似 A4：明文端口不存在）
  // =========================================================================
  {
    id: 'TLS-PLAINTEXT',
    title: '明文 TCP/MQTT 连接 TLS 端口连接失败：被关闭、无 MQTT CONNACK，TLS 栈记录非法握手（近似 A4）',
    async run(ctx) {
      const errMarker = ctx.tls.handshakeErrors.length;
      const probe = await ctx.tls.plaintextProbe();
      assert.equal(probe.timeout, undefined, '明文连接应在 3s 内被 TLS 服务端关闭（不应一直挂起）');
      assert.equal(probe.closed, true, '明文 TCP 连 TLS 端口必须被关闭');
      assert.ok(
        probe.dataHex === '' || !probe.dataHex.startsWith('20'),
        `TLS 端口不得返回 MQTT CONNACK（首字节 0x20），实际 data=${probe.dataHex.slice(0, 40)}`,
      );
      assert.ok(
        ctx.tls.handshakeErrors.length > errMarker,
        'TLS 栈应记录非法明文握手错误（证明明文连接无法完成 TLS 握手）',
      );
    },
  },
];
