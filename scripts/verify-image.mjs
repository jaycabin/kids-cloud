#!/usr/bin/env node
/**
 * scripts/verify-image.mjs — 固件镜像 + manifest 本地校验器。
 *
 * 校验 `router-agent/build-image.sh` 产出的 `manifest.json`：
 *   1) 结构/字段（schema/kind/model/version/openwrt/git_sha/imagebuilder/packages/artifacts）；
 *   2) 每个产物的 sha256 + size 与文件逐字节一致；
 *   3) 可选 Ed25519 验签：manifest.json.sig 与每个产物 `<file>.sig`（base64 分离签名）。
 * 用途：CI 发布前自检、离线拷贝后复验、客服/售后核对包完整性。
 *
 * 用法：
 *   node scripts/verify-image.mjs --manifest dist/manifest.json [--dir dist] [--pubkey ed25519.pub.pem] \
 *        [--require-signature] [--json]
 * 退出码：0 通过；1 校验失败；2 用法/IO 错误。
 * 安全：只读取公钥/产物，不读取或打印私钥；私钥签名由 build-image.sh --sign 离线完成。
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FIRMWARE_MANIFEST_SCHEMA,
  loadPublicKey,
  readJson,
  sha256File,
  verifyFileDetached,
} from './release-manifest.mjs';

const MODEL_RE = /^[0-9A-Za-z._-]{1,32}$/;
const VERSION_RE = /^[0-9A-Za-z._-]{1,32}$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BOOTS = ['uefi', 'legacy', 'sysupgrade', 'factory', 'itb', 'both', 'unknown'];

export function verifyFirmwareManifest({ manifestPath, baseDir = null, pubkeyFile = null, requireSignature = false }) {
  const errors = [];
  const warnings = [];
  const { data, text } = readJson(manifestPath);
  const manifestDir = dirname(resolve(manifestPath));
  const dir = baseDir ? resolve(baseDir) : manifestDir;

  if (data?.schema !== FIRMWARE_MANIFEST_SCHEMA) errors.push(`schema 非 ${FIRMWARE_MANIFEST_SCHEMA}`);
  if (data?.kind !== 'firmware') errors.push('kind 非 firmware');
  for (const field of ['model', 'version', 'openwrt', 'build_id']) {
    if (typeof data?.[field] !== 'string' || data[field].length === 0) errors.push(`缺少字段 ${field}`);
  }
  if (!MODEL_RE.test(String(data?.model))) errors.push(`model 非法：${data?.model}`);
  if (!VERSION_RE.test(String(data?.version))) errors.push(`version 非法：${data?.version}`);
  if (!GIT_SHA_RE.test(String(data?.git_sha))) errors.push(`git_sha 非法（需 7-40 位小写 hex）：${data?.git_sha}`);
  if (!Array.isArray(data?.packages) || data.packages.length === 0) errors.push('packages 为空');
  if (data?.reproducible && typeof data.reproducible.source_date_epoch !== 'number') {
    errors.push('reproducible.source_date_epoch 必须是数字');
  }
  if (data?.imagebuilder) {
    if (!SHA256_RE.test(String(data.imagebuilder.sha256))) errors.push('imagebuilder.sha256 非法');
  } else {
    warnings.push('manifest 未记录 imagebuilder（无法追溯构建器）');
  }
  if (!Array.isArray(data?.artifacts) || data.artifacts.length === 0) {
    errors.push('artifacts 为空');
    return { ok: false, errors, warnings, manifest: data, bytes: Buffer.byteLength(text) };
  }

  let signatureVerified = null;
  let checked = 0;
  for (const artifact of data.artifacts) {
    if (typeof artifact?.file !== 'string' || artifact.file.includes('/')) {
      errors.push(`artifact.file 非法：${artifact?.file}`);
      continue;
    }
    if (!SHA256_RE.test(String(artifact.sha256))) errors.push(`artifact.sha256 非法：${artifact.file}`);
    if (!Number.isInteger(artifact.size) || artifact.size < 0) errors.push(`artifact.size 非法：${artifact.file}`);
    if (artifact.boot && !BOOTS.includes(artifact.boot)) errors.push(`artifact.boot 非法：${artifact.file}`);
    const file = join(dir, artifact.file);
    if (!existsSync(file)) {
      errors.push(`产物缺失：${artifact.file}`);
      continue;
    }
    const size = statSync(file).size;
    if (size !== artifact.size) errors.push(`size 不匹配：${artifact.file}（manifest=${artifact.size}，实际=${size}）`);
    if (sha256File(file) !== artifact.sha256) errors.push(`sha256 不匹配：${artifact.file}`);
    checked += 1;
    if (pubkeyFile) {
      const sigFile = `${file}.sig`;
      if (!existsSync(sigFile)) {
        if (requireSignature) errors.push(`产物缺少签名：${artifact.file}.sig`);
        else warnings.push(`产物未签名：${artifact.file}`);
      } else if (!verifyFileDetached(file, sigFile, loadPublicKey({ keyFile: pubkeyFile }))) {
        errors.push(`产物签名校验失败：${artifact.file}`);
      }
    }
  }

  const manifestSig = `${resolve(manifestPath)}.sig`;
  if (pubkeyFile) {
    if (!existsSync(manifestSig)) errors.push('缺少 manifest.json.sig');
    else {
      try {
        signatureVerified = verifyFileDetached(resolve(manifestPath), manifestSig, loadPublicKey({ keyFile: pubkeyFile }));
        if (!signatureVerified) errors.push('manifest Ed25519 签名校验失败');
      } catch (error) {
        errors.push(`manifest 验签异常：${error.message}`);
      }
    }
  } else if (requireSignature) {
    errors.push('要求签名校验但未提供 --pubkey（UNVERIFIED）');
  } else if (!data?.signing?.signed) {
    warnings.push('manifest 未签名（UNVERIFIED；生产发布必须离线签名）');
  }

  return { ok: errors.length === 0, errors, warnings, manifest: data, checked, signatureVerified, bytes: Buffer.byteLength(text) };
}

function usage() {
  console.log(`用法：node scripts/verify-image.mjs --manifest <manifest.json> [--dir <dir>] [--pubkey <ed25519-public.pem>] [--require-signature] [--json]

校验 build-image.sh 的 manifest.json：结构、产物 sha256/size、可选 Ed25519 验签。
退出码：0 通过；1 失败；2 用法错误。`);
}

export function main(argv = process.argv.slice(2)) {
  const opts = { manifest: null, dir: null, pubkey: null, requireSignature: false, json: false };
  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      const next = () => {
        i += 1;
        if (i >= argv.length) throw new Error(`参数 ${arg} 缺少值`);
        return argv[i];
      };
      if (arg === '--manifest') opts.manifest = next();
      else if (arg === '--dir') opts.dir = next();
      else if (arg === '--pubkey') opts.pubkey = next();
      else if (arg === '--require-signature') opts.requireSignature = true;
      else if (arg === '--json') opts.json = true;
      else if (arg === '-h' || arg === '--help') { usage(); return 0; }
      else throw new Error(`未知参数：${arg}`);
    }
    if (!opts.manifest) throw new Error('需要 --manifest');
    const result = verifyFirmwareManifest({
      manifestPath: opts.manifest,
      baseDir: opts.dir,
      pubkeyFile: opts.pubkey,
      requireSignature: opts.requireSignature,
    });
    if (opts.json) {
      console.log(JSON.stringify({
        ok: result.ok,
        errors: result.errors,
        warnings: result.warnings,
        artifacts_checked: result.checked ?? 0,
        signature_verified: result.signatureVerified,
      }, null, 2));
    } else {
      for (const warning of result.warnings) console.warn(`[verify-image] WARN: ${warning}`);
      for (const error of result.errors) console.error(`[verify-image] ERROR: ${error}`);
      console.log(`[verify-image] ${result.ok ? '✅ PASS' : '❌ FAIL'}：${result.checked ?? 0} 个产物 sha256/size 校验完成${result.signatureVerified ? '，Ed25519 签名已验证' : ''}`);
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`[verify-image][ERROR] ${error.message}`);
    return 2;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(main());
