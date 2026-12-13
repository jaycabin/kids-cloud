/**
 * harness.mjs — 本地 MQTT 端到端联调台（无 docker / 无 EMQX / 无真实 postgres）。
 *
 * 组成（全部进程内、127.0.0.1）：
 *   PGlite（真 PostgreSQL WASM）执行 postgres/init/002_schema.sql 并种子数据
 *     → bind-api `buildApp({ config, db, emqxClient })`（T8 依赖注入版）+ listen 127.0.0.1:0
 *   aedes（Node MQTT broker）监听 127.0.0.1:0，注册三个钩子：
 *     authenticate        → POST bind-api /mqtt/auth  {clientid,username,password,peerhost}
 *     authorizeSubscribe  → POST bind-api /mqtt/acl   {username,topic,action,clientid,qos,peerhost}
 *     authorizePublish    → POST bind-api /mqtt/acl   {username,topic,action,clientid,qos,retain,peerhost}
 *   钩子按 bind-api 返回的 result 放行/拒绝：拒绝时回调 Error，aedes 会关闭客户端连接（≈ EMQX
 *   deny_action=disconnect）；bind-api 5xx/网络异常按 fail-closed 拒绝。
 *
 * 与真实 EMQX 的差异（详见 README.md）：
 *   - 回调来源 IP：EMQX 容器 → bind-api 的网络来源是 EMQX；本地由本进程 fetch（127.0.0.1），
 *     故 config 的 MQTT_CALLBACK_ALLOW_CIDR 设为 127.0.0.1/32（否则会被 CIDR fail-closed 403）。
 *   - peerhost 取 aedes 客户端 TCP 对端（本地 127.0.0.1），语义与 EMQX ${peerhost} 一致。
 *   - 无 EMQX REST 真接口：emqxClient 用 stub，kickUsername 记录调用并关闭对应 MQTT 会话，
 *     以模拟 EMQX 踢会话（真实实现还会清授权缓存，本地 aedes 无授权缓存）。
 *   - aedes 是 MQTT 3.1.1 broker（无 MQTT 5 / 无共享订阅实现），非生产 broker。
 *   - TLS（T21/T24）：本地用 openssl 临时生成自签 CA + 服务器证书（SAN=IP:127.0.0.1,DNS:localhost），
 *     `tls.createServer({ minVersion:'TLSv1.2', ciphers:'DEFAULT@SECLEVEL=0' })` 与明文 server 共享同一
 *     aedes broker/回调链路；显式 SECLEVEL=0 是为了让 minVersion 成为唯一版本闸门（否则宿主 OpenSSL 3
 *     默认安全级别会自行拒绝旧协议，导致降级 minVersion 的负向验证假绿）。证书只写 os.tmpdir() 且删除，不入库。
 *     与真实 EMQX 8883 的差异见 README。
 */

import { execFile } from 'node:child_process';
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PGlite } from '@electric-sql/pglite';
import { Aedes } from 'aedes';
import { connectAsync } from 'mqtt';

import { buildApp } from '../../bind-api/src/app.js';
import { loadConfig } from '../../bind-api/src/config.js';
import { DbError } from '../../bind-api/src/errors.js';
import { hashSecret } from '../../bind-api/src/security/hash.js';

import { generateTestCertificates, opensslVersion } from './certs.mjs';

const SCHEMA_PATH = fileURLToPath(new URL('../../postgres/init/002_schema.sql', import.meta.url));
const BROKER_HOST = '127.0.0.1';
const CALLBACK_CIDR = '127.0.0.1/32';
const CALLBACK_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 5000;

/** 测试环境变量：与生产同构，仅密钥/来源 CIDR 为本地联调值（禁止用于生产）。 */
const TEST_ENV = Object.freeze({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error', // 仅记录 bind-api 5xx/内部错误；deny 的 info 日志静音，保持联调台输出干净
  API_TOKEN_SECRET: 'local-e2e-api-token-secret-0123456789abcdef',
  INTERNAL_TOKEN: 'local-e2e-internal-token-0123456789abcdef',
  DB_APP_PASSWORD: 'local-e2e-db-password',
  MQTT_CALLBACK_ALLOW_CIDR: CALLBACK_CIDR,
  TRUST_PROXY: 'false',
});

