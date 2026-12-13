#!/usr/bin/env node
/**
 * scripts/sign-firmware-manifest.mjs — 固件 OTA manifest 离线 Ed25519 签名/验签工具
 *
 * 与 router-agent/files/usr/lib/kids-remote/ota.sh 的 canonical 完全一致：
 *   version + "\n" + sha256 + "\n" + url + "\n" + model + "\n" + (min_version || "0") + "\n"
 *
 * 用法（私钥只从文件/环境读取，绝不打印/入库）：
 *   node scripts/sign-firmware-manifest.mjs sign \
 *     --version 1.3.1 --sha256 <64hex> --url https://firmware.example/1.3.1.img.gz \
 *     --model all --min-version 1.3.0 --key /secure/ed25519.pem
 *   node scripts/sign-firmware-manifest.mjs verify --... --signature <base64> --pubkey /etc/kids-remote/ota.pub
 *   node scripts/sign-firmware-manifest.mjs canonical --...
 *
 * 输出：signature 为 **hex**（路由器 ota.sh 用 ota_hex2bin → openssl pkeyutl -verify；与 base64 不同）。
 * 签名后把 signature 填入商家后台「新建固件」；不要把私钥放仓库/CI 日志。
 */

import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { out[name] = next; i += 1; } else { out[name] = 'true'; }
  }
  return out;
}

function requireField(args, name) {
  const value = String(args[name] ?? '').trim();
  if (!value) throw new Error(`missing --${name}`);
  return value;
}

function canonical(args) {
  const version = requireField(args, 'version');
  const sha256 = requireField(args, 'sha256').toLowerCase();
  const url = requireField(args, 'url');
  const model = String(args.model ?? 'all').trim() || 'all';
  const minVersion = String(args['min-version'] ?? '0').trim() || '0';
  if (!/^[0-9A-Za-z._-]{1,32}$/.test(version)) throw new Error('invalid --version');
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('invalid --sha256 (64 hex)');
  if (!/^https:\/\/\S+$/i.test(url)) throw new Error('--url must be https://');
  if (!/^[0-9A-Za-z._-]{1,32}$/.test(model)) throw new Error('invalid --model');
  if (!/^[0-9A-Za-z._-]{1,32}$/.test(minVersion)) throw new Error('invalid --min-version');
  return `${version}\n${sha256}\n${url}\n${model}\n${minVersion}\n`;
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const payload = canonical(args);
  if (command === 'canonical') {
    process.stdout.write(payload);
    return;
  }
  if (command === 'sign') {
    const keyPath = requireField(args, 'key');
    const privateKey = createPrivateKey(readFileSync(keyPath));
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('private key must be Ed25519');
    const signature = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('hex');
    process.stdout.write(`${signature}\n`);
    return;
  }
  if (command === 'verify') {
    const pubPath = requireField(args, 'pubkey');
    const signatureRaw = requireField(args, 'signature');
    const publicKey = createPublicKey(readFileSync(pubPath));
    const sigBytes = /^[0-9a-f]{128}$/i.test(signatureRaw) ? Buffer.from(signatureRaw, 'hex') : Buffer.from(signatureRaw, 'base64');
    const ok = verify(null, Buffer.from(payload, 'utf8'), publicKey, sigBytes);
    process.stdout.write(ok ? 'OK\n' : 'INVALID\n');
    if (!ok) process.exitCode = 1;
    return;
  }
  throw new Error('usage: sign-firmware-manifest.mjs sign|verify|canonical --version ...');
}

try {
  main();
} catch (error) {
  process.stderr.write(`[sign-firmware-manifest] ${error.message}\n`);
  process.exitCode = 1;
}
