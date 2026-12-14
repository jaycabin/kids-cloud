#!/usr/bin/env node
/**
 * scripts/ota-batch2-readiness.mjs — 批次 2 OTA「服务端链路」验收（只读）
 *
 * 不依赖 admin 会话/数据库：以设备身份走完整云端 OTA 链路并逐项 PASS/FAIL：
 *   1) 公钥指纹（SHA256 PEM）与签名算法（Ed25519）
 *   2) POST /api/device/token（aud=ota，device_id+secret；或复用 --token-file）→ 200
 *   3) GET /api/device/ota/manifest → 200，字段齐全
 *   4) Ed25519 验签（canonical=version\nsha256\nurl\nmodel\nmin_version\n，与路由器 ota.sh 一致）
 *   5) 版本/机型/防降级/URL https 约束
 *   6) 托管镜像：HTTP 200、size/sha256 与签名 manifest 一致、gzip 可解压且完整（防截断）
 *   7) 可选：与镜像构建 manifest（ota.pubkey_sha256）交叉核对
 *
 * 用法：
 *   DEVICE_SECRET=... node scripts/ota-batch2-readiness.mjs \
 *     --device-id KIDS-CLOUD01 --pubkey /data/dsh/home/kids-ota-batch2/keys/ota-test.pub \
 *     --current-version 1.3.1 --model kids-x86-64 \
 *     --build-manifest /data/dsh/home/kids-ota-batch2/artifacts/build-manifest-1.3.2.json
 *   也可：--secret-file FILE / --token-file FILE（含 {"token":"..."} 或纯 token）
 *   --manifest-file FILE 可离线校验；--skip-download 跳过镜像下载；--image-save FILE 另存镜像。
 *
 * 退出码：0 全 PASS；1 有 FAIL；2 参数错误。不打印 secret/token。
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    const n = argv[i + 1];
    if (n !== undefined && !n.startsWith('--')) { a[k] = n; i += 1; } else { a[k] = 'true'; }
  }
  return a;
}
const A = parseArgs(process.argv.slice(2));
if (A.help === 'true' || A.h === 'true') {
  console.log('用法见文件头注释：node scripts/ota-batch2-readiness.mjs --device-id ... --pubkey ... [--secret-file|--token-file] [--build-manifest]');
  process.exit(0);
}
const API_BASE = (A['api-base'] || 'https://api.jaynb.com').replace(/\/$/, '');
const DEVICE_ID = A['device-id'] || '';
if (!DEVICE_ID) { console.error('缺少 --device-id'); process.exit(2); }
const PUBKEY_PATH = A.pubkey || '/data/dsh/home/kids-ota-batch2/keys/ota-test.pub';
const CURRENT = A['current-version'] || '1.3.1';
const EXPECT_MODEL = A.model || '';
const SHA_RE = /^[0-9a-f]{64}$/;
const results = [];
let SECRETS = [];
function redact(s) {
  let out = String(s);
  for (const sec of SECRETS) { if (sec && sec.length > 4) out = out.split(sec).join('***'); }
  return out;
}
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || '' });
    console.log(`[PASS] ${name}${detail ? ' — ' + detail : ''}`);
    return true;
  } catch (e) {
    const msg = redact(e && e.message ? e.message : String(e));
    results.push({ name, ok: false, detail: msg });
    console.log(`[FAIL] ${name} — ${msg}`);
    return false;
  }
}
function sha256hex(buf) { return createHash('sha256').update(buf).digest('hex'); }
function canonical(m) { return `${m.version}\n${m.sha256}\n${m.url}\n${m.model}\n${m.min_version || '0'}\n`; }
function verNorm(v) { const p = String(v).split('.'); return [0, 1, 2].map((i) => parseInt(p[i] || '0', 10) || 0).reduce((n, x) => n * 1000 + x, 0); }
async function req(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeoutMs || 20000) });
  return res;
}

async function main() {
  let pubPem = '';
  await check('读取公钥并解析（Ed25519 SPKI）', () => {
    pubPem = readFileSync(PUBKEY_PATH, 'utf8');
    const key = createPublicKey(pubPem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`公钥类型不是 ed25519：${key.asymmetricKeyType}`);
    if (!pubPem.includes('BEGIN PUBLIC KEY')) throw new Error('不是 PEM 公钥');
    return `pubkey=${PUBKEY_PATH} sha256(PEM)=${sha256hex(Buffer.from(pubPem, 'utf8'))}`;
  });
  const pubKey = createPublicKey(pubPem);

  // 读取已签 manifest（API 或本地文件）
  let manifest = null;
  if (A['manifest-file']) {
    await check('读取本地 manifest 文件', () => { manifest = JSON.parse(readFileSync(A['manifest-file'], 'utf8')); return A['manifest-file']; });
  } else {
    let token = A['device-token'] || process.env.OTA_DEVICE_TOKEN || '';
    let tokenSource = token ? 'provided-token' : '';
    if (!token) {
      let secret = process.env.OTA_DEVICE_SECRET || '';
      if (!secret && A['secret-file']) secret = readFileSync(A['secret-file'], 'utf8').trim();
      if (!secret) throw new Error('缺少设备凭据：设置 OTA_DEVICE_SECRET / --secret-file，或显式提供 --device-token / OTA_DEVICE_TOKEN');
      SECRETS.push(secret);
      const tokenOk = await check('POST /api/device/token（aud=ota）', async () => {
        const r = await req(`${API_BASE}/api/device/token`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ device_id: DEVICE_ID, secret, aud: 'ota', ttl_minutes: 30 }),
        });
        const text = await r.text();
        if (r.status !== 200) throw new Error(`HTTP ${r.status} ${redact(text).slice(0, 200)}`);
        const j = JSON.parse(text);
        if (!j.token) throw new Error('响应无 token');
        token = j.token; SECRETS.push(token);
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        if (claims.aud !== 'ota' || claims.sub !== DEVICE_ID || claims.scope !== 'device') throw new Error(`token claims 不符：aud=${claims.aud} sub=${claims.sub} scope=${claims.scope}`);
        return `device_id=${DEVICE_ID} aud=ota exp=${new Date(claims.exp * 1000).toISOString()} sec_ver=${claims.sec_ver}`;
      });
      if (!tokenOk) return finish();
      tokenSource = 'fresh';
    } else if (A['token-file']) {
      const raw = readFileSync(A['token-file'], 'utf8').trim();
      try { token = JSON.parse(raw).token || raw; } catch { token = raw; }
      SECRETS.push(token);
      tokenSource = 'token-file';
    }
    const manOk = await check('GET /api/device/ota/manifest', async () => {
      const r = await req(`${API_BASE}/api/device/ota/manifest`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 20000 });
      const text = await r.text();
      if (r.status !== 200) throw new Error(`HTTP ${r.status} ${redact(text).slice(0, 160)}`);
      manifest = JSON.parse(text);
      if (manifest.ok !== true || manifest.device_id !== DEVICE_ID) throw new Error(`manifest 不符：ok=${manifest.ok} device_id=${manifest.device_id}`);
      return `source=${tokenSource} version=${manifest.version} model=${manifest.model} size=${manifest.size} url=${manifest.url}`;
    });
    if (!manOk) return finish();
  }

  await check('manifest 字段与格式（canonical 所需）', () => {
    for (const k of ['version', 'sha256', 'url', 'model', 'signature']) {
      if (typeof manifest[k] !== 'string' || !manifest[k]) throw new Error(`缺少 ${k}`);
    }
    if (!SHA_RE.test(manifest.sha256)) throw new Error('sha256 非 64 hex');
    if (manifest.signature.length !== 128 || !/^[0-9a-f]+$/i.test(manifest.signature)) throw new Error('signature 非 128 hex');
    if (!/^https:\/\//.test(manifest.url)) throw new Error('url 必须 https');
    return `version=${manifest.version} model=${manifest.model} min_version=${manifest.min_version || '0'} signature=${manifest.signature.slice(0, 16)}…`;
  });

  await check('Ed25519 验签（canonical=version\\nsha256\\nurl\\nmodel\\nmin_version\\n）', () => {
    const payload = Buffer.from(canonical(manifest), 'utf8');
    const ok = verify(null, payload, pubKey, Buffer.from(manifest.signature, 'hex'));
    if (!ok) throw new Error('验签失败：签名与 canonical/公钥不匹配');
    return `canonical_sha256=${sha256hex(payload).slice(0, 16)}…`;
  });

  await check('版本/防降级/机型约束', () => {
    if (!(verNorm(manifest.version) > verNorm(CURRENT))) throw new Error(`目标版本 ${manifest.version} 不高于设备当前 ${CURRENT}（路由器会 verify_rc_3 拒绝）`);
    if (manifest.min_version && verNorm(manifest.min_version) > verNorm(CURRENT)) throw new Error(`min_version=${manifest.min_version} 高于当前 ${CURRENT}`);
    if (EXPECT_MODEL && manifest.model !== EXPECT_MODEL) throw new Error(`机型不符：manifest=${manifest.model} 期望=${EXPECT_MODEL}（路由器 DEVICE_MODEL 必须精确匹配）`);
    if (manifest.model !== 'all' && !EXPECT_MODEL) throw new Error('未提供 --model：无法核对机型（路由器按 DEVICE_MODEL 精确匹配，需 UCI device_model 或同名字符串）');
    return `target=${manifest.version} > current=${CURRENT}; min_version=${manifest.min_version || '0'} ≤ current; model=${manifest.model}`;
  });

  if (A['build-manifest']) {
    await check('镜像构建 manifest 交叉核对（ota.pubkey_sha256 / 版本 / 产物）', () => {
      const bm = JSON.parse(readFileSync(A['build-manifest'], 'utf8'));
      const fp = sha256hex(Buffer.from(pubPem, 'utf8'));
      if (bm.ota && bm.ota.pubkey_sha256 && bm.ota.pubkey_sha256 !== fp) throw new Error(`镜像内 ota.pub 指纹 ${bm.ota.pubkey_sha256} ≠ 当前公钥 ${fp}`);
      if (bm.version !== manifest.version) throw new Error(`构建 manifest version=${bm.version} ≠ OTA manifest version=${manifest.version}`);
      const art = (bm.artifacts || []).find((x) => x.sha256 === manifest.sha256 && (manifest.size === null || manifest.size === undefined || x.size === manifest.size));
      if (!art) throw new Error('构建 manifest 中未找到与 OTA sha256/size 匹配的产物（镜像来源不可追溯）');
      return `build_id=${bm.build_id || '?'} artifact=${art.file} ota.pub sha256=${fp}`;
    });
  }

  if (A['skip-download'] !== 'true') {
    await check('托管镜像下载 / size / sha256 / gzip 完整性', async () => {
      const head = await req(manifest.url, { method: 'HEAD', timeoutMs: 20000 }).catch(() => null);
      if (head && head.status !== 200) throw new Error(`HEAD HTTP ${head.status}`);
      const r = await req(manifest.url, { timeoutMs: 120000 });
      if (r.status !== 200) throw new Error(`GET HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (manifest.size !== null && manifest.size !== undefined && buf.length !== Number(manifest.size)) throw new Error(`size 不符：下载 ${buf.length} ≠ manifest ${manifest.size}`);
      const sha = sha256hex(buf);
      if (sha !== manifest.sha256) throw new Error(`sha256 不符：下载 ${sha} ≠ manifest ${manifest.sha256}`);
      let raw;
      try { raw = gunzipSync(buf); } catch (e) { throw new Error(`gzip 解压失败（镜像可能被截断）：${e.message}`); }
      if (raw.length < 32 * 1024 * 1024) throw new Error(`解压后仅 ${raw.length} B，疑似截断/非完整镜像`);
      if (A['image-save']) writeFileSync(A['image-save'], buf);
      return `size=${buf.length} sha256=${sha.slice(0, 16)}… raw=${raw.length}（gzip 可解压）`;
    });
  } else {
    console.log('[SKIP] 镜像下载校验（--skip-download）');
  }
  return finish();
}

function finish() {
  const pass = results.filter((r) => r.ok).length;
  const fail = results.length - pass;
  console.log(`\n== OTA 服务端链路验收：PASS=${pass} FAIL=${fail} ==`);
  if (fail === 0) console.log('结论：设备 token → 签名 manifest → 托管镜像 链路 OK；可进入真机/QEMU 实飞（见 docs/27）。');
  process.exitCode = fail === 0 ? 0 : 1;
}

main().catch((e) => { console.error(`[FATAL] ${redact(e && e.stack ? e.stack : e)}`); process.exit(2); });