/** 种子数据（密码/设备 secret/bind_code 均用 bind-api 的 hash 模块生成真 argon2id hash）。 */
export const SEED = Object.freeze({
  parents: Object.freeze({
    U1: { userId: 'u10001', password: 'ParentPass123' },
    U2: { userId: 'u20002', password: 'ParentPass456' },
  }),
  devices: Object.freeze({
    D1: { deviceId: 'KIDS-D1', secret: 'local-e2e-secret-KIDS-D1', bindCode: '111111', ownerUserId: 'u10001' },
    D2: { deviceId: 'KIDS-D2', secret: 'local-e2e-secret-KIDS-D2', bindCode: '222222', ownerUserId: 'u10001' },
    D3: { deviceId: 'KIDS-D3', secret: 'local-e2e-secret-KIDS-D3', bindCode: '333333', ownerUserId: null }, // 未绑定
    D4: { deviceId: 'KIDS-D4', secret: 'local-e2e-secret-KIDS-D4', bindCode: '444444', ownerUserId: 'u20002' }, // 他人设备
    D5: { deviceId: 'KIDS-D5', secret: 'local-e2e-secret-KIDS-D5', bindCode: '555555', ownerUserId: null }, // bind 锁定用例
  }),
});

/** 契约 §2.1 的 MQTT username 约定（双模式：新端带前缀）。 */
export const USERNAME = Object.freeze({
  parent: Object.freeze({ U1: 'usr:u10001', U2: 'usr:u20002' }),
  device: Object.freeze({
    D1: 'dev:KIDS-D1',
    D2: 'dev:KIDS-D2',
    D3: 'dev:KIDS-D3',
    D4: 'dev:KIDS-D4',
    D5: 'dev:KIDS-D5',
  }),
});

/** 契约 §3.1 主题表（精确主题，禁止通配）。 */
export const TOPIC = Object.freeze({
  cmd: (deviceId) => `kids/${deviceId}/cmd`,
  result: (deviceId) => `kids/${deviceId}/cmd/result`,
  status: (deviceId) => `kids/${deviceId}/status`,
});

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// PGlite 适配器（只实现 bind-api createDbService 需要的 query/connect/close）
// ---------------------------------------------------------------------------
async function createPgliteAdapter() {
  const pglite = new PGlite();
  await pglite.exec(readFileSync(SCHEMA_PATH, 'utf8'));

  async function run(text, params = []) {
    try {
      return await pglite.query(text, params);
    } catch (error) {
      throw new DbError('db_query_failed', { cause: error, causeCode: error && error.code });
    }
  }

  let closed = false;
  return {
    pglite,
    query: run,
    async connect() {
      return { query: run, release() {} };
    },
    async close() {
      if (closed) return;
      closed = true;
      await pglite.close();
    },
  };
}

async function seedDatabase(db) {
  // 家长（真 argon2id password hash）
  for (const parent of Object.values(SEED.parents)) {
    const passwordHash = await hashSecret(parent.password);
    await db.query(
      `INSERT INTO parents (user_id, password_hash, status, token_version) VALUES ($1, $2, 'active', 0)`,
      [parent.userId, passwordHash],
    );
  }
  // 设备（secret 与 bind_code 均为真 argon2id hash；owner 关系见 SEED）
  for (const device of Object.values(SEED.devices)) {
    const [secretHash, bindCodeHash] = await Promise.all([hashSecret(device.secret), hashSecret(device.bindCode)]);
    await db.query(
      `INSERT INTO devices (device_id, secret_hash, bind_code_hash, owner_user, bound_at, status)
       VALUES ($1, $2, $3, $4, $5, 'active')`,
      [device.deviceId, secretHash, bindCodeHash, device.ownerUserId, device.ownerUserId ? new Date() : null],
    );
  }
}

// ---------------------------------------------------------------------------
// TLS server 配置（T21/T24）：版本闸门与配置自检
// ---------------------------------------------------------------------------

