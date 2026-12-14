/**
 * admin-web · 应用入口
 *
 * 契约：docs/14-商家后台接口与页面契约.md
 *   §3.1 会话：HttpOnly Cookie + 登录返回内存 CSRF；启动 GET /api/admin/auth/me，401 → #/login
 *   §3.2 角色权限：superadmin / operator / support / tech / viewer（前端做 UI 层裁剪，后端仍强校验）
 *   §6   页面与 hash 路由。
 *
 * 安全：会话永不写入 localStorage/sessionStorage；CSRF 只存 api.js 的内存变量；
 *       不在此文件硬编码任何账号、密码或密钥。
 */

import { api, clearCsrf, hasCsrf, onCsrfMissing, onUnauthorized, setCsrf } from './api.js?v=2.1.0';
import {
  PAGES,
  ROLE_LABELS,
  bindActs,
  confirmModal,
  esc,
  icon,
  openSecurityDrawer,
  resetPageCaches,
  roleBadge,
  toast,
  toastApiError,
} from './pages.js?v=2.1.0';

// ---------------------------------------------------------------------------
// 路由表（契约 §6；静态检查依赖这些字面量）
// ---------------------------------------------------------------------------
export const ROUTES = Object.freeze([
  { path: '#/login', name: 'login', title: '登录', public: true },
  { path: '#/', name: 'dashboard', title: '仪表盘', capability: 'dashboard:read' },
  { path: '#/devices', name: 'devices', title: '设备管理', capability: 'devices:read' },
  { path: '#/devices/:id', name: 'device', title: '设备详情', capability: 'devices:read' },
  { path: '#/families', name: 'families', title: '家庭/客户', capability: 'families:read' },
  { path: '#/families/:id', name: 'family', title: '家庭详情', capability: 'families:read' },
  { path: '#/orders', name: 'orders', title: '订单', capability: 'orders:read' },
  { path: '#/codes', name: 'codes', title: '激活码', capability: 'codes:read' },
  { path: '#/service', name: 'service', title: '服务/续费', capability: 'service:read' },
  { path: '#/firmware', name: 'firmware', title: '路由器固件', capability: 'firmware:read' },
  { path: '#/content', name: 'content', title: '内容中心', capability: 'content:read' },
  { path: '#/tickets', name: 'tickets', title: '工单', capability: 'tickets:read' },
  { path: '#/exam/bank', name: 'examBank', title: '题库管理', capability: 'exam:read' },
  { path: '#/exam/templates', name: 'examTemplates', title: '试卷模板', capability: 'exam:read' },
  { path: '#/exam/records', name: 'examRecords', title: '考试记录', capability: 'exam:read' },
  { path: '#/telemetry', name: 'telemetry', title: '遥测看板', capability: 'telemetry:read' },
  { path: '#/events', name: 'events', title: '事件中心', capability: 'events:read' },
  { path: '#/commands', name: 'commands', title: '命令中心', capability: 'events:read' },
  { path: '#/ota', name: 'ota', title: '路由器 OTA', capability: 'ota:read' },
  { path: '#/app-versions', name: 'appVersions', title: '软件 OTA', capability: 'appver:read' },
  { path: '#/alerts', name: 'alerts', title: '告警', capability: 'alerts:read' },
  { path: '#/audit', name: 'audit', title: '审计', capability: 'audit:read' },
  { path: '#/operators', name: 'operators', title: '操作员', capability: 'operators:read' },
]);

