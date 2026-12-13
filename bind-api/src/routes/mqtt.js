/**
 * routes/mqtt.js — EMQX 认证/ACL HTTP 回调（契约 §4 / §5，v1.1）。
 *
 * 信任边界（§1/§8）：只用 socket 对端地址校验来源 CIDR，**不信任** X-Forwarded-For；
 * 不在 MQTT_CALLBACK_ALLOW_CIDR 内 → 403（EMQX fail-closed）。
 *
 * 关键约定：
 *   - /mqtt/auth：缺 username/password deny；双模式身份；argon2id 校验；status=active；
 *     设备 clientid 不一致按 STRICT_DEVICE_CLIENTID 处理并 audit；
 *     v1.1 MQTT 撞库锁定（subject = username|peerhost，peerhost 可缺失）；
 *     DB 异常 → 503（fail-closed）。
 *   - /mqtt/acl：必须 HTTP 200 且响应体永远带 result（204/空响应会被 EMQX 视为 allow）；
 *     先做纯结构预检（不查库）再解析 principal；每次 deny 结构化日志（高频采样）；
 *     DB 异常 → 503。禁止记录 password。
 */

import { AppError } from '../errors.js';
import { SCOPE } from '../lockout.js';
import {
  buildMqttLockoutSubject,
  classifyDeviceClientId,
  classifyParentClientId,
  createIpMatcher,
  decideAclMatrix,
  decideAuth,
  decideBareIdentity,
  parseRetain,
  precheckAclRequest,
  resolveUsername,
  serializeAclResponse,
  serializeAuthResponse,
} from '../policy.js';
import { verifyDummy, verifySecret } from '../security/hash.js';

/** deny 日志采样：每秒最多 20 条，避免高频拒绝打爆日志（契约 §5.1 第 8 条）。 */
function createDenySampler({ maxPerSecond = 20 } = {}) {
  let windowStart = 0;
  let loggedInWindow = 0;
  return function shouldLog(nowMs) {
    if (nowMs - windowStart >= 1000) {
      windowStart = nowMs;
      loggedInWindow = 0;
    }
    if (loggedInWindow < maxPerSecond) {
      loggedInWindow += 1;
      return true;
    }
    return false;
  };
}

const SERVICE_UNAVAILABLE = Object.freeze({ result: 'deny', error: 'service_unavailable' });

