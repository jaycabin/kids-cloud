#!/usr/bin/env node
/**
 * tests/admin/contract-check.mjs — 商家后台静态契约检查（契约 docs/14 §9.4）。
 *
 * 无网络、无依赖、只读；检查：
 *   1. admin-api 文件/SQL 表/索引齐全且幂等；
 *   2. §5 API 路由（方法+路径）全部实现；
 *   3. admin-web 消费的 /api/admin/* 路径全部存在于后端（前后端契约一致），页面 hash 路由与关键文案齐全；
 *   4. 安全基线：cookie HttpOnly/SameSite=Strict、CSRF、ADMIN_JWT_SECRET 必填、无硬编码密钥/默认密码、
 *      前端不把会话写 localStorage/sessionStorage、seed 默认密码有警告；
 *   5. 启动/静态托管/错误格式/健康检查存在。
 *
 * 用法：node tests/admin/contract-check.mjs   （exit 0 = 全过；1 = 有 FAIL）
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ADMIN_API = path.join(REPO_ROOT, 'admin-api');
const ADMIN_WEB = path.join(REPO_ROOT, 'admin-web');
const results = [];

function pass(name, detail = '') {
  results.push({ ok: true, name, detail });
  console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
}
function fail(name, detail = '') {
  results.push({ ok: false, name, detail });
  console.log(`FAIL  ${name}${detail ? `  (${detail})` : ''}`);
}
function skip(name, detail = '') {
  results.push({ ok: true, skipped: true, name, detail });
  console.log(`SKIP  ${name}${detail ? `  (${detail})` : ''}`);
}
function check(name, condition, detail = '') {
  if (condition) pass(name, detail);
  else fail(name, detail);
  return Boolean(condition);
}

function read(file) {
  return readFileSync(file, 'utf8');
}

function fsReadSafe(file) {
  try {
    return existsSync(file) ? read(file) : '';
  } catch {
    return '';
  }
}

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (entry === 'node_modules' || entry === '.git') continue;
      walkFiles(full, predicate, out);
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1) 后端文件 / SQL
// ---------------------------------------------------------------------------
console.log('== admin-api 交付物 ==');
for (const relative of [
  'package.json',
  'sql/001_admin.sql',
  'sql/002_v15.sql',
  'scripts/seed.mjs',
  'src/app.js',
  'src/index.js',
  'src/config.js',
  'src/db.js',
  'src/auth.js',
  'src/policy.js',
  'src/audit.js',
  'src/commands.js',
  'src/routes/auth.js',
  'src/routes/dashboard.js',
  'src/routes/devices.js',
  'src/routes/families.js',
  'src/routes/orders.js',
  'src/routes/activation-codes.js',
  'src/routes/service.js',
  'src/routes/alerts.js',
  'src/routes/audit.js',
  'src/routes/operators.js',
  'src/routes/health.js',
  'src/pglite.js',
  'src/seed.js',
  'scripts/dev.mjs',
  'README.md',
]) {
  check(`存在 admin-api/${relative}`, existsSync(path.join(ADMIN_API, relative)));
}

const pkg = JSON.parse(read(ADMIN_API + '/package.json'));
const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
for (const name of ['fastify', 'pg', '@node-rs/argon2', 'jsonwebtoken', 'zod', 'pino', '@electric-sql/pglite']) {
  check(`依赖声明 ${name}`, Boolean(deps[name]), deps[name] ?? 'missing');
}
check('test 脚本存在', typeof pkg.scripts?.test === 'string', pkg.scripts?.test ?? '');
for (const script of ['dev', 'seed', 'seed:local', 'start']) {
  check(`npm 脚本 ${script} 存在`, typeof pkg.scripts?.[script] === 'string', pkg.scripts?.[script] ?? '');
}

const sql = read(ADMIN_API + '/sql/001_admin.sql');
for (const table of ['admins', 'orders', 'activation_codes', 'families_service', 'renewals', 'devices_admin_meta', 'alerts', 'admin_audit']) {
  check(`SQL 包含表 ${table}`, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`).test(sql));
}
check('SQL 幂等（CREATE INDEX IF NOT EXISTS）', /CREATE INDEX IF NOT EXISTS/.test(sql));

const v15sqlPath = ADMIN_API + '/sql/002_v15.sql';
check('存在 V1.5 SQL 002_v15.sql', existsSync(v15sqlPath));
const v15sql = existsSync(v15sqlPath) ? read(v15sqlPath) : '';
for (const table of ['firmware', 'ota_jobs', 'content_banks', 'tickets', 'ticket_replies']) {
  check(`SQL 包含 V1.5 表 ${table}`, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`).test(v15sql));
}
check('V1.5 admins.totp_enabled ALTER ADD COLUMN IF NOT EXISTS', /ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_enabled/.test(v15sql));
check('V1.5 SQL 幂等（CREATE INDEX IF NOT EXISTS）', /CREATE INDEX IF NOT EXISTS/.test(v15sql));
check('admins.role CHECK 五角色', /role\s+text NOT NULL CHECK \(role IN \('superadmin','operator','support','tech','viewer'\)\)/.test(sql));
check('activation_codes CHECK 16位 [A-Z2-9]', /\^\[A-Z2-9\]\{16\}\$/.test(sql));
check('admin_audit 索引存在', /admin_audit_ts_idx/.test(sql) && /admin_audit_action_idx/.test(sql));

// ---------------------------------------------------------------------------
// 2) 后端 API 路由（契约 §5）
// ---------------------------------------------------------------------------
console.log('\n== admin-api API 路由（契约 §5）==');
const routeFiles = walkFiles(path.join(ADMIN_API, 'src', 'routes'), (file) => file.endsWith('.js'));
const registered = new Set();
for (const file of routeFiles) {
  const source = read(file);
  const regex = /app\.(get|post|patch|delete|put)\(\s*['"]([^'"]+)['"]/g;
  let match;
  while ((match = regex.exec(source)) !== null) {
    registered.add(`${match[1].toUpperCase()} ${match[2]}`);
  }
}
const EXPECTED_ROUTES = [
  ['POST', '/api/admin/auth/login'],
  ['POST', '/api/admin/auth/logout'],
  ['GET', '/api/admin/auth/me'],
  ['GET', '/api/admin/dashboard'],
  ['GET', '/api/admin/devices'],
  ['GET', '/api/admin/devices/:device_id'],
  ['POST', '/api/admin/devices/:device_id/actions'],
  ['GET', '/api/admin/families'],
  ['GET', '/api/admin/families/:user_id'],
  ['POST', '/api/admin/families/:user_id/renew'],
  ['GET', '/api/admin/service/expiring'],
  ['GET', '/api/admin/orders'],
  ['POST', '/api/admin/orders'],
  ['PATCH', '/api/admin/orders/:id'],
  ['GET', '/api/admin/activation-codes'],
  ['POST', '/api/admin/activation-codes/batch'],
  ['POST', '/api/admin/activation-codes/:code/revoke'],
  ['GET', '/api/admin/activation-codes/export'],
  ['GET', '/api/admin/alerts'],
  ['POST', '/api/admin/alerts/:id/ack'],
  ['GET', '/api/admin/audit'],
  ['GET', '/api/admin/operators'],
  ['POST', '/api/admin/operators'],
  ['PATCH', '/api/admin/operators/:id'],
  ['GET', '/api/admin/health'],
  ['GET', '/healthz'],
  // V1.5（docs/15 §2）
  ['GET', '/api/admin/firmware'],
  ['POST', '/api/admin/firmware'],
  ['PATCH', '/api/admin/firmware/:id'],
  ['GET', '/api/admin/ota-jobs'],
  ['POST', '/api/admin/ota-jobs'],
  ['GET', '/api/admin/ota-jobs/:id'],
  ['POST', '/api/admin/ota-jobs/:id/cancel'],
  ['GET', '/api/admin/content'],
  ['GET', '/api/admin/content/:id'],
  ['POST', '/api/admin/content'],
  ['PATCH', '/api/admin/content/:id'],
  ['GET', '/api/admin/tickets'],
  ['POST', '/api/admin/tickets'],
  ['GET', '/api/admin/tickets/:id'],
  ['POST', '/api/admin/tickets/:id/replies'],
  ['PATCH', '/api/admin/tickets/:id'],
  ['POST', '/api/admin/auth/2fa/setup'],
  ['POST', '/api/admin/auth/2fa/enable'],
  ['POST', '/api/admin/auth/2fa/disable'],
  ['POST', '/api/admin/internal/heartbeat'],
  ['POST', '/api/admin/alerts/refresh'],
];
for (const [method, routePath] of EXPECTED_ROUTES) {
  check(`路由 ${method} ${routePath}`, registered.has(`${method} ${routePath}`));
}

// ---------------------------------------------------------------------------
// 3) admin-web 一致性（存在则检查；不存在 SKIP）
// ---------------------------------------------------------------------------
console.log('\n== admin-web 一致性 ==');
const webExists = existsSync(path.join(ADMIN_WEB, 'index.html')) && existsSync(path.join(ADMIN_WEB, 'assets'));
if (!webExists) {
  skip('admin-web 已构建', 'admin-web/index.html 或 assets 不存在（前端未交付）');
} else {
  const webFiles = walkFiles(path.join(ADMIN_WEB, 'assets'), (file) => /\.(js|css)$/.test(file));
  const webSource = webFiles.map((file) => read(file)).join('\n');
  const indexHtml = read(path.join(ADMIN_WEB, 'index.html'));
  check('页面标题含“商家后台”', /商家后台/.test(indexHtml));
  check('无外部 CDN 依赖', !/https?:\/\/(cdn|unpkg|jsdelivr|fonts\.googleapis)/i.test(indexHtml + webSource));
  check('同源资源（assets/app.js）', /assets\/app\.js/.test(indexHtml));

  const webRoutes = new Set((webSource.match(/#\/[a-z-]*/g) ?? []).map((item) => item.trim()));
  for (const pageRoute of ['#/login', '#/devices', '#/families', '#/orders', '#/codes', '#/service', '#/alerts', '#/audit', '#/operators']) {
    check(`页面路由 ${pageRoute}`, webRoutes.has(pageRoute));
  }
  for (const copy of ['仪表盘', '设备', '家庭', '订单', '激活码', '服务', '续费', '告警', '审计', '操作员']) {
    check(`关键文案“${copy}”`, webSource.includes(copy));
  }

  // V1.5 页面（docs/15 §3）：前端并行交付；交付后自动转为硬断言
  const v15PageRoutes = ['#/firmware', '#/content', '#/tickets'];
  const webHasV15Pages = v15PageRoutes.some((pageRoute) => webRoutes.has(pageRoute));
  if (webHasV15Pages) {
    for (const pageRoute of v15PageRoutes) check(`V1.5 页面路由 ${pageRoute}`, webRoutes.has(pageRoute));
    for (const copy of ['固件', 'OTA', '内容中心', '工单', '两步验证', '2FA']) {
      check(`V1.5 关键文案“${copy}”`, webSource.includes(copy));
    }
  } else {
    skip('V1.5 页面路由（#/firmware/#/content/#/tickets）', 'admin-web V1.5 页面尚未交付（前端并行 Agent）');
  }

  // 前端实际消费的 API 路径必须全部在后端注册
  // 注意：前端模板字符串里是 `/api/admin/devices/$\{encodeURIComponent(id)\}/actions`，
  // 先统一把 $\{...\} 与 {param} 归一化为 :param，再做模板比对。
  const webNormalizedSource = webSource.replace(/\$\{[^}]*\}/g, ':param');
  const webEndpoints = new Set();
  const apiRegex = /\/api\/admin\/[a-zA-Z0-9_{}/$-]*/g;
  let endpointMatch;
  while ((endpointMatch = apiRegex.exec(webNormalizedSource)) !== null) {
    let raw = endpointMatch[0].replace(/\/+$/, '');
    if (raw.length <= '/api/admin'.length) continue;
    if (raw.endsWith(':param')) continue; // 仅拼接出 base url 的片段
    const normalized = raw.replace(/\{[^}]+\}/g, ':param');
    webEndpoints.add(normalized);
  }
  const registeredTemplates = new Set(
    [...registered].map((item) => item.split(' ')[1].replace(/:[A-Za-z_]+/g, ':param')),
  );
  for (const endpoint of [...webEndpoints].sort()) {
    const methodVariants = [...registeredTemplates].some((template) => template === endpoint);
    check(`前端消费端点已实现 ${endpoint}`, methodVariants);
  }
  check('前端使用 CSRF 头 x-admin-csrf', /x-admin-csrf/.test(webSource));
  check('会话不落 localStorage/sessionStorage（无 setItem 使用）', !/localStorage\.(setItem|getItem)|sessionStorage\.(setItem|getItem)/.test(webSource));
  check('前端无明文默认密码 123456', !/123456/.test(webSource));
}

