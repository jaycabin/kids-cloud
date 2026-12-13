#!/usr/bin/env node
/**
 * scripts/release-manifest.mjs — 发布清单（release manifest）生成/签名/校验。
 *
 * 定位：把 CI/本地构建产物（固件 build-image manifest、APK、ipk）汇总成**唯一发布清单**，
 *       供固件 manifest-pull（设备）、`GET /api/app/version`（APP）、下载页/客服使用。
 * 安全：Ed25519 私钥只从 `--sign-key <绝对路径>` 或环境变量 `RELEASE_SIGNING_KEY`（PEM 文本）读取；
 *       **绝不写入仓库/日志/清单**；密钥文件权限建议 600 且不放在仓库内。
 * 不依赖第三方包（Node >= 20），可在本机/CI 无网络运行。
 *
 * 用法（详见 --help）：
 *   node scripts/release-manifest.mjs build --kind all --input dist --out dist/manifest.json \
 *        --version v1.0.0 --channel stable --url-base https://firmware.example.com/releases \
 *        --app-version 1.1.0 --app-version-code 11 [--sign-key /secure/path/ed25519.pem] [--checksums]
 *   node scripts/release-manifest.mjs sign   --manifest dist/manifest.json --key /secure/path/ed25519.pem
 *   node scripts/release-manifest.mjs verify --manifest dist/manifest.json [--pubkey ed25519.pub.pem] [--dir dist]
 *
 * 退出码：0 成功；1 校验/签名失败；2 用法或环境错误。
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIRMWARE_MANIFEST_SCHEMA = 'kids.firmware.manifest/v1';
export const RELEASE_MANIFEST_SCHEMA = 'kids.release.manifest/v1';
const MODEL_RE = /^[0-9A-Za-z._-]{1,32}$/;
const VERSION_RE = /^[0-9A-Za-z._-]{1,32}$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const CHANNELS = ['stable', 'beta', 'canary'];

// ---------------------------------------------------------------------------
// 通用工具（verify-image.mjs 也会 import 这些）
// ---------------------------------------------------------------------------
export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function readJson(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`无法读取 ${file}: ${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`JSON 解析失败 ${file}: ${error.message}`);
  }
  return { data, text };
}

export function writeJson(file, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  writeFileSync(file, text);
  return text;
}

function publicKeyFingerprint(publicKey) {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

/** 从 PEM 文件/文本加载 Ed25519 私钥；key 内容绝不打印。 */
export function loadPrivateKey({ keyFile = null, keyText = null } = {}) {
  const pem = keyText ?? readFileSync(keyFile, 'utf8');
  const privateKey = createPrivateKey({ key: pem, format: 'pem' });
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`签名密钥必须是 Ed25519（当前 ${privateKey.asymmetricKeyType}）`);
  }
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey, keyId: publicKeyFingerprint(publicKey).slice(0, 16) };
}

/** 从 PEM 文件/文本加载 Ed25519 公钥（PKCS8/SPKI 均可）。 */
export function loadPublicKey({ keyFile = null, keyText = null } = {}) {
  const pem = keyText ?? readFileSync(keyFile, 'utf8');
  const publicKey = createPublicKey({ key: pem, format: 'pem' });
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`验签公钥必须是 Ed25519（当前 ${publicKey.asymmetricKeyType}）`);
  }
  return publicKey;
}

/** 对文件做 Ed25519 分离签名，返回 base64（单行 + 换行）。 */
export function signFileDetached(file, privateKey) {
  const signature = sign(null, readFileSync(file), privateKey);
  return `${signature.toString('base64')}\n`;
}

/** 校验文件上的 Ed25519 分离签名（sigFile 内容为 base64）。 */
export function verifyFileDetached(file, signatureFile, publicKey) {
  const raw = readFileSync(signatureFile, 'utf8').trim();
  const signature = Buffer.from(raw, 'base64');
  if (signature.length !== 64) throw new Error(`签名长度非 64 字节：${signature.length}`);
  return verify(null, readFileSync(file), publicKey, signature);
}

