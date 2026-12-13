/**
 * cases.mjs — 本地 MQTT 端到端用例（契约 §4/§5 调用链 + §10 验收矩阵 A1–A14 中服务端可测项）。
 *
 * 每个用例独立连接/断开 MQTT 客户端；断言分三层：
 *   1) MQTT 客户端行为（连接成功/被拒、收到消息、被 deny_action=disconnect 断开）；
 *   2) bind-api 回调记录（/mqtt/auth、/mqtt/acl 的请求字段与 result，证明判定确实由 bind-api 做出）；
 *   3) HTTP API/DB 状态（P1/P4/P5、owner 变更、kick 调用）。
 *
 * A4（明文 1883 不监听）与 A15+（TLS/端到端/线上）不在本地台能力范围，见 README。
 */

import assert from 'node:assert/strict';

import { SEED, TOPIC, USERNAME, sleep } from './harness.mjs';

const U1 = SEED.parents.U1;
const U2 = SEED.parents.U2;
const D1 = SEED.devices.D1;
const D2 = SEED.devices.D2;
const D3 = SEED.devices.D3;
const D4 = SEED.devices.D4;
const D5 = SEED.devices.D5;

const DEV1 = USERNAME.device.D1;
const DEV2 = USERNAME.device.D2;
const DEV3 = USERNAME.device.D3;
const PARENT1 = USERNAME.parent.U1;

/** 建立设备 MQTT 连接（标准 clientid = dev:{id}）。 */
function connectDevice(ctx, device) {
  const username = `dev:${device.deviceId}`;
  return ctx.connect({ username, password: device.secret, clientId: username });
}

/** 建立家长 MQTT 连接（clientid 约定 app:{user_id}:{8-32 随机}）。 */
function connectParent(ctx, parent) {
  const username = `usr:${parent.userId}`;
  return ctx.connect({ username, password: parent.password, clientId: `app:${parent.userId}:e2e12345` });
}

async function loginU1(ctx) {
  const response = await ctx.login(U1.userId, U1.password);
  assert.equal(response.status, 200, `P1 登录失败: ${JSON.stringify(response.json)}`);
  assert.ok(typeof response.json.token === 'string');
  return response.json.token;
}