/** 服务端最低协议版本：**唯一**的 TLS 版本兼容性闸门（TLS-OLD 负向验证依赖它）。 */
export const TLS_SERVER_MIN_VERSION = 'TLSv1.2';
export const TLS_SERVER_MAX_VERSION = 'TLSv1.3';

/**
 * 显式 ciphers（含 SECLEVEL=0）。原因：宿主 OpenSSL 3 默认 SECLEVEL=1 会自行拒绝 <TLS1.2 的握手，
 * 若不显式放开，把 `minVersion` 降到 `TLSv1` 后 TLS-OLD 仍会「假绿」——测试就无法约束版本闸门。
 * **SECLEVEL=0 仅用于本地测试台使 minVersion 可证伪，不是生产建议**（生产 cipher/安全级别由 03 配置）。
 */
export const TLS_SERVER_CIPHERS = 'DEFAULT@SECLEVEL=0';

/**
 * 运行时配置自检（防未来改回默认）：
 *   - server.minVersion 必须为 `TLSv1.2`、maxVersion 为 `TLSv1.3`；
 *   - server.ciphers 必须显式设置为 `DEFAULT@SECLEVEL=0`（否则 OpenSSL 默认安全级别会掩盖 minVersion 回归）。
 * 断言对象即传给 `tls.createServer` 的同一份 options；失败会使联调台启动即失败（不会静默跳过 TLS 用例）。
 */