// ---------------------------------------------------------------------------
// 4) 安全基线 / 无密钥
// ---------------------------------------------------------------------------
console.log('\n== 安全基线 ==');
const authSource = read(ADMIN_API + '/src/auth.js');
const configSource = read(ADMIN_API + '/src/config.js');
const appSource = read(ADMIN_API + '/src/app.js');
const seedSource = read(ADMIN_API + '/scripts/seed.mjs');
check('cookie HttpOnly', /HttpOnly/.test(authSource));
check('cookie SameSite=Strict', /SameSite=Strict/.test(authSource));
check('CSRF header 常量 x-admin-csrf', /x-admin-csrf/.test(authSource));
check('JWT 算法 HS256', /HS256/.test(authSource));
check('ADMIN_JWT_SECRET 必填且≥32', /ADMIN_JWT_SECRET.*min\(32\)/s.test(configSource) || /ADMIN_JWT_SECRET\b/.test(configSource) && /min\(32\)/.test(configSource));
check('登录失败锁定（auth_failures）', /auth_failures/.test(authSource) && /locked_until/.test(authSource));
check('RBAC 矩阵存在（superadmin/operator/support/tech/viewer）', ['superadmin', 'operator', 'support', 'tech', 'viewer'].every((role) => read(ADMIN_API + '/src/policy.js').includes(role)));
check('统一错误格式（ok:false + request_id）', /ok: false/.test(appSource) && /request_id/.test(appSource));
check('健康检查 degraded/503', /degraded/.test(read(ADMIN_API + '/src/routes/health.js')));
check('静态托管 admin-web', /admin-web/.test(read(ADMIN_API + '/src/index.js')) || /admin-web/.test(read(ADMIN_API + '/src/static.js')));
check('seed 支持 ADMIN_SEED_PASSWORD 且默认密码打印警告', /ADMIN_SEED_PASSWORD/.test(seedSource) && /WARN/.test(seedSource));
check('config 支持 ADMIN_DB_DRIVER=pg|pglite', /ADMIN_DB_DRIVER/.test(configSource) && /pglite/.test(configSource));
check('index 按 driver 选择 pg / PGlite（生产不加载 PGlite）', /createDatabase/.test(read(ADMIN_API + '/src/index.js')) && /import\('\.\/pglite\.js'\)/.test(read(ADMIN_API + '/src/index.js')));
const devSource = fsReadSafe(ADMIN_API + '/scripts/dev.mjs');
check('scripts/dev.mjs 一键：PGlite + seed + 127.0.0.1:3001 + 静态托管', /ADMIN_DB_DRIVER/.test(devSource) && /ADMIN_SEED/.test(devSource) && /3001/.test(devSource) && /start\(env\)/.test(devSource));
check('dev.mjs 默认密码/密钥打印警告（仅本地）', /WARN/.test(devSource) && /123456/.test(devSource));
const readmeSource = fsReadSafe(ADMIN_API + '/README.md');
check('README 说明生产 pg / 本地 PGlite / 默认密码仅本地 / JWT secret 必填 / 静态托管', /生产/.test(readmeSource) && /pglite/i.test(readmeSource) && /123456/.test(readmeSource) && /ADMIN_JWT_SECRET/.test(readmeSource) && /静态/.test(readmeSource));
const seedLogic = fsReadSafe(ADMIN_API + '/src/seed.js');
check('seed 数据库无明文密码（argon2 hash）', /hashPassword/.test(seedLogic) && /INSERT INTO admins[\s\S]{0,200}password_hash/.test(seedLogic));
check('seed 默认密码仅本地常量且有警告（scripts + index）', /123456/.test(seedLogic) && /WARN|warn/.test(seedSource));

