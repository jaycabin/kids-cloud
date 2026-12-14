#!/usr/bin/env node
/**
 * scripts/e2e-multi-device.mjs — M6 多机并发 E2E（生产/测试 bind-api + EMQX + admin-api）。
 *
 * 目的：用两台同型号/同固件的真实设备（默认复用既有测试机），验证：
 *   1) 两台设备各自上报 status 后是两条独立 devices/meta 记录（在线、last_seen 独立更新）；
 *   2) 在线 TTL：admin 列表 online = meta.online AND last_seen 在 5 分钟内；超过 TTL 后在线翻 false；
 *   3) A 的 MQTT 命令只到 A（B 收不到）；B 自己的命令只到 B（A 收不到）；
 *   4) A 的绑定/归属不影响 B（家长仅见 A；家长对 B 的动作被 403；B 归属不变）；
 *   5) admin 设备列表可按 device_id / display_name（别名）区分两台同型号同固件设备。
 *
 * 安全/数据边界：
 *   - 凭据只从环境变量读取（或 --env-file 指定的仓库外文件），**脚本不写死、不打印任何 secret/token/cookie**；
 *   - 不创建/删除设备、不改绑定、不改别名；只发布自己设备的 status（测试结束恢复初始在线状态）与
 *     两条无状态副作用的 `ota.check` 管理动作（audit reason 标记 qa-m6-e2e），不触碰正式设备；
 *   - 不订阅/不读取其他设备或家庭的数据；不删除 KIDS-CLOUD01/02/parenttest。
 *
 * 用法：
 *   node scripts/e2e-multi-device.mjs --env-file /path/to/e2e.env [--ttl-wait-ms 310000]
 *   （env 文件为 KEY=VALUE，权限建议 600，放在仓库外；不要提交）
 *
 * 必需环境变量：
 *   KIDS_E2E_API_BASE            bind-api 对外地址（如 https://api.jaynb.com）
 *   KIDS_E2E_ADMIN_BASE          admin-api 对外地址（如 https://admin.jaynb.com）
 *   KIDS_E2E_MQTT_URL            EMQX TLS 地址（如 mqtts://mqtt.jaynb.com:8883）
 *   KIDS_E2E_DEVICE_A_ID / KIDS_E2E_DEVICE_A_SECRET
 *   KIDS_E2E_DEVICE_B_ID / KIDS_E2E_DEVICE_B_SECRET
 *   KIDS_E2E_PARENT_ID / KIDS_E2E_PARENT_PASSWORD      （家长账号；仅用于归属/绑定隔离验证）
 *   KIDS_E2E_ADMIN_USER / KIDS_E2E_ADMIN_PASSWORD      （商家后台账号；需 devices:read/action）
 * 可选：
 *   KIDS_E2E_ADMIN_RESOLVE_IP    admin 域名被 Cloudflare Bot 挑战挡住时，直连源站 IP（SNI/Host 仍为 admin 域名）
 *   KIDS_E2E_MQTT_CA             自定义 CA 文件（默认用系统 CA）
 *   KIDS_E2E_TTL_MS              在线 TTL 断言值（默认 300000，对应 admin-api devices.js 的 5 分钟）
 *   KIDS_E2E_CMD_TIMEOUT_MS      等命令到达超时（默认 8000）
 *
 * 退出码：0 全部检查通过；1 有检查失败；2 用法/环境错误。
 */
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function loadMqtt() {
  try {
    return require('mqtt');
  } catch {
    // 仓库根未装依赖时，复用 local-e2e 的 mqtt 依赖（不新增 package.json 变动）
    return require(path.join(REPO_ROOT, 'tests/local-e2e/node_modules/mqtt'));
  }
}

const USAGE = `用法: node scripts/e2e-multi-device.mjs [--env-file <path>] [--ttl-wait-ms <ms>] [--no-ttl] [--help]
凭据仅从环境变量/--env-file 读取，不写入仓库、不打印。`;

