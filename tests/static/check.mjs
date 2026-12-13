#!/usr/bin/env node
/**
 * kids-cloud · 静态契约校验（在无 docker / 无 EMQX / 无 nginx 的机器上可运行）
 *
 * 目的：把「配置不变量」固化成可回归测试——compose 拓扑、EMQX fail-closed 配置、
 *       nginx 反代与 deny 规则、DB DDL 与契约一致、环境变量覆盖、文档链接与脚本可执行位。
 *
 * 用法：
 *   cd tests/static && npm install && npm run check
 *   或任意目录：node tests/static/check.mjs
 *
 * 退出码：0 = 全部 PASS（WARN 允许）；1 = 有 FAIL。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import hocon from 'hocon-parser';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const results = [];
let pass = 0;
let fail = 0;
let warn = 0;

function ok(name, detail = '') {
  pass += 1;
  results.push({ level: 'PASS', name, detail });
}
function bad(name, detail) {
  fail += 1;
  results.push({ level: 'FAIL', name, detail });
}
function warning(name, detail) {
  warn += 1;
  results.push({ level: 'WARN', name, detail });
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}
function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}
function get(obj, dottedPath) {
  return dottedPath.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}
function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectStrings(v, out));
  return out;
}
function normalizeSql(text) {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

// ---------------------------------------------------------------------------
// 1) docker-compose.yml：拓扑 / 端口 / 网络 / 镜像 / 资源 / healthcheck
// ---------------------------------------------------------------------------
let compose = null;
try {
  compose = YAML.parse(read('docker-compose.yml'));
  ok('compose YAML 可解析');
} catch (e) {
  bad('compose YAML 可解析', String(e.message || e));
}

if (compose) {
  const services = compose.services || {};
  for (const svc of ['nginx', 'emqx', 'bind-api', 'postgres']) {
    if (services[svc]) ok(`compose 服务存在: ${svc}`);
    else bad(`compose 服务存在: ${svc}`, '缺失');
  }
  const expectedNetworks = { edge: '172.28.0.0/24', mqtt_cb: '172.29.0.0/24', data: '172.30.0.0/24' };
  for (const [name, cidr] of Object.entries(expectedNetworks)) {
    const subnet = compose.networks?.[name]?.ipam?.config?.[0]?.subnet;
    if (subnet === cidr) ok(`compose 网络子网: ${name} = ${cidr}`);
    else bad(`compose 网络子网: ${name}`, `期望 ${cidr}，实际 ${subnet}`);
  }

  const expectedPorts = {
    nginx: ['80:80', '443:443'],
    emqx: ['8883:8883', '127.0.0.1:18083:18083'],
    'bind-api': ['127.0.0.1:3000:3000'],
    postgres: [],
  };
  for (const [svc, want] of Object.entries(expectedPorts)) {
    const actual = (services[svc]?.ports || []).map(String);
    const same = actual.length === want.length && want.every((p) => actual.includes(p));
    if (same) ok(`compose 发布端口: ${svc} = [${want.join(', ') || '无'}]`);
    else bad(`compose 发布端口: ${svc}`, `期望 [${want.join(',')}]，实际 [${actual.join(',')}]`);
  }

  const expectedImages = {
    nginx: 'nginx:1.30.9-alpine',
    emqx: 'emqx/emqx:5.8.9',
    postgres: 'postgres:16.16-alpine',
  };
  for (const [svc, tag] of Object.entries(expectedImages)) {
    const image = String(services[svc]?.image || '');
    if (image === tag) ok(`compose 镜像精确 tag: ${svc} = ${tag}`);
    else bad(`compose 镜像精确 tag: ${svc}`, `期望 ${tag}，实际 ${image}`);
    if (image.includes(':latest')) bad(`compose 禁止 latest: ${svc}`, image);
  }
  const bindImage = String(services['bind-api']?.image || '');
  if (bindImage.startsWith('kids-cloud/bind-api:')) ok(`bind-api 本地镜像带版本 tag: ${bindImage}`);
  else bad('bind-api 本地镜像带版本 tag', bindImage || '缺失');

  for (const [svc, def] of Object.entries(services)) {
    if (def.mem_limit) ok(`compose 内存限制: ${svc} = ${def.mem_limit}`);
    else bad(`compose 内存限制: ${svc}`, '缺少 mem_limit（compose v2 非 swarm）');
    if (def.healthcheck) ok(`compose healthcheck: ${svc}`);
    else bad(`compose healthcheck: ${svc}`, '缺失');
    if (def.restart !== 'unless-stopped') bad(`compose restart 策略: ${svc}`, String(def.restart));
  }
  if (services['bind-api']?.read_only === true) ok('bind-api 只读根文件系统');
  else bad('bind-api 只读根文件系统', '未设置 read_only: true');
  if (String(services['bind-api']?.user || '') === '1000:1000') ok('bind-api 非 root 用户 1000:1000');
  else bad('bind-api 非 root 用户', String(services['bind-api']?.user));
  const bindNets = services['bind-api']?.networks || [];
  if (['edge', 'mqtt_cb', 'data'].every((n) => bindNets.includes(n))) ok('bind-api 三网络成员');
  else bad('bind-api 三网络成员', JSON.stringify(bindNets));
  const pgNets = services.postgres?.networks || [];
  if (pgNets.length === 1 && pgNets[0] === 'data') ok('postgres 仅 data 网络（不暴露）');
  else bad('postgres 仅 data 网络', JSON.stringify(pgNets));
  if (services.nginx?.depends_on?.['bind-api']?.condition === 'service_healthy') ok('nginx 依赖 bind-api healthy');
  else bad('nginx 依赖 bind-api healthy', JSON.stringify(services.nginx?.depends_on));
  const nginxVols = (services.nginx?.volumes || []).map(String).join('\n');
  if (nginxVols.includes('/etc/nginx/templates/')) ok('nginx 配置以 envsubst 模板挂载');
  else bad('nginx 配置以 envsubst 模板挂载', '未挂载到 /etc/nginx/templates/');
  if (nginxVols.includes('./certs')) ok('nginx 挂载证书目录');
  else bad('nginx 挂载证书目录', '未挂载 ./certs');
}

// ---------------------------------------------------------------------------
// 2) .env.example 覆盖 compose 引用的全部变量
// ---------------------------------------------------------------------------
try {
  const composeText = read('docker-compose.yml');
  const referenced = new Set();
  for (const m of composeText.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) referenced.add(m[1]);
  const envText = read('.env.example');
  const defined = new Set();
  const documentedOnly = new Set();
  for (const m of envText.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)) defined.add(m[1]);
  for (const m of envText.matchAll(/^#\s*([A-Z][A-Z0-9_]*)=/gm)) documentedOnly.add(m[1]);
  const missing = [...referenced].filter(
    (v) => !defined.has(v) && !documentedOnly.has(v) && !['POSTGRES_USER', 'POSTGRES_DB'].includes(v),
  );
  if (missing.length === 0) ok(`.env.example 覆盖 compose 变量（${referenced.size} 个，含注释形式文档化的可选项）`);
  else bad('.env.example 覆盖 compose 变量', `缺失: ${missing.join(', ')}`);
  const commented = [...referenced].filter((v) => documentedOnly.has(v) && !defined.has(v));
  if (commented.length > 0) warning('部分 compose 变量为注释形式（可选，有默认值）', commented.join(', '));
  for (const must of ['API_HOST', 'MQTT_HOST', 'API_TOKEN_SECRET', 'INTERNAL_TOKEN', 'PG_PASSWORD', 'DB_APP_PASSWORD', 'CF_DNS_API_TOKEN']) {
    if (defined.has(must)) ok(`.env.example 必填变量存在: ${must}`);
    else bad(`.env.example 必填变量存在: ${must}`, '缺失');
  }
} catch (e) {
  bad('.env.example 变量检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// 3) EMQX HOCON：fail-closed 与 TLS / 端口不变量
// ---------------------------------------------------------------------------
try {
  const raw = read('emqx/emqx.conf').replace(/\$\{[^}]+\}/g, (s) => `__PH${s}__`);
  const conf = hocon(raw); // hocon-parser v1 默认导出为可调用函数
  const authn = conf.authentication;
  if (Array.isArray(authn) && authn.length === 1) ok('EMQX 认证器唯一');
  else bad('EMQX 认证器唯一', `数量 ${Array.isArray(authn) ? authn.length : typeof authn}`);
  if (get(authn?.[0] || {}, 'backend') === 'http' && get(authn?.[0] || {}, 'method') === 'post') {
    ok('EMQX 认证后端 = HTTP POST');
  } else bad('EMQX 认证后端 = HTTP POST', JSON.stringify(authn?.[0]?.backend));
  const authBody = JSON.stringify(authn?.[0] || {});
  if (authBody.includes('peerhost') && authBody.includes('password')) ok('EMQX 认证回调含 peerhost/password 占位');
  else bad('EMQX 认证回调占位符', '缺少 peerhost/password');

  const authz = conf.authorization || {};
  if (authz.no_match === 'deny') ok('EMQX authorization.no_match = deny');
  else bad('EMQX authorization.no_match = deny', String(authz.no_match));
  if (authz.deny_action === 'disconnect') ok('EMQX authorization.deny_action = disconnect');
  else bad('EMQX authorization.deny_action = disconnect', String(authz.deny_action));
  if (get(authz, 'cache.enable') === false) ok('EMQX 授权缓存关闭');
  else bad('EMQX 授权缓存关闭', String(get(authz, 'cache.enable')));
  const sources = authz.sources || [];
  if (Array.isArray(sources) && sources.length === 1 && sources[0].type === 'http') ok('EMQX 授权源唯一 = HTTP');
  else bad('EMQX 授权源唯一 = HTTP', JSON.stringify(sources.map((s) => s?.type)));
  if (!JSON.stringify(sources).includes('"file"')) ok('EMQX 无内置 file ACL 源（无 fail-open 回退）');
  else bad('EMQX 无内置 file ACL 源', '仍存在 file 源');

  if (get(conf, 'listeners.tcp.default.enable') === false) ok('EMQX 明文 1883 已禁用');
  else bad('EMQX 明文 1883 已禁用', String(get(conf, 'listeners.tcp.default.enable')));
  for (const l of ['ws', 'wss']) {
    if (get(conf, `listeners.${l}.default.enable`) === false) ok(`EMQX ${l} 已禁用`);
    else bad(`EMQX ${l} 已禁用`, String(get(conf, `listeners.${l}.default.enable`)));
  }
  const ssl = conf.listeners?.ssl?.default || {};
  if (String(ssl.bind || '').includes('8883')) ok('EMQX TLS listener 绑定 8883');
  else bad('EMQX TLS listener 绑定 8883', String(ssl.bind));
  const versions = get(ssl, 'ssl_options.versions') || [];
  if (versions.includes('tlsv1.2') && versions.includes('tlsv1.3')) ok('EMQX TLS 仅 1.2/1.3');
  else bad('EMQX TLS 仅 1.2/1.3', JSON.stringify(versions));
  if (get(ssl, 'ssl_options.verify') === 'verify_none') ok('EMQX 单向 TLS（verify_none）');
  else bad('EMQX 单向 TLS（verify_none）', String(get(ssl, 'ssl_options.verify')));
  if (!JSON.stringify(conf).includes('flapping_detect') || raw.includes('# flapping_detect')) {
    ok('EMQX 未启用未验证的可选功能（flapping_detect 注释状态）');
  }
} catch (e) {
  bad('EMQX HOCON 解析/检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// 4) nginx：TLS 加固 / 反代 / deny 内部路径 / CF 真实 IP / 动态解析
// ---------------------------------------------------------------------------
try {
  const nginx = read('nginx/conf.d/kids.conf');
  const checks = [
    ['TLS 仅 1.2/1.3', /ssl_protocols\s+TLSv1\.2\s+TLSv1\.3/],
    ['HTTPS server 存在', /listen\s+443\s+ssl/],
    ['HTTP 301 跳转', /return\s+301\s+https:\/\//],
    ['server_name 使用 ${API_HOST} 模板', /server_name\s+\$\{API_HOST\}/],
    ['ACME webroot 路径', /\/\.well-known\/acme-challenge\//],
    ['反代 bind-api', /proxy_pass\s+\$bind_api/],
    ['动态解析 resolver 127.0.0.11', /resolver\s+127\.0\.0\.11/],
    ['CF 真实 IP 头', /real_ip_header\s+CF-Connecting-IP/],
    ['显式 deny /internal 与 /mqtt', /location\s+~\s+\^\/\(internal\|mqtt\)\//],
    ['证书路径 /etc/nginx/certs/fullchain.pem', /ssl_certificate\s+\/etc\/nginx\/certs\/fullchain\.pem/],
    ['body 上限 16k', /client_max_body_size\s+16k/],
  ];
  for (const [name, re] of checks) {
    if (re.test(nginx)) ok(`nginx: ${name}`);
    else bad(`nginx: ${name}`, '未匹配');
  }
  const zones = [...nginx.matchAll(/limit_req_zone\s+/g)].length;
  if (zones >= 3) ok(`nginx 限流 zone 数量 = ${zones}`);
  else bad('nginx 限流 zone 数量', `仅 ${zones}`);
  const realipBlocks = [...nginx.matchAll(/set_real_ip_from/g)].length;
  if (realipBlocks >= 10) ok(`nginx CF 回源网段条目 = ${realipBlocks}`);
  else bad('nginx CF 回源网段条目', `仅 ${realipBlocks}`);
  if (/\n\s*#.*\$\{MQTT_HOST\}/.test(nginx)) warning('nginx 含 ${MQTT_HOST} 注释引用', 'envsubst 只替换已定义变量，注释无影响');
} catch (e) {
  bad('nginx 配置检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// 5) 契约 §7 DDL 与 postgres/init/002_schema.sql 逐字一致
// ---------------------------------------------------------------------------
try {
  const contract = read('docs/02-contracts.md');
  const m = contract.match(/## 7\. 数据模型[\s\S]*?```sql\n([\s\S]*?)```/);
  if (!m) bad('契约 §7 DDL 提取', '未找到 SQL 代码块');
  else {
    const a = normalizeSql(m[1]);
    const b = normalizeSql(read('postgres/init/002_schema.sql'));
    if (a === b) ok(`DDL 与契约 §7 逐字一致（${b.length} bytes 归一化）`);
    else {
      const al = a.split('\n');
      const bl = b.split('\n');
      let diff = 0;
      while (diff < Math.max(al.length, bl.length) && al[diff] === bl[diff]) diff += 1;
      bad('DDL 与契约 §7 逐字一致', `首个差异在第 ${diff + 1} 行：契约=${al[diff]} / 文件=${bl[diff]}`);
    }
  }
} catch (e) {
  bad('DDL 一致性检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// 6) 文档存在性 / README 链接 / 脚本可执行位 / 契约版本
// ---------------------------------------------------------------------------
try {
  for (const doc of [
    'docs/01-架构与数据流.md',
    'docs/02-contracts.md',
    'docs/03-编排与配置.md',
    'docs/04-bind-api设计.md',
    'docs/05-安全威胁模型与加固.md',
    'docs/06-端侧对接与联调.md',
    'docs/07-开发计划与多Agent协同.md',
    'docs/08-运维手册.md',
    'docs/09-上线检查单.md',
    'docs/99-评审报告.md',
    'docs/100-实现评审.md',
    'docs/101-实现评审-第2轮.md',
    'docs/102-实现评审-第3轮.md',
    'docs/103-第3轮P1复核.md',
    'docs/104-答题页安全审计.md',
    'docs/10-交付与验收总结.md',
    'docs/105-第4轮产物复核.md',
    'docs/11-固件与APK交付说明.md',
    'docs/12-APP产品策划.md',
    'docs/13-云端总控后台策划.md',
    'docs/14-商家后台接口与页面契约.md',
    'docs/15-商家后台V1.5扩展契约.md',
    'docs/16-完整产品实施计划.md',
  ]) {
    if (exists(doc) && read(doc).trim().length > 500) ok(`文档存在且有内容: ${doc}`);
    else bad(`文档存在且有内容: ${doc}`, '缺失或过短');
  }
  const readme = read('README.md');
  const links = [...readme.matchAll(/\]\(([^)]+)\)/g)].map((x) => x[1]).filter((p) => !p.startsWith('http'));
  const missing = links.filter((p) => !fs.existsSync(path.join(ROOT, p)));
  if (missing.length === 0) ok(`README 相对链接全部存在（${links.length} 个）`);
  else bad('README 相对链接', missing.join(', '));
  const scripts = fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.endsWith('.sh'));
  const notExec = scripts.filter((f) => (fs.statSync(path.join(ROOT, 'scripts', f)).mode & 0o111) === 0);
  if (notExec.length === 0) ok(`scripts/*.sh 可执行位齐全（${scripts.length} 个）`);
  else bad('scripts/*.sh 可执行位', notExec.join(', '));
  // 部署脚本禁止 shell 命令级调试（set -x 会把 token/密码/secret 打进日志）
  const stagingScripts = scripts.filter((f) => f.startsWith('staging-'));
  const traceLeaks = stagingScripts.filter((f) => /(^|\s|&&|\|\|)set\s+-[a-zA-Z]*x/.test(read(`scripts/${f}`)));
  if (traceLeaks.length === 0) ok(`staging 脚本无 set -x 命令级调试（${stagingScripts.length} 个）`);
  else bad('staging 脚本含 set -x（会泄露凭据到日志）', traceLeaks.join(', '));
  const contract = read('docs/02-contracts.md');
  if (contract.includes('v1.5') && contract.includes('已冻结')) ok('契约头版本 = v1.5（已冻结）');
  else warning('契约头版本', '未匹配 v1.5/已冻结（若已升级，请同步本检查）');
} catch (e) {
  bad('文档/链接/权限检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// 7) 安全基线：密钥文件不入库、gitignore 覆盖、明文私钥扫描
// ---------------------------------------------------------------------------
try {
  const gi = read('.gitignore');
  for (const pattern of ['.env', 'certs/', 'backups/']) {
    if (gi.includes(pattern)) ok(`.gitignore 覆盖: ${pattern}`);
    else bad(`.gitignore 覆盖: ${pattern}`, '缺失');
  }
  const secretFiles = ['.env'];
  for (const f of secretFiles) {
    if (exists(f)) warning(`本地存在 ${f}`, '确认 600 权限且未提交 git');
  }
  const scanDirs = ['bind-api/src', 'bind-api/test', 'router-agent', 'android-app', 'scripts', 'emqx', 'nginx', 'postgres'];
  const offenders = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (['node_modules', '.git', 'build'].includes(e.name)) continue;
        walk(p);
      } else if (/\.(js|mjs|sh|kt|kts|xml|conf|sql|md|yml|json)$/.test(e.name) || e.name === 'Makefile') {
        const text = fs.readFileSync(p, 'utf8');
        if (/BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/.test(text)) offenders.push(path.relative(ROOT, p));
        if (/\bAKIA[0-9A-Z]{16}\b/.test(text)) offenders.push(`${path.relative(ROOT, p)} (AWS key)`);
      }
    }
  };
  scanDirs.forEach((d) => walk(path.join(ROOT, d)));
  if (offenders.length === 0) ok('源码/配置中未发现明文私钥或云密钥');
  else bad('明文密钥扫描', offenders.join(', '));
} catch (e) {
  bad('安全基线检查', String(e.message || e));
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
const width = results.reduce((m, r) => Math.max(m, r.name.length), 0);
for (const r of results) {
  const tag = r.level === 'PASS' ? 'PASS' : r.level === 'FAIL' ? 'FAIL' : 'WARN';
  console.log(`[${tag}] ${r.name.padEnd(width)} ${r.detail || ''}`);
}
console.log('\n================ 汇总 ================');
console.log(`PASS=${pass}  WARN=${warn}  FAIL=${fail}`);
if (fail > 0) {
  console.log('\n结果：FAIL —— 静态契约不满足，修复后重跑。');
  process.exit(1);
}
console.log('\n结果：PASS（静态契约全部满足；运行态仍需 staging 实跑 A1–A21）');
