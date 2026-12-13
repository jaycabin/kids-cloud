/**
 * run.mjs — bind-api 并发 / 锁定竞态 / fail-closed 演练入口（`npm test`）。
 *
 * 7 个用例（真 HTTP listen + PGlite 真 schema + 真 argon2/JWT）：
 *   1. AUTH-LOAD        50 并发 /mqtt/auth（20 设备正确 secret + 5 错误密码 + 25 其他 deny）
 *   2. ACL-LOAD         50 并发 /mqtt/acl 发布/订阅矩阵判定
 *   3. LOCKOUT-RACE     同一 username|ip 并发 20 次错误密码 → 锁定生效、计数不丢、正确密码锁定期内仍 deny
 *   4. LOGIN-TOKEN-RACE 并发登录 + token_version 轮换竞态 → 旧版本 token 不得通过
 *   5. UNBIND-RACE      20 并发解绑同一设备 → 恰好 1×204/19×403、audit 1 条、kick 2 次、权限撤销
 *   6. DB-FAIL-THROW    DB 查询抛错 → /mqtt/auth 503+deny、/mqtt/acl 503+deny、/healthz 503
 *   7. DB-FAIL-CLOSED   真 PGlite close → 同上 fail-closed（绝无 allow）
 *
 * 输出：每条用例 PASS/FAIL + 压测指标（p50/p95/p99/QPS）；失败非零退出。
 * 说明：PGlite 是单连接嵌入式 Postgres，指标仅代表本机逻辑链路（非 2C2G 生产容量）；详见 README。
 */

import assert from 'node:assert/strict';

import { buildApp } from '../../bind-api/src/app.js';
import { DbError } from '../../bind-api/src/errors.js';
import { SCOPE, createLockoutStore } from '../../bind-api/src/lockout.js';

import { CONCURRENCY, createSilentLogger, runConcurrent, startHarness, summarize } from './harness.mjs';

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function authPayload(deviceId, password, peerhost) {
  return { clientid: `dev:${deviceId}`, username: `dev:${deviceId}`, password, peerhost };
}

/** 解出 JWT payload 的 ver（仅用于测试断言，不校验签名）。 */
function decodeJwtVersion(token) {
  const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  return payload.ver;
}

function assertMqttResult(response, expected, label) {
  assert.equal(response.status, 200, `${label}: 状态码应 200，实际 ${response.status} ${String(response.text).slice(0, 160)}`);
  assert.ok(response.json && Object.hasOwn(response.json, 'result'), `${label}: 响应体缺 result: ${String(response.text).slice(0, 160)}`);
  assert.equal(response.json.result, expected, `${label}: result 期望 ${expected}，实际 ${response.json.result}`);
}