export function registerMqttRoutes(app, deps) {
  const { config, db, audit, lockout, lockoutPolicies } = deps;
  const isAllowedSource = createIpMatcher(config.mqttAllowCidrs);
  const shouldLogDeny = createDenySampler({ maxPerSecond: 20 });

  /** 来源 CIDR 校验；raw socket 地址（不信任代理头），不在白名单 → 403 fail-closed。 */
  function assertAllowedSource(request) {
    const remoteAddress = request.socket.remoteAddress;
    if (isAllowedSource(remoteAddress)) return remoteAddress;
    request.log.warn(
      { event: 'mqtt.callback', result: 'deny', reason: 'source_not_allowed', remote_address: remoteAddress },
      'mqtt callback rejected: source outside MQTT_CALLBACK_ALLOW_CIDR',
    );
    throw new AppError(403, 'forbidden');
  }

  async function lookupPrefixed(principalType, id) {
    if (principalType === 'device') {
      const { rows } = await db.query(
        'SELECT device_id AS id, secret_hash AS password_hash, status FROM devices WHERE device_id = $1',
        [id],
      );
      return rows[0] ?? null;
    }
    const { rows } = await db.query(
      'SELECT user_id AS id, password_hash, status FROM parents WHERE user_id = $1',
      [id],
    );
    return rows[0] ?? null;
  }

  /** 裸 ID：一次往返同时查 devices 与 parents（两表同名由 decideBareIdentity 拒绝）。 */
  async function lookupBoth(id) {
    const { rows } = await db.query(
      `SELECT 'device'::text AS principal_type, device_id AS id, secret_hash AS password_hash, status
         FROM devices WHERE device_id = $1
       UNION ALL
       SELECT 'parent'::text, user_id, password_hash, status
         FROM parents WHERE user_id = $1`,
      [id],
    );
    return {
      device: rows.find((row) => row.principal_type === 'device') ?? null,
      parent: rows.find((row) => row.principal_type === 'parent') ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // POST /mqtt/auth
  // -------------------------------------------------------------------------
  /** 常数时间字符串比较（svc:ingest 密码；不引入新依赖）。 */
  function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }

  app.post('/mqtt/auth', async (request, reply) => {
    const startedAtMs = Date.now();
    const remoteAddress = assertAllowedSource(request);
    const durationMs = () => Date.now() - startedAtMs;

    const body = request.body ?? {};
    const username = typeof body.username === 'string' ? body.username : undefined;
    const password = typeof body.password === 'string' ? body.password : undefined;
    const clientid = typeof body.clientid === 'string' ? body.clientid : undefined;
    const peerhost = typeof body.peerhost === 'string' ? body.peerhost : null;

    const deny = (reason, extra = {}) => {
      request.log.info(
        {
          event: 'mqtt.auth',
          result: 'deny',
          reason,
          principal_type: extra.principalType ?? null,
          principal_id: extra.principalId ?? null,
          clientid,
          remote_address: remoteAddress,
          peerhost,
          duration_ms: durationMs(),
        },
        'mqtt auth denied',
      );
      return reply.code(200).send(serializeAuthResponse({ result: 'deny' }));
    };

    try {
      // v1.8 内部 principal：svc:ingest（仅 ingest-worker 使用；常数时间比对，未配置则拒绝）
      if (username === 'svc:ingest') {
        const ok = Boolean(config.ingestMqttPassword) && typeof password === 'string' && safeEqual(password, config.ingestMqttPassword);
        if (!ok) return deny('service_credentials_invalid', { principalType: 'service', principalId: 'svc:ingest' });
        request.log.info({ event: 'mqtt.auth', result: 'allow', principal_type: 'service', principal_id: 'svc:ingest', clientid, remote_address: remoteAddress }, 'service mqtt auth allow');
        return reply.code(200).send(serializeAuthResponse({ result: 'allow' }));
      }

      const resolution = resolveUsername(username);
      if (!resolution.ok) return deny(resolution.reason);
      if (typeof password !== 'string' || password.length === 0) return deny('missing_credentials');

      // v1.1：MQTT 撞库锁定。peerhost 缺失/非法时 subject 降级为仅 username（不报错）
      const lockSubject = buildMqttLockoutSubject(resolution.normalizedUsername, peerhost);
      const lockStatus = await lockout.getStatus(SCOPE.MQTT, lockSubject);
      if (lockStatus.locked) {
        request.log.warn(
          {
            event: 'mqtt.auth',
            result: 'deny',
            reason: 'locked',
            principal_id: resolution.id,
            remote_address: remoteAddress,
            peerhost,
            retry_after_s: lockStatus.retryAfterSeconds,
          },
          'mqtt auth temporarily locked',
        );
        return reply.code(200).send(serializeAuthResponse({ result: 'deny' }));
      }

      let principalType = resolution.principalType;
      let row = null;
      let ambiguousIdentity = false;
      if (resolution.mode === 'prefixed') {
        row = await lookupPrefixed(principalType, resolution.id);
      } else {
        const identity = decideBareIdentity(await lookupBoth(resolution.id));
        if (identity.ok) {
          principalType = identity.principalType;
          row = identity.row;
        } else {
          ambiguousIdentity = identity.reason === 'ambiguous_identity';
          principalType = null;
        }
      }

      // 行不存在也执行等耗时 argon2，避免用户名枚举（契约 §2.2）
      const passwordVerified = row ? await verifySecret(row.password_hash, password) : await verifyDummy(password);
      const decision = decideAuth({
        principalType,
        id: row ? row.id : null,
        status: row ? row.status : null,
        passwordProvided: true,
        passwordVerified,
      });

      if (decision.result !== 'allow') {
        const failure = await lockout.recordFailure({
          scope: SCOPE.MQTT,
          subject: lockSubject,
          policy: lockoutPolicies.mqttAuth,
        });
        if (ambiguousIdentity) {
          audit.writeBestEffort({
            actorType: 'system',
            action: 'identity.ambiguous',
            result: 'deny',
            ip: remoteAddress,
            detail: { principal_id: resolution.id, source: 'mqtt.auth' },
          });
        }
        if (failure.locked) {
          audit.writeBestEffort({
            actorType: 'system',
            action: 'mqtt.auth.lockout',
            result: 'deny',
            ip: peerhost,
            detail: { lock_subject: lockSubject, fail_count: failure.failCount, source: 'mqtt.auth' },
          });
        }
        return deny(ambiguousIdentity ? 'ambiguous_identity' : decision.reason, {
          principalType,
          principalId: resolution.id,
        });
      }

      // 成功：清零失败计数（peerhost 可能变化，username-only key 一并清理）
      const usernameOnlySubject = buildMqttLockoutSubject(resolution.normalizedUsername, null);
      await Promise.all([
        lockout.reset(SCOPE.MQTT, lockSubject),
        lockSubject === usernameOnlySubject ? Promise.resolve() : lockout.reset(SCOPE.MQTT, usernameOnlySubject),
      ]);

      // 契约 §4.4：设备 clientid 与 username 不一致 → audit；STRICT_DEVICE_CLIENTID=true 时 deny
      let allowed = true;
      let reason = 'ok';
      if (principalType === 'device') {
        const classified = classifyDeviceClientId(clientid, resolution.id);
        if (!classified.ok) {
          audit.writeBestEffort({
            actorType: 'device',
            actorId: resolution.id,
            action: 'mqtt.auth.clientid_mismatch',
            deviceId: resolution.id,
            result: config.strictDeviceClientId ? 'deny' : 'allow',
            ip: remoteAddress,
            detail: { clientid },
          });
          if (config.strictDeviceClientId) {
            allowed = false;
            reason = 'clientid_mismatch';
          }
        } else if (classified.legacy) {
          audit.writeBestEffort({
            actorType: 'device',
            actorId: resolution.id,
            action: 'mqtt.auth.legacy_clientid',
            deviceId: resolution.id,
            result: 'allow',
            ip: remoteAddress,
            detail: { clientid },
          });
        }
      } else if (!classifyParentClientId(clientid, resolution.id).ok) {
        request.log.warn(
          { event: 'mqtt.auth', reason: 'clientid_convention', principal_id: resolution.id, clientid, peerhost },
          'parent clientid does not follow app:{user_id}:{8-32 random} convention',
        );
      }

      request.log.info(
        {
          event: 'mqtt.auth',
          result: allowed ? 'allow' : 'deny',
          reason,
          principal_type: principalType,
          principal_id: resolution.id,
          clientid,
          remote_address: remoteAddress,
          peerhost,
          duration_ms: durationMs(),
        },
        'mqtt auth',
      );
      return reply.code(200).send(serializeAuthResponse({ result: allowed ? 'allow' : 'deny' }));
    } catch (error) {
      if (error instanceof AppError) throw error; // 来源 CIDR 403 由 errorHandler 输出
      request.log.error(
        { event: 'mqtt.auth', result: 'error', reason: 'internal_error', err: error && error.name, duration_ms: durationMs() },
        'mqtt auth failed closed (503)',
      );
      return reply.code(503).send(SERVICE_UNAVAILABLE);
    }
  });

  // -------------------------------------------------------------------------
  // POST /mqtt/acl
  // -------------------------------------------------------------------------
  app.post('/mqtt/acl', async (request, reply) => {
    const remoteAddress = assertAllowedSource(request);
    const body = request.body ?? {};
    const username = typeof body.username === 'string' ? body.username : undefined;
    const topic = body.topic;
    const action = body.action;
    const retain = body.retain;
    const peerhost = typeof body.peerhost === 'string' ? body.peerhost.slice(0, 64) : null;
    const clientid = typeof body.clientid === 'string' ? body.clientid.slice(0, 128) : null;

    /** 契约 v1.1：ACL 回调必须 200 + 非空 result；采样记 deny 日志。 */
    const deny = (reason, extra = {}) => {
      if (shouldLogDeny(Date.now())) {
        request.log.info(
          {
            event: 'mqtt.acl',
            result: 'deny',
            reason,
            username: username ? username.slice(0, 128) : null,
            action,
            topic: typeof topic === 'string' ? topic.slice(0, 256) : null,
            peerhost,
            clientid,
            remote_address: remoteAddress,
            principal_type: extra.principalType ?? null,
            principal_id: extra.principalId ?? null,
          },
          'mqtt acl denied',
        );
      }
      return reply.code(200).send(serializeAclResponse({ result: 'deny' }));
    };

    try {
      // v1.8 内部 principal：svc:ingest 只能 sub kids/<id>/(telemetry|event|status|cmd/result)，禁止 pub（A31）
      if (username === 'svc:ingest') {
        // 允许精确主题或单个 `kids/+` 通配（仅内部 worker 订阅 4 类；禁止其它通配/#）
        const allowedSubscribe = action === 'subscribe' && /^kids\/(?:[A-Za-z0-9_-]{3,64}|\+)\/(telemetry|event|status|cmd\/result)$/.test(String(topic));
        if (action === 'publish') return deny('service_cannot_publish');
        if (!allowedSubscribe) return deny('service_topic_not_allowed');
        request.log.debug({ event: 'mqtt.acl', result: 'allow', principal_type: 'service', principal_id: 'svc:ingest', action, topic }, 'service acl allow');
        return reply.code(200).send(serializeAclResponse({ result: 'allow' }));
      }

      // 第 2–4 条：action / 反通配 / 主题精确格式，纯函数预检（不查库，降低攻击成本）
      const precheck = precheckAclRequest({ action, topic });
      if (!precheck.ok) return deny(precheck.reason);

      // 第 5 条：principal 解析（双模式；解析失败 deny）
      const resolution = resolveUsername(username);
      if (!resolution.ok) return deny(resolution.reason);

      let principal = null;
      if (resolution.mode === 'prefixed') {
        const row = await lookupPrefixed(resolution.principalType, resolution.id);
        if (row && row.status === 'active') {
          principal = { type: resolution.principalType, id: resolution.id };
        }
      } else {
        const identity = decideBareIdentity(await lookupBoth(resolution.id));
        if (!identity.ok) {
          if (identity.reason === 'ambiguous_identity') {
            audit.writeBestEffort({
              actorType: 'system',
              action: 'identity.ambiguous',
              result: 'deny',
              ip: remoteAddress,
              detail: { principal_id: resolution.id, source: 'mqtt.acl' },
            });
          }
          return deny(identity.reason);
        }
        if (identity.row.status === 'active') principal = { type: identity.principalType, id: resolution.id };
      }
      if (!principal) return deny('unknown_principal');

      // 第 6 条：parent 需 owner 或 device_members 记录（MVP 后者为空）；usr/*/events 不需要设备归属查询
      if (principal.type === 'parent' && precheck.topic.kind !== 'usr_events') {
        const { rows } = await db.query(
          `SELECT p.status,
                  EXISTS (SELECT 1 FROM devices d WHERE d.device_id = $2 AND d.owner_user = p.user_id) AS is_owner,
                  EXISTS (SELECT 1 FROM device_members m WHERE m.device_id = $2 AND m.user_id = p.user_id) AS is_member
             FROM parents p
            WHERE p.user_id = $1`,
          [principal.id, precheck.topic.deviceId],
        );
        const row = rows[0];
        if (!row || row.status !== 'active') return deny('unknown_principal');
        principal.isOwnerOrMember = row.is_owner === true || row.is_member === true;
      }

      // 契约 §5 注：EMQX 不支持 retain 占位符时字段缺失——放行但告警（防护降级）
      if (retain === undefined && precheck.action === 'publish') {
        request.log.warn(
          { event: 'mqtt.acl', reason: 'retain_field_missing', degraded: true, actionable: 'check EMQX ${retain} placeholder' },
          'EMQX did not send retain: retained-message protection degraded',
        );
      }
      if (principal.type === 'device' && precheck.topic.kind === 'status' && parseRetain(retain) === false) {
        request.log.warn(
          { event: 'mqtt.acl', reason: 'status_published_without_retain', principal_id: principal.id },
          'device status published without retain (protocol expectation, not denied)',
        );
      }

      // 第 6–7 条：判定矩阵 + retain 约束
      const decision = decideAclMatrix({
        action: precheck.action,
        kind: precheck.topic.kind,
        topicDeviceId: precheck.topic.deviceId,
        topicUserId: precheck.topic.userId,
        principal,
        retain,
      });
      if (decision.result === 'allow') {
        request.log.debug(
          {
            event: 'mqtt.acl',
            result: 'allow',
            reason: decision.reason,
            principal_type: principal.type,
            principal_id: principal.id,
            action: precheck.action,
            topic,
            clientid,
            peerhost,
          },
          'mqtt acl allowed',
        );
        return reply.code(200).send(serializeAclResponse(decision));
      }
      return deny(decision.reason, { principalType: principal.type, principalId: principal.id });
    } catch (error) {
      if (error instanceof AppError) throw error; // 来源 CIDR 403
      request.log.error(
        { event: 'mqtt.acl', result: 'error', reason: 'internal_error', err: error && error.name },
        'mqtt acl failed closed (503)',
      );
      return reply.code(503).send(SERVICE_UNAVAILABLE);
    }
  });
}