/** 侧栏导航（按角色能力过滤）。 */
const NAV_GROUPS = Object.freeze([
  {
    group: '运营',
    items: [
      { path: '#/', label: '仪表盘', icon: 'dashboard', capability: 'dashboard:read', names: ['dashboard'] },
      { path: '#/devices', label: '设备管理', icon: 'device', capability: 'devices:read', names: ['devices', 'device'] },
      { path: '#/families', label: '家庭/客户', icon: 'family', capability: 'families:read', names: ['families', 'family'] },
      { path: '#/orders', label: '订单', icon: 'order', capability: 'orders:read', names: ['orders'] },
      { path: '#/codes', label: '激活码', icon: 'code', capability: 'codes:read', names: ['codes'] },
      { path: '#/service', label: '服务/续费', icon: 'service', capability: 'service:read', names: ['service'] },
      { path: '#/content', label: '内容中心', icon: 'layers', capability: 'content:read', names: ['content'] },
      { path: '#/tickets', label: '工单', icon: 'message', capability: 'tickets:read', names: ['tickets'] },
    ],
  },
  {
    group: '考试',
    items: [
      { path: '#/exam/bank', label: '题库', icon: 'book', capability: 'exam:read', names: ['examBank'] },
      { path: '#/exam/templates', label: '试卷', icon: 'clipboard', capability: 'exam:read', names: ['examTemplates'] },
      { path: '#/exam/records', label: '记录', icon: 'history', capability: 'exam:read', names: ['examRecords'] },
    ],
  },
  {
    group: '云运营',
    items: [
      { path: '#/telemetry', label: '遥测', icon: 'chart', capability: 'telemetry:read', names: ['telemetry'] },
      { path: '#/events', label: '事件', icon: 'alert', capability: 'events:read', names: ['events'] },
      { path: '#/commands', label: '命令', icon: 'terminal', capability: 'events:read', names: ['commands'] },
    ],
  },
  {
    group: '发布管理',
    items: [
      { path: '#/firmware', label: '路由器固件', icon: 'chip', capability: 'firmware:read', names: ['firmware'] },
      { path: '#/ota', label: '路由器 OTA', icon: 'download', capability: 'ota:read', names: ['ota'] },
      { path: '#/app-versions', label: '软件 OTA', icon: 'phone', capability: 'appver:read', names: ['appVersions'] },
    ],
  },
  {
    group: '保障',
    items: [
      { path: '#/alerts', label: '告警', icon: 'alert', capability: 'alerts:read', names: ['alerts'] },
      { path: '#/audit', label: '审计', icon: 'audit', capability: 'audit:read', names: ['audit'] },
    ],
  },
  {
    group: '系统',
    items: [{ path: '#/operators', label: '操作员', icon: 'operator', capability: 'operators:read', names: ['operators'] }],
  },
]);

// ---------------------------------------------------------------------------
// 权限矩阵（前端 UI 裁剪；契约 §3.2）
// ---------------------------------------------------------------------------
const CAPABILITIES = {
  superadmin: ['*'],
  operator: [
    'dashboard:read',
    'devices:read',
    'devices:action',
    'families:read',
    'families:renew',
    'orders:read',
    'orders:write',
    'codes:read',
    'codes:write',
    'service:read',
    'alerts:read',
    'alerts:ack',
    'alerts:refresh',
    'audit:read',
    'firmware:read',
    'firmware:write',
    'ota:read',
    'ota:write',
    'content:read',
    'content:write',
    'tickets:read',
    'tickets:write',
    'exam:read',
    'exam:write',
    'telemetry:read',
    'events:read',
    'events:manage',
    'remote:execute',
    'appver:read',
    'appver:write',
  ],
  support: [
    'dashboard:read',
    'devices:read',
    'devices:action',
    'families:read',
    'families:renew',
    'orders:read',
    'service:read',
    'alerts:read',
    'alerts:ack',
    'alerts:refresh',
    'audit:read',
    'firmware:read',
    'ota:read',
    'content:read',
    'tickets:read',
    'tickets:write',
    'exam:read',
    'telemetry:read',
    'events:read',
    'events:manage',
    'appver:read',
  ],
  tech: [
    'dashboard:read',
    'devices:read',
    'devices:action',
    'alerts:read',
    'alerts:ack',
    'alerts:refresh',
    'audit:read',
    'firmware:read',
    'firmware:write',
    'ota:read',
    'ota:write',
    'content:read',
    'tickets:read',
    'exam:read',
    'telemetry:read',
    'events:read',
    'remote:execute',
    'appver:read',
  ],
  viewer: [
    'dashboard:read',
    'devices:read',
    'families:read',
    'orders:read',
    'service:read',
    'alerts:read',
    'audit:read',
    'firmware:read',
    'ota:read',
    'content:read',
    'tickets:read',
    'exam:read',
    'telemetry:read',
    'events:read',
    'appver:read',
  ],
};