function metricsLine(id, metrics) {
  return (
    `   metrics[${id}] n=${metrics.n} p50=${metrics.p50}ms p95=${metrics.p95}ms p99=${metrics.p99}ms ` +
    `mean=${metrics.mean}ms QPS=${metrics.qps} wall=${metrics.wallMs}ms`
  );
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------
const CASES = [
  // =========================================================================
  // 1) 50 并发 /mqtt/auth
  // =========================================================================
  {
    id: 'AUTH-LOAD',
    title: `${CONCURRENCY} 并发 /mqtt/auth：20 设备正确 secret=allow，5 错误密码/15 其他=deny；无 5xx、无 fail-open`,
    async run(ctx, report) {
      const devices = ctx.seed.loadDevices;
      const tasks = [];
      /** 与 tasks 同序的期望结果 */
      const expected = [];

      // 20 设备正确凭据（allow）
      for (let i = 0; i < 20; i += 1) {
        const device = devices[i];
        tasks.push(() =>
          ctx.postJson('/mqtt/auth', authPayload(device.deviceId, device.secret, `172.29.10.${10 + i}`)),
        );
        expected.push('allow');
      }
      // 5 个设备错误密码（deny）——不同 peerhost，避免撞库锁定干扰本用例
      for (let i = 0; i < 5; i += 1) {
        const device = devices[i];
        tasks.push(() =>
          ctx.postJson('/mqtt/auth', authPayload(device.deviceId, `wrong-secret-${i}`, `172.29.20.${10 + i}`)),
        );
        expected.push('deny');
      }
      // 10 个不存在的合法 device_id（deny，走 dummy argon2 防枚举路径）
      for (let i = 0; i < 10; i += 1) {
        const id = `KIDS-NO${String(i).padStart(2, '0')}`;
        tasks.push(() => ctx.postJson('/mqtt/auth', authPayload(id, 'whatever', `172.29.30.${10 + i}`)));
        expected.push('deny');
      }
      // 15 个非法 username 格式（deny，纯格式拒绝路径）
      for (let i = 0; i < 15; i += 1) {
        tasks.push(() =>
          ctx.postJson('/mqtt/auth', {
            clientid: `dev:bad-name-${i}`,
            username: `bad name ${i}`,
            password: 'x',
            peerhost: `172.29.40.${10 + i}`,
          }),
        );
        expected.push('deny');
      }

      assert.equal(tasks.length, CONCURRENCY, `并发请求数应为 ${CONCURRENCY}`);
      const { results, wallMs } = await runConcurrent(tasks);
      assert.equal(results.length, CONCURRENCY);

      let allow = 0;
      let deny = 0;
      let unexpectedStatus = 0;
      for (let i = 0; i < results.length; i += 1) {
        const response = results[i];
        if (response.status !== 200) unexpectedStatus += 1;
        assert.equal(response.status, 200, `请求 ${i} 非 200（${response.status}）: ${String(response.text).slice(0, 160)}`);
        assertMqttResult(response, expected[i], `请求 ${i}`);
        if (expected[i] === 'allow') {
          assert.equal(response.json.is_superuser, false, 'allow 响应必须带 is_superuser:false');
          allow += 1;
        } else {
          deny += 1;
        }
      }
      assert.equal(allow, 20, `allow 数应为 20（fail-open 检测）`);
      assert.equal(deny, 30, 'deny 数应为 30');
      assert.equal(unexpectedStatus, 0, '压测不得出现 5xx/非 200');

      const metrics = summarize(
        results.map((item) => item.durationMs),
        wallMs,
      );
      report.metrics[this.id] = metrics;
      // 宽松门限（本机负载相关；参考指标见 README）：仅防病态退化
      assert.ok(metrics.p95 < 3000, `p95=${metrics.p95}ms 超过宽松门限 3000ms`);
    },
  },

  // =========================================================================
  // 2) 50 并发 /mqtt/acl
  // =========================================================================
  {
    id: 'ACL-LOAD',
    title: `${CONCURRENCY} 并发 /mqtt/acl：发布/订阅矩阵（设备/家长 owner/越权/跨设备/通配/retain）判定全部正确`,
    async run(ctx, report) {
      const devices = ctx.seed.loadDevices;
      const free = ctx.seed.freeDevice;
      const ownerParent = 'usr:u10001';
      const strangerParent = 'usr:u20002';

      /** 每项：(device, i) => { payload:{username,topic,action,retain?,clientid,qos}, result } */
      const patterns = [
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `kids/${device.deviceId}/cmd`, action: 'subscribe', qos: 1 },
          result: 'allow',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `kids/${device.deviceId}/cmd`, action: 'publish', qos: 1, retain: 'false' },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `kids/${device.deviceId}/cmd/result`, action: 'publish', qos: 1, retain: 'false' },
          result: 'allow',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `kids/${device.deviceId}/cmd/result`, action: 'subscribe', qos: 1 },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `kids/${device.deviceId}/status`, action: 'publish', qos: 1, retain: 'true' },
          result: 'allow',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `kids/${device.deviceId}/status`, action: 'subscribe', qos: 1 },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: ownerParent, topic: `kids/${device.deviceId}/cmd`, action: 'publish', qos: 1, retain: 'false' },
          result: 'allow',
        }),
        (device) => ({
          payload: { username: ownerParent, topic: `kids/${device.deviceId}/cmd`, action: 'subscribe', qos: 1 },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: ownerParent, topic: `kids/${device.deviceId}/cmd/result`, action: 'subscribe', qos: 1 },
          result: 'allow',
        }),
        (device) => ({
          payload: { username: ownerParent, topic: `kids/${device.deviceId}/cmd/result`, action: 'publish', qos: 1, retain: 'false' },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: ownerParent, topic: `kids/${device.deviceId}/status`, action: 'subscribe', qos: 1 },
          result: 'allow',
        }),
        (device) => ({
          payload: { username: ownerParent, topic: `kids/${device.deviceId}/status`, action: 'publish', qos: 1, retain: 'false' },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: strangerParent, topic: `kids/${device.deviceId}/cmd`, action: 'publish', qos: 1, retain: 'false' },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: 'kids/+/cmd', action: 'subscribe', qos: 1 },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: 'kids/#', action: 'subscribe', qos: 1 },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `$share/load-group/kids/${device.deviceId}/cmd`, action: 'subscribe', qos: 1 },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: '$SYS/brokers', action: 'subscribe', qos: 1 },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `kids/${device.deviceId}/cmd`, action: 'broadcast', qos: 1 },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${device.deviceId}`, topic: `kids/${device.deviceId}`, action: 'publish', qos: 1, retain: 'false' },
          result: 'deny',
        }),
        (device) => ({
          payload: { username: `dev:${free.deviceId}`, topic: `kids/${free.deviceId}/cmd`, action: 'subscribe', qos: 1 },
          result: 'allow',
        }),
        (device) => ({
          payload: { username: `dev:${free.deviceId}`, topic: `kids/${free.deviceId}/cmd/result`, action: 'publish', qos: 1, retain: 'false' },
          result: 'allow',
        }),
        (device, i) => {
          const other = devices[(i + 1) % devices.length];
          return {
            payload: { username: `dev:${device.deviceId}`, topic: `kids/${other.deviceId}/cmd/result`, action: 'publish', qos: 1, retain: 'false' },
            result: 'deny',
          };
        },
      ];

      const tasks = [];
      const expected = [];
      for (let i = 0; i < CONCURRENCY; i += 1) {
        const device = devices[i % devices.length];
        const pattern = patterns[i % patterns.length];
        const { payload, result } = pattern(device, i);
        tasks.push(() =>
          ctx.postJson('/mqtt/acl', {
            ...payload,
            clientid: payload.username.startsWith('dev:') ? payload.username : `app:${payload.username.slice(4)}:load`,
            peerhost: `172.29.50.${10 + (i % 40)}`,
          }),
        );
        expected.push(result);
      }

      const { results, wallMs } = await runConcurrent(tasks);
      let allow = 0;
      let deny = 0;
      for (let i = 0; i < results.length; i += 1) {
        const response = results[i];
        // 契约 v1.1：ACL 回调恒 200 且必带 result，绝不 204/空响应
        assert.notEqual(response.status, 204, `ACL 请求 ${i} 不得返回 204`);
        assert.equal(response.status, 200, `ACL 请求 ${i} 状态 ${response.status}: ${String(response.text).slice(0, 160)}`);
        assertMqttResult(response, expected[i], `ACL 请求 ${i}`);
        if (expected[i] === 'allow') allow += 1;
        else deny += 1;
      }
      assert.ok(allow > 0 && deny > 0, '矩阵应同时包含 allow 与 deny');
      assert.equal(allow + deny, CONCURRENCY);

      const metrics = summarize(
        results.map((item) => item.durationMs),
        wallMs,
      );
      report.metrics[this.id] = metrics;
      assert.ok(metrics.p95 < 3000, `p95=${metrics.p95}ms 超过宽松门限 3000ms`);
    },
  },

  // =========================================================================
  // 3) 锁定竞态
  // =========================================================================
  {
    id: 'LOCKOUT-RACE',
    title: '同一 username|ip 并发 20 次错误密码：锁定生效、计数不丢、锁定期内正确密码仍 deny',
    async run(ctx, report) {
      const device = ctx.seed.lockDevice;
      const peerhost = '172.29.9.9';
      const subject = `dev:${device.deviceId}|${peerhost}`;

      // 阶段 1：20 个并发错误密码
      const burst = await runConcurrent(
        Array.from({ length: 20 }, (_, i) => () =>
          ctx.postJson('/mqtt/auth', authPayload(device.deviceId, `bad-password-${i}`, peerhost)),
        ),
      );
      for (const [i, response] of burst.results.entries()) {
        assertMqttResult(response, 'deny', `并发错误密码 #${i}`);
      }

      // 锁定字段：计数 >= 契约阈值 10（并发下部分请求可能在锁生效后走 deny 短路，计数 ≤ 20 属预期）
      const rowResult = await ctx.db.query(
        "SELECT fail_count, locked_until FROM auth_failures WHERE scope = 'mqtt' AND subject = $1",
        [subject],
      );
      assert.equal(rowResult.rows.length, 1, '锁定记录应存在');
      const failCount = rowResult.rows[0].fail_count;
      assert.ok(failCount >= 10, `并发 20 次失败后 fail_count=${failCount} 小于锁定阈值 10（漏计）`);
      assert.ok(failCount <= 20, `fail_count=${failCount} 超过并发数 20`);
      assert.ok(
        rowResult.rows[0].locked_until instanceof Date && rowResult.rows[0].locked_until.getTime() > Date.now(),
        'locked_until 必须为未来时间（锁定生效）',
      );

      // 阶段 2：锁定期内正确密码仍 deny，且计数不再增长
      const correctWhileLocked = await ctx.postJson('/mqtt/auth', authPayload(device.deviceId, device.secret, peerhost));
      assertMqttResult(correctWhileLocked, 'deny', '锁定期内正确密码');
      const rowAfterCorrect = await ctx.db.query(
        "SELECT fail_count FROM auth_failures WHERE scope = 'mqtt' AND subject = $1",
        [subject],
      );
      assert.equal(rowAfterCorrect.rows[0].fail_count, failCount, '锁定期内请求不得再改动计数');

      // 阶段 3：计数原子性（无 lost update）——用 bind-api lockout 存储并发写同一 subject（阈值设极大，不触发锁定）
      const lockout = createLockoutStore(ctx.db);
      const atomicSubject = 'dev:KIDS-ATOMIC1|172.29.9.10';
      const atomicPolicy = Object.freeze({
        windowSeconds: 300,
        maxFails: Number.POSITIVE_INFINITY,
        lockSeconds: 0,
      });
      await Promise.all(
        Array.from({ length: 20 }, () =>
          lockout.recordFailure({ scope: SCOPE.MQTT, subject: atomicSubject, policy: atomicPolicy }),
        ),
      );
      const atomicRow = await ctx.db.query(
        "SELECT fail_count, locked_until FROM auth_failures WHERE scope = 'mqtt' AND subject = $1",
        [atomicSubject],
      );
      assert.equal(atomicRow.rows.length, 1);
      assert.equal(atomicRow.rows[0].fail_count, 20, '并发 20 次原子 UPSERT 必须精确累加到 20（无漏计）');
      assert.equal(atomicRow.rows[0].locked_until, null, '阈值极大时不应锁定');

      report.metrics[this.id] = summarize(
        burst.results.map((item) => item.durationMs),
        burst.wallMs,
      );
      report.notes.push(
        `LOCKOUT-RACE: fail_count=${failCount}（>=10 且 <=20，锁后短路计数符合预期）; 原子累加校验=20/20`,
      );
    },
  },

  // =========================================================================
  // 4) 并发登录 + token_version 轮换竞态
  // =========================================================================
  {
    id: 'LOGIN-TOKEN-RACE',
    title: '并发登录同一用户 + 改密轮换 token_version：旧版本 token 一律 401（不出现已撤销 token 仍通过）',
    async run(ctx, report) {
      const parent = ctx.seed.parents.U_RACE;
      const newPassword = 'RacePass456';

      // 阶段 1：20 个并发正确登录，全部签发 token 且可用
      const first = await runConcurrent(
        Array.from({ length: 20 }, () => () => ctx.login(parent.userId, parent.password)),
      );
      const tokens = [];
      for (const [i, response] of first.results.entries()) {
        assert.equal(response.status, 200, `初始并发登录 #${i} 应 200（实际 ${response.status}）`);
        assert.ok(typeof response.json.token === 'string');
        tokens.push(response.json.token);
      }
      const sanity = await runConcurrent(tokens.map((token) => () => ctx.request('/api/me', { token })));
      for (const response of sanity.results) assert.equal(response.status, 200, '初始 token 应全部有效');

      // 阶段 2：同时发起 15 个登录 + 1 次改密（token_version 0 → 1），模拟轮换竞态
      const rotation = await runConcurrent([
        ...Array.from({ length: 15 }, () => () => ctx.login(parent.userId, parent.password)),
        () =>
          ctx.request('/api/auth/password', {
            method: 'POST',
            token: tokens[0],
            body: { old_password: parent.password, new_password: newPassword },
          }),
      ]);
      const passwordChange = rotation.results.at(-1);
      assert.equal(passwordChange.status, 204, `改密应 204（实际 ${passwordChange.status} ${String(passwordChange.text).slice(0, 160)}）`);

      const versionRow = await ctx.db.query('SELECT token_version FROM parents WHERE user_id = $1', [parent.userId]);
      const currentVersion = versionRow.rows[0].token_version;
      assert.equal(currentVersion, 1, '改密后 token_version 应为 1');

      const issued = [];
      for (const [i, response] of rotation.results.slice(0, -1).entries()) {
        assert.ok(
          [200, 401, 429].includes(response.status),
          `轮换期并发登录 #${i} 出现意外状态 ${response.status}: ${String(response.text).slice(0, 160)}`,
        );
        if (response.status === 200) issued.push({ token: response.json.token, ver: decodeJwtVersion(response.json.token) });
      }
      assert.ok(issued.length > 0, '轮换竞态中应至少有一个登录成功（否则用例无意义）');

      // 核心不变式：ver === 当前版本 → 200；ver < 当前版本（已撤销）→ 401
      const issuedChecks = await runConcurrent(issued.map((item) => () => ctx.request('/api/me', { token: item.token })));
      for (const [i, response] of issuedChecks.results.entries()) {
        const { ver } = issued[i];
        if (ver === currentVersion) {
          assert.equal(response.status, 200, `当前版本 token 应可用（ver=${ver}）`);
        } else {
          assert.notEqual(response.status, 200, `已撤销 token 不得通过（ver=${ver} < current=${currentVersion}）`);
          assert.equal(response.status, 401);
        }
      }

      // 轮换前签发的旧 token 必须失效
      assert.equal(decodeJwtVersion(tokens[0]), 0);
      const stale = await ctx.request('/api/me', { token: tokens[0] });
      assert.equal(stale.status, 401, 'token_version 轮换后旧 token 必须 401');
      const staleAll = await runConcurrent(tokens.map((token) => () => ctx.request('/api/me', { token })));
      for (const [i, response] of staleAll.results.entries()) {
        if (decodeJwtVersion(tokens[i]) !== currentVersion) {
          assert.notEqual(response.status, 200, `旧 token #${i} 不得通过`);
        }
      }

      // 轮换后新密码登录：应签发 ver=current 的 token 且可用（覆盖"新版本 token 必须通过"分支）
      // 先清掉轮换期旧密码失败可能造成的登录锁定（锁本身由 lockout 用例覆盖，此处只验证 token 版本）
      await ctx.db.query("DELETE FROM auth_failures WHERE scope = 'login' AND subject = $1", [parent.userId]);
      const afterRotation = await ctx.login(parent.userId, newPassword);
      assert.equal(afterRotation.status, 200, `轮换后新密码登录失败：${afterRotation.status} ${String(afterRotation.text).slice(0, 160)}`);
      assert.equal(decodeJwtVersion(afterRotation.json.token), currentVersion, '轮换后登录应签发新版本 token');
      const newTokenCheck = await ctx.request('/api/me', { token: afterRotation.json.token });
      assert.equal(newTokenCheck.status, 200, '新版本 token 必须可用');

      report.notes.push(
        `LOGIN-TOKEN-RACE: 轮换期登录成功 ${issued.length}/15（旧版本 token 全部 401/被撤销）；轮换后新密码登录签发 ver=${currentVersion} 且可用`,
      );
    },
  },

  // =========================================================================
  // 5) 解绑踢会话竞态
  // =========================================================================
  {
    id: 'UNBIND-RACE',
    title: '20 并发解绑同一设备：恰好 1×204 / 19×403、audit 仅 1 条、kick 设备+家长各 1 次、owner 权限立即撤销',
    async run(ctx) {
      const login = await ctx.login(ctx.seed.parents.U1.userId, ctx.seed.parents.U1.password);
      assert.equal(login.status, 200);
      const token = login.json.token;
      const device = ctx.seed.unbindDevice;
      const kickMarker = ctx.kicks.length;
      const auditBefore = await ctx.db.query(
        "SELECT count(*)::int AS c FROM audit_log WHERE action = 'device.unbind' AND device_id = $1",
        [device.deviceId],
      );

      const { results } = await runConcurrent(
        Array.from({ length: 20 }, () => () =>
          ctx.request('/api/unbind', { method: 'POST', token, body: { device_id: device.deviceId } }),
        ),
      );
      const statuses = results.map((response) => response.status);
      assert.equal(statuses.filter((status) => status === 204).length, 1, `应恰好 1 个 204，实际 ${JSON.stringify(statuses)}`);
      assert.equal(statuses.filter((status) => status === 403).length, 19, `应恰好 19 个 403，实际 ${JSON.stringify(statuses)}`);
      assert.ok(
        statuses.every((status) => status === 204 || status === 403),
        `并发解绑不得出现其他状态: ${JSON.stringify(statuses)}`,
      );

      const ownerRow = await ctx.db.query('SELECT owner_user FROM devices WHERE device_id = $1', [device.deviceId]);
      assert.equal(ownerRow.rows[0].owner_user, null, '解绑后 owner_user 必须为 NULL');

      const auditAfter = await ctx.db.query(
        "SELECT count(*)::int AS c FROM audit_log WHERE action = 'device.unbind' AND device_id = $1",
        [device.deviceId],
      );
      assert.equal(auditAfter.rows[0].c - auditBefore.rows[0].c, 1, '并发解绑只能产生 1 条 audit（事务条件 UPDATE 互斥）');

      const kicks = ctx.kicks.slice(kickMarker).sort();
      assert.deepEqual(
        kicks,
        [`dev:${device.deviceId}`, `usr:${ctx.seed.parents.U1.userId}`].sort(),
        `只允许赢家触发一次踢会话（dev+usr），实际 ${JSON.stringify(kicks)}`,
      );

      // 权限撤销：原 owner 家长订阅该设备 status → ACL deny（依赖实时 DB 判定，不依赖缓存）
      const acl = await ctx.postJson('/mqtt/acl', {
        username: 'usr:u10001',
        topic: `kids/${device.deviceId}/status`,
        action: 'subscribe',
        clientid: 'app:u10001:loadrace',
        qos: 1,
        peerhost: '172.29.0.5',
      });
      assertMqttResult(acl, 'deny', '解绑后原 owner 订阅设备 status');

      // 记录设计边界：unbind 不 bump token_version（JWT 本身仍有效），权限撤销靠 MQTT kick + ACL 实时判定
      const me = await ctx.request('/api/me', { token });
      assert.equal(me.status, 200, 'unbind 不应使 HTTP JWT 失效（按契约设计，README 说明）');
    },
  },

  // =========================================================================
  // 6) 故障注入：DB 查询抛错
  // =========================================================================
  {
    id: 'DB-FAIL-THROW',
    title: 'DB 查询抛错 → /mqtt/auth 503+result:deny（fail-closed）、/mqtt/acl 503+deny、/healthz 503',
    async run(ctx) {
      const failingDb = {
        async query() {
          throw new DbError('db_query_failed');
        },
        async connect() {
          throw new DbError('db_connect_failed');
        },
        async close() {},
      };
      const app = await buildApp({
        config: ctx.config,
        db: failingDb,
        emqxClient: { enabled: true, async kickUsername() { return { ok: true }; } },
        logger: createSilentLogger(),
      });
      try {
        const auth = await app.inject({
          method: 'POST',
          url: '/mqtt/auth',
          remoteAddress: '127.0.0.1',
          payload: authPayload(ctx.seed.loadDevices[0].deviceId, ctx.seed.loadDevices[0].secret, '172.29.0.9'),
        });
        assert.equal(auth.statusCode, 503, '/mqtt/auth DB 异常必须 503');
        assert.equal(auth.json().result, 'deny', '/mqtt/auth DB 异常必须 deny（绝不 fail-open）');
        assert.notEqual(auth.json().result, 'allow');

        const acl = await app.inject({
          method: 'POST',
          url: '/mqtt/acl',
          remoteAddress: '127.0.0.1',
          payload: {
            username: `dev:${ctx.seed.loadDevices[0].deviceId}`,
            topic: `kids/${ctx.seed.loadDevices[0].deviceId}/cmd`,
            action: 'subscribe',
            clientid: `dev:${ctx.seed.loadDevices[0].deviceId}`,
            qos: 1,
            peerhost: '172.29.0.9',
          },
        });
        assert.equal(acl.statusCode, 503, '/mqtt/acl DB 异常必须 503');
        assert.equal(acl.json().result, 'deny');

        const health = await app.inject({ method: 'GET', url: '/healthz' });
        assert.equal(health.statusCode, 503, '/healthz DB 异常必须 503');
        assert.equal(health.json().db, 'error');
      } finally {
        await app.close();
      }
    },
  },

  // =========================================================================
  // 7) 故障注入：真 DB close（必须是最后一个用例：关闭主 PGlite）
  // =========================================================================
  {
    id: 'DB-FAIL-CLOSED',
    title: '真 PGlite close 后：/mqtt/auth 与 /mqtt/acl 503+deny、/healthz 503（fail-closed，无 allow）',
    async run(ctx) {
      await ctx.db.close(); // 关闭主演练库（后续 teardown 的 close 幂等）
      const device = ctx.seed.loadDevices[0];

      const auth = await ctx.postJson('/mqtt/auth', authPayload(device.deviceId, device.secret, '172.29.0.9'));
      assert.equal(auth.status, 503, `DB close 后 /mqtt/auth 必须 503（实际 ${auth.status}）`);
      assert.equal(auth.json.result, 'deny', 'DB close 后必须 deny（绝不 fail-open）');

      const acl = await ctx.postJson('/mqtt/acl', {
        username: `dev:${device.deviceId}`,
        topic: `kids/${device.deviceId}/cmd`,
        action: 'subscribe',
        clientid: `dev:${device.deviceId}`,
        qos: 1,
        peerhost: '172.29.0.9',
      });
      assert.equal(acl.status, 503);
      assert.equal(acl.json.result, 'deny');

      const health = await ctx.health();
      assert.equal(health.status, 503, 'DB close 后 /healthz 必须 503');
      assert.equal(health.json.db, 'error');
    },
  },
];

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------
const startedAt = Date.now();
let exitCode = 0;
let ctx = null;

