#!/usr/bin/env node
/**
 * scripts/ota-batch2-kit.mjs — 批次 2 OTA 实飞「测试签名」工具（Ed25519 / manifest-pull）
 *
 * 定位：仅用于测试 OTA 链路（测试私钥放仓库外）。生产签名私钥必须离线/HSM 保管，不进仓库、不进 CI。
 *
 * 与路由器 ota.sh 的 canonical 完全一致（version\nsha256\nurl\nmodel\nmin_version\n），
 * 并通过调用 scripts/sign-firmware-manifest.mjs 交叉校验签名/验签结果，避免两套实现漂移。
 *
 * 子命令：
 *   keygen --key-dir DIR [--force]
 *       生成测试 Ed25519 密钥对：DIR/ota-test.key（0600）、DIR/ota-test.pub（0644）。
 *       打印公钥路径与 SHA256(PEM) 指纹（= 镜像内 /etc/kids-remote/ota.pub 的 sha256）。
 *   stage --image FILE --version V --url URL --model M --min-version V --key FILE --pubkey FILE
 *         [--out-dir DIR] [--channel internal|release|staging] [--release-notes TEXT]
 *       计算镜像 size/sha256（并校验 gzip 可解压）→ 签名 → 交叉校验 → 写出：
 *         firmware-record.json（admin 新建固件/OTA 发布记录字段）
 *         signed-manifest.json（canonical 字段 + signature + size）
 *         release-plan.json（固件记录、目标设备、ota_job 步骤）
 *   verify --pubkey FILE --version V --sha256 H --url U --model M --min-version V --signature HEX
 *   fingerprint --pubkey FILE
 *   verify-image --image FILE --manifest FILE
 *       校验镜像 size/sha256/gzip 与签名 manifest 一致（不依赖网络）。
 *
 * 安全：不打印私钥/设备 secret；签名私钥路径与公钥指纹会打印（公钥可公开）。
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, chmodSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIGN_TOOL = path.join(HERE, 'sign-firmware-manifest.mjs');
const VERSION_RE = /^[0-9A-Za-z._-]{1,32}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function out(s = '') { process.stdout.write(s + '\n'); }
function die(msg, code = 2) { process.stderr.write(`[ota-kit] ERROR: ${msg}\n`); process.exit(code); }
function sha256(buf) { return createHash('sha256').update(buf).digest('hex'); }
function pemFingerprint(pubPem) { return sha256(Buffer.from(pubPem, 'utf8')); }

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
function need(a, k) { if (!a[k] || a[k] === 'true') die(`缺少 --${k}`); return a[k]; }

/** 与 ota.sh 完全一致的 canonical 串 */
function canonical(m) {
  return `${m.version}\n${m.sha256}\n${m.url}\n${m.model}\n${m.min_version || '0'}\n`;
}
function validateCanonical(m) {
  if (!VERSION_RE.test(m.version)) die(`version 不合法: ${m.version}`);
  if (!SHA_RE.test(m.sha256)) die('sha256 必须是 64 位小写 hex');
  if (!/^https:\/\/\S+$/i.test(m.url)) die('url 必须 https://');
  if (!VERSION_RE.test(m.model)) die(`model 不合法: ${m.model}`);
  if (!VERSION_RE.test(m.min_version || '0')) die(`min_version 不合法: ${m.min_version}`);
}
function assertImageMatches(imageFile, expectSha, expectSize) {
  if (!existsSync(imageFile)) die(`镜像不存在: ${imageFile}`);
  const buf = readFileSync(imageFile);
  const gotSha = sha256(buf);
  if (expectSha && gotSha !== expectSha) die(`镜像 sha256 不匹配：实际 ${gotSha}，期望 ${expectSha}`, 4);
  if (expectSize !== undefined && Number(expectSize) !== buf.length) die(`镜像 size 不匹配：实际 ${buf.length}，期望 ${expectSize}`, 4);
  // OpenWrt x86 的 .img.gz 末尾常有填充（gzip -t 会对 trailing garbage 报 rc=2）；node 的 gunzip 可正常解出完整镜像。
  let raw;
  try { raw = gunzipSync(buf); } catch (e) { die(`镜像 gzip 解压失败（不是完整镜像）：${e.message}`, 4); }
  if (raw.length < 32 * 1024 * 1024) die(`解压后镜像过小（${raw.length} B），疑似截断`, 4);
  return { size: buf.length, sha256: gotSha, rawSize: raw.length };
}

