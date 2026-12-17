#!/usr/bin/env node
/**
 * factory-provision.mjs — 小批量产线身份注入（M1）
 *
 * 输入：一张批次 CSV（mac,serial,model,display_name,pair_key；pair_key 可空）。
 * 动作：MAC → device_id=ow-<12hex> → bind-api 内部接口登记 → 生成 UCI 注入脚本、
 *       labels.csv（贴码/绑定码/配对码）、secrets.json（MQTT 密码，仅本次落盘）。
 *
 * 关键约束：
 *  - 量产默认禁止传入固定 device_id；如确需测试镜像，显式 --allow-fixed-id 并标记 test_only；
 *  - 输出目录含一次性 secret，权限 700/600，默认 factory-out/（已 gitignore）；用完即销毁；
 *  - 不打印 secret 到 stdout；仅打印 device_id/bind_code/输出路径。
 *
 * 用法：
 *   INTERNAL_TOKEN=... node scripts/factory-provision.mjs --csv batch.csv --output factory-out/batch-001 \
 *       --api-base http://127.0.0.1:3000
 *   先不调用 API 预演：node scripts/factory-provision.mjs --csv batch.csv --dry-run
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MAC_RE = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const ID_RE = /^[A-Za-z0-9._-]{3,64}$/;
const PAIR_RE = /^[0-9a-fA-F]{16,64}$/;

function usage() {
  console.log(`用法：node scripts/factory-provision.mjs --csv <file> [选项]

CSV 必填列：mac,serial,model,display_name
可选列：pair_key（16-64 hex；缺省按设备生成）、device_id（仅测试且 --allow-fixed-id）

选项：
  --csv <file>          批次 CSV
  --output <dir>        输出目录（默认 factory-out/batch-<timestamp>）
  --api-base <url>      bind-api 内部地址（默认 http://127.0.0.1:3000）
  --token <token>       内部令牌；缺省读环境变量 INTERNAL_TOKEN
  --device-api-base <url> 设备要连的云端 API（写入 UCI exam_api_base；默认 https://api.jaynb.com）
  --mqtt-host <host>    设备要连的 MQTT host（写入 UCI mqtt_host；默认 mqtt.jaynb.com）
  --allow-fixed-id      允许 CSV 的 device_id（仅测试；会标记 test_only）
  --dry-run             只生成计划/标签，不调用 API，不生成 MQTT 密码
  -h, --help
`);
}
const args = process.argv.slice(2);
const opt = { csv: '', output: '', apiBase: process.env.API_BASE || 'http://127.0.0.1:3000', token: process.env.INTERNAL_TOKEN || '', deviceApiBase: process.env.DEVICE_API_BASE || 'https://api.jaynb.com', mqttHost: process.env.MQTT_HOST || 'mqtt.jaynb.com', allowFixed: false, dryRun: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const next = () => { if (i + 1 >= args.length) throw new Error(`缺少参数：${a}`); return args[++i]; };
  if (a === '--csv') opt.csv = next();
  else if (a === '--output') opt.output = next();
  else if (a === '--api-base') opt.apiBase = next();
  else if (a === '--token') opt.token = next();
  else if (a === '--device-api-base') opt.deviceApiBase = next();
  else if (a === '--mqtt-host') opt.mqttHost = next();
  else if (a === '--allow-fixed-id') opt.allowFixed = true;
  else if (a === '--dry-run') opt.dryRun = true;
  else if (a === '-h' || a === '--help') { usage(); process.exit(0); }
  else throw new Error(`未知参数：${a}`);
}
if (!opt.csv) { usage(); process.exit(2); }
if (!/^https:\/\/[^\s]+$/.test(opt.deviceApiBase)) { console.error('错误：--device-api-base 必须是 https:// 开头'); process.exit(2); }
if (!/^[A-Za-z0-9._-]{3,253}$/.test(opt.mqttHost)) { console.error('错误：--mqtt-host 格式非法'); process.exit(2); }
if (!opt.dryRun && !/^[A-Za-z0-9._-]{3,253}$/.test(opt.mqttHost)) { process.exit(2); }
if (!opt.dryRun && !opt.token) { console.error('错误：需要 --token 或 INTERNAL_TOKEN（仅 dry-run 可省略）'); process.exit(2); }
if (!opt.output) opt.output = `factory-out/batch-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
const outDir = resolve(opt.output);
mkdirSync(outDir, { recursive: true, mode: 0o700 });
try { (await import('node:fs')).chmodSync(outDir, 0o700); } catch {}

// ---- CSV 解析（支持双引号字段） ----
function parseCsv(text) {
  const rows = []; let row = []; let cur = ''; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur.length || row.length) { row.push(cur.replace(/\r$/, '')); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}
const table = parseCsv((await import('node:fs')).readFileSync(opt.csv, 'utf8'));
if (table.length < 2) { console.error('错误：CSV 没有数据行'); process.exit(2); }
const headers = table[0].map((h) => h.trim().toLowerCase());
for (const need of ['mac', 'serial', 'model', 'display_name']) {
  if (!headers.includes(need)) { console.error(`错误：CSV 缺少列 ${need}`); process.exit(2); }
}
const col = (name) => headers.indexOf(name);
const rows = table.slice(1).map((r, idx) => {
  const v = (name) => (col(name) >= 0 ? String(r[col(name)] ?? '').trim() : '');
  return { line: idx + 2, mac: v('mac'), serial: v('serial'), model: v('model'), displayName: v('display_name'), pairKey: v('pair_key'), fixedId: v('device_id') };
});

const seenIds = new Set();
const seenMacs = new Set();
for (const r of rows) {
  r.mac = r.mac.toLowerCase();
  if (!MAC_RE.test(r.mac)) throw new Error(`第 ${r.line} 行 MAC 非法：${r.mac}`);
  if (seenMacs.has(r.mac)) throw new Error(`第 ${r.line} 行 MAC 重复：${r.mac}`);
  seenMacs.add(r.mac);
  if (!r.serial) throw new Error(`第 ${r.line} 行 serial 为空`);
  if (!r.model || r.model.length > 32) throw new Error(`第 ${r.line} 行 model 非法/过长`);
  if (r.displayName.length > 64) throw new Error(`第 ${r.line} 行 display_name 过长`);
  if (r.pairKey && !PAIR_RE.test(r.pairKey)) throw new Error(`第 ${r.line} 行 pair_key 需 16-64 hex`);
  if (r.fixedId) {
    if (!opt.allowFixed) throw new Error(`第 ${r.line} 行固定 device_id 仅允许测试；量产请留空 device_id`);
    if (!ID_RE.test(r.fixedId)) throw new Error(`第 ${r.line} 行 device_id 非法：${r.fixedId}`);
    r.deviceId = r.fixedId;
  } else {
    r.deviceId = 'ow-' + r.mac.replace(/:/g, '');
  }
  if (!ID_RE.test(r.deviceId)) throw new Error(`第 ${r.line} 行派生 device_id 非法：${r.deviceId}`);
  if (seenIds.has(r.deviceId)) throw new Error(`第 ${r.line} 行 device_id 重复：${r.deviceId}`);
  seenIds.add(r.deviceId);
  if (!r.pairKey) r.pairKey = randomBytes(16).toString('hex');
}

async function register(r) {
  const res = await fetch(`${opt.apiBase.replace(/\/$/, '')}/internal/devices`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': opt.token },
    body: JSON.stringify({ device_id: r.deviceId, model: r.model, display_name: r.displayName || undefined }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status !== 201) {
    const detail = body?.error?.message || body?.message || JSON.stringify(body).slice(0, 200);
    throw new Error(`登记 ${r.deviceId} 失败 HTTP ${res.status}: ${detail}`);
  }
  if (body.device_id !== r.deviceId || !body.mqtt_password || !body.bind_code) throw new Error(`登记 ${r.deviceId} 响应缺字段`);
  return body;
}

const results = [];
for (const r of rows) {
  let api = null;
  if (!opt.dryRun) api = await register(r);
  results.push({ ...r, mqttUsername: `dev:${r.deviceId}`, mqttPassword: api?.mqtt_password || '', bindCode: api?.bind_code || '', bindCodeVersion: api?.bind_code_version ?? 1, testOnly: Boolean(r.fixedId) });
}

// ---- 输出：标签/凭据/注入脚本 ----
const labelLines = ['mac,serial,device_id,model,display_name,bind_code,pair_key,test_only,bind_qr,pair_qr'];
const secretRows = [];
for (const r of results) {
  const bindQr = r.bindCode ? `kidscloud://bind?v=1&d=${r.deviceId}&c=${r.bindCode}` : '';
  const pairQr = r.pairKey ? `kidscloud://pair?v=1&d=${r.deviceId}&k=${r.pairKey}` : '';
  labelLines.push([r.mac, r.serial, r.deviceId, r.model, r.displayName, r.bindCode, r.pairKey, r.testOnly ? '1' : '0', bindQr, pairQr].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
  secretRows.push({ device_id: r.deviceId, mac: r.mac, serial: r.serial, model: r.model, pair_key: r.pairKey, mqtt_username: r.mqttUsername, mqtt_password: r.mqttPassword, bind_code: r.bindCode, bind_code_version: r.bindCodeVersion, test_only: r.testOnly });
  const apply = `#!/bin/sh
# 仅在目标设备上执行；写入 per-device 身份，重启服务。secret/pair_key 请勿外传。
set -e
uci set kids-remote.main.device_id='${r.deviceId}'
uci set kids-remote.main.clientid='dev:${r.deviceId}'
uci set kids-remote.main.username='dev:${r.deviceId}'
uci set kids-remote.main.secret='${r.mqttPassword}'
uci set kids-remote.main.pair_key='${r.pairKey}'
uci set kids-remote.main.bind_code='${r.bindCode}'
uci set kids-remote.main.mqtt_host='${opt.mqttHost}'
uci set kids-remote.main.exam_api_base='${opt.deviceApiBase}'
uci set kids-remote.main.device_model='${r.model}'
uci commit kids-remote
/etc/init.d/kids-remote restart
echo "provisioned ${r.deviceId}"
`;
  writeFileSync(resolve(outDir, `apply-${r.deviceId}.sh`), apply, { mode: 0o600 });
}
writeFileSync(resolve(outDir, 'labels.csv'), labelLines.join('\n') + '\n', { mode: 0o600 });
writeFileSync(resolve(outDir, 'secrets.json'), JSON.stringify({ generated_at: new Date().toISOString(), dry_run: opt.dryRun, devices: secretRows }, null, 2) + '\n', { mode: 0o600 });
if (!opt.dryRun) console.log(`已生成 ${results.length} 台；输出：${outDir}`);
else console.log(`DRY-RUN：计划 ${results.length} 台（未登记、无 MQTT 密码）；输出：${outDir}`);
for (const r of results) console.log(`  ${r.deviceId}  serial=${r.serial}  bind_code=${r.bindCode || '(dry-run)'}  pair_key=${r.pairKey.slice(0, 4)}…`);
console.log('下一步：逐台把 apply-<id>.sh 放到设备执行（或经 SSH 执行），labels.csv 用于贴码/绑定码；secrets.json 用完销毁。');
