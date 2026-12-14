#!/usr/bin/env node
/**
 * check-release-identity.mjs — 出货前身份门禁（M2）
 * 读取固件 manifest.json：禁止把固定 device_id 的 test-only 镜像当量产发布。
 * 用法：node scripts/check-release-identity.mjs --manifest path/to/manifest.json
 *       node scripts/check-release-identity.mjs --dir deliverables/firmware-release
 * 退出：0 可发布；1 存在测试镜像/缺身份字段；2 用法错误。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
const args = process.argv.slice(2);
let manifest = ''; let dir = ''; let allowTest = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--manifest') manifest = args[++i] || '';
  else if (a === '--dir') dir = args[++i] || '';
  else if (a === '--allow-test') allowTest = true;
  else if (a === '-h' || a === '--help') { console.log('用法：--manifest <file> | --dir <dir> [--allow-test]'); process.exit(0); }
  else { console.error(`未知参数：${a}`); process.exit(2); }
}
if (!manifest && !dir) { console.error('需要 --manifest 或 --dir'); process.exit(2); }
const files = [];
if (manifest) files.push(resolve(manifest));
if (dir) {
  const d = resolve(dir);
  for (const name of readdirSync(d)) {
    const p = join(d, name); if (statSync(p).isFile() && name.endsWith('manifest.json')) files.push(p);
  }
}
if (!files.length) { console.error('未找到 manifest.json'); process.exit(1); }
let bad = 0;
for (const file of files) {
  let m;
  try { m = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { console.error(`FAIL 读取失败 ${file}: ${e.message}`); bad++; continue; }
  const id = m.device_identity;
  if (!id || typeof id !== 'object') { console.error(`FAIL 缺少 device_identity（旧构建不可按新门禁出货）：${file}`); bad++; continue; }
  if (id.test_only === true || id.fixed_device_id || id.mode === 'fixed-test-only') {
    if (allowTest) console.warn(`WARN test-only 镜像（允许但不得出货）：${file} device_id=${id.fixed_device_id || '?'}`);
    else { console.error(`FAIL 固定 device_id 测试镜像不得出货：${file} device_id=${id.fixed_device_id || '?'}`); bad++; }
    continue;
  }
  if (id.mode !== 'per-device-first-boot') { console.error(`FAIL 未知身份模式 ${id.mode}：${file}`); bad++; continue; }
  console.log(`OK 量产身份模式（首启按 MAC 生成）：${file}`);
}
process.exit(bad ? 1 : 0);
