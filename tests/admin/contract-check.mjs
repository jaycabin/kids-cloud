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
  'sql/003_exam.sql',
  'sql/004_telemetry.sql',
  'sql/005_ota_appver.sql',
  'sql/006_telemetry_categories.sql',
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

const examSqlPath = ADMIN_API + '/sql/003_exam.sql';
check('存在 V1.8 SQL 003_exam.sql', existsSync(examSqlPath));
const examSql = existsSync(examSqlPath) ? read(examSqlPath) : '';
for (const table of ['question_bank', 'exam_templates', 'exam_papers', 'exam_attempts', 'exam_events']) {
  check(`SQL 包含 V1.8 表 ${table}`, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`).test(examSql));
}
check('V1.8 answers_cipher/answers_key 分离且 answers_key 列幂等', /answers_key\s+text NOT NULL/.test(examSql) && /ADD COLUMN IF NOT EXISTS answers_key/.test(examSql));
check('V1.8 SQL 幂等（CREATE INDEX IF NOT EXISTS）', /CREATE INDEX IF NOT EXISTS/.test(examSql));

const telemetrySql = fsReadSafe(ADMIN_API + '/sql/004_telemetry.sql');
for (const table of ['telemetry_raw', 'telemetry_hourly', 'telemetry_daily', 'telemetry_dlq', 'event_rules']) {
  check(`SQL 包含 T50b 遥测表 ${table}`, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`).test(telemetrySql));
}
check('T50b 遥测幂等（partial unique + CREATE INDEX IF NOT EXISTS）', /telemetry_raw_telemetry_uniq/.test(telemetrySql) && /telemetry_raw_event_uniq/.test(telemetrySql) && /CREATE INDEX IF NOT EXISTS/.test(telemetrySql));
const categoriesSql = fsReadSafe(ADMIN_API + '/sql/006_telemetry_categories.sql');
check('T58 006：telemetry_daily.top_categories + event_acks（幂等）', /ADD COLUMN IF NOT EXISTS top_categories/.test(categoriesSql) && /CREATE TABLE IF NOT EXISTS event_acks/.test(categoriesSql));
check('admin-migrate 已扩 001→006', /006_telemetry_categories\.sql/.test(fsReadSafe(REPO_ROOT + '/scripts/admin-migrate.sh')));
const otaAppverSql = fsReadSafe(ADMIN_API + '/sql/005_ota_appver.sql');
for (const table of ['command_jobs', 'ota_devices', 'app_versions']) {
  check(`SQL 包含 T50b 表 ${table}`, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`).test(otaAppverSql));
}
check('T50b devices.secret_version + firmware/ota_jobs 增量 + alerts 类型扩展幂等', /ALTER TABLE devices ADD COLUMN IF NOT EXISTS secret_version/.test(otaAppverSql) && /ALTER TABLE firmware ADD COLUMN IF NOT EXISTS signature/.test(otaAppverSql) && /ALTER TABLE ota_jobs ADD COLUMN IF NOT EXISTS executor_state/.test(otaAppverSql) && /alerts_type_check/.test(otaAppverSql));
check('admin-migrate 已扩 001→005', /004_telemetry\.sql/.test(fsReadSafe(REPO_ROOT + '/scripts/admin-migrate.sh')) && /005_ota_appver\.sql/.test(fsReadSafe(REPO_ROOT + '/scripts/admin-migrate.sh')));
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
  // V1.8 题库/试卷/记录（docs/02 §6.5）
  ['GET', '/api/admin/question-bank'],
  ['GET', '/api/admin/question-bank/:id'],
  ['POST', '/api/admin/question-bank'],
  ['PATCH', '/api/admin/question-bank/:id'],
  ['DELETE', '/api/admin/question-bank/:id'],
  ['POST', '/api/admin/question-bank/import'],
  ['GET', '/api/admin/exam-templates'],
  ['GET', '/api/admin/exam-templates/:id'],
  ['POST', '/api/admin/exam-templates'],
  ['PATCH', '/api/admin/exam-templates/:id'],
  ['POST', '/api/admin/exam-templates/:id/publish'],
  ['POST', '/api/admin/exam-templates/:id/gray'],
  ['POST', '/api/admin/exam-templates/:id/archive'],
  ['GET', '/api/admin/exam-papers'],
  ['GET', '/api/admin/exam-papers/:id'],
  ['GET', '/api/admin/exam-papers/export'],
  ['GET', '/api/admin/exam-attempts'],
  ['GET', '/api/admin/exam-attempts/export'],
  // T50b（docs/02 v1.8 §6.5）
  ['GET', '/api/admin/telemetry/overview'],
  ['GET', '/api/admin/telemetry/devices/:device_id'],
  ['GET', '/api/admin/events'],
  ['POST', '/api/admin/events/:id/ack'],
  ['GET', '/api/admin/commands'],
  ['POST', '/api/admin/commands/:id/retry'],
  ['POST', '/api/admin/ota-jobs/:id/execute'],
  ['POST', '/api/admin/ota-jobs/:id/pause'],
  ['GET', '/api/admin/ota-jobs/:id/progress'],
  ['GET', '/api/admin/app-versions'],
  ['POST', '/api/admin/app-versions'],
  ['PATCH', '/api/admin/app-versions/:id'],
  ['POST', '/api/admin/app-versions/:id/publish'],
  ['POST', '/api/admin/app-versions/:id/archive'],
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

  const webRoutes = new Set((webSource.match(/#\/[a-z/-]*/g) ?? []).map((item) => item.trim()));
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

  // V1.8 题库/试卷/记录页面（T51）：交付后自动转为硬断言
  const v18PageRoutes = ['#/exam/bank', '#/exam/templates', '#/exam/records'];
  const webHasV18Pages = v18PageRoutes.some((pageRoute) => webRoutes.has(pageRoute));
  if (webHasV18Pages) {
    for (const pageRoute of v18PageRoutes) check(`V1.8 页面路由 ${pageRoute}`, webRoutes.has(pageRoute));
    for (const copy of ['题库', '试卷', '考试记录', '灰度']) check(`V1.8 关键文案“${copy}”`, webSource.includes(copy));
  } else {
    skip('V1.8 页面路由（#/exam/*）', 'admin-web T51 页面尚未交付（后续任务）');
  }

  // T50b 页面（T51b）：交付后自动硬断言
  const t50bPageRoutes = ['#/telemetry', '#/events', '#/commands', '#/ota', '#/app-versions'];
  const webHasT50bPages = t50bPageRoutes.some((pageRoute) => webRoutes.has(pageRoute));
  if (webHasT50bPages) {
    for (const pageRoute of t50bPageRoutes) check(`T50b 页面路由 ${pageRoute}`, webRoutes.has(pageRoute));
    for (const copy of ['遥测', '事件', '命令', 'OTA', 'APP 版本']) check(`T50b 关键文案“${copy}”`, webSource.includes(copy));
  } else {
    skip('T50b 页面路由（#/telemetry/#/events/#/commands/#/ota/#/app-versions）', 'admin-web T51b 页面尚未交付（后续任务）');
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

// V1.8 exam（docs/02 v1.8 §6.5/§7.4；A29–A34 的静态面）
check('V1.8 迁移链 003 进入 admin-api PGlite schemaFiles', /003_exam\.sql/.test(read(ADMIN_API + '/src/index.js')));
check('V1.8 权限 exam:read/exam:write 存在', /exam:read/.test(read(ADMIN_API + '/src/policy.js')) && /exam:write/.test(read(ADMIN_API + '/src/policy.js')));
const examRecordsSource = fsReadSafe(ADMIN_API + '/src/routes/exam-records.js');
const examRecordsCode = examRecordsSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
check('V1.8 管理端记录/导出剔除答案与密钥', !/answers_cipher|answers_key/.test(examRecordsCode) && /csv/i.test(examRecordsSource));
const EXAM_API = path.join(REPO_ROOT, 'exam-api');
for (const relative of ['package.json', 'src/app.js', 'src/index.js', 'src/config.js', 'src/db.js', 'src/auth.js', 'src/paper.js', 'src/routes/exam.js', 'src/routes/health.js', 'scripts/dev.mjs', 'test/exam.test.js']) {
  check(`存在 exam-api/${relative}`, existsSync(path.join(EXAM_API, relative)));
}
const examAuthSource = fsReadSafe(EXAM_API + '/src/auth.js');
check('A30 静态面：exam-api 校验 aud/scope/sec_ver/ttl', ['aud', 'scope', 'sec_ver', 'ttl'].every((token) => examAuthSource.includes(token)));
check('A30 静态面：rotate/disable/unbind 后旧 token 失效', /token_revoked/.test(examAuthSource) && /owner_user/.test(examAuthSource) && /device_forbidden/.test(examAuthSource));
const examPaperSource = fsReadSafe(EXAM_API + '/src/paper.js');
check('A29 静态面：answers_cipher 与 answers_key 分离下发', /answers_cipher/.test(examPaperSource) && /answers_key/.test(examPaperSource) && /encryptAnswers/.test(examPaperSource));
check('A29 静态面：云端不判分/不解锁（无 quiz.unlock）', !/quiz\.unlock/.test(examPaperSource) && /recordResult/.test(examPaperSource));
check('A29 静态面：AES-256-GCM + 日志 redact answers 密钥', /aes-256-gcm/i.test(examPaperSource) && /answers_cipher\.key/.test(read(EXAM_API + '/src/app.js')));
check('V1.8 默认值 10 题/100 分/60 通过/30min', /question_count: 10/.test(examPaperSource) && /pass_score: 60/.test(examPaperSource) && /duration_sec: 1800/.test(examPaperSource));

// T50b：bind-api 设备 JWT / 家长事件遥测动作 / svc:ingest（A30/A31）
const BIND_API = path.join(REPO_ROOT, 'bind-api');
for (const relative of ['src/routes/device-token.js', 'src/routes/events.js', 'src/routes/telemetry.js', 'src/routes/actions.js', 'src/routes/app-version.js']) {
  check(`存在 bind-api/${relative}`, existsSync(path.join(BIND_API, relative)));
}
const bindRoutesSource = ['device-token', 'events', 'telemetry', 'actions', 'app-version'].map((file) => fsReadSafe(`${BIND_API}/src/routes/${file}.js`)).join('\n');
for (const endpoint of ['/api/device/token', '/api/events', '/api/telemetry/summary', '/api/device/actions', '/api/app/version']) {
  check(`bind-api 路由 ${endpoint}`, bindRoutesSource.includes(endpoint));
}
check('T58 bind-api 事件分页 + 家长 ack + summary apps/categories', /has_more/.test(fsReadSafe(BIND_API + '/src/routes/events.js')) && /event_acks/.test(fsReadSafe(BIND_API + '/src/routes/events.js')) && /top_categories/.test(fsReadSafe(BIND_API + '/src/routes/telemetry.js')));
const deviceTokenSource = fsReadSafe(BIND_API + '/src/routes/device-token.js');
check('A30 bind-api 设备 JWT：aud/scope/sec_ver/ttl + 锁定', /aud/.test(deviceTokenSource) && /scope/.test(deviceTokenSource) && /sec_ver/.test(deviceTokenSource) && /locked/.test(deviceTokenSource) && /secret_version/.test(deviceTokenSource));
const mqttRouteSource = fsReadSafe(BIND_API + '/src/routes/mqtt.js');
check('A31 svc:ingest 内部身份 + 只订阅 4 类主题/禁止发布', /svc:ingest/.test(mqttRouteSource) && /service_cannot_publish/.test(mqttRouteSource) && mqttRouteSource.includes('cmd/result'));
const bindConfigSource = fsReadSafe(BIND_API + '/src/config.js');
check('bind-api 配置 DEVICE_JWT_SECRET / INGEST_MQTT_PASSWORD', /DEVICE_JWT_SECRET/.test(bindConfigSource) && /INGEST_MQTT_PASSWORD/.test(bindConfigSource));

// T50b：ingest-worker 交付物
const INGEST = path.join(REPO_ROOT, 'ingest-worker');
for (const relative of ['package.json', 'src/worker.js', 'src/mqtt.js', 'src/config.js', 'src/index.js', 'src/publisher.js', 'test/worker.test.js']) {
  check(`存在 ingest-worker/${relative}`, existsSync(path.join(INGEST, relative)));
}
const workerSource = fsReadSafe(INGEST + '/src/worker.js');
check('T50b worker 幂等/乱序/聚合/事件规则/命令重试/OTA 进度', /ON CONFLICT/.test(workerSource) && /stale/.test(workerSource) && /telemetry_hourly/.test(workerSource) && /event_rules/.test(workerSource) && /pumpCommands/.test(workerSource) && /ota_devices/.test(workerSource));
check('T58 worker 聚合 top_categories Top10', /top_categories/.test(workerSource) && /jsonb_each_text/.test(workerSource));
const workerPkg = JSON.parse(read(INGEST + '/package.json'));
check('ingest-worker 依赖 mqtt/pg/pino/zod + aedes/pglite 测试', ['mqtt', 'pg', 'pino', 'zod'].every((name) => Boolean(workerPkg.dependencies?.[name])) && Boolean(workerPkg.devDependencies?.aedes) && Boolean(workerPkg.devDependencies?.['@electric-sql/pglite']));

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