function keygen(a) {
  const dir = a['key-dir'] || '/data/dsh/home/kids-ota-batch2/keys';
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const privPath = path.join(dir, 'ota-test.key');
  const pubPath = path.join(dir, 'ota-test.pub');
  if ((existsSync(privPath) || existsSync(pubPath)) && a.force !== 'true') {
    die(`密钥已存在：${privPath} / ${pubPath}；如确需覆盖加 --force（测试密钥，禁止用于生产）`);
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  writeFileSync(privPath, privPem, { mode: 0o600 }); chmodSync(privPath, 0o600);
  writeFileSync(pubPath, pubPem, { mode: 0o644 });
  out('已生成测试 OTA 签名密钥对（仅测试；生产私钥必须离线/HSM）：');
  out(`  私钥: ${privPath} (0600)`);
  out(`  公钥: ${pubPath} (0644)`);
  out(`  公钥 SHA256(PEM) = ${pemFingerprint(pubPem)}  ← 应等于镜像内 /etc/kids-remote/ota.pub 的 sha256`);
}

function signTool(args) {
  try {
    return execFileSync(process.execPath, [SIGN_TOOL, ...args], { encoding: 'utf8' }).trim();
  } catch (e) {
    die(`sign-firmware-manifest.mjs 失败：${(e.stderr || e.message || '').toString().trim()}`, 5);
  }
}

function stage(a) {
  const image = need(a, 'image');
  const key = need(a, 'key');
  const pubkey = need(a, 'pubkey');
  const m = {
    version: need(a, 'version'),
    sha256: (a.sha256 || '').toLowerCase(),
    url: need(a, 'url'),
    model: a.model || 'kids-x86-64',
    min_version: a['min-version'] || '0',
  };
  const img = assertImageMatches(image);
  if (m.sha256 && m.sha256 !== img.sha256) die(`--sha256 与镜像实际不一致：实际 ${img.sha256}`);
  m.sha256 = img.sha256;
  validateCanonical(m);
  const payload = canonical(m);
  const priv = createPrivateKey(readFileSync(key));
  if (priv.asymmetricKeyType !== 'ed25519') die('私钥必须是 Ed25519');
  const sig = sign(null, Buffer.from(payload, 'utf8'), priv).toString('hex');
  // 交叉校验：用官方脚本再签一次，必须一致
  const sig2 = signTool(['sign', '--version', m.version, '--sha256', m.sha256, '--url', m.url, '--model', m.model, '--min-version', m.min_version, '--key', key]);
  if (sig !== sig2) die('签名实现与 scripts/sign-firmware-manifest.mjs 不一致（canonical 漂移）', 6);
  // 公钥自校验
  const pub = createPublicKey(readFileSync(pubkey));
  if (!verify(null, Buffer.from(payload, 'utf8'), pub, Buffer.from(sig, 'hex'))) die('公钥验签失败：公钥与私钥不配对', 6);
  const pubPem = readFileSync(pubkey, 'utf8');
  const outDir = a['out-dir'] || '/data/dsh/home/kids-ota-batch2/artifacts';
  mkdirSync(outDir, { recursive: true });
  const record = {
    version: m.version,
    model: m.model,
    size_bytes: img.size,
    sha256: m.sha256,
    url: m.url,
    release_notes: a['release-notes'] || 'batch2 OTA test',
    status: 'published',
    signature: sig,
    min_version: m.min_version,
    channel: a.channel || 'internal',
  };
  const signedManifest = {
    product: 'kids-cloud-ota',
    schema: 'kids.ota.signed-manifest/v1',
    version: m.version,
    sha256: m.sha256,
    size: img.size,
    url: m.url,
    model: m.model,
    min_version: m.min_version,
    signature: sig,
    signature_algorithm: 'ed25519',
    canonical: 'version\\nsha256\\nurl\\nmodel\\nmin_version\\n',
    public_key_sha256: pemFingerprint(pubPem),
    image_file: path.basename(image),
    generated_at: new Date().toISOString(),
  };
  const plan = {
    batch: 'batch2-ota',
    firmware_record: record,
    admin_api_steps: [
      'POST /api/admin/firmware  ← 新建时使用 firmware-record.json 字段（version/model/sha256/url/signature/min_version/channel）',
      '若固件记录已存在且 sha/size 需更正：admin PATCH 不支持改 sha256/size_bytes（仅 url/signature/min_version/channel），需重建记录或 DBA 修正（见 docs/27 §5）',
      'POST /api/admin/ota-jobs { firmware_id, target: { type: "devices", device_ids: ["KIDS-CLOUD01"] }, rollout_percent: 100 }',
      'POST /api/admin/ota-jobs/:id/execute  → 生成 ota_devices + command_jobs(ota.update)；需 ingest-worker 泵送或家长端 MQTT 发布 cmd',
    ],
    target_devices: ['KIDS-CLOUD01'],
    rollout_percent: 100,
    expected_manifest: {
      device_id: 'KIDS-CLOUD01', version: m.version, model: m.model, sha256: m.sha256,
      size: img.size, url: m.url, min_version: m.min_version, signature: sig,
    },
    acceptance: [
      'GET /api/device/ota/manifest (aud=ota 设备 JWT) → 200 且字段=expected_manifest',
      'Ed25519 验签 OK（公钥 ' + pubkey + '）',
      '设备 ota.check → ota.available；ota.update → 下载 sha256 一致 → sysupgrade → 重启版本=' + m.version,
      '负向：篡改 sha/url/model/min_version → 验签失败；降级（当前 1.3.2 拉 1.3.2）→ verify_rc_3',
    ],
  };
  const recPath = path.join(outDir, 'firmware-record.json');
  const manPath = path.join(outDir, 'signed-manifest.json');
  const planPath = path.join(outDir, 'release-plan.json');
  writeFileSync(recPath, JSON.stringify(record, null, 2) + '\n');
  writeFileSync(manPath, JSON.stringify(signedManifest, null, 2) + '\n');
  writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n');
  const v2 = signTool(['verify', '--version', m.version, '--sha256', m.sha256, '--url', m.url, '--model', m.model, '--min-version', m.min_version, '--signature', sig, '--pubkey', pubkey]);
  if (v2 !== 'OK') die(`官方验签脚本返回 ${v2}`, 6);
  out('OTA manifest 已签名（canonical 与路由器 ota.sh 一致，官方脚本交叉校验通过）：');
  out(`  image        : ${image}`);
  out(`  size / raw   : ${img.size} / ${img.rawSize}`);
  out(`  sha256       : ${m.sha256}`);
  out(`  version      : ${m.version}  model=${m.model}  min_version=${m.min_version}`);
  out(`  url          : ${m.url}`);
  out(`  signature    : ${sig}`);
  out(`  public key   : ${pubkey}  (SHA256(PEM)=${pemFingerprint(pubPem)})`);
  out(`  artifacts    : ${recPath}`);
  out(`                 ${manPath}`);
  out(`                 ${planPath}`);
}

function verifyCmd(a) {
  const m = {
    version: need(a, 'version'),
    sha256: need(a, 'sha256').toLowerCase(),
    url: need(a, 'url'),
    model: a.model || 'kids-x86-64',
    min_version: a['min-version'] || '0',
  };
  validateCanonical(m);
  const sig = need(a, 'signature');
  const pubPem = readFileSync(need(a, 'pubkey'), 'utf8');
  const ok = verify(null, Buffer.from(canonical(m), 'utf8'), createPublicKey(pubPem), Buffer.from(sig, 'hex'));
  // 官方脚本交叉校验
  const off = signTool(['verify', '--version', m.version, '--sha256', m.sha256, '--url', m.url, '--model', m.model, '--min-version', m.min_version, '--signature', sig, '--pubkey', need(a, 'pubkey')]);
  out(ok && off === 'OK' ? 'OK' : 'INVALID');
  if (!(ok && off === 'OK')) process.exitCode = 1;
}

function fingerprintCmd(a) {
  const pubPem = readFileSync(need(a, 'pubkey'), 'utf8');
  const key = createPublicKey(pubPem);
  out(`public_key_type = ${key.asymmetricKeyType}`);
  out(`sha256_pem      = ${pemFingerprint(pubPem)}`);
  out(`sha256_der      = ${sha256(key.export({ type: 'spki', format: 'der' }))}`);
}

function verifyImage(a) {
  const man = JSON.parse(readFileSync(need(a, 'manifest'), 'utf8'));
  const img = assertImageMatches(need(a, 'image'), man.sha256, man.size);
  out(`OK image=${path.basename(a.image)} size=${img.size} sha256=${img.sha256} raw=${img.rawSize}`);
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = parseArgs(rest);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    out('用法: node scripts/ota-batch2-kit.mjs keygen|stage|verify|fingerprint|verify-image [--help 见文件头注释]');
    return;
  }
  if (cmd === 'keygen') return keygen(a);
  if (cmd === 'stage') return stage(a);
  if (cmd === 'verify') return verifyCmd(a);
  if (cmd === 'fingerprint') return fingerprintCmd(a);
  if (cmd === 'verify-image') return verifyImage(a);
  die(`未知子命令: ${cmd}`);
}
main();
