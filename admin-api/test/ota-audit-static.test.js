/**
 * ota-audit-static.test.js — A13/A14/A15 静态回归（无 DOM 依赖，防回退）。
 * A15（前端）：openOtaProgressModal 的刷新按钮 onSubmit 必须引用提升后的 renderProgress；
 * A13（后端）：仅 queued 可执行、行锁+事务；
 * A14（后端）：重试先 FOR UPDATE 认领并把 attempts+1，失败不重置。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const pagesSource = readFileSync(fileURLToPath(new URL('../../admin-web/assets/pages.js', import.meta.url)), 'utf8');
const routeSource = readFileSync(fileURLToPath(new URL('../src/routes/t50b.js', import.meta.url)), 'utf8');

function extractModalSource() {
  const start = pagesSource.indexOf('function openOtaProgressModal');
  const end = pagesSource.indexOf('// 6.6 APP 版本', start);
  assert.ok(start >= 0 && end > start, '未找到 openOtaProgressModal');
  return pagesSource.slice(start, end);
}

test('A15：OTA 进度弹窗“刷新”的 renderProgress 提升到 modal 作用域（onSubmit 可复用）', () => {
  const modalSource = extractModalSource();
  const hoistIndex = modalSource.indexOf('let renderProgress');
  const onSubmitIndex = modalSource.indexOf('onSubmit: async () => {');
  assert.ok(hoistIndex >= 0, 'renderProgress 必须以 let 提升到 openOtaProgressModal 作用域');
  assert.ok(hoistIndex < onSubmitIndex, 'renderProgress 提升声明必须早于 onSubmit');
  assert.match(modalSource, /onSubmit:\s*async\s*\(\)\s*=>\s*\{\s*await renderProgress\(\);/, 'onSubmit 刷新必须调用提升后的 renderProgress');
  assert.match(modalSource, /onMount:\s*\(\{\s*form\s*\}\)\s*=>\s*\{\s*renderProgress = async \(\) => \{/, 'onMount 必须给提升变量赋值（不能再用 const 局部遮蔽）');
  assert.doesNotMatch(modalSource, /onMount:\s*\(\{\s*form\s*\}\)\s*=>\s*\{\s*const renderProgress/, '回退：renderProgress 不得只在 onMount 内 const');
});

test('A13：OTA 仅 queued 可执行 + 行锁/同事务；前端仅 queued 显示执行按钮', () => {
  const start = routeSource.indexOf("app.post('/api/admin/ota-jobs/:id/execute'");
  const end = routeSource.indexOf("app.post('/api/admin/ota-jobs/:id/pause'", start);
  assert.ok(start >= 0 && end > start, '未找到 OTA execute 路由');
  const executeSource = routeSource.slice(start, end);
  assert.match(executeSource, /db\.withTransaction/, 'execute 必须在事务内生成命令/更新 job');
  assert.match(executeSource, /job\.status !== 'queued'/, '仅 queued 状态可执行');
  assert.match(executeSource, /FOR UPDATE OF j/, '必须对 ota_jobs 行加锁防并发重复执行');
  assert.match(executeSource, /ON CONFLICT \(job_id, device_id\) DO NOTHING/, 'ota_devices 需保留 ON CONFLICT');
  assert.match(pagesSource, /if \(canWrite && row\.status === 'queued'\) \{/, '前端仅 queued 显示“执行”按钮');
});

test('A14：命令重试先锁行认领 attempts+1，发布失败不清零', () => {
  const start = routeSource.indexOf("app.post('/api/admin/commands/:id/retry'");
  const end = routeSource.indexOf("// ---------------------------------------------------------------- OTA 执行器", start);
  assert.ok(start >= 0 && end > start, '未找到命令重试路由');
  const retrySource = routeSource.slice(start, end);
  assert.match(retrySource, /FOR UPDATE/, '重试必须先锁 command_jobs 行');
  assert.match(retrySource, /attempts = \$2/, '认领时写入 attempts+1');
  assert.doesNotMatch(retrySource, /CASE WHEN \$2 = 'sent' THEN attempts \+ 1 ELSE 0 END/, '回退：失败不得把 attempts 重置为 0');
  assert.match(retrySource, /status = 'pending'[\s\S]{0,200}attempts = \$2/, '先认领（pending + attempts）再发布');
});