export function assertTlsServerConfig(options) {
  if (!options || typeof options !== 'object') {
    throw new Error('TLS 配置自检失败：缺少 TLS server options');
  }
  if (options.minVersion !== 'TLSv1.2') {
    throw new Error(
      `TLS 配置自检失败：server.minVersion 必须为 TLSv1.2（实际 ${String(options.minVersion)}），否则 TLS-OLD 无法约束版本闸门`,
    );
  }
  if (options.maxVersion !== 'TLSv1.3') {
    throw new Error(`TLS 配置自检失败：server.maxVersion 必须为 TLSv1.3（实际 ${String(options.maxVersion)}）`);
  }
  if (String(options.ciphers) !== 'DEFAULT@SECLEVEL=0') {
    throw new Error(
      `TLS 配置自检失败：server.ciphers 必须显式设为 DEFAULT@SECLEVEL=0（实际 ${String(options.ciphers)}）；否则 OpenSSL 默认 SECLEVEL 会掩盖 minVersion 回归`,
    );
  }
  return options;
}

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------
export async function startHarness() {
  // TLS 材料与配置自检放在最前：若有人改坏 minVersion/ciphers，负向验证应在 PGlite 初始化前快速失败
  const openssl = opensslVersion();
  if (!openssl) {
    throw new Error('TLS 用例需要本机 openssl（OpenSSL 3.x）；未找到 openssl 可执行文件');
  }
  const certs = generateTestCertificates();
  // 进程退出兜底清理：正常路径 teardown() 会清理；这里覆盖启动期异常（如配置自检失败）导致的泄漏
  process.once('exit', () => {
    try {
      certs.cleanup();
    } catch {
      // ignore
    }
  });
  const tlsServerOptions = Object.freeze(
    assertTlsServerConfig({
      key: certs.serverKey,
      cert: certs.serverCert,
      ca: certs.caCert,
      minVersion: TLS_SERVER_MIN_VERSION,
      maxVersion: TLS_SERVER_MAX_VERSION,
      ciphers: TLS_SERVER_CIPHERS,
    }),
  );

  const db = await createPgliteAdapter();
  await seedDatabase(db);
  const config = loadConfig({ ...TEST_ENV });

  /** @type {Array<object>} bind-api /mqtt/auth 回调记录 */
  const authCalls = [];
  /** @type {Array<object>} bind-api /mqtt/acl 回调记录 */
  const aclCalls = [];
  /** EMQX kick 调用记录（真实 EMQX REST 的替身） */
  const kicks = [];
  /** username → Set<aedes client>（用于模拟 EMQX 踢会话） */
  const sessions = new Map();

  function registerSession(username, client) {
    if (!sessions.has(username)) sessions.set(username, new Set());
    sessions.get(username).add(client);
  }

  const emqxClient = {
    enabled: true,
    kicks,
    /** 模拟 EMQX REST `GET clients?username=... → DELETE clients/{id}`：记录并断开 MQTT 会话。 */
    async kickUsername(username) {
      kicks.push(username);
      const targets = [...(sessions.get(username) ?? [])];
      for (const client of targets) {
        try {
          client.close();
        } catch {
          // 会话可能已断开：忽略
        }
      }
      return { ok: true, skipped: false, kicked: targets.length, cacheCleared: true };
    },
  };

  // --- bind-api 进程内实例（真 config + PGlite DB + EMQX stub）---
  const app = await buildApp({ config, db, emqxClient });
  await app.listen({ host: BROKER_HOST, port: 0 });
  const bindBaseUrl = `http://${BROKER_HOST}:${app.server.address().port}`;

  /** 模拟 bind-api 回调不可用（5xx/超时/网络中断）：用于验证 aedes 侧 fail-closed。 */
  const callbackState = { unavailable: false };

  /** POST bind-api（/mqtt/* 回调）：返回 {status, json}；网络/超时异常向上抛。 */
  async function postJson(path, body) {
    if (callbackState.unavailable) {
      throw new Error('callback_service_unavailable (simulated 5xx/timeout)');
    }
    const response = await fetch(`${bindBaseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    });
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return { status: response.status, json };
  }

  function peerhostOf(client) {
    const address = client && client.conn ? client.conn.remoteAddress : null;
    if (typeof address !== 'string' || address.length === 0) return null;
    return address.replace(/^::ffff:/, '');
  }

  function aclDenyError(kind, topic) {
    return new Error(`acl_denied:${kind}:${topic}`);
  }

  // --- aedes 三个钩子（严格按 EMQX HTTP 回调字段 POST 到 bind-api）---

  /** EMQX authenticate：username/password 来自 CONNECT；peerhost = 客户端 TCP 对端。 */
  function onAuthenticate(client, username, password, done) {
    const passwordText = Buffer.isBuffer(password)
      ? password.toString('utf8')
      : typeof password === 'string'
        ? password
        : '';
    const record = {
      at: Date.now(),
      clientid: client.id,
      username: typeof username === 'string' ? username : '',
      peerhost: peerhostOf(client),
      status: 0,
      result: 'deny',
      failClosed: false,
    };
    postJson('/mqtt/auth', {
      clientid: record.clientid,
      username: record.username,
      password: passwordText,
      peerhost: record.peerhost,
    })
      .then(({ status, json }) => {
        record.status = status;
        const allow = status === 200 && json && json.result === 'allow';
        record.failClosed = status >= 500 || status === 0;
        record.result = allow ? 'allow' : 'deny';
        if (allow) {
          record.isSuperuser = json.is_superuser === false ? false : json.is_superuser;
          client._e2eUsername = record.username;
          registerSession(record.username, client);
          authCalls.push(record);
          done(null, true);
          return;
        }
        authCalls.push(record);
        const error = new Error(`mqtt_auth_denied(status=${status})`);
        error.returnCode = 5; // NOT_AUTHORIZED（EMQX fail-closed 语义）
        done(error, null);
      })
      .catch((error) => {
        record.failClosed = true;
        record.error = String(error && error.message);
        authCalls.push(record);
        const authError = new Error('mqtt_auth_callback_failed');
        authError.returnCode = 5;
        done(authError, null);
      });
  }

  /**
   * EMQX authorizeSubscribe → bind-api /mqtt/acl。
   * 允许：callback(null, subscription)；拒绝：callback(Error) —— aedes 会断开该客户端连接，
   * 与 03 配置 deny_action=disconnect 的表现一致。
   */
  function onAuthorizeSubscribe(client, subscription, callback) {
    const topic = subscription.topic;
    const record = {
      at: Date.now(),
      action: 'subscribe',
      clientid: client.id,
      username: client._e2eUsername ?? null,
      topic,
      qos: subscription.qos,
      retain: null,
      peerhost: peerhostOf(client),
      status: 0,
      result: 'deny',
      failClosed: false,
    };
    postJson('/mqtt/acl', {
      username: record.username,
      topic: record.topic,
      action: 'subscribe',
      clientid: record.clientid,
      qos: record.qos,
      peerhost: record.peerhost,
    })
      .then(({ status, json }) => {
        record.status = status;
        record.failClosed = status >= 500 || status === 0;
        const allow = status === 200 && json && json.result === 'allow';
        record.result = allow ? 'allow' : 'deny';
        aclCalls.push(record);
        if (allow) callback(null, subscription);
        else callback(aclDenyError('subscribe', topic));
      })
      .catch((error) => {
        record.failClosed = true;
        record.error = String(error && error.message);
        aclCalls.push(record);
        callback(new Error('acl_callback_failed'));
      });
  }

  /**
   * EMQX authorizePublish → bind-api /mqtt/acl（retain 按 EMQX 占位符语义传 "true"/"false" 字符串）。
   * 拒绝时 aedes 关闭连接（deny_action=disconnect 语义）。
   */
  function onAuthorizePublish(client, packet, callback) {
    // client=null：broker 内部发布（$SYS 心跳等），不属于 EMQX 客户端 ACL 回调范围
    if (!client) {
      callback(null);
      return;
    }
    const record = {
      at: Date.now(),
      action: 'publish',
      clientid: client.id,
      username: client._e2eUsername ?? null,
      topic: packet.topic,
      qos: packet.qos,
      retain: Boolean(packet.retain),
      peerhost: peerhostOf(client),
      status: 0,
      result: 'deny',
      failClosed: false,
    };
    postJson('/mqtt/acl', {
      username: record.username,
      topic: record.topic,
      action: 'publish',
      clientid: record.clientid,
      qos: record.qos,
      retain: String(record.retain), // EMQX 配置里 retain = "${retain}"，线上为字符串
      peerhost: record.peerhost,
    })
      .then(({ status, json }) => {
        record.status = status;
        record.failClosed = status >= 500 || status === 0;
        const allow = status === 200 && json && json.result === 'allow';
        record.result = allow ? 'allow' : 'deny';
        aclCalls.push(record);
        if (allow) callback(null);
        else callback(aclDenyError('publish', packet.topic));
      })
      .catch((error) => {
        record.failClosed = true;
        record.error = String(error && error.message);
        aclCalls.push(record);
        callback(new Error('acl_callback_failed'));
      });
  }

  // --- aedes broker + TCP server ---
  const aedes = await Aedes.createBroker({
    authenticate: onAuthenticate,
    authorizeSubscribe: onAuthorizeSubscribe,
    authorizePublish: onAuthorizePublish,
  });
  aedes.on('clientDisconnect', (client) => {
    for (const set of sessions.values()) set.delete(client);
  });
  const server = net.createServer(aedes.handle);
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, BROKER_HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const mqttPort = server.address().port;
  const mqttUrl = `mqtt://${BROKER_HOST}:${mqttPort}`;

  // --- TLS（T21/T24）：证书与配置自检已在 startHarness 顶部完成 → tls.createServer 与明文 server 共享同一 aedes broker ---
  /** @type {Array<{at:number, code?:string, message:string}>} TLS 握手/客户端错误（含非法明文握手、旧协议） */
  const tlsClientErrors = [];
  const tlsServer = tls.createServer(tlsServerOptions, aedes.handle);
  tlsServer.on('tlsClientError', (error) => {
    tlsClientErrors.push({
      at: Date.now(),
      code: error && error.code,
      message: String(error && error.message ? error.message : error).slice(0, 240),
    });
  });
  const tlsSockets = new Set();
  tlsServer.on('connection', (socket) => {
    tlsSockets.add(socket);
    socket.on('close', () => tlsSockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    tlsServer.once('error', reject);
    tlsServer.listen(0, BROKER_HOST, () => {
      tlsServer.removeListener('error', reject);
      resolve();
    });
  });
  const tlsPort = tlsServer.address().port;
  const tlsUrl = `mqtts://${BROKER_HOST}:${tlsPort}`;

  // --- MQTT 客户端工具 ---
  const clients = new Set();

  /** 连接 MQTT（允许场景）；server 拒绝时 connectAsync reject（CONNACK 5）。 */
  async function connect({ username, password, clientId, keepalive = 30 }) {
    const client = await connectAsync(mqttUrl, {
      username,
      password,
      clientId,
      clean: true,
      reconnectPeriod: 0, // 测试期间不自动重连，避免 deny 后后台重试
      connectTimeout: 5000,
      protocolVersion: 4, // MQTT 3.1.1（契约 §2.1）
      keepalive,
    });
    clients.add(client);
    client.on('error', () => {}); // 断开类错误事件：测试显式断言 close，不产生未捕获异常
    client.on('close', () => clients.delete(client));
    return client;
  }

  /**
   * 连接 TLS MQTT（mqtts://127.0.0.1:tlsPort）。
   * 默认信任本机测试 CA 且严格校验证书；tls 选项可覆盖（ca/rejectUnauthorized/servername/minVersion/maxVersion）。
   * 证书校验/协议失败时 connectAsync reject（TLS 层失败，不会触达 bind-api 回调）。
   */
  async function connectTls({ username, password, clientId, keepalive = 30, tls: tlsOptions = {}, connectTimeout = 5000 }) {
    const client = await connectAsync(tlsUrl, {
      username,
      password,
      clientId,
      clean: true,
      reconnectPeriod: 0, // 测试期间不自动重连，避免 deny 后后台重试
      connectTimeout,
      protocolVersion: 4, // MQTT 3.1.1（契约 §2.1）
      keepalive,
      ca: certs.caCert,
      rejectUnauthorized: true,
      ...tlsOptions,
    });
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    return client;
  }

  async function disconnect(client) {
    if (!client) return;
    clients.delete(client);
    try {
      await client.endAsync(true);
    } catch {
      // 已断开时忽略
    }
  }

  /** 订阅并返回 granted；deny 场景请用 expectDisconnect。 */
  function subscribe(client, topic, options = { qos: 1 }) {
    return new Promise((resolve, reject) => {
      client.subscribe(topic, options, (error, granted) => {
        if (error) reject(error);
        else resolve(granted);
      });
    });
  }

  /** 发布（qos1 默认）并等待 PUBACK；deny 场景请用 expectDisconnect。 */
  function publish(client, topic, payload, options = { qos: 1, retain: false }) {
    const body = typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload);
    return new Promise((resolve, reject) => {
      client.publish(topic, body, options, (error) => (error ? reject(error) : resolve()));
    });
  }

  /** 等待指定主题消息；返回 { topic, payload(string), json?, retain, qos }。 */
  function waitForMessage(client, topic, { timeoutMs = 5000, predicate = null } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.removeListener('message', onMessage);
        reject(new Error(`等待消息超时（${timeoutMs}ms）：${topic}`));
      }, timeoutMs);
      function onMessage(receivedTopic, payload, packet) {
        if (receivedTopic !== topic) return;
        const text = payload.toString('utf8');
        if (predicate && !predicate(text, packet)) return;
        clearTimeout(timer);
        client.removeListener('message', onMessage);
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({
          topic: receivedTopic,
          payload: text,
          json,
          retain: Boolean(packet && packet.retain),
          qos: packet && packet.qos,
        });
      }
      client.on('message', onMessage);
    });
  }

  /** 等待连接关闭（已被 deny/kick 断开）。 */
  function waitForClose(client, timeoutMs = CLOSE_TIMEOUT_MS) {
    if (!client || client.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.removeListener('close', onClose);
        reject(new Error(`等待连接断开超时（${timeoutMs}ms）`));
      }, timeoutMs);
      function onClose() {
        clearTimeout(timer);
        resolve();
      }
      client.once('close', onClose);
    });
  }

  /**
   * 断言一次被拒操作符合 deny_action=disconnect 语义：
   *   1) MQTT 客户端连接在时限内被断开；
   *   2) bind-api 确实收到并拒绝了该 ACL 回调（HTTP 200 + result=deny）；
   * 返回 bind-api 回调记录（便于进一步断言）。
   */
  async function expectDisconnect(client, action, expected) {
    const marker = aclCalls.length;
    const actionPromise = Promise.resolve()
      .then(action)
      .catch((error) => ({ actionError: error }));
    let closed = true;
    try {
      await waitForClose(client, CLOSE_TIMEOUT_MS);
    } catch {
      closed = false;
    }
    await Promise.race([actionPromise, sleep(150)]);
    if (!closed) {
      throw new Error(`预期 deny 后断开连接，但连接仍存活：${expected.action} ${expected.topic}`);
    }
    const call = aclCalls
      .slice(marker)
      .reverse()
      .find((entry) => entry.action === expected.action && entry.topic === expected.topic);
    if (!call) {
      throw new Error(`bind-api 未收到 ACL 回调：${expected.action} ${expected.topic}`);
    }
    if (expected.failClosed === true) {
      if (call.failClosed !== true) {
        throw new Error(`期望 ACL 回调失败（fail-closed），实际 status=${call.status}（${expected.action} ${expected.topic}）`);
      }
    } else if (call.status !== 200) {
      throw new Error(`ACL 回调期望 HTTP 200，实际 ${call.status}（${expected.action} ${expected.topic}）`);
    }
    if (call.result !== 'deny') {
      throw new Error(`ACL 回调期望 deny，实际 ${call.result}（${expected.action} ${expected.topic}）`);
    }
    return call;
  }

  // --- HTTP 工具（家长 API，直连 bind-api）---
  async function http(path, { method = 'GET', token = null, body, headers = {} } = {}) {
    const response = await fetch(`${bindBaseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    });
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, json };
  }

  function login(userId, password) {
    return http('/api/auth/login', { method: 'POST', body: { user_id: userId, password } });
  }

  // --- 记录查询工具（用例断言 bind-api 收到的判定）---
  function lastAuth(username) {
    return authCalls.filter((entry) => entry.username === username).at(-1) ?? null;
  }

  function lastAcl(action, topic) {
    return aclCalls.filter((entry) => entry.action === action && entry.topic === topic).at(-1) ?? null;
  }

  // --- TLS 低层探测工具（证书校验 / 协议版本 / SAN 主机名 / 明文握手对照）---

  /** 原始 TLS 握手探测：返回 {ok, protocol, authorized, errorCode}；不经过 MQTT 层。 */
  function tlsProbe(options = {}) {
    return new Promise((resolve) => {
      let socket;
      try {
        socket = tls.connect({
          host: BROKER_HOST,
          port: tlsPort,
          ca: certs.caCert,
          rejectUnauthorized: true,
          ...options,
        });
      } catch (error) {
        resolve({ ok: false, syncError: true, errorCode: error.code ?? null, errorMessage: String(error.message) });
        return;
      }
      const timer = setTimeout(() => {
        socket.destroy();
        resolve({ ok: false, timeout: true });
      }, 5000);
      socket.once('secureConnect', () => {
        clearTimeout(timer);
        const result = { ok: true, protocol: socket.getProtocol(), authorized: socket.authorized };
        socket.destroy();
        resolve(result);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        const result = { ok: false, errorCode: error.code ?? null, errorMessage: String(error.message) };
        socket.destroy();
        resolve(result);
      });
    });
  }

  /** 明文 TCP 连 TLS 端口：写 MQTT CONNECT 字节，断言被关闭且不返回 MQTT CONNACK（近似 A4）。 */
  function plaintextProbe(bytes = [0x10, 0x0c, 0x00, 0x04, 0x4d, 0x51, 0x54, 0x54]) {
    return new Promise((resolve) => {
      const chunks = [];
      let settled = false;
      let timer;
      const socket = net.connect({ host: BROKER_HOST, port: tlsPort });
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve({ ...result, dataHex: Buffer.concat(chunks).toString('hex') });
      };
      timer = setTimeout(() => finish({ closed: false, timeout: true }), 3000);
      socket.on('connect', () => socket.write(Buffer.from(bytes)));
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('error', (error) => finish({ closed: true, errorCode: error.code ?? null }));
      socket.on('close', () => finish({ closed: true }));
    });
  }

  /** 用 openssl s_client 对 TLS broker 做独立协议版本握手（真实 ClientHello，非 Node 客户端库限制）。 */
  function opensslSClient(extraArgs = [], timeoutMs = 10000) {
    return new Promise((resolve) => {
      const args = [
        's_client',
        '-connect',
        `${BROKER_HOST}:${tlsPort}`,
        '-CAfile',
        certs.caFile,
        '-verify_return_error',
        '-brief',
        ...extraArgs,
      ];
      const child = execFile('openssl', args, { timeout: timeoutMs }, (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === 'number' ? error.code : 'ERR') : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      });
      child.stdin.end('Q\n');
    });
  }

  /**
   * 行为自检（T24）：证明 server.minVersion=TLSv1.2 是**唯一**版本闸门。
   * 客户端显式 `-cipher DEFAULT@SECLEVEL=0`（否则宿主 OpenSSL 默认安全级别会替服务端拒绝旧协议，
   * 使负向验证假绿）：TLS1.1 仍必须被 protocol version alert 拒绝，TLS1.2 对照必须成功。
   * 失败则联调台启动即失败（不会让 TLS-OLD 假绿）。
   */
  async function verifyTlsMinVersionGate() {
    const legacy = await opensslSClient(['-tls1_1', '-cipher', 'DEFAULT@SECLEVEL=0']);
    const legacyOutput = `${legacy.stdout}\n${legacy.stderr}`;
    if (legacy.code === 0) {
      throw new Error('TLS 配置自检失败：客户端 SECLEVEL=0 的 TLS1.1 握手竟然成功——server.minVersion 不是唯一闸门');
    }
    if (!/protocol version|version too low|no protocols|alert number 70/i.test(legacyOutput)) {
      throw new Error(`TLS 配置自检失败：TLS1.1 被拒原因不是协议版本告警：${legacyOutput.slice(0, 300)}`);
    }
    const modern = await opensslSClient(['-tls1_2', '-cipher', 'DEFAULT@SECLEVEL=0']);
    if (modern.code !== 0) {
      throw new Error(`TLS 配置自检失败：TLS1.2 对照握手失败：${modern.stderr.slice(0, 300)}`);
    }
  }
  await verifyTlsMinVersionGate();

  const tlsApi = {
    port: tlsPort,
    url: tlsUrl,
    ca: certs.caCert,
    caFile: certs.caFile,
    wrongCa: certs.wrongCaCert,
    wrongCaFile: certs.wrongCaFile,
    serverCert: certs.serverCert,
    serverOptions: Object.freeze({
      minVersion: TLS_SERVER_MIN_VERSION,
      maxVersion: TLS_SERVER_MAX_VERSION,
      ciphers: TLS_SERVER_CIPHERS,
    }),
    minVersion: TLS_SERVER_MIN_VERSION,
    maxVersion: TLS_SERVER_MAX_VERSION,
    ciphers: TLS_SERVER_CIPHERS,
    opensslVersion: openssl,
    handshakeErrors: tlsClientErrors,
    probe: tlsProbe,
    plaintextProbe,
    sClient: opensslSClient,
  };

  async function teardown() {
    for (const client of [...clients]) {
      try {
        await client.endAsync(true);
      } catch {
        // ignore
      }
    }
    for (const socket of [...sockets]) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => server.close(() => resolve()));
    for (const socket of [...tlsSockets]) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => tlsServer.close(() => resolve()));
    await new Promise((resolve) => aedes.close(() => resolve()));
    await app.close(); // onClose → PGlite close
    certs.cleanup(); // 临时证书/私钥目录删除（不入库）
  }

  return {
    // 基础设施
    db,
    config,
    app,
    bindBaseUrl,
    mqttUrl,
    mqttPort,
    tlsUrl,
    tlsPort,
    tls: tlsApi,
    aedes,
    emqxClient,
    // 回调记录与观测
    authCalls,
    aclCalls,
    kicks,
    // 客户端工具
    connect,
    connectTls,
    disconnect,
    subscribe,
    publish,
    waitForMessage,
    waitForClose,
    expectDisconnect,
    // HTTP 工具
    http,
    login,
    // 记录查询
    lastAuth,
    lastAcl,
    // 故障注入（验证 aedes 侧 fail-closed：回调 5xx/超时 → 拒绝，绝不放行）
    setCallbacksUnavailable(unavailable) {
      callbackState.unavailable = Boolean(unavailable);
    },
    // 生命周期
    teardown,
  };
}