/** 契约 §3.3：各角色可下发的设备动作；* = 全部支持动作。 */
const DEVICE_ACTION_POLICY = {
  superadmin: '*',
  operator: '*',
  tech: '*',
  support: ['net.block', 'net.allow', 'quiz.unlock'],
  viewer: [],
};

export function capabilitiesFor(role) {
  return CAPABILITIES[role] || CAPABILITIES.viewer;
}

export function canRole(role, capability) {
  const list = capabilitiesFor(role);
  return list.includes('*') || list.includes(capability);
}

export function canDeviceActionFor(role, actionId) {
  const policy = DEVICE_ACTION_POLICY[role];
  if (policy === '*') return true;
  if (!Array.isArray(policy)) return false;
  return policy.includes(actionId);
}

// ---------------------------------------------------------------------------
// 路由匹配
// ---------------------------------------------------------------------------
export function parseHash(hash) {
  const raw = typeof hash === 'string' && hash.length > 0 ? hash : '#/';
  const queryIndex = raw.indexOf('?');
  const pathPart = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const queryPart = queryIndex >= 0 ? raw.slice(queryIndex + 1) : '';
  const path = pathPart.length > 2 && pathPart.endsWith('/') ? pathPart.slice(0, -1) : pathPart;
  return { raw, path, query: new URLSearchParams(queryPart) };
}

/** 模板匹配：'#/devices/:id' + '#/devices/KIDS-TEST01' → {id:'KIDS-TEST01'}。 */
export function matchPath(template, path) {
  const templateParts = template.split('/');
  const pathParts = path.split('/');
  if (templateParts.length !== pathParts.length) return null;
  const params = {};
  for (let index = 0; index < templateParts.length; index += 1) {
    const segment = templateParts[index];
    const actual = pathParts[index];
    if (segment.startsWith(':')) {
      if (!actual) return null;
      try {
        params[segment.slice(1)] = decodeURIComponent(actual);
      } catch {
        params[segment.slice(1)] = actual;
      }
    } else if (segment !== actual) {
      return null;
    }
  }
  return params;
}