function fileInfo(file) {
  const stat = statSync(file);
  return { file: basename(file), size: stat.size, sha256: sha256File(file) };
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

function firmwareBoot(file) {
  const name = basename(file).toLowerCase();
  if (/-efi|\.efi\./.test(name)) return 'uefi';
  if (/combined\.img|\.img(\.gz)?$/.test(name)) return 'legacy';
  if (/sysupgrade/.test(name)) return 'sysupgrade';
  if (/factory/.test(name)) return 'factory';
  if (/\.itb$/.test(name)) return 'itb';
  return 'unknown';
}

function urlFor(base, ...parts) {
  if (!base) return null;
  const cleaned = parts.map((part) => String(part).replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
  return `${base.replace(/\/+$/, '')}/${cleaned}`;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------
function parseBuildArgs(argv) {
  const opts = {
    kind: 'all',
    inputs: [],
    out: null,
    version: null,
    gitSha: null,
    openwrt: null,
    channel: 'stable',
    urlBase: null,
    signKey: null,
    keyId: null,
    checksums: false,
    generatedAt: null,
    appVersion: null,
    appVersionCode: null,
    minSdk: 24,
    appSignerSha256: null,
    minVersion: null,
    model: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`参数 ${arg} 缺少值`);
      return argv[i];
    };
    switch (arg) {
      case '--kind': opts.kind = next(); break;
      case '--input': opts.inputs.push(next()); break;
      case '--out': opts.out = next(); break;
      case '--version': opts.version = next(); break;
      case '--git-sha': opts.gitSha = next(); break;
      case '--openwrt': opts.openwrt = next(); break;
      case '--channel': opts.channel = next(); break;
      case '--url-base': opts.urlBase = next(); break;
      case '--sign-key': opts.signKey = next(); break;
      case '--key-id': opts.keyId = next(); break;
      case '--checksums': opts.checksums = true; break;
      case '--generated-at': opts.generatedAt = next(); break;
      case '--app-version': opts.appVersion = next(); break;
      case '--app-version-code': opts.appVersionCode = Number(next()); break;
      case '--min-sdk': opts.minSdk = Number(next()); break;
      case '--app-signer-sha256': opts.appSignerSha256 = next(); break;
      case '--min-version': opts.minVersion = next(); break;
      case '--model': opts.model = next(); break;
      case '--json': opts.json = true; break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  if (!['firmware', 'app', 'ipk', 'all'].includes(opts.kind)) throw new Error(`--kind 仅支持 firmware|app|ipk|all`);
  if (!CHANNELS.includes(opts.channel)) throw new Error(`--channel 仅支持 ${CHANNELS.join('|')}`);
  if (opts.inputs.length === 0) opts.inputs.push('dist');
  if (!opts.out) opts.out = join(opts.inputs[0], 'manifest.json');
  if (opts.version) assert(VERSION_RE.test(opts.version), '--version 非法（1-32 位 [0-9A-Za-z._-]）');
  if (opts.gitSha) assert(GIT_SHA_RE.test(opts.gitSha), '--git-sha 非法（7-40 位小写 hex）');
  if (opts.appSignerSha256) assert(SHA256_RE.test(opts.appSignerSha256), '--app-signer-sha256 必须是 64 位 hex');
  return opts;
}

function collectFirmware(opts) {
  const items = [];
  for (const input of opts.inputs) {
    if (!existsSync(input)) throw new Error(`输入目录不存在：${input}`);
    for (const file of walkFiles(input)) {
      if (!file.endsWith('.json')) continue;
      const { data } = readJson(file);
      if (data?.schema !== FIRMWARE_MANIFEST_SCHEMA || data.kind !== 'firmware') continue;
      const model = opts.model ?? data.model;
      assert(MODEL_RE.test(String(model)), `固件 manifest model 非法：${model}`);
      assert(Array.isArray(data.artifacts) && data.artifacts.length > 0, `${file} 无 artifacts`);
      for (const artifact of data.artifacts) {
        const filePath = join(dirname(file), artifact.file);
        assert(existsSync(filePath), `固件产物缺失：${filePath}`);
        const info = fileInfo(filePath);
        assert(info.sha256 === artifact.sha256, `固件 sha256 不匹配：${artifact.file}`);
        items.push({
          type: 'firmware',
          model,
          version: data.version,
          openwrt: data.openwrt ?? opts.openwrt ?? null,
          arch: data.arch ?? null,
          target: data.target ?? null,
          profile: data.profile ?? null,
          boot: artifact.boot ?? firmwareBoot(artifact.file),
          file: artifact.file,
          size: info.size,
          sha256: info.sha256,
          signature_file: existsSync(`${filePath}.sig`) ? `${artifact.file}.sig` : null,
          min_version: opts.minVersion ?? data.version,
          channel: opts.channel,
          url: urlFor(opts.urlBase, 'firmware', model, data.version, artifact.file),
        });
      }
    }
  }
  if (items.length === 0 && opts.kind !== 'firmware') return items;
  if (items.length === 0) {
    // 允许直接扫描裸镜像（本地 mock/手工目录），但必须显式 --model/--openwrt/--version
    for (const input of opts.inputs) {
      for (const file of walkFiles(input)) {
        if (!/\.(img|img\.gz|bin|itb|tar\.gz)$/i.test(basename(file))) continue;
        assert(opts.model && MODEL_RE.test(opts.model), '裸固件目录必须显式 --model（1-32 位 [0-9A-Za-z._-]）');
        assert(opts.version, '裸固件目录必须显式 --version');
        const info = fileInfo(file);
        items.push({
          type: 'firmware',
          model: opts.model,
          version: opts.version,
          openwrt: opts.openwrt ?? null,
          arch: null,
          target: null,
          profile: null,
          boot: firmwareBoot(file),
          file: info.file,
          size: info.size,
          sha256: info.sha256,
          signature_file: null,
          min_version: opts.minVersion ?? opts.version,
          channel: opts.channel,
          url: urlFor(opts.urlBase, 'firmware', opts.model, opts.version, info.file),
        });
      }
    }
  }
  return items;
}

function collectApp(opts) {
  const apks = [];
  for (const input of opts.inputs) {
    for (const file of walkFiles(input)) {
      if (!file.toLowerCase().endsWith('.apk')) continue;
      if (/debug|demo/i.test(basename(file))) continue; // debug/demo 不进入正式发布清单
      apks.push(file);
    }
  }
  if (apks.length === 0) return [];
  assert(opts.appVersion && VERSION_RE.test(opts.appVersion), 'APK 发布必须显式 --app-version');
  assert(Number.isInteger(opts.appVersionCode) && opts.appVersionCode > 0, 'APK 发布必须显式 --app-version-code（整数 >0）');
  return apks.map((file) => {
    const info = fileInfo(file);
    return {
      type: 'app',
      platform: 'android',
      version: opts.appVersion,
      version_code: opts.appVersionCode,
      min_sdk: opts.minSdk,
      file: info.file,
      size: info.size,
      sha256: info.sha256,
      signer_sha256: opts.appSignerSha256,
      channel: opts.channel,
      url: urlFor(opts.urlBase, 'app', opts.channel, info.file),
    };
  });
}

function collectIpk(opts) {
  const items = [];
  for (const input of opts.inputs) {
    for (const file of walkFiles(input)) {
      if (!file.endsWith('.ipk')) continue;
      const info = fileInfo(file);
      const match = basename(file).match(/^(.+?)_([0-9][0-9A-Za-z.~+_-]*?)(?:-[0-9]+)?_(?:all|[a-z0-9_]+)\.ipk$/);
      items.push({
        type: 'ipk',
        package: match?.[1] ?? basename(file),
        version: match?.[2] ?? opts.version ?? null,
        arch: 'all',
        file: info.file,
        size: info.size,
        sha256: info.sha256,
        channel: opts.channel,
        url: urlFor(opts.urlBase, 'ipk', info.file),
      });
    }
  }
  return items;
}

export function buildManifest(opts) {
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  let items = [];
  if (opts.kind === 'firmware' || opts.kind === 'all') items.push(...collectFirmware(opts));
  if (opts.kind === 'app' || opts.kind === 'all') items.push(...collectApp(opts));
  if (opts.kind === 'ipk' || opts.kind === 'all') items.push(...collectIpk(opts));
  if (items.length === 0) throw new Error('没有收集到任何发布物（目录/参数不匹配）');
  items = items.sort((a, b) => `${a.type}:${a.model ?? ''}:${a.file}`.localeCompare(`${b.type}:${b.model ?? ''}:${b.file}`));
  const manifest = {
    schema: RELEASE_MANIFEST_SCHEMA,
    kind: opts.kind,
    generated_at: generatedAt,
    channel: opts.channel,
    release: {
      version: opts.version ?? 'unversioned',
      git_sha: opts.gitSha ?? null,
      openwrt: opts.openwrt ?? null,
      created_by: process.env.GITHUB_WORKFLOW ? 'github-actions' : 'local',
    },
    items,
    signing: { algorithm: 'ed25519', key_id: opts.keyId ?? null, signed: false, manifest_sig: null },
  };
  return manifest;
}

function cmdBuild(argv) {
  const opts = parseBuildArgs(argv);
  const manifest = buildManifest(opts);
  const out = resolve(opts.out);
  const keyFile = opts.signKey ?? null;
  const envKey = process.env.RELEASE_SIGNING_KEY || null;
  if (keyFile || envKey) {
    const loaded = loadPrivateKey(keyFile ? { keyFile } : { keyText: envKey });
    manifest.signing.key_id = opts.keyId ?? loaded.keyId;
    manifest.signing.signed = true;
    manifest.signing.manifest_sig = `${basename(out)}.sig`;
    writeJson(out, manifest);
    writeFileSync(`${out}.sig`, signFileDetached(out, loaded.privateKey), { mode: 0o644 });
  } else {
    writeJson(out, manifest);
  }
  if (opts.checksums) {
    const lines = manifest.items.map((item) => `${item.sha256}  ${item.file}`);
    lines.push(`${sha256File(out)}  ${basename(out)}`);
    writeFileSync(join(dirname(out), 'SHA256SUMS'), `${lines.join('\n')}\n`);
  }
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, out, items: manifest.items.length, signed: manifest.signing.signed, key_id: manifest.signing.key_id }, null, 2));
  } else {
    console.log(`[release-manifest] ✅ ${out}（${manifest.items.length} 个发布物，signed=${manifest.signing.signed}${manifest.signing.key_id ? `, key_id=${manifest.signing.key_id}` : ''}）`);
    for (const item of manifest.items) console.log(`  - ${item.type}/${item.model ?? item.platform ?? ''} ${item.file} sha256=${item.sha256.slice(0, 12)}… url=${item.url ?? '(未配置 --url-base)'}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// sign：对已有 manifest 补签（发布流水线 sign job 用）
// ---------------------------------------------------------------------------
function cmdSign(argv) {
  const opts = { manifest: null, key: null, keyId: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`参数 ${arg} 缺少值`);
      return argv[i];
    };
    if (arg === '--manifest') opts.manifest = next();
    else if (arg === '--key') opts.key = next();
    else if (arg === '--key-id') opts.keyId = next();
    else if (arg === '--out') opts.out = next();
    else throw new Error(`未知参数：${arg}`);
  }
  if (!opts.manifest) throw new Error('sign 需要 --manifest');
  const envKey = process.env.RELEASE_SIGNING_KEY || null;
  if (!opts.key && !envKey) throw new Error('sign 需要 --key <离线私钥> 或 RELEASE_SIGNING_KEY');
  const manifestPath = resolve(opts.manifest);
  const { data } = readJson(manifestPath);
  assert(data.schema === RELEASE_MANIFEST_SCHEMA, '不是有效的 release manifest');
  const loaded = loadPrivateKey(opts.key ? { keyFile: opts.key } : { keyText: envKey });
  data.signing = { algorithm: 'ed25519', key_id: opts.keyId ?? loaded.keyId, signed: true, manifest_sig: `${basename(manifestPath)}.sig` };
  writeJson(manifestPath, data);
  const sigPath = opts.out ?? `${manifestPath}.sig`;
  writeFileSync(sigPath, signFileDetached(manifestPath, loaded.privateKey), { mode: 0o644 });
  console.log(`[release-manifest] ✅ 已签名 ${manifestPath} -> ${sigPath}（key_id=${data.signing.key_id}）`);
  return 0;
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------
export function verifyManifest({ manifestPath, pubkeyFile = null, baseDir = null, requireSignature = false }) {
  const errors = [];
  const warnings = [];
  const { data, text } = readJson(manifestPath);
  const manifestDir = dirname(resolve(manifestPath));
  if (data?.schema !== RELEASE_MANIFEST_SCHEMA) errors.push(`schema 非 ${RELEASE_MANIFEST_SCHEMA}`);
  if (!Array.isArray(data.items) || data.items.length === 0) errors.push('items 为空');
  if (!CHANNELS.includes(data.channel)) errors.push(`channel 非法：${data.channel}`);
  const dir = baseDir ? resolve(baseDir) : manifestDir;
  for (const item of data.items ?? []) {
    const file = isAbsolute(item.file) ? item.file : join(dir, item.file);
    if (!existsSync(file)) {
      errors.push(`产物缺失：${item.file}`);
      continue;
    }
    const info = fileInfo(file);
    if (info.sha256 !== item.sha256) errors.push(`sha256 不匹配：${item.file}`);
    if (info.size !== item.size) errors.push(`size 不匹配：${item.file}`);
    if (!SHA256_RE.test(String(item.sha256))) errors.push(`sha256 格式非法：${item.file}`);
    if (item.url && !/^https:\/\//.test(item.url)) warnings.push(`url 非 HTTPS：${item.file}`);
    if (item.type === 'firmware') {
      if (!MODEL_RE.test(String(item.model))) errors.push(`固件 model 非法：${item.file}`);
      if (!VERSION_RE.test(String(item.version))) errors.push(`固件 version 非法：${item.file}`);
      if (!['uefi', 'legacy', 'sysupgrade', 'factory', 'itb', 'unknown'].includes(item.boot)) errors.push(`boot 非法：${item.file}`);
    }
    if (item.type === 'app') {
      if (!Number.isInteger(item.version_code) || item.version_code <= 0) errors.push(`APP version_code 非法：${item.file}`);
    }
    if (item.signature_file && pubkeyFile) {
      const sigFile = join(dir, item.signature_file);
      if (!existsSync(sigFile)) errors.push(`签名文件缺失：${item.signature_file}`);
      else if (!verifyFileDetached(file, sigFile, loadPublicKey({ keyFile: pubkeyFile }))) errors.push(`产物签名校验失败：${item.file}`);
    }
  }
  let signatureVerified = null;
  const sigPath = `${manifestPath}.sig`;
  if (pubkeyFile) {
    if (!existsSync(sigPath)) errors.push('manifest 签名文件缺失');
    else {
      try {
        signatureVerified = verifyFileDetached(manifestPath, sigPath, loadPublicKey({ keyFile: pubkeyFile }));
        if (!signatureVerified) errors.push('manifest Ed25519 签名校验失败');
      } catch (error) {
        errors.push(`manifest 验签异常：${error.message}`);
      }
    }
  } else if (requireSignature) {
    errors.push('要求签名但未提供 --pubkey（UNVERIFIED）');
  } else if (!data.signing?.signed) {
    warnings.push('manifest 未签名（UNVERIFIED；CI 需受保护签名环境）');
  }
  return { ok: errors.length === 0, errors, warnings, manifest: data, signatureVerified, bytes: Buffer.byteLength(text) };
}

function cmdVerify(argv) {
  const opts = { manifest: null, pubkey: null, dir: null, requireSignature: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`参数 ${arg} 缺少值`);
      return argv[i];
    };
    if (arg === '--manifest') opts.manifest = next();
    else if (arg === '--pubkey') opts.pubkey = next();
    else if (arg === '--dir') opts.dir = next();
    else if (arg === '--require-signature') opts.requireSignature = true;
    else if (arg === '--json') opts.json = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if (!opts.manifest) throw new Error('verify 需要 --manifest');
  const result = verifyManifest({ manifestPath: opts.manifest, pubkeyFile: opts.pubkey, baseDir: opts.dir, requireSignature: opts.requireSignature });
  if (opts.json) {
    console.log(JSON.stringify({ ok: result.ok, errors: result.errors, warnings: result.warnings, signature_verified: result.signatureVerified, items: result.manifest.items?.length ?? 0 }, null, 2));
  } else {
    for (const warning of result.warnings) console.warn(`[release-manifest] WARN: ${warning}`);
    for (const error of result.errors) console.error(`[release-manifest] ERROR: ${error}`);
    console.log(`[release-manifest] ${result.ok ? '✅ PASS' : '❌ FAIL'}：${result.manifest.items?.length ?? 0} 个发布物，sha256 校验完成${result.signatureVerified ? '，Ed25519 签名已验证' : ''}`);
  }
  return result.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const USAGE = `用法：
  node scripts/release-manifest.mjs build --input <dir> [--input <dir>...] --out <manifest.json> [选项]
  node scripts/release-manifest.mjs sign   --manifest <manifest.json> --key <ed25519-private.pem> [--out <sig>]
  node scripts/release-manifest.mjs verify --manifest <manifest.json> [--pubkey <ed25519-public.pem>] [--dir <base>] [--json]
build 选项：
  --kind firmware|app|ipk|all  --version <v> --git-sha <sha> --openwrt <v> --channel stable|beta|canary
  --url-base <https://firmware.example.com/releases> --model <m> --min-version <v>
  --app-version <v> --app-version-code <n> --min-sdk <n> --app-signer-sha256 <hex>
  --sign-key <ed25519-private.pem>（或环境变量 RELEASE_SIGNING_KEY） --key-id <label> --checksums --json
安全：私钥不得放入仓库/CI 日志；生产签名必须在受保护 Environment/自托管 runner 或 HSM 中执行。`;

export function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  try {
    if (!command || command === '-h' || command === '--help' || command === 'help') {
      console.log(USAGE);
      return 0;
    }
    if (command === 'build') return cmdBuild(argv.slice(1));
    if (command === 'sign') return cmdSign(argv.slice(1));
    if (command === 'verify') return cmdVerify(argv.slice(1));
    console.error(`未知命令：${command}\n${USAGE}`);
    return 2;
  } catch (error) {
    console.error(`[release-manifest][ERROR] ${error.message}`);
    return 2;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(main());