export const CASES = [
  // =========================================================================
  // A1：设备正确凭据连接 + 自己主题 allow
  // =========================================================================
  {
    id: 'A1',
    title: '设备 dev:D1 正确凭据连接，订阅自己 cmd / 发布自己 cmd/result 均 allow',
    async run(ctx) {
      const device = await connectDevice(ctx, D1);
      try {
        const auth = ctx.lastAuth(DEV1);
        assert.ok(auth, 'bind-api 应收到 /mqtt/auth 回调');
        assert.equal(auth.status, 200);
        assert.equal(auth.result, 'allow');
        assert.equal(auth.isSuperuser, false, 'allow 响应必须带 is_superuser:false（契约 §4）');

        const granted = await ctx.subscribe(device, TOPIC.cmd(D1.deviceId));
        assert.notEqual(granted[0].qos, 128, '订阅应被授予（非 0x80）');
        assert.equal(ctx.lastAcl('subscribe', TOPIC.cmd(D1.deviceId)).result, 'allow');

        await ctx.publish(device, TOPIC.result(D1.deviceId), JSON.stringify({ v: 1, code: 0 }));
        assert.equal(ctx.lastAcl('publish', TOPIC.result(D1.deviceId)).result, 'allow');
      } finally {
        await ctx.disconnect(device);
      }
    },
  },

  // =========================================================================
  // A2：设备错误密码 → 连接被拒
  // =========================================================================
  {
    id: 'A2',
    title: '设备错误 secret → CONNACK 拒绝（bind-api /mqtt/auth result=deny）',
    async run(ctx) {
      const username = `dev:${D1.deviceId}`;
      await assert.rejects(
        ctx.connect({ username, password: 'wrong-device-secret', clientId: username }),
        (error) => error instanceof Error,
        '错误密码必须连接失败',
      );
      const auth = ctx.lastAuth(username);
      assert.ok(auth, 'bind-api 应收到 /mqtt/auth 回调');
      assert.equal(auth.status, 200, 'MQTT 认证拒绝仍是 HTTP 200 + result=deny（契约 §4）');
      assert.equal(auth.result, 'deny');
    },
  },

  // =========================================================================
  // A3：家长正确/错误凭据
  // =========================================================================
  {
    id: 'A3',
    title: '家长 usr:U1 正确凭据连接并订阅自己设备 status（allow）；错误密码连接被拒',
    async run(ctx) {
      const parent = await connectParent(ctx, U1);
      try {
        const auth = ctx.lastAuth(PARENT1);
        assert.equal(auth.result, 'allow');
        const granted = await ctx.subscribe(parent, TOPIC.status(D1.deviceId));
        assert.notEqual(granted[0].qos, 128);
        assert.equal(ctx.lastAcl('subscribe', TOPIC.status(D1.deviceId)).result, 'allow');
      } finally {
        await ctx.disconnect(parent);
      }

      const username = `usr:${U1.userId}`;
      await assert.rejects(
        ctx.connect({ username, password: 'wrong-parent-password', clientId: `app:${U1.userId}:wrongreg1` }),
        (error) => error instanceof Error,
        '家长错误密码必须连接失败',
      );
      assert.equal(ctx.lastAuth(username).result, 'deny');
    },
  },

  // =========================================================================
  // A5：设备订阅他人设备主题 → deny
  // =========================================================================
  {
    id: 'A5',
    title: '设备 D1 订阅 D2 的 cmd（跨设备）→ ACL deny + 断开（deny_action=disconnect）',
    async run(ctx) {
      const device = await connectDevice(ctx, D1);
      try {
        await ctx.expectDisconnect(device, () => ctx.subscribe(device, TOPIC.cmd(D2.deviceId)), {
          action: 'subscribe',
          topic: TOPIC.cmd(D2.deviceId),
        });
      } finally {
        await ctx.disconnect(device);
      }
    },
  },

  // =========================================================================
  // A6：通配符 / $SYS / $share 订阅 → deny
  // =========================================================================
  {
    id: 'A6',
    title: '通配符 kids/+/cmd、kids/#、$SYS/#、$share/... 订阅 → 全部 deny + 断开',
    async run(ctx) {
      const deniedTopics = [
        'kids/+/cmd',
        'kids/#',
        '$SYS/#',
        `$share/e2e-team/${TOPIC.cmd(D1.deviceId)}`,
      ];
      for (const topic of deniedTopics) {
        const device = await connectDevice(ctx, D1);
        try {
          await ctx.expectDisconnect(device, () => ctx.subscribe(device, topic), { action: 'subscribe', topic });
        } finally {
          await ctx.disconnect(device);
        }
      }
    },
  },

  // =========================================================================
  // A7：家长访问他人设备主题 → deny
  // =========================================================================
  {
    id: 'A7',
    title: '家长 U1 订阅/发布 U2 设备 D4 的主题 → ACL deny + 断开',
    async run(ctx) {
      const subscriber = await connectParent(ctx, U1);
      try {
        await ctx.expectDisconnect(subscriber, () => ctx.subscribe(subscriber, TOPIC.status(D4.deviceId)), {
          action: 'subscribe',
          topic: TOPIC.status(D4.deviceId),
        });
      } finally {
        await ctx.disconnect(subscriber);
      }

      const publisher = await connectParent(ctx, U1);
      try {
        await ctx.expectDisconnect(publisher, () => ctx.publish(publisher, TOPIC.cmd(D4.deviceId), '{}'), {
          action: 'publish',
          topic: TOPIC.cmd(D4.deviceId),
        });
      } finally {
        await ctx.disconnect(publisher);
      }
    },
  },

  // =========================================================================
  // A8：家长发布自己设备 cmd allow（设备收到）；家长订阅 cmd deny
  // =========================================================================
  {
    id: 'A8',
    title: '家长 U1 发布 D1 cmd → allow 且设备收到；家长订阅 D1 cmd → deny + 断开',
    async run(ctx) {
      const device = await connectDevice(ctx, D1);
      const parent = await connectParent(ctx, U1);
      try {
        await ctx.subscribe(device, TOPIC.cmd(D1.deviceId));
        const cmdId = 'a8-cmd-0001';
        const received = ctx.waitForMessage(device, TOPIC.cmd(D1.deviceId));
        await ctx.publish(parent, TOPIC.cmd(D1.deviceId), JSON.stringify({ v: 1, id: cmdId, ts: 1765500000 }));
        const message = await received;
        assert.equal(message.json.id, cmdId, '设备应收到家长发布的 cmd');
        assert.equal(ctx.lastAcl('publish', TOPIC.cmd(D1.deviceId)).result, 'allow');

        await ctx.expectDisconnect(parent, () => ctx.subscribe(parent, TOPIC.cmd(D1.deviceId)), {
          action: 'subscribe',
          topic: TOPIC.cmd(D1.deviceId),
        });
      } finally {
        await ctx.disconnect(device);
        await ctx.disconnect(parent);
      }
    },
  },

  // =========================================================================
  // A9：设备发布自己 cmd（伪造家长）→ deny
  // =========================================================================
  {
    id: 'A9',
    title: '设备 D1 发布自己 cmd（越权伪造家长指令）→ deny + 断开',
    async run(ctx) {
      const device = await connectDevice(ctx, D1);
      try {
        await ctx.expectDisconnect(
          device,
          () => ctx.publish(device, TOPIC.cmd(D1.deviceId), JSON.stringify({ v: 1, id: 'forged', action: 'net.block' })),
          { action: 'publish', topic: TOPIC.cmd(D1.deviceId) },
        );
      } finally {
        await ctx.disconnect(device);
      }
    },
  },

  // =========================================================================
  // A10：未绑定设备仅能操作自己主题
  // =========================================================================
  {
    id: 'A10',
    title: '未绑定设备 D3：认证通过、自己主题 allow；跨设备发布 deny',
    async run(ctx) {
      const device = await connectDevice(ctx, D3);
      try {
        assert.equal(ctx.lastAuth(DEV3).result, 'allow', '未绑定设备允许认证连接（契约 §2.1）');
        const granted = await ctx.subscribe(device, TOPIC.cmd(D3.deviceId));
        assert.notEqual(granted[0].qos, 128);
        await ctx.publish(device, TOPIC.result(D3.deviceId), JSON.stringify({ v: 1, code: 0 }));
        assert.equal(ctx.lastAcl('publish', TOPIC.result(D3.deviceId)).result, 'allow');

        await ctx.expectDisconnect(device, () => ctx.publish(device, TOPIC.result(D1.deviceId), '{}'), {
          action: 'publish',
          topic: TOPIC.result(D1.deviceId),
        });
      } finally {
        await ctx.disconnect(device);
      }
    },
  },

  // =========================================================================
  // 消息端到端：家长 cmd → 设备 → cmd/result → 家长（按 payload.id 配对）
  // =========================================================================
  {
    id: 'MSG cmd/result',
    title: '家长 publish cmd → 设备收到；设备 publish cmd/result → 家长按 id 收到',
    async run(ctx) {
      const device = await connectDevice(ctx, D1);
      const parent = await connectParent(ctx, U1);
      try {
        await Promise.all([
          ctx.subscribe(device, TOPIC.cmd(D1.deviceId)),
          ctx.subscribe(parent, TOPIC.result(D1.deviceId)),
        ]);
        const cmdId = '8f3c2a1b9d4e4c0f';

        const deviceReceived = ctx.waitForMessage(device, TOPIC.cmd(D1.deviceId));
        await ctx.publish(
          parent,
          TOPIC.cmd(D1.deviceId),
          JSON.stringify({ v: 1, id: cmdId, ts: 1765500000, action: 'net.block', params: { domain: 'example.com' }, ttl: 30 }),
        );
        const cmd = await deviceReceived;
        assert.equal(cmd.json.id, cmdId);
        assert.equal(cmd.json.action, 'net.block');

        const parentReceived = ctx.waitForMessage(parent, TOPIC.result(D1.deviceId));
        await ctx.publish(
          device,
          TOPIC.result(D1.deviceId),
          JSON.stringify({ v: 1, id: cmdId, device_id: D1.deviceId, code: 0, msg: 'ok', ts: 1765500002, data: {} }),
        );
        const result = await parentReceived;
        assert.equal(result.json.id, cmdId, 'cmd 与 result 必须按 id 配对');
        assert.equal(result.json.code, 0);
        assert.equal(result.json.device_id, D1.deviceId);
      } finally {
        await ctx.disconnect(device);
        await ctx.disconnect(parent);
      }
    },
  },

  // =========================================================================
  // status retained：家长后订阅收到 retained online
  // =========================================================================
  {
    id: 'STATUS retained',
    title: '设备发布 retained status(online:true)；家长后订阅 status 收到 retained 消息',
    async run(ctx) {
      const device = await connectDevice(ctx, D1);
      try {
        await ctx.publish(
          device,
          TOPIC.status(D1.deviceId),
          JSON.stringify({ v: 1, device_id: D1.deviceId, online: true, fw: '1.0.0', ts: 1765500000 }),
          { qos: 1, retain: true },
        );
        assert.equal(ctx.lastAcl('publish', TOPIC.status(D1.deviceId)).result, 'allow');
        assert.equal(ctx.lastAcl('publish', TOPIC.status(D1.deviceId)).retain, true);
        // aedes 在 PUBACK 之后才异步存储 retained 消息，留出短暂窗口（与真实 broker 时序差异，见 README）
        await sleep(200);
      } finally {
        await ctx.disconnect(device);
      }

      const parent = await connectParent(ctx, U1);
      try {
        const received = ctx.waitForMessage(parent, TOPIC.status(D1.deviceId));
        const granted = await ctx.subscribe(parent, TOPIC.status(D1.deviceId));
        assert.notEqual(granted[0].qos, 128);
        const message = await received;
        assert.equal(message.json.online, true, 'retained status 应携带 online:true');
        assert.equal(message.retain, true, 'retained 消息的 retain 标志应为 true');
        assert.equal(ctx.lastAcl('subscribe', TOPIC.status(D1.deviceId)).result, 'allow');
      } finally {
        await ctx.disconnect(parent);
      }
    },
  },

  // =========================================================================
  // HTTP：P1 登录 / A13 未授权 401 / P4
  // =========================================================================
  {
    id: 'P1/P4/A13',
    title: 'HTTP：P1 错误密码/不存在用户 401；未带 JWT 调 P4 401（A13）；带 JWT 200',
    async run(ctx) {
      const wrong = await ctx.login(U1.userId, 'WrongPassword1');
      assert.equal(wrong.status, 401);
      assert.equal(wrong.json.error, 'invalid_credentials');

      const unknown = await ctx.login('u-no-such-user', 'WrongPassword1');
      assert.equal(unknown.status, 401);
      assert.equal(unknown.json.error, 'invalid_credentials', '不存在用户与密码错统一错误码（防枚举）');

      const noJwt = await ctx.http('/api/devices');
      assert.equal(noJwt.status, 401, '未带 JWT 必须是 401（不是 502/500）（A13）');
      assert.equal(noJwt.json.error, 'invalid_token');

      const token = await loginU1(ctx);
      const devices = await ctx.http('/api/devices', { token });
      assert.equal(devices.status, 200);
      const ids = devices.json.devices.map((device) => device.device_id).sort();
      assert.deepEqual(ids, [D1.deviceId, D2.deviceId], 'P4 只返回本人设备');
      assert.ok(devices.json.devices.every((device) => device.role === 'owner'));
    },
  },

  // =========================================================================
  // HTTP：P5/A12 bind 400 / 403 / 409 / 200，owner 落库与解绑恢复
  // =========================================================================
  {
    id: 'P5/A12 bind',
    title: 'HTTP P5：非法码 400、他人设备 403、重复绑定 409、未绑定设备 200 落库、解绑 204 恢复',
    async run(ctx) {
      const token = await loginU1(ctx);

      const malformed = await ctx.http('/api/bind', {
        method: 'POST',
        token,
        body: { device_id: D3.deviceId, bind_code: '12ab' },
      });
      assert.equal(malformed.status, 400);
      assert.equal(malformed.json.error, 'invalid_bind_code');

      const notFound = await ctx.http('/api/bind', {
        method: 'POST',
        token,
        body: { device_id: 'KIDS-NOPE', bind_code: '123456' },
      });
      assert.equal(notFound.status, 400, '设备不存在统一 400 invalid_bind_code（防枚举）');
      assert.equal(notFound.json.error, 'invalid_bind_code');

      const othersDevice = await ctx.http('/api/bind', {
        method: 'POST',
        token,
        body: { device_id: D4.deviceId, bind_code: D4.bindCode }, // 正确码但属于 U2
      });
      assert.equal(othersDevice.status, 403);
      assert.equal(othersDevice.json.error, 'forbidden');

      const alreadyBound = await ctx.http('/api/bind', {
        method: 'POST',
        token,
        body: { device_id: D1.deviceId, bind_code: D1.bindCode }, // 已是 U1 的设备
      });
      assert.equal(alreadyBound.status, 409);
      assert.equal(alreadyBound.json.error, 'already_bound');

      const bound = await ctx.http('/api/bind', {
        method: 'POST',
        token,
        body: { device_id: D3.deviceId, bind_code: D3.bindCode },
      });
      assert.equal(bound.status, 200);
      assert.equal(bound.json.ok, true);
      assert.equal(bound.json.device_id, D3.deviceId);
      assert.ok(Number.isFinite(Date.parse(bound.json.bound_at)));

      const ownerRow = await ctx.db.query('SELECT owner_user, bound_at FROM devices WHERE device_id = $1', [D3.deviceId]);
      assert.equal(ownerRow.rows[0].owner_user, U1.userId, '绑定必须落库 owner_user');
      assert.ok(ownerRow.rows[0].bound_at instanceof Date);

      const unbind = await ctx.http('/api/unbind', {
        method: 'POST',
        token,
        body: { device_id: D3.deviceId },
      });
      assert.equal(unbind.status, 204);
      const afterUnbind = await ctx.db.query('SELECT owner_user FROM devices WHERE device_id = $1', [D3.deviceId]);
      assert.equal(afterUnbind.rows[0].owner_user, null, '解绑必须落库 owner_user=NULL');
    },
  },

  // =========================================================================
  // HTTP：A11 bind_code 5 次错误 → 第 6 次 429
  // =========================================================================
  {
    id: 'A11 lockout',
    title: 'HTTP A11：bind_code 连续 5 次错误 → 第 6 次 429 locked + Retry-After（设备级锁定）',
    async run(ctx) {
      const token = await loginU1(ctx);
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const response = await ctx.http('/api/bind', {
          method: 'POST',
          token,
          body: { device_id: D5.deviceId, bind_code: '000000' },
        });
        assert.equal(response.status, 400, `第 ${attempt} 次错误码应为 400 invalid_bind_code`);
        assert.equal(response.json.error, 'invalid_bind_code');
      }
      const locked = await ctx.http('/api/bind', {
        method: 'POST',
        token,
        body: { device_id: D5.deviceId, bind_code: D5.bindCode }, // 正确码也被锁定拦截
      });
      assert.equal(locked.status, 429);
      assert.equal(locked.json.error, 'locked');
      assert.ok(Number(locked.headers.get('retry-after')) >= 1, '429 必须带 Retry-After');

      const { rows } = await ctx.db.query(
        "SELECT fail_count, locked_until FROM auth_failures WHERE scope = 'bind' AND subject = $1",
        [D5.deviceId],
      );
      assert.equal(rows[0].fail_count, 5);
      assert.ok(rows[0].locked_until instanceof Date && rows[0].locked_until.getTime() > Date.now());
    },
  },

  // =========================================================================
  // FAIL-CLOSED：bind-api 回调 5xx/超时/网络异常 → aedes 拒绝（绝不放行）
  // =========================================================================
  {
    id: 'FAIL-CLOSED',
    title: 'bind-api 回调不可用（模拟 5xx/超时）：MQTT 认证被拒、ACL deny+断开，绝不放行',
    async run(ctx) {
      // 1) 认证回调失败 → 连接被拒
      ctx.setCallbacksUnavailable(true);
      try {
        await assert.rejects(
          ctx.connect({ username: DEV1, password: D1.secret, clientId: DEV1 }),
          (error) => error instanceof Error,
          '回调不可用时 MQTT 认证必须 fail-closed 拒绝',
        );
        const auth = ctx.lastAuth(DEV1);
        assert.equal(auth.result, 'deny');
        assert.equal(auth.failClosed, true, '回调异常必须被标记 failClosed');
      } finally {
        ctx.setCallbacksUnavailable(false);
      }

      // 2) ACL 回调失败 → deny 且断开（即使该主题在正常时是 allow）
      const device = await connectDevice(ctx, D1);
      try {
        ctx.setCallbacksUnavailable(true);
        try {
          const call = await ctx.expectDisconnect(device, () => ctx.subscribe(device, TOPIC.cmd(D1.deviceId)), {
            action: 'subscribe',
            topic: TOPIC.cmd(D1.deviceId),
            failClosed: true,
          });
          assert.equal(call.status, 0, '回调异常时无 HTTP 状态');
        } finally {
          ctx.setCallbacksUnavailable(false);
        }
      } finally {
        await ctx.disconnect(device);
      }
    },
  },

  // =========================================================================
  // A14：解绑 → 踢会话（stub 记录 kick + 断开）→ 重连订阅被拒 → 设备重连允许 → 恢复绑定
  // =========================================================================
  {
    id: 'A14 unbind',
    title: 'HTTP 解绑 → EMQX kick 调用记录 + MQTT 会话被断开；家长重连订阅被拒；设备重连（未绑定）允许',
    async run(ctx) {
      const device = await connectDevice(ctx, D1);
      const parent = await connectParent(ctx, U1);
      try {
        // 解绑前：家长作为 owner 可订阅设备 status（allow 链路）
        const granted = await ctx.subscribe(parent, TOPIC.status(D1.deviceId));
        assert.notEqual(granted[0].qos, 128);
        assert.equal(ctx.lastAcl('subscribe', TOPIC.status(D1.deviceId)).result, 'allow');

        const token = await loginU1(ctx);
        const kickMarker = ctx.kicks.length;
        const unbind = await ctx.http('/api/unbind', {
          method: 'POST',
          token,
          body: { device_id: D1.deviceId },
        });
        assert.equal(unbind.status, 204);

        // 1) bind-api → EMQX stub 的 kick 调用（契约 §6.3/§6.4：踢设备 + 该家长）
        const kicks = ctx.kicks.slice(kickMarker).sort();
        assert.deepEqual(kicks, [`dev:${D1.deviceId}`, `usr:${U1.userId}`].sort(), '解绑必须踢设备与该家长 MQTT 会话');

        // 2) 模拟 EMQX 执行 kick：本地会话被断开
        await Promise.all([ctx.waitForClose(device), ctx.waitForClose(parent)]);

        // 3) owner 已清空：家长重连后订阅原设备主题 → ACL deny + 断开
        const parent2 = await connectParent(ctx, U1);
        try {
          assert.equal(ctx.lastAuth(PARENT1).result, 'allow', '家长账号本身仍可认证');
          await ctx.expectDisconnect(parent2, () => ctx.subscribe(parent2, TOPIC.status(D1.deviceId)), {
            action: 'subscribe',
            topic: TOPIC.status(D1.deviceId),
          });
        } finally {
          await ctx.disconnect(parent2);
        }

        // 4) 设备解绑后按契约 §2.1 仍允许认证连接（未绑定出厂自检）
        const device2 = await connectDevice(ctx, D1);
        try {
          assert.equal(ctx.lastAuth(DEV1).result, 'allow', '未绑定设备仍允许认证连接');
          const ownCmd = await ctx.subscribe(device2, TOPIC.cmd(D1.deviceId));
          assert.notEqual(ownCmd[0].qos, 128, '未绑定设备仍可订阅自己 cmd');
        } finally {
          await ctx.disconnect(device2);
        }

        // 5) 恢复初始数据（重新绑定 D1 → U1），便于重复运行/后续用例
        const rebind = await ctx.http('/api/bind', {
          method: 'POST',
          token,
          body: { device_id: D1.deviceId, bind_code: D1.bindCode },
        });
        assert.equal(rebind.status, 200, `恢复绑定失败: ${JSON.stringify(rebind.json)}`);
        const ownerRow = await ctx.db.query('SELECT owner_user FROM devices WHERE device_id = $1', [D1.deviceId]);
        assert.equal(ownerRow.rows[0].owner_user, U1.userId);
      } finally {
        await ctx.disconnect(device);
        await ctx.disconnect(parent);
      }
    },
  },
];