export function resolveRoute(hash) {
  const { path, query } = parseHash(hash);
  for (const route of ROUTES) {
    const params = matchPath(route.path, path);
    if (params) return { ...route, params, query, hash: path };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 应用状态与外壳
// ---------------------------------------------------------------------------
const app = {
  api,
  mountEl: null,
  route: null,
  session: null,
  profile: null,
  sessionExpired: false,
  pendingRedirect: '#/',

  can(capability) {
    if (!this.profile) return false;
    return canRole(this.profile.role, capability);
  },

  canDeviceAction(actionId) {
    if (!this.profile) return false;
    return canDeviceActionFor(this.profile.role, actionId);
  },

  navigate(path) {
    const target = path || '#/';
    if (window.location.hash === target) {
      void renderCurrentRoute();
      return;
    }
    window.location.hash = target;
  },

  refresh() {
    void renderCurrentRoute();
  },

  /** 重新拉取当前账号 profile（2FA 状态/角色变更后同步顶栏与权限），返回 profile。 */
  async refreshProfile() {
    const me = await api.me();
    const profile = me && me.profile ? me.profile : null;
    if (!profile) throw new Error('刷新账号信息失败');
    if (me && me.csrf) setCsrf(me.csrf);
    this.session = { profile };
    this.profile = profile;
    return profile;
  },

  /** 登录（登录页调用）：成功后保存 profile/CSRF 并进入目标页面。 */
  async login(payload) {
    const result = await api.login(payload);
    const profile = result && result.profile ? result.profile : null;
    if (!profile) throw new Error('登录响应缺少 profile');
    if (result && result.csrf) setCsrf(result.csrf);
    this.session = { profile };
    this.profile = profile;
    this.sessionExpired = false;
    resetPageCaches();
    renderShell();
    toast(`欢迎回来，${profile.display_name || profile.username}`);
    const target = this.pendingRedirect && this.pendingRedirect !== '#/login' ? this.pendingRedirect : '#/';
    this.pendingRedirect = '#/';
    this.navigate(target);
  },

  async logout() {
    try {
      await api.logout();
    } catch (error) {
      // 退出接口失败不阻塞前端清理（cookie 由后端清理；这里仅清理内存态）
      if (error && error.code !== 'network_error') toastApiError(error, '退出登录');
    }
    clearCsrf();
    this.session = null;
    this.profile = null;
    this.sessionExpired = false;
    resetPageCaches();
    renderLoginPage('#/');
  },
};

function appRoot() {
  return document.getElementById('app');
}

function setTitle(title) {
  document.title = title ? `${title} · 商家后台` : '商家后台 · kids-cloud';
}

function setBodySidebar(open) {
  document.body.classList.toggle('sidebar-open', Boolean(open));
}

function isNavActive(item, route) {
  if (!route) return false;
  if (item.names.includes(route.name)) return true;
  return route.name === 'notFound' && false;
}

function navHtml(route) {
  const groups = NAV_GROUPS.map((group) => {
    const items = group.items.filter((item) => app.can(item.capability));
    if (items.length === 0) return '';
    const links = items
      .map(
        (item) => `<a class="nav-item${isNavActive(item, route) ? ' active' : ''}" href="${item.path}" data-nav>
          ${icon(item.icon, 18)}<span class="nav-label">${esc(item.label)}</span>
        </a>`,
      )
      .join('');
    return `<div class="nav-group"><div class="nav-group-title">${esc(group.group)}</div>${links}</div>`;
  }).join('');
  return groups || `<div class="nav-group-title">无可用功能</div>`;
}

function mobileNavHtml(route) {
  const parts = [];
  for (const group of NAV_GROUPS) {
    const items = group.items.filter((item) => app.can(item.capability));
    if (items.length === 0) continue;
    if (parts.length > 0) parts.push('<span class="mobile-nav-sep" aria-hidden="true"></span>');
    for (const item of items) {
      parts.push(`<a class="mobile-nav-item${isNavActive(item, route) ? ' active' : ''}" href="${item.path}">${esc(item.label)}</a>`);
    }
  }
  return parts.join('');
}

function renderShell() {
  const root = appRoot();
  const profile = app.profile || {};
  const roleLabel = ROLE_LABELS[profile.role] || profile.role || '未知角色';
  const initial = (profile.display_name || profile.username || '?').slice(0, 1).toUpperCase();
  root.className = 'shell';
  root.innerHTML = `
    <aside class="sidebar" id="sidebar" aria-label="主导航">
      <div class="sidebar-brand">
        <div class="brand-mark">${icon('shield', 19)}</div>
        <div class="brand-text"><b>kids-cloud</b><span>商家后台</span></div>
        <button class="icon-btn nav-close" type="button" data-act="close-sidebar" aria-label="关闭导航">${icon('close', 18)}</button>
      </div>
      <nav class="nav" data-nav-root>${navHtml(app.route)}</nav>
      <div class="sidebar-foot">
        <div><span class="env-dot"></span>admin-api · 会话 12 小时</div>
        <div>所有写操作写入审计日志</div>
      </div>
    </aside>
    <div class="main">
      <header class="topbar">
        <button class="icon-btn menu-btn" type="button" data-act="toggle-sidebar" aria-label="打开导航">${icon('menu', 18)}</button>
        <div>
          <div class="topbar-title" data-page-title>${esc((app.route && app.route.title) || '商家后台')}</div>
          <div class="topbar-crumb" data-page-crumb>管理后台 / ${esc((app.route && app.route.title) || '')}</div>
        </div>
        <div class="topbar-spacer"></div>
        <div class="user-box" title="当前登录：${esc(profile.username || '')}">
          <div class="user-avatar">${esc(initial)}</div>
          <div class="user-meta"><b>${esc(profile.display_name || profile.username || '管理员')}</b><span>${esc(roleLabel)}</span></div>
        </div>
        <button class="icon-btn" type="button" data-act="security" title="安全设置（两步验证）" aria-label="安全设置">${icon('security', 18)}</button>
        <button class="icon-btn" type="button" data-act="logout" title="退出登录" aria-label="退出登录">${icon('logout', 18)}</button>
      </header>
      <div class="mobile-nav" data-mobile-nav role="navigation" aria-label="移动端快捷导航">${mobileNavHtml(app.route)}</div>
      <main class="content">
        <div data-banner-host></div>
        <div id="page" tabindex="-1"></div>
      </main>
    </div>`;

  app.mountEl = root.querySelector('#page');
  bindActs(root, {
    security: () => openSecurityDrawer(app),
    logout: () => handleLogoutClick(),
  });
  // 直接绑定菜单/关闭按钮，避免页面级 bindActs 在移动端失效时整栏无法打开
  root.querySelector('[data-act="toggle-sidebar"]')?.addEventListener('click', (event) => {
    event.preventDefault();
    setBodySidebar(!document.body.classList.contains('sidebar-open'));
  });
  root.querySelector('[data-act="close-sidebar"]')?.addEventListener('click', (event) => {
    event.preventDefault();
    setBodySidebar(false);
  });
  root.querySelectorAll('[data-nav]').forEach((link) => {
    link.addEventListener('click', () => setBodySidebar(false));
  });
  updateCsrfBanner();
}

/** 顶栏/导航随路由更新。 */
function updateShellForRoute(route) {
  const titleEl = document.querySelector('[data-page-title]');
  const crumbEl = document.querySelector('[data-page-crumb]');
  if (titleEl) titleEl.textContent = (route && route.title) || '商家后台';
  if (crumbEl) crumbEl.textContent = `管理后台 / ${(route && route.title) || ''}`;
  const navRoot = document.querySelector('[data-nav-root]');
  if (navRoot) navRoot.innerHTML = navHtml(route);
  const mobileNav = document.querySelector('[data-mobile-nav]');
  if (mobileNav) mobileNav.innerHTML = mobileNavHtml(route);
  document.querySelectorAll('[data-nav]').forEach((link) => {
    link.addEventListener('click', () => setBodySidebar(false));
  });
}

/** CSRF 缺失（页面刷新导致内存令牌丢失）提示条。 */
function updateCsrfBanner() {
  const host = document.querySelector('[data-banner-host]');
  if (!host) return;
  if (hasCsrf() || !app.session) {
    host.innerHTML = '';
    return;
  }
  host.innerHTML = `<div class="banner warn">${icon('alertTriangle', 16)}
    <span>页面已刷新：CSRF 安全令牌仅保存在内存中，写操作需重新登录后继续。</span>
    <span class="banner-action"><button class="btn btn-ghost btn-sm" type="button" data-act="relogin">重新登录</button></span>
  </div>`;
  bindActs(host, { relogin: () => promptRelogin() });
}

// ---------------------------------------------------------------------------
// 页面渲染
// ---------------------------------------------------------------------------
function renderLoginPage(pendingRedirect = '#/') {
  app.pendingRedirect = pendingRedirect;
  app.session = null;
  app.profile = null;
  const root = appRoot();
  root.className = '';
  app.mountEl = root;
  app.route = { name: 'login', title: '登录', params: {}, query: new URLSearchParams() };
  if (window.location.hash !== '#/login') {
    try {
      window.history.replaceState(null, '', '#/login');
    } catch {
      window.location.hash = '#/login';
    }
  }
  setTitle('登录');
  document.body.classList.remove('sidebar-open');
  try {
    PAGES.login(app);
  } catch (error) {
    root.innerHTML = `<div class="state error"><h4>登录页加载失败</h4><p>${esc(error && error.message ? error.message : '未知错误')}</p></div>`;
  }
}

async function renderCurrentRoute() {
  const route = resolveRoute(window.location.hash || '#/');
  if (!route) {
    if (!app.session) {
      renderLoginPage('#/');
      return;
    }
    app.route = { name: 'notFound', title: '页面不存在', params: {}, query: new URLSearchParams() };
    setTitle('页面不存在');
    updateShellForRoute(app.route);
    PAGES.notFound(app);
    return;
  }
  if (route.name === 'login') {
    if (app.session) {
      app.navigate('#/');
      return;
    }
    renderLoginPage('#/');
    return;
  }
  if (!app.session) {
    renderLoginPage(route.hash || '#/');
    return;
  }
  if (!app.mountEl || !document.getElementById('page')) {
    renderShell();
  }
  app.route = route;
  setTitle(route.title);
  updateShellForRoute(route);
  setBodySidebar(false);
  updateCsrfBanner();

  if (route.capability && !app.can(route.capability)) {
    app.mountEl.innerHTML = '';
    PAGES.forbidden(app, '当前账号无权访问该页面，请联系超级管理员调整角色。');
    return;
  }
  try {
    await PAGES[route.name](app);
  } catch (error) {
    const code = error && error.code ? error.code : 'render_error';
    const message = error && error.message ? error.message : '页面渲染失败';
    app.mountEl.innerHTML = `<div class="card"><div class="state error">
      <div class="state-icon">${icon('alertTriangle', 26)}</div>
      <h4>页面加载失败</h4><p>${esc(message)}</p>
      <span class="state-code">${esc(code)}</span>
      <div class="state-actions"><button class="btn btn-ghost btn-sm" type="button" data-act="retry-render">${icon('refresh', 14)}重试</button></div>
    </div></div>`;
    bindActs(app.mountEl, { 'retry-render': () => renderCurrentRoute() });
  }
  const page = document.getElementById('page');
  if (page) page.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// 全局交互
// ---------------------------------------------------------------------------
let unauthorizedHandled = false;

function handleUnauthorized() {
  if (unauthorizedHandled) return;
  if (!app.session) {
    clearCsrf();
    return;
  }
  unauthorizedHandled = true;
  const redirect = window.location.hash && window.location.hash !== '#/login' ? window.location.hash : '#/';
  clearCsrf();
  app.sessionExpired = true;
  toast('登录已过期，请重新登录', { type: 'error', code: 'invalid_token' });
  renderLoginPage(redirect);
  window.setTimeout(() => {
    unauthorizedHandled = false;
  }, 500);
}

function promptRelogin() {
  confirmModal({
    title: '需要重新登录',
    message: '页面刷新后 CSRF 安全令牌已失效（仅保存在内存）。为保护账户安全，请重新登录后继续操作。',
    confirmText: '重新登录',
    cancelText: '取消',
  }).then((result) => {
    if (!result) return;
    clearCsrf();
    app.sessionExpired = true;
    renderLoginPage(window.location.hash && window.location.hash !== '#/login' ? window.location.hash : '#/');
  });
}

function handleLogoutClick() {
  confirmModal({
    title: '退出登录',
    message: '确认退出当前管理员会话？',
    confirmText: '退出登录',
    danger: true,
  }).then((result) => {
    if (result) void app.logout();
  });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
async function boot() {
  onUnauthorized(handleUnauthorized);
  onCsrfMissing(promptRelogin);
  window.addEventListener('hashchange', () => {
    void renderCurrentRoute();
  });
  // 点击侧栏遮罩区域（body::after）时关闭移动端侧栏
  document.addEventListener('click', (event) => {
    if (!document.body.classList.contains('sidebar-open')) return;
    const sidebar = document.getElementById('sidebar');
    if (sidebar && !sidebar.contains(event.target)) setBodySidebar(false);
  });

  const initial = parseHash(window.location.hash);
  const pending = initial.path === '#/' || initial.path === '#/login' ? '#/' : `${initial.path}${initial.query.toString() ? `?${initial.query.toString()}` : ''}`;

  try {
    const me = await api.me({ skipUnauthorizedHandler: true });
    const profile = me && me.profile ? me.profile : null;
    if (profile) {
      app.session = { profile };
      app.profile = profile;
      const csrf = (me && me.csrf) || (profile && profile.csrf) || null;
      if (csrf) setCsrf(csrf);
      renderShell();
      updateCsrfBanner();
      await renderCurrentRoute();
      return;
    }
  } catch (error) {
    // 401 = 未登录，正常进入登录页；网络错误也回落到登录页并提示
    if (error && error.code === 'network_error') {
      toast('无法连接 admin-api，请确认服务已启动', { type: 'error', code: 'network_error' });
    }
  }
  renderLoginPage(pending);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      void boot();
    });
  } else {
    void boot();
  }
}