const scanFiles = [
  ...walkFiles(path.join(ADMIN_API, 'src'), (file) => /\.(js|mjs)$/.test(file)),
  ...walkFiles(path.join(ADMIN_API, 'scripts'), (file) => /\.(js|mjs|sql)$/.test(file)),
  ...walkFiles(ADMIN_API + '/sql', (file) => file.endsWith('.sql')),
];
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, '私钥'],
  [/AKIA[0-9A-Z]{16}/, 'AWS AccessKey'],
  [/sk-[A-Za-z0-9]{20,}/, 'OpenAI/API key'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
];
for (const [pattern, label] of SECRET_PATTERNS) {
  const hit = scanFiles.find((file) => pattern.test(read(file)));
  check(`无硬编码${label}`, !hit, hit ? path.relative(REPO_ROOT, hit) : '');
}
const hardcodedJwt = scanFiles.find((file) => /jwtSecret\s*[:=]\s*['"][^'"]{20,}/.test(read(file)));
check('无硬编码 JWT secret（仅从 env 读取）', !hardcodedJwt, hardcodedJwt ? path.relative(REPO_ROOT, hardcodedJwt) : '');
const srcDefaultPassword = walkFiles(path.join(ADMIN_API, 'src'), (file) => /\.js$/.test(file))
  .filter((file) => path.basename(file) !== 'seed.js') // 唯一允许处：本地 seed 默认密码常量（有警告、可 env 覆盖）
  .find((file) => /['"]123456['"]/.test(read(file)));
check('admin-api/src 无默认密码 123456（仅 src/seed.js 本地常量除外）', !srcDefaultPassword, srcDefaultPassword ? path.relative(REPO_ROOT, srcDefaultPassword) : '');

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
const failed = results.filter((item) => !item.ok);
const skipped = results.filter((item) => item.skipped);
console.log('\n================ 汇总 ================');
console.log(`PASS=${results.filter((item) => item.ok && !item.skipped).length}  WARN/SKIP=${skipped.length}  FAIL=${failed.length}`);
if (failed.length > 0) {
  console.log('\n失败项：');
  for (const item of failed) console.log(`- ${item.name}${item.detail ? ` (${item.detail})` : ''}`);
  process.exitCode = 1;
} else {
  console.log('结果：PASS（商家后台静态契约满足；运行态需真实 postgres + admin-web 联调）');
  process.exitCode = 0;
}