console.log('='.repeat(82));
console.log('kids-cloud · bind-api 并发 / 锁定竞态 / fail-closed 演练（PGlite 真 schema + 真 HTTP listen）');
console.log('='.repeat(82));

try {
  ctx = await startHarness();
  console.log(`node        : ${process.version}（CPU=${(await import('node:os')).cpus().length}）`);
  console.log(`bind-api    : 真 HTTP listen ${ctx.baseUrl}（buildApp + PGlite 真 schema；/mqtt/* 来源 CIDR=127.0.0.1/32）`);
  console.log(`并发度      : ${CONCURRENCY}（node:http keep-alive Agent 真并发 socket；PGlite 单连接 → DB 查询串行）`);
  console.log(`种子        : 3 家长 + 23 设备；凭据为真 argon2id hash；EMQX REST 为 stub`);
  console.log('');

  const report = { metrics: {}, notes: [] };
  let pass = 0;
  const failures = [];
  for (const testCase of CASES) {
    const caseStartedAt = Date.now();
    try {
      await testCase.run(ctx, report);
      pass += 1;
      console.log(`PASS  ${testCase.id.padEnd(18)} ${testCase.title} (${Date.now() - caseStartedAt}ms)`);
      if (report.metrics[testCase.id]) console.log(metricsLine(testCase.id, report.metrics[testCase.id]));
    } catch (error) {
      failures.push({ id: testCase.id, title: testCase.title, error });
      console.log(`FAIL  ${testCase.id.padEnd(18)} ${testCase.title} (${Date.now() - caseStartedAt}ms)`);
    }
  }

  console.log('');
  console.log('-'.repeat(82));
  if (report.notes.length > 0) {
    for (const note of report.notes) console.log(`INFO  ${note}`);
    console.log('');
  }
  if (failures.length > 0) {
    console.log('失败明细：');
    for (const failure of failures) {
      console.log(`\nFAIL ${failure.id} · ${failure.title}`);
      console.log(failure.error && failure.error.stack ? failure.error.stack : String(failure.error));
    }
    console.log('');
  }
  console.log('指标摘要（本机参考值；PGlite 单连接 + argon2 本机 CPU，非 2C2G 生产容量）：');
  for (const [id, metrics] of Object.entries(report.metrics)) console.log(metricsLine(id, metrics));
  console.log('-'.repeat(82));
  console.log(`SUMMARY: PASS ${pass} / FAIL ${failures.length} / TOTAL ${CASES.length}（${Date.now() - startedAt}ms）`);
  console.log('='.repeat(82));
  exitCode = failures.length > 0 ? 1 : 0;
} catch (error) {
  console.error('演练环境启动/执行异常：');
  console.error(error && error.stack ? error.stack : error);
  exitCode = 1;
} finally {
  if (ctx) {
    try {
      await ctx.teardown();
    } catch (error) {
      console.error('teardown 异常：', error && error.stack ? error.stack : error);
      exitCode = 1;
    }
  }
}

process.exitCode = exitCode;
// 兜底：残留句柄（keep-alive socket 等）阻止进程自然退出时强制退出
setTimeout(() => process.exit(exitCode), 5000).unref();
