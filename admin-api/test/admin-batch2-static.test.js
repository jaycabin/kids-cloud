/**
 * admin-batch2-static.test.js — 批次2 前端静态回归（A16/A19/A20），无 DOM 依赖。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { daysLeft, daysLeftText, daysLeftTone } from '../../admin-web/assets/pages.js';

const pagesSource = readFileSync(fileURLToPath(new URL('../../admin-web/assets/pages.js', import.meta.url)), 'utf8');

test('A20：daysLeft 对已过期返回负数（不足 24h 记 -1），不再显示“今天到期/剩 0 天”', () => {
  const hourAgo = new Date(Date.now() - 3600_000);
  assert.equal(daysLeft(hourAgo), -1);
  assert.equal(daysLeftText(hourAgo), '已过期 1 天');
  assert.equal(daysLeftTone(hourAgo), 'danger');

  const twoHalfDaysAgo = new Date(Date.now() - 2.5 * 86_400_000);
  assert.equal(daysLeft(twoHalfDaysAgo), -3);

  const nineHalfDaysAgo = new Date(Date.now() - 9.5 * 86_400_000);
  assert.equal(daysLeft(nineHalfDaysAgo), -10);
  assert.equal(daysLeftText(nineHalfDaysAgo), '已过期 10 天');

  const inTwoDays = new Date(Date.now() + 2.3 * 86_400_000);
  assert.equal(daysLeft(inTwoDays), 3);
  assert.equal(daysLeftText(inTwoDays), '剩余 3 天');
  assert.equal(daysLeft(null), null);
  assert.equal(daysLeftText(null), '—');
});

test('A20：服务到期列表对已过期行显示“已过期 N 天”（不再出现“剩余 -N 天”）', () => {
  assert.match(pagesSource, /row\.expired \|\| left < 0 \? `已过期 \$\{Math\.abs\(left\)\} 天`/);
});

test('A16：设备映射与 OTA 目标预览循环分页（page_size 上限 100，不再一次拉 200）', () => {
  assert.match(pagesSource, /async function fetchAllDeviceRows\(app, params = \{\}\) \{/);
  assert.match(pagesSource, /page_size: 100, \.\.\.params/);
  assert.match(pagesSource, /const rows = await fetchAllDeviceRows\(app\);\s*\n\s*for \(const row of rows\) map\.set/);
  assert.match(pagesSource, /activeDevices = await fetchAllDeviceRows\(app, \{ status: 'active' \}\)/);
  assert.doesNotMatch(pagesSource, /page_size: 200/);
});

test('A19：仪表盘趋势前端读取 data.trend（后端已补 14 天趋势）', () => {
  assert.match(pagesSource, /const trend = Array\.isArray\(data && data\.trend\) \? data\.trend : \[\]/);
});