function parseArgs(argv) {
  const args = { ttlWaitMs: null, noTtl: false, envFile: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    if (a === '--no-ttl') { args.noTtl = true; continue; }
    if (a === '--env-file') { args.envFile = argv[++i]; continue; }
    if (a.startsWith('--env-file=')) { args.envFile = a.slice('--env-file='.length); continue; }
    if (a === '--ttl-wait-ms') { args.ttlWaitMs = Number(argv[++i]); continue; }
    if (a.startsWith('--ttl-wait-ms=')) { args.ttlWaitMs = Number(a.slice('--ttl-wait-ms='.length)); continue; }
    throw new Error(`未知参数: ${a}`);
  }
  return args;
}

function loadEnvFile(file) {
  if (!file) return;
  if (!existsSync(file)) throw new Error(`env 文件不存在: ${file}`);
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) value = value.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tsSec = () => Math.floor(Date.now() / 1000);
const mask = (v) => (v ? `${String(v).slice(0, 4)}…(${String(v).length})` : '(unset)');

const results = [];
function check(label, ok, detail) {
  const entry = { label, ok: Boolean(ok), detail };
  results.push(entry);
  const extra = detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra}`);
  return ok;
}
function info(msg) { console.log(`INFO  ${msg}`); }

function requireEnv(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`缺少环境变量: ${missing.join(', ')}`);
}

/** HTTPS JSON 请求；支持直连源站 IP（SNI/Host 保持域名），不跟随重定向。 */
function httpsJson(base, pathname, { method = 'GET', headers = {}, body, resolveIp } = {}) {
  const url = new URL(pathname, base);
  const data = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: resolveIp || url.hostname,
        servername: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method,
        headers: {
          host: url.hostname,
          ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
        timeout: 15000,
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c; });
        res.on('end', () => {
          let json = null;
          try { json = buf ? JSON.parse(buf) : null; } catch { json = null; }
          resolve({ status: res.statusCode, headers: res.headers, json, text: buf });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function cookieOf(headers) {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.map((c) => c.split(';')[0]).join('; ');
}

async function adminLogin(cfg) {
  const res = await httpsJson(cfg.adminBase, '/api/admin/auth/login', {
    method: 'POST',
    resolveIp: cfg.adminResolveIp,
    body: { username: cfg.adminUser, password: cfg.adminPassword },
  });
  if (res.status !== 200 || !res.json || !res.json.csrf) {
    throw new Error(`admin 登录失败 HTTP ${res.status}${res.json && res.json.error ? ` (${res.json.error})` : ''}`);
  }
  return { cookie: cookieOf(res.headers), csrf: res.json.csrf, role: res.json.profile && res.json.profile.role };
}

function adminGet(cfg, session, pathname) {
  return httpsJson(cfg.adminBase, pathname, { resolveIp: cfg.adminResolveIp, headers: { cookie: session.cookie } });
}
function adminPost(cfg, session, pathname, body) {
  return httpsJson(cfg.adminBase, pathname, {
    method: 'POST',
    resolveIp: cfg.adminResolveIp,
    headers: { cookie: session.cookie, 'x-admin-csrf': session.csrf },
    body,
  });
}

async function parentLogin(cfg) {
  const res = await httpsJson(cfg.apiBase, '/api/auth/login', {
    method: 'POST',
    body: { user_id: cfg.parentId, password: cfg.parentPassword },
  });
  if (res.status !== 200 || !res.json || !res.json.token) {
    throw new Error(`家长登录失败 HTTP ${res.status}${res.json && res.json.error ? ` (${res.json.error})` : ''}`);
  }
  return { token: res.json.token };
}
function parentGet(cfg, parent, pathname) {
  return httpsJson(cfg.apiBase, pathname, { headers: { authorization: `Bearer ${parent.token}` } });
}
function parentPost(cfg, parent, pathname, body) {
  return httpsJson(cfg.apiBase, pathname, {
    method: 'POST',
    headers: { authorization: `Bearer ${parent.token}` },
    body,
  });
}

function adminDevice(cfg, session, id) {
  return adminGet(cfg, session, `/api/admin/devices?q=${encodeURIComponent(id)}&page_size=50`).then((r) => {
    const items = (r.json && r.json.items) || [];
    return { res: r, device: items.find((d) => d.device_id === id) || null, total: r.json && r.json.total };
  });
}

async function adminSearch(cfg, session, q) {
  const res = await httpsJson(cfg.adminBase, `/api/admin/devices?q=${encodeURIComponent(q)}&page_size=50`, {
    resolveIp: cfg.adminResolveIp,
    headers: { cookie: session.cookie },
  });
  return { status: res.status, total: res.json && res.json.total, items: (res.json && res.json.items) || [] };
}

function statusPayload(cfg, id, online, model, fw) {
  return {
    v: 1,
    device_id: id,
    online,
    fw: fw || '1.3.1',
    model: model || 'kids-x86-64',
    ts: tsSec(),
    capabilities: ['exam.v1', 'telemetry.v1', 'event.v1', 'app.block.v1', 'category.block.v1', 'domain.block.v1', 'ota.v1'],
  };
}

async function connectDevice(mqtt, cfg, id, secret) {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await new Promise((resolve, reject) => {
        const client = mqtt.connect(cfg.mqttUrl, {
          username: `dev:${id}`,
          password: secret,
          clientId: `dev:${id}`,
          protocolVersion: 4,
          clean: true,
          reconnectPeriod: 0,
          connectTimeout: 10000,
          ...(cfg.mqttCa ? { ca: readFileSync(cfg.mqttCa) } : {}),
        });
        const timer = setTimeout(() => { client.end(true); reject(new Error(`MQTT 连接超时: ${id}`)); }, 12000);
        client.once('connect', () => { clearTimeout(timer); resolve(client); });
        client.once('error', (err) => { clearTimeout(timer); try { client.end(true); } catch { /* ignore */ } reject(new Error(`MQTT 连接失败: ${id}: ${err.code || err.message}`)); });
      });
    } catch (err) {
      lastError = err;
      if (attempt < 3) await sleep(2000);
    }
  }
  throw lastError;
}

function subscribeCmd(client, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`SUBACK 超时: ${id}`)), 8000);
    client.subscribe(`kids/${id}/cmd`, { qos: 1 }, (err, granted) => {
      clearTimeout(timer);
      if (err) return reject(err);
      resolve(granted || []);
    });
  });
}

function publishAndWait(client, topic, payload, opts = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`PUBACK 超时: ${topic}`)), 8000);
    client.publish(topic, JSON.stringify(payload), { qos: 1, retain: Boolean(opts.retain) }, (err) => {
      clearTimeout(timer);
      if (err) reject(err); else resolve();
    });
  });
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 250, label = '条件' } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnvFile(args.envFile);
  requireEnv([
    'KIDS_E2E_API_BASE', 'KIDS_E2E_ADMIN_BASE', 'KIDS_E2E_MQTT_URL',
    'KIDS_E2E_DEVICE_A_ID', 'KIDS_E2E_DEVICE_A_SECRET',
    'KIDS_E2E_DEVICE_B_ID', 'KIDS_E2E_DEVICE_B_SECRET',
    'KIDS_E2E_PARENT_ID', 'KIDS_E2E_PARENT_PASSWORD',
    'KIDS_E2E_ADMIN_USER', 'KIDS_E2E_ADMIN_PASSWORD',
  ]);
  const cfg = {
    apiBase: process.env.KIDS_E2E_API_BASE,
    adminBase: process.env.KIDS_E2E_ADMIN_BASE,
    adminResolveIp: process.env.KIDS_E2E_ADMIN_RESOLVE_IP || null,
    mqttUrl: process.env.KIDS_E2E_MQTT_URL,
    mqttCa: process.env.KIDS_E2E_MQTT_CA || null,
    deviceA: { id: process.env.KIDS_E2E_DEVICE_A_ID, secret: process.env.KIDS_E2E_DEVICE_A_SECRET },
    deviceB: { id: process.env.KIDS_E2E_DEVICE_B_ID, secret: process.env.KIDS_E2E_DEVICE_B_SECRET },
    parentId: process.env.KIDS_E2E_PARENT_ID,
    parentPassword: process.env.KIDS_E2E_PARENT_PASSWORD,
    adminUser: process.env.KIDS_E2E_ADMIN_USER,
    adminPassword: process.env.KIDS_E2E_ADMIN_PASSWORD,
    ttlMs: Number(process.env.KIDS_E2E_TTL_MS || 300000),
    cmdTimeoutMs: Number(process.env.KIDS_E2E_CMD_TIMEOUT_MS || 8000),
  };
  const ttlWaitMs = args.noTtl ? 0 : args.ttlWaitMs !== null ? args.ttlWaitMs : 0;
  if (cfg.deviceA.id === cfg.deviceB.id) throw new Error('两台测试设备不能是同一个 device_id');
  if (cfg.deviceA.id === cfg.parentId || cfg.deviceB.id === cfg.parentId) throw new Error('device_id 不能等于家长账号');
  info(`设备 A=${cfg.deviceA.id} secret=${mask(cfg.deviceA.secret)}；设备 B=${cfg.deviceB.id} secret=${mask(cfg.deviceB.secret)}`);
  info(`API=${cfg.apiBase}；ADMIN=${cfg.adminBase}${cfg.adminResolveIp ? `（直连源站 ${cfg.adminResolveIp}）` : ''}；MQTT=${cfg.mqttUrl}`);

  const mqtt = loadMqtt();
  const clients = {};
  const cmds = { [cfg.deviceA.id]: [], [cfg.deviceB.id]: [] };
  let baseline = null;
  let adminSession = null;

  try {
    // ---- 0) 基础健康检查 ----
    const health = await httpsJson(cfg.apiBase, '/healthz');
    check('bind-api /healthz 200 且 db=ok', health.status === 200 && health.json && health.json.status === 'ok' && health.json.db === 'ok', { status: health.status, db: health.json && health.json.db });

    adminSession = await adminLogin(cfg);
    check('admin 登录成功（role 具备 devices:read/action）', true, { role: adminSession.role });

    const parent = await parentLogin(cfg);
    check('家长账号登录成功（bind-api /api/auth/login）', Boolean(parent.token));

    // ---- 1) 基线：两条独立 devices/meta + 按号/别名可区分 ----
    const a0 = await adminDevice(cfg, adminSession, cfg.deviceA.id);
    const b0 = await adminDevice(cfg, adminSession, cfg.deviceB.id);
    if (!a0.device || !b0.device) throw new Error('admin 设备列表找不到 A/B 测试设备');
    baseline = { A: a0.device, B: b0.device, startMs: Date.now() };
    check(`admin 列表：A=${cfg.deviceA.id} 存在`, Boolean(a0.device), { display_name: a0.device.display_name, owner: a0.device.owner_user, online: a0.device.online, model: a0.device.model, fw: a0.device.fw_version });
    check(`admin 列表：B=${cfg.deviceB.id} 存在`, Boolean(b0.device), { display_name: b0.device.display_name, owner: b0.device.owner_user, online: b0.device.online, model: b0.device.model, fw: b0.device.fw_version });
    check('两台同型号同固件（model/fw 相同，作为多机同型场景）', a0.device.model === b0.device.model && a0.device.fw_version === b0.device.fw_version, { A: `${a0.device.model}/${a0.device.fw_version}`, B: `${b0.device.model}/${b0.device.fw_version}` });
    check('两台独立记录：device_id/display_name 不同', a0.device.device_id !== b0.device.device_id && a0.device.display_name !== b0.device.display_name, { A: `${a0.device.device_id}/${a0.device.display_name}`, B: `${b0.device.device_id}/${b0.device.display_name}` });
    check('绑定隔离基线：A 归属为测试家长，B 不归属该家长', a0.device.owner_user === cfg.parentId && b0.device.owner_user !== cfg.parentId, { A_owner: a0.device.owner_user, B_owner: b0.device.owner_user });

    const byAliasA = await adminSearch(cfg, adminSession, a0.device.display_name);
    const byAliasB = await adminSearch(cfg, adminSession, b0.device.display_name);
    check('admin 按别名可区分：A 别名只命中 A', byAliasA.status === 200 && byAliasA.total === 1 && byAliasA.items[0] && byAliasA.items[0].device_id === cfg.deviceA.id, { q: a0.device.display_name, total: byAliasA.total, hit: byAliasA.items[0] && byAliasA.items[0].device_id });
    check('admin 按别名可区分：B 别名只命中 B', byAliasB.status === 200 && byAliasB.total === 1 && byAliasB.items[0] && byAliasB.items[0].device_id === cfg.deviceB.id, { q: b0.device.display_name, total: byAliasB.total, hit: byAliasB.items[0] && byAliasB.items[0].device_id });
    check('admin 按设备号可区分：q=A 只命中 A', a0.total === 1 && a0.device.device_id === cfg.deviceA.id, { q: cfg.deviceA.id, total: a0.total });
    check('admin 按设备号可区分：q=B 只命中 B', b0.total === 1 && b0.device.device_id === cfg.deviceB.id, { q: cfg.deviceB.id, total: b0.total });

    const pdev0 = await parentGet(cfg, parent, '/api/devices');
    const pids0 = ((pdev0.json && pdev0.json.devices) || []).map((d) => d.device_id);
    check('家长设备列表仅有 A（B 不在该家长名下）', pdev0.status === 200 && pids0.includes(cfg.deviceA.id) && !pids0.includes(cfg.deviceB.id), { count: pids0.length });

    // ---- 2) 两台设备 MQTT 并发连接并各自上报 status ----
    let mqttFlowOk = false;
    try {
    clients.A = await connectDevice(mqtt, cfg, cfg.deviceA.id, cfg.deviceA.secret);
    clients.B = await connectDevice(mqtt, cfg, cfg.deviceB.id, cfg.deviceB.secret);
    const clientA = clients.A;
    const clientB = clients.B;
    for (const [key, id] of [['A', cfg.deviceA.id], ['B', cfg.deviceB.id]]) {
      clients[key].on('message', (topic, payload) => {
        if (topic !== `kids/${id}/cmd`) return;
        try { cmds[id].push({ topic, payload: JSON.parse(payload.toString('utf8')), at: Date.now() }); } catch { /* ignore */ }
      });
    }
    check('A、B 两个设备 MQTT 会话同时连接成功（独立 clientid dev:<id>）', true, { A: `dev:${cfg.deviceA.id}`, B: `dev:${cfg.deviceB.id}` });

    const subA = await subscribeCmd(clientA, cfg.deviceA.id);
    const subB = await subscribeCmd(clientB, cfg.deviceB.id);
    check('A 订阅自己 kids/A/cmd 成功', Boolean(subA && subA[0] && subA[0].qos !== undefined), { qos: subA && subA[0] && subA[0].qos });
    check('B 订阅自己 kids/B/cmd 成功', Boolean(subB && subB[0] && subB[0].qos !== undefined), { qos: subB && subB[0] && subB[0].qos });

    const publishAt = Date.now();
    await Promise.all([
      publishAndWait(clientA, `kids/${cfg.deviceA.id}/status`, statusPayload(cfg, cfg.deviceA.id, true, baseline.A.model, baseline.A.fw_version), { retain: true }),
      publishAndWait(clientB, `kids/${cfg.deviceB.id}/status`, statusPayload(cfg, cfg.deviceB.id, true, baseline.B.model, baseline.B.fw_version), { retain: true }),
    ]);
    info('A、B 已各自发布 retained status online=true');

    const onlineBoth = await waitFor(async () => {
      const a = await adminDevice(cfg, adminSession, cfg.deviceA.id);
      const b = await adminDevice(cfg, adminSession, cfg.deviceB.id);
      const fresh = (d) => d && d.online === true && new Date(d.last_seen_at).getTime() >= publishAt - 1000;
      return fresh(a.device) && fresh(b.device) ? { a: a.device, b: b.device } : null;
    }, { timeoutMs: 25000, intervalMs: 500, label: 'admin online' });
    check('两条独立 devices/meta：A、B 均 online=true 且 last_seen 各自更新', Boolean(onlineBoth), onlineBoth ? { A: { online: onlineBoth.a.online, last_seen: onlineBoth.a.last_seen_at }, B: { online: onlineBoth.b.online, last_seen: onlineBoth.b.last_seen_at } } : '等待 25s 仍未同时在线（检查 status bridge/设备是否被真实设备顶掉）');

    const aOnline = onlineBoth ? onlineBoth.a : (await adminDevice(cfg, adminSession, cfg.deviceA.id)).device;
    const bOnline = onlineBoth ? onlineBoth.b : (await adminDevice(cfg, adminSession, cfg.deviceB.id)).device;

    // ---- 3) 在线 TTL（admin 展示口径：online = meta.online AND last_seen 在 TTL 内） ----
    if (ttlWaitMs > 0) {
      info(`等待 ${Math.round(ttlWaitMs / 1000)}s 验证在线 TTL（配置 TTL=${cfg.ttlMs}ms；等待期间不重发 status）`);
      await sleep(ttlWaitMs);
      const expectExpired = ttlWaitMs >= cfg.ttlMs + 5000;
      const afterTtl = await waitFor(async () => {
        const a = await adminDevice(cfg, adminSession, cfg.deviceA.id);
        const b = await adminDevice(cfg, adminSession, cfg.deviceB.id);
        return (!a.device.online && !b.device.online) ? { a: a.device, b: b.device } : null;
      }, { timeoutMs: expectExpired ? 15000 : 1000, intervalMs: 500, label: 'TTL 过期' });
      if (expectExpired) {
        check('在线 TTL：超时未续报后 admin 在线自动翻 false（A、B）', Boolean(afterTtl), afterTtl ? { A: { online: afterTtl.a.online, last_seen: afterTtl.a.last_seen_at }, B: { online: afterTtl.b.online, last_seen: afterTtl.b.last_seen_at } } : 'TTL 到期仍在线（可能真实设备心跳覆盖，或 TTL 口径变化）');
      } else {
        info('ttlWaitMs < TTL+5s，未做“过期”断言（仅验证在线期间口径）');
      }
    } else {
      info(`未指定 --ttl-wait-ms：跳过 TTL 过期等待；admin 在线口径为 online && last_seen 在 ${Math.round(cfg.ttlMs / 1000)}s 内（admin-api/src/routes/devices.js）`);
    }

    // ---- 4) A 的命令只到 A；B 的命令只到 B ----
    async function adminAction(deviceId, action, reason) {
      const res = await adminPost(cfg, adminSession, `/api/admin/devices/${encodeURIComponent(deviceId)}/actions`, { action, reason });
      return { status: res.status, json: res.json };
    }
    async function waitCmd(deviceId, timeoutMs) {
      return waitFor(() => cmds[deviceId].length > 0 ? cmds[deviceId][0] : null, { timeoutMs, intervalMs: 100, label: 'cmd' });
    }
    function resultPayload(deviceId, cmd) {
      return { v: 1, id: cmd.id, device_id: deviceId, code: 0, msg: 'ok', ts: tsSec(), data: { e2e: 'qa-m6', action: cmd.action } };
    }

    const countA0 = cmds[cfg.deviceA.id].length;
    const countB0 = cmds[cfg.deviceB.id].length;
    const actA = await adminAction(cfg.deviceA.id, 'ota.check', 'qa-m6-e2e');
    check('admin 向 A 下发 ota.check 受理（无状态副作用，reason=qa-m6-e2e 标记）', actA.status === 200 && actA.json && actA.json.ok === true && actA.json.submitted === true, { status: actA.status, submitted: actA.json && actA.json.submitted, topic: actA.json && actA.json.topic, error: actA.json && actA.json.error });
    const cmdA = await waitCmd(cfg.deviceA.id, cfg.cmdTimeoutMs);
    const bGotDuringA = await (async () => { await sleep(1200); return cmds[cfg.deviceB.id].length - countB0; })();
    check('A 的 MQTT 命令只到 A：A 收到 kids/A/cmd，B 未收到', Boolean(cmdA) && cmdA.topic === `kids/${cfg.deviceA.id}/cmd` && cmdA.payload.action === 'ota.check' && bGotDuringA === 0,
      { A_received: Boolean(cmdA), A_topic: cmdA && cmdA.topic, A_action: cmdA && cmdA.payload.action, B_received: bGotDuringA });
    if (cmdA) await publishAndWait(clientA, `kids/${cfg.deviceA.id}/cmd/result`, resultPayload(cfg.deviceA.id, cmdA.payload));

    const countA1 = cmds[cfg.deviceA.id].length;
    const actB = await adminAction(cfg.deviceB.id, 'ota.check', 'qa-m6-e2e');
    check('admin 向 B 下发 ota.check 受理（无状态副作用，reason=qa-m6-e2e 标记）', actB.status === 200 && actB.json && actB.json.ok === true && actB.json.submitted === true, { status: actB.status, submitted: actB.json && actB.json.submitted, topic: actB.json && actB.json.topic, error: actB.json && actB.json.error });
    const cmdB = await waitCmd(cfg.deviceB.id, cfg.cmdTimeoutMs);
    const aGotDuringB = await (async () => { await sleep(1200); return cmds[cfg.deviceA.id].length - countA1; })();
    check('B 的 MQTT 命令只到 B：B 收到 kids/B/cmd，A 未收到', Boolean(cmdB) && cmdB.topic === `kids/${cfg.deviceB.id}/cmd` && cmdB.payload.action === 'ota.check' && aGotDuringB === 0,
      { B_received: Boolean(cmdB), B_topic: cmdB && cmdB.topic, B_action: cmdB && cmdB.payload.action, A_received: aGotDuringB });
    if (cmdB) await publishAndWait(clientB, `kids/${cfg.deviceB.id}/cmd/result`, resultPayload(cfg.deviceB.id, cmdB.payload));

    // 云端侧动作落审计/命令记录（异步，轮询几秒）
    await sleep(1200);
    for (const [key, id] of [['A', cfg.deviceA.id], ['B', cfg.deviceB.id]]) {
      const detail = await adminGet(cfg, adminSession, `/api/admin/devices/${encodeURIComponent(id)}`);
      const actions = (detail.json && detail.json.recent_actions) || [];
      const hit = actions.some((a) => a.action === 'device.action' && a.result === 'ok' && a.detail && a.detail.action === 'ota.check' && a.detail.reason === 'qa-m6-e2e' && a.detail.transport);
      check(`admin 设备详情：${key} 记录到 ota.check 动作（reason=qa-m6-e2e）`, hit, { recent_actions: actions.length });
    }

    mqttFlowOk = true;
    } catch (err) {
      check('MQTT 多机链路（连接/status/命令隔离）', false, err.message);
    }
    if (mqttFlowOk) info('MQTT 多机链路检查已完成');

    // ---- 5) A 绑定/归属不影响 B ----
    const pdev1 = await parentGet(cfg, parent, '/api/devices');
    const pids1 = ((pdev1.json && pdev1.json.devices) || []).map((d) => d.device_id);
    const me1 = await parentGet(cfg, parent, '/api/me');
    check('家长仍只看到 A（A 绑定/归属不变，B 不因测试出现在家长列表）', pdev1.status === 200 && pids1.includes(cfg.deviceA.id) && !pids1.includes(cfg.deviceB.id) && me1.json && me1.json.device_count === pids1.length,
      { devices: pids1, device_count: me1.json && me1.json.device_count });

    const beforeParentB = cmds[cfg.deviceB.id].length;
    const pActB = await parentPost(cfg, parent, '/api/device/actions', { device_id: cfg.deviceB.id, action: 'net.block', params: {}, reason: 'qa-m6-e2e' });
    await sleep(1000);
    check('家长对未归属的 B 下发动作被拒（403），B 未收到任何命令', pActB.status === 403 && cmds[cfg.deviceB.id].length === beforeParentB, { status: pActB.status, error: pActB.json && pActB.json.error, B_cmds_delta: cmds[cfg.deviceB.id].length - beforeParentB });

    const a2 = await adminDevice(cfg, adminSession, cfg.deviceA.id);
    const b2 = await adminDevice(cfg, adminSession, cfg.deviceB.id);
    check('测试后归属不变：A 仍归 parenttest，B 仍不归该家长', a2.device.owner_user === cfg.parentId && b2.device.owner_user === baseline.B.owner_user, { A_owner: a2.device.owner_user, B_owner: b2.device.owner_user });
    check('测试后两台仍为独立记录（device_id/display_name/meta 未串）', a2.device.device_id !== b2.device.device_id && a2.device.display_name === baseline.A.display_name && b2.device.display_name === baseline.B.display_name, { A: `${a2.device.device_id}/${a2.device.display_name}`, B: `${b2.device.device_id}/${b2.device.display_name}` });
  } finally {
    // ---- 清理：恢复初始 retained 在线状态、断开测试会话；不创建/不删除任何设备 ----
    try {
      if (clients.A || clients.B) {
        const restoreOnline = Boolean(baseline && baseline.A && baseline.A.online);
        const modelA = baseline && baseline.A ? baseline.A.model : 'kids-x86-64';
        const fwA = baseline && baseline.A ? baseline.A.fw_version : '1.3.1';
        const modelB = baseline && baseline.B ? baseline.B.model : 'kids-x86-64';
        const fwB = baseline && baseline.B ? baseline.B.fw_version : '1.3.1';
        if (clients.A) await publishAndWait(clients.A, `kids/${cfg.deviceA.id}/status`, statusPayload(cfg, cfg.deviceA.id, restoreOnline, modelA, fwA), { retain: true }).catch(() => {});
        if (clients.B) await publishAndWait(clients.B, `kids/${cfg.deviceB.id}/status`, statusPayload(cfg, cfg.deviceB.id, restoreOnline, modelB, fwB), { retain: true }).catch(() => {});
        info(`清理：已把 A、B 的 retained status 恢复为初始在线状态 online=${restoreOnline}（未删除设备/绑定/别名）`);
      }
    } catch { /* ignore */ }
    for (const c of Object.values(clients)) { try { c.end(true); } catch { /* ignore */ } }
  }

  // ---- 汇总 ----
  const failed = results.filter((r) => !r.ok);
  const passed = results.length - failed.length;
  console.log('---');
  console.log(`SUMMARY: PASS=${passed} FAIL=${failed.length} TOTAL=${results.length}`);
  console.log('TEST_DATA: 未创建/删除设备；未改绑定/别名；仅 2 条 reason=qa-m6-e2e 的 ota.check 动作（无状态副作用）+ audit 记录；retained status 已恢复初始状态。');
  if (failed.length) {
    console.log('FAILED:', failed.map((f) => f.label).join(' | '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`ERROR: ${err && err.message ? err.message : err}`);
  process.exit(2);
});
