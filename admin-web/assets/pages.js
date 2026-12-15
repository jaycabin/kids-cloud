/**
 * admin-web · 页面渲染与交互（原生 DOM + 模板字符串，零框架、零构建）
 *
 * 契约：docs/14-商家后台接口与页面契约.md §6（页面/路由）与 §3.3（设备动作边界）
 *
 * 本文件分为三段：
 *   1) 基础层：内联 SVG 图标、格式化、状态映射、通用 UI 原语（Toast/弹窗/抽屉/表单/表格/分页/空态）
 *   2) 业务页：登录、仪表盘、设备列表/详情、家庭列表/详情
 *   3) 业务页：订单、激活码、服务/续费、告警、审计、操作员、404
 *
 * 安全约定：所有后端数据（用户名/备注/审计 detail 等）渲染前必须经 esc() 转义；
 * 不使用内联事件处理器（CSP 友好）；会话不写入 localStorage/sessionStorage。
 */

import { ApiError, api } from './api.js?v=2.5.7';

export { ApiError, api };

// ===========================================================================
// 1. 基础层
// ===========================================================================

// ---------- 1.1 内联 SVG 图标（无 CDN / 无图标字体） ----------
const ICON_PATHS = {
  logo: '<path d="M12 3l7 3v5c0 4.4-3 8.2-7 9-4-.8-7-4.6-7-9V6l7-3z"/><path d="M9 12l2 2 4-4"/>',
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  device: '<rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 16.5h.01M11 16.5h.01"/><path d="M12 13V8"/><path d="M8.5 8a5 5 0 017 0"/>',
  family: '<path d="M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/>',
  order: '<path d="M6 2h9l5 5v15H6z"/><path d="M15 2v5h5"/><path d="M9 12h7M9 16h7"/>',
  code: '<path d="M3 7a2 2 0 012-2h14a2 2 0 012 2v3H3z"/><path d="M3 10h18v7a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><path d="M7 14.5h.01M11 14.5h.01"/>',
  service: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/><path d="M12 14v3l2 1"/>',
  alert: '<path d="M18 8a6 6 0 10-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M13.7 21a2 2 0 01-3.4 0"/>',
  audit: '<path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/><path d="M9 13h6M9 17h6M9 9h1"/>',
  operator: '<circle cx="9" cy="8" r="4"/><path d="M2 21v-1a6 6 0 0110.3-4.2"/><circle cx="18" cy="17" r="3.2"/><path d="M18 12.5v1.3M18 20.2v1.3M22.5 17h-1.3M14.8 17h-1.3"/>',
  logout: '<path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  close: '<path d="M18 6L6 18M6 6l12 12"/>',
  refresh: '<path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.5 9a9 9 0 0114.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0020.5 15"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  download: '<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/>',
  chevronLeft: '<path d="M15 18l-6-6 6-6"/>',
  chevronRight: '<path d="M9 18l6-6-6-6"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  arrowLeft: '<path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  checkCircle: '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.3l2.4 2.4 4.6-4.8"/>',
  xCircle: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  alertTriangle: '<path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>',
  filter: '<path d="M22 3H2l8 9.5V19l4 2v-8.5z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0112 0v1"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 118 0v4"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 017.5-2"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/>',
  wifi: '<path d="M5 12.5a10 10 0 0114 0"/><path d="M8.5 16a5.5 5.5 0 017 0"/><path d="M12 20h.01"/><path d="M1.5 9a15 15 0 0121 0"/>',
  wifiOff: '<path d="M1 1l22 22"/><path d="M16.7 11.2a10 10 0 013.3 1.3"/><path d="M5 12.5a10 10 0 014.2-2.3"/><path d="M8.5 16a5.5 5.5 0 017 0"/><path d="M12 20h.01"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.8 12.2L21 2M17 6l3 3M14 9l3 3"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 15H6L5 6"/><path d="M10 11v6M14 11v6"/>',
  play: '<path d="M6 4l14 8-14 8z"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5h13L22 12v6a2 2 0 01-2 2H4a2 2 0 01-2-2v-6z"/>',
  server: '<rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6.5h.01M6 17.5h.01"/>',
  shield: '<path d="M12 3l7 3v5c0 4.4-3 8.2-7 9-4-.8-7-4.6-7-9V6l7-3z"/>',
  eye: '<path d="M1.5 12S5.5 5 12 5s10.5 7 10.5 7-4 7-10.5 7S1.5 12 1.5 12z"/><circle cx="12" cy="12" r="3"/>',
  dot: '<circle cx="12" cy="12" r="3"/>',
};

/**
 * 生成内联 SVG 图标。
 * @param {keyof typeof ICON_PATHS|string} name
 * @param {number} [size]
 * @param {string} [cls]
 */
export function icon(name, size = 18, cls = 'ico') {
  const body = ICON_PATHS[name] || ICON_PATHS.dot;
  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

// ---------- 1.2 格式化与安全转义 ----------
/** HTML 转义（所有后端数据/用户输入渲染前必须调用）。 */
export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const DAY_MS = 86_400_000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 任意时间输入 → 毫秒时间戳；无效返回 null。 */
function toTs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ts = Date.parse(String(value));
  return Number.isNaN(ts) ? null : ts;
}

export function fmtDate(value) {
  const ts = toTs(value);
  if (ts === null) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function fmtDateTime(value) {
  const ts = toTs(value);
  if (ts === null) return '—';
  const d = new Date(ts);
  return `${fmtDate(ts)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function fmtRelative(value) {
  const ts = toTs(value);
  if (ts === null) return '—';
  const diff = Date.now() - ts;
  if (diff < 0) return '刚刚';
  const minute = 60_000;
  if (diff < minute) return '刚刚';
  if (diff < 60 * minute) return `${Math.floor(diff / minute)} 分钟前`;
  if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))} 小时前`;
  if (diff < 30 * DAY_MS) return `${Math.floor(diff / DAY_MS)} 天前`;
  return fmtDate(ts);
}

export function fmtMoney(cents) {
  const n = Number(cents);
  if (!Number.isFinite(n)) return '—';
  return `¥${(n / 100).toFixed(2)}`;
}

export function fmtNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  try {
    return n.toLocaleString('zh-CN');
  } catch {
    return String(n);
  }
}

/** 剩余天数（未到期向上取整；已过期返回负数，不足 24h 记 -1，避免显示“今天到期/剩 0 天”）。 */
export function daysLeft(value) {
  const ts = toTs(value);
  if (ts === null) return null;
  const diff = ts - Date.now();
  if (diff > 0) return Math.ceil(diff / DAY_MS);
  return -Math.max(1, Math.ceil(-diff / DAY_MS));
}

export function daysLeftText(value) {
  const d = daysLeft(value);
  if (d === null) return '—';
  if (d < 0) return `已过期 ${Math.abs(d)} 天`;
  if (d === 0) return '今天到期';
  return `剩余 ${d} 天`;
}

export function daysLeftTone(value) {
  const d = daysLeft(value);
  if (d === null) return 'muted';
  if (d < 0) return 'danger';
  if (d <= 7) return 'danger';
  if (d <= 30) return 'warn';
  return 'success';
}

export function truncate(value, max = 46) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// ---------- 1.3 状态映射 ----------
export const ROLE_LABELS = {
  superadmin: '超级管理员',
  operator: '操作员',
  support: '客服',
  tech: '技术',
  viewer: '只读',
};
const ROLE_TONES = { superadmin: 'brand', operator: 'info', support: 'success', tech: 'warn', viewer: 'muted' };

export const ORDER_KIND_LABELS = { hardware: '硬件', service_fee: '服务费' };
const ORDER_KIND_TONES = { hardware: 'info', service_fee: 'brand' };
export const ORDER_STATUS_LABELS = {
  pending: '待处理',
  shipped: '已发货',
  activated: '已激活',
  paid: '已付款',
  cancelled: '已取消',
};
const ORDER_STATUS_TONES = {
  pending: 'warn',
  shipped: 'info',
  activated: 'success',
  paid: 'success',
  cancelled: 'muted',
};
export const SERVICE_STATUS_LABELS = { active: '服务中', grace: '宽限期', expired: '已过期' };
const SERVICE_STATUS_TONES = { active: 'success', grace: 'warn', expired: 'danger' };
export const CODE_STATUS_LABELS = { unused: '未使用', bound: '已绑定', revoked: '已作废' };
const CODE_STATUS_TONES = { unused: 'info', bound: 'success', revoked: 'muted' };
export const ALERT_TYPE_LABELS = {
  offline: '设备离线',
  unactivated: '久未激活',
  service_expiring: '服务将到期',
  service_expired: '服务已过期',
  auth_fail: '认证异常',
};
export const ALERT_LEVEL_LABELS = { info: '提示', warning: '警告', critical: '严重' };
const ALERT_LEVEL_TONES = { info: 'info', warning: 'warn', critical: 'danger' };
export const ALERT_STATUS_LABELS = { open: '待处理', acked: '已确认', closed: '已关闭' };
const ALERT_STATUS_TONES = { open: 'warn', acked: 'success', closed: 'muted' };

/** 统一的徽标渲染（tone: success/warn/danger/info/brand/muted）。 */
export function badge(text, tone = 'muted') {
  const cls = tone === 'muted' ? 'badge-muted' : `badge-${tone}`;
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

export function roleBadge(role) {
  return badge(ROLE_LABELS[role] || role || '未知', ROLE_TONES[role] || 'muted');
}
export function deviceStatusBadge(status) {
  return status === 'active' ? badge('已启用', 'success') : badge('已停用', 'muted');
}
export function onlineBadge(online) {
  return online === true
    ? `<span class="badge badge-success"><i class="dot"></i>在线</span>`
    : `<span class="badge badge-muted"><i class="dot"></i>离线</span>`;
}
export function serviceStatusBadge(status) {
  if (!status) return badge('未开通', 'muted');
  return badge(SERVICE_STATUS_LABELS[status] || status, SERVICE_STATUS_TONES[status] || 'muted');
}
export function orderKindBadge(kind) {
  return badge(ORDER_KIND_LABELS[kind] || kind || '未知', ORDER_KIND_TONES[kind] || 'muted');
}
export function orderStatusBadge(status) {
  return badge(ORDER_STATUS_LABELS[status] || status || '未知', ORDER_STATUS_TONES[status] || 'muted');
}
export function codeStatusBadge(status) {
  return badge(CODE_STATUS_LABELS[status] || status || '未知', CODE_STATUS_TONES[status] || 'muted');
}
export function alertLevelBadge(level) {
  return badge(ALERT_LEVEL_LABELS[level] || level || '未知', ALERT_LEVEL_TONES[level] || 'muted');
}
export function alertStatusBadge(status) {
  return badge(ALERT_STATUS_LABELS[status] || status || '未知', ALERT_STATUS_TONES[status] || 'muted');
}
export function auditResultBadge(result) {
  const value = String(result || '').trim();
  if (['ok', 'sent', 'done', '已发送', '已完成', '成功'].includes(value)) return badge(value === 'ok' ? '成功' : value, 'success');
  if (['pending', 'queued', 'expired', 'cancelled', 'offline', '待发送', '已过期', '已取消', '离线待发'].includes(value)) {
    return badge(value === 'pending' ? '待发送' : value, 'warning');
  }
  if (['failed', 'error', '失败'].includes(value)) return badge('失败', 'danger');
  return badge(value || '异常', 'neutral');
}

// ---------- 1.4 通用 UI 原语 ----------
const overlayStack = [];

function syncBodyScrollLock() {
  document.body.style.overflow = overlayStack.length > 0 ? 'hidden' : '';
}

let escapeBound = false;
function ensureEscapeBinding() {
  if (escapeBound) return;
  escapeBound = true;
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const top = overlayStack[overlayStack.length - 1];
    if (top) {
      event.preventDefault();
      top();
    }
  });
}

function pushOverlay(closeFn) {
  ensureEscapeBinding();
  overlayStack.push(closeFn);
  syncBodyScrollLock();
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    const index = overlayStack.lastIndexOf(closeFn);
    if (index >= 0) overlayStack.splice(index, 1);
    syncBodyScrollLock();
  };
}

/**
 * Toast 提示。
 * @param {string} message
 * @param {{type?:'success'|'error'|'info', code?:string|null, timeout?:number}|'success'|'error'|'info'} [options]
 */
export function toast(message, options = {}) {
  const opts = typeof options === 'string' ? { type: options } : options;
  const type = opts.type || 'success';
  const timeout = Number.isFinite(opts.timeout) ? opts.timeout : 3200;
  let wrap = document.getElementById('toast-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'toast-wrap';
    wrap.className = 'toast-wrap';
    document.body.appendChild(wrap);
  }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.setAttribute('role', 'status');
  el.innerHTML = `${icon(type === 'success' ? 'checkCircle' : type === 'error' ? 'xCircle' : 'info', 18)}<div class="toast-text">${esc(message)}${opts.code ? `<code>${esc(opts.code)}</code>` : ''}</div>`;
  wrap.appendChild(el);
  while (wrap.children.length > 4) wrap.firstElementChild.remove();
  window.setTimeout(() => {
    el.style.transition = 'opacity 0.2s ease';
    el.style.opacity = '0';
    window.setTimeout(() => el.remove(), 220);
  }, timeout);
}

/** 展示 API 错误（必带后端 error.code，不吞错）。 */
export function toastApiError(error, prefix = '操作失败') {
  const message = error && error.message ? error.message : '未知错误';
  const code = error && error.code ? error.code : null;
  toast(`${prefix}：${message}`, { type: 'error', code });
}

/** 复制文本（激活码等）；返回是否成功。 */
export async function copyText(text) {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fallthrough */
  }
  try {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 表单字段 HTML。 */
export function formField(options) {
  const {
    label,
    name,
    type = 'text',
    value = '',
    placeholder = '',
    required = false,
    hint = '',
    options: selectOptions = null,
    span2 = false,
    min,
    max,
    step,
    autocomplete = 'off',
    rows,
  } = options;
  const labelHtml = `<label for="f-${esc(name)}">${esc(label)}${required ? '<span class="req">*</span>' : ''}</label>`;
  let control;
  if (type === 'select') {
    control = `<select class="select" id="f-${esc(name)}" name="${esc(name)}">${(selectOptions || [])
      .map(
        (opt) =>
          `<option value="${esc(opt.value)}" ${String(opt.value) === String(value) ? 'selected' : ''}>${esc(opt.label)}</option>`,
      )
      .join('')}</select>`;
  } else if (type === 'textarea') {
    control = `<textarea class="textarea" id="f-${esc(name)}" name="${esc(name)}" placeholder="${esc(placeholder)}"${rows ? ` rows="${rows}"` : ''}>${esc(value)}</textarea>`;
  } else {
    const attrs = [
      `type="${esc(type)}"`,
      `value="${esc(value)}"`,
      `placeholder="${esc(placeholder)}"`,
      `autocomplete="${esc(autocomplete)}"`,
      required ? 'required' : '',
      min !== undefined ? `min="${min}"` : '',
      max !== undefined ? `max="${max}"` : '',
      step !== undefined ? `step="${step}"` : '',
    ]
      .filter(Boolean)
      .join(' ');
    control = `<input class="input" id="f-${esc(name)}" name="${esc(name)}" ${attrs} />`;
  }
  return `<div class="field${span2 ? ' span-2' : ''}">${labelHtml}${control}${
    hint ? `<div class="hint">${esc(hint)}</div>` : ''
  }<div class="field-error" data-error-for="${esc(name)}"></div></div>`;
}

function setFieldErrors(form, errors) {
  form.querySelectorAll('[data-error-for]').forEach((el) => {
    el.textContent = '';
  });
  for (const [name, message] of Object.entries(errors || {})) {
    const el = form.querySelector(`[data-error-for="${name}"]`);
    if (el) el.textContent = message;
  }
}

/**
 * 通用表单弹窗：负责收集字段、前端校验、提交中状态、后端错误码展示。
 * onSubmit 抛错时错误显示在弹窗内（含 error.code）；成功则关闭并 resolve。
 * @returns {Promise<any|null>} 取消返回 null
 */
export function formModal(options) {
  const {
    title,
    subtitle = '',
    size = '',
    bodyHtml,
    submitText = '确认',
    cancelText = '取消',
    danger = false,
    validate,
    onSubmit,
    onMount,
  } = options;

  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const modal = document.createElement('div');
    modal.className = `modal${size ? ` modal-${size}` : ''}`;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = `
      <div class="modal-hd">
        <div><h3>${esc(title)}</h3>${subtitle ? `<div class="modal-sub">${esc(subtitle)}</div>` : ''}</div>
        <button class="icon-btn modal-close" type="button" data-close aria-label="关闭">${icon('close', 16)}</button>
      </div>
      <div class="modal-bd">
        <form id="modal-form" novalidate>
          ${bodyHtml || ''}
          <div class="form-error hidden" data-form-error style="margin-top:14px"></div>
        </form>
      </div>
      <div class="modal-ft">
        <button class="btn btn-ghost" type="button" data-close>${esc(cancelText)}</button>
        <button class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'}" type="button" data-submit>${esc(submitText)}</button>
      </div>`;
    overlay.appendChild(modal);

    const form = modal.querySelector('#modal-form');
    const errorBox = modal.querySelector('[data-form-error]');
    const submitBtn = modal.querySelector('[data-submit]');
    let busy = false;
    let settled = false;
    let unregister = () => {};

    const close = (value = null) => {
      if (settled) return;
      settled = true;
      unregister();
      overlay.remove();
      resolve(value);
    };
    const showError = (message, code = null) => {
      errorBox.classList.remove('hidden');
      errorBox.innerHTML = `${icon('alertTriangle', 18)}<div><div>${esc(message)}</div>${code ? `<code>${esc(code)}</code>` : ''}</div>`;
    };
    const collect = () => {
      const values = {};
      form.querySelectorAll('[name]').forEach((el) => {
        if (el.type === 'checkbox') values[el.name] = el.checked;
        else values[el.name] = el.value;
      });
      return values;
    };

    const submit = async () => {
      if (busy) return;
      errorBox.classList.add('hidden');
      const values = collect();
      if (validate) {
        const errors = validate(values);
        if (errors && Object.keys(errors).length > 0) {
          setFieldErrors(form, errors);
          showError(Object.values(errors)[0]);
          return;
        }
      }
      setFieldErrors(form, {});
      busy = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '处理中…';
      try {
        const result = await onSubmit(values, { form, showError, close });
        if (result !== false) close(result === undefined ? values : result);
      } catch (error) {
        showError(error && error.message ? error.message : '操作失败', error && error.code ? error.code : null);
      } finally {
        busy = false;
        if (!settled) {
          submitBtn.disabled = false;
          submitBtn.textContent = submitText;
        }
      }
    };

    modal.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', () => close(null)));
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) close(null);
    });
    submitBtn.addEventListener('click', submit);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submit();
    });
    form.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target.tagName !== 'TEXTAREA') {
        event.preventDefault();
        submit();
      }
    });

    document.body.appendChild(overlay);
    unregister = pushOverlay(() => close(null));
    if (onMount) onMount({ modal, form, close, showError, submit });
    window.setTimeout(() => {
      const first = modal.querySelector('input:not([type="hidden"]):not([disabled]), select, textarea');
      if (first) first.focus();
    }, 30);
  });
}

/** 二次确认弹窗（危险动作可要求填写原因，写入审计）。 */
export function confirmModal(options) {
  const {
    title = '确认操作',
    message = '',
    confirmText = '确认',
    danger = false,
    requireReason = false,
    reasonLabel = '操作原因',
    reasonPlaceholder = '请填写操作原因（将写入审计日志）',
  } = options;
  const bodyHtml = `<div class="small muted" style="white-space:pre-wrap;line-height:1.7">${esc(message)}</div>${
    requireReason ? `<div class="mt-14">${formField({ label: reasonLabel, name: 'reason', type: 'textarea', required: true, placeholder: reasonPlaceholder })}</div>` : ''
  }`;
  return formModal({
    title,
    bodyHtml,
    submitText: confirmText,
    danger,
    validate: requireReason
      ? (values) => (String(values.reason || '').trim().length >= 2 ? {} : { reason: '请填写至少 2 个字符的操作原因' })
      : undefined,
    onSubmit: async (values) => ({ confirmed: true, reason: String(values.reason || '').trim() }),
  }).then((result) => (result ? result : null));
}

/** 右侧抽屉。 */
export function openDrawer(options) {
  const { title, subtitle = '', bodyHtml = '', footerHtml = '', onMount } = options;
  const overlay = document.createElement('div');
  overlay.className = 'drawer-overlay';
  const drawer = document.createElement('div');
  drawer.className = 'drawer';
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.innerHTML = `
    <div class="drawer-hd">
      <div><h3>${esc(title)}</h3>${subtitle ? `<div class="modal-sub">${esc(subtitle)}</div>` : ''}</div>
      <button class="icon-btn modal-close" type="button" data-close aria-label="关闭">${icon('close', 16)}</button>
    </div>
    <div class="drawer-bd" data-drawer-body>${bodyHtml}</div>
    ${footerHtml ? `<div class="drawer-ft">${footerHtml}</div>` : ''}`;
  overlay.appendChild(drawer);

  let unregister = () => {};
  const close = () => {
    unregister();
    overlay.remove();
  };
  const body = drawer.querySelector('[data-drawer-body]');
  drawer.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', close));
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) close();
  });
  document.body.appendChild(overlay);
  unregister = pushOverlay(close);
  if (onMount) onMount({ drawer, body, close });
  return { overlay, drawer, body, close };
}

// ---------- 1.5 列表/表格/分页/状态视图 ----------
/**
 * 渲染表格。
 * @param {{columns:Array<{label:string,key?:string,class?:string,render?:(row:any)=>string}>,
 *          rows:any[], empty?:string, rowAttrs?:(row:any,index:number)=>string}} options
 */
export function dataTable(options) {
  const { columns, rows, empty = '暂无数据', rowAttrs } = options;
  const head = columns.map((col) => `<th class="${col.class || ''}">${esc(col.label)}</th>`).join('');
  let body;
  if (!rows || rows.length === 0) {
    body = `<tr><td colspan="${columns.length}" class="table-empty">${esc(empty)}</td></tr>`;
  } else {
    body = rows
      .map((row, index) => {
        const cells = columns
          .map((col) => {
            const content = col.render ? col.render(row) : esc(row[col.key] ?? '—');
            return `<td class="${col.class || ''}">${content}</td>`;
          })
          .join('');
        const attrs = rowAttrs ? rowAttrs(row, index) : '';
        return `<tr ${attrs}>${cells}</tr>`;
      })
      .join('');
  }
  return `<div class="table-wrap"><table class="table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** 分页条（配合 bindPager 使用）。 */
export function pagerHtml(options) {
  const { page = 1, pageSize = 20, total = 0, sizeOptions = [20, 50, 100] } = options;
  const safePageSize = Number(pageSize) || 20;
  const safeTotal = Number(total) || 0;
  const totalPages = Math.max(1, Math.ceil(safeTotal / safePageSize));
  const current = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const start = safeTotal === 0 ? 0 : (current - 1) * safePageSize + 1;
  const end = Math.min(current * safePageSize, safeTotal);
  return `<div class="pager">
    <span class="pager-info">共 ${fmtNumber(safeTotal)} 条${safeTotal ? ` · 显示 ${start}-${end}` : ''} · 第 ${current}/${totalPages} 页</span>
    <label class="pager-size">每页
      <select class="select" data-page-size>
        ${sizeOptions.map((size) => `<option value="${size}" ${size === safePageSize ? 'selected' : ''}>${size}</option>`).join('')}
      </select>条
    </label>
    <div class="pager-btns">
      <button class="btn btn-ghost btn-sm" type="button" data-page="${current - 1}" ${current <= 1 ? 'disabled' : ''}>${icon('chevronLeft', 14)}上一页</button>
      <button class="btn btn-ghost btn-sm" type="button" data-page="${current + 1}" ${current >= totalPages ? 'disabled' : ''}>下一页${icon('chevronRight', 14)}</button>
    </div>
  </div>`;
}

const pagerListeners = new WeakMap();

/** 委托式分页绑定（data-page / data-page-size）；重复绑定替换旧监听。 */
export function bindPager(view, handlers) {
  const previous = pagerListeners.get(view);
  if (previous) {
    view.removeEventListener('click', previous.click);
    view.removeEventListener('change', previous.change);
  }
  const click = (event) => {
    const btn = event.target.closest('[data-page]');
    if (!btn || !view.contains(btn)) return;
    const page = Number(btn.dataset.page);
    if (Number.isFinite(page) && page >= 1) handlers.onPage(page);
  };
  const change = (event) => {
    const select = event.target.closest('[data-page-size]');
    if (!select || !view.contains(select)) return;
    handlers.onPageSize(Number(select.value));
  };
  view.addEventListener('click', click);
  view.addEventListener('change', change);
  pagerListeners.set(view, { click, change });
}

/** 分页响应归一化：{items,total,page,page_size}。 */
export function normalizePage(data) {
  const payload = data && typeof data === 'object' ? data : {};
  return {
    items: Array.isArray(payload.items) ? payload.items : [],
    total: Number(payload.total) || 0,
    page: Number(payload.page) || 1,
    pageSize: Number(payload.page_size) || 20,
  };
}

/** 加载骨架。 */
export function skeletonHtml(rows = 5) {
  const items = Array.from({ length: rows }, () => '<div class="skeleton skeleton-row"></div>').join('');
  return `<div class="card"><div class="skeleton-rows">${items}</div></div>`;
}

/** 空态。 */
export function emptyStateHtml(options = {}) {
  const {
    iconName = 'inbox',
    title = '暂无数据',
    desc = '',
    actionLabel = '',
    actionAttr = '',
  } = options;
  return `<div class="state">
    <div class="state-icon">${icon(iconName, 26)}</div>
    <h4>${esc(title)}</h4>
    ${desc ? `<p>${esc(desc)}</p>` : ''}
    ${actionLabel ? `<div class="state-actions"><button class="btn btn-primary btn-sm" ${actionAttr}>${esc(actionLabel)}</button></div>` : ''}
  </div>`;
}

/** 错误态（必须展示后端 error.code）。 */
export function errorStateHtml(error, options = {}) {
  const { retryLabel = '重试', onRetryAttr = 'data-retry' } = options;
  const code = error && error.code ? error.code : 'unknown_error';
  const message = error && error.message ? error.message : '加载失败，请稍后重试';
  return `<div class="state error">
    <div class="state-icon">${icon('alertTriangle', 26)}</div>
    <h4>加载失败</h4>
    <p>${esc(message)}</p>
    <span class="state-code">${esc(code)}</span>
    <div class="state-actions"><button class="btn btn-ghost btn-sm" ${onRetryAttr}>${icon('refresh', 14)}${esc(retryLabel)}</button></div>
  </div>`;
}

export function showLoading(view, rows = 5) {
  view.innerHTML = skeletonHtml(rows);
}

/** 渲染错误态并绑定重试。 */
export function showError(view, error, onRetry) {
  view.innerHTML = `<div class="card">${errorStateHtml(error)}</div>`;
  const retry = view.querySelector('[data-retry]');
  if (retry && onRetry) retry.addEventListener('click', onRetry);
}

/** 页头（标题/描述/右侧操作）。 */
export function pageHead(title, desc = '', actionsHtml = '') {
  return `<div class="page-head">
    <div><h1>${esc(title)}</h1>${desc ? `<p>${esc(desc)}</p>` : ''}</div>
    ${actionsHtml ? `<div class="page-head-actions">${actionsHtml}</div>` : ''}
  </div>`;
}

const actListeners = new WeakMap();

/** 事件委托：`[data-act]` → handler(el, event)；同一容器重复绑定时替换旧监听，避免重复触发。 */
export function bindActs(view, handlers) {
  const previous = actListeners.get(view);
  if (previous) view.removeEventListener('click', previous);
  const listener = (event) => {
    const el = event.target.closest('[data-act]');
    if (!el || !view.contains(el)) return;
    const handler = handlers[el.dataset.act];
    if (!handler) return;
    event.preventDefault();
    handler(el, event);
  };
  view.addEventListener('click', listener);
  actListeners.set(view, listener);
}

/** 日期输入值（datetime-local）→ ISO；空返回 undefined。 */
export function localInputToIso(value) {
  if (!value) return undefined;
  const ts = Date.parse(value);
  return Number.isNaN(ts) ? undefined : new Date(ts).toISOString();
}

/** 取 audit detail 的可读文本（对象/字符串皆可）。 */
export function formatDetail(detail) {
  if (detail === null || detail === undefined) return '';
  if (typeof detail === 'string') return detail;
  try {
    return JSON.stringify(detail, null, 2);
  } catch {
    return String(detail);
  }
}

// ===========================================================================
// 2. 业务页（一）：登录 / 仪表盘 / 设备 / 家庭
// ===========================================================================

/** 页面挂载：清空挂载点并返回视图根节点。 */
function mountView(app) {
  const view = document.createElement('div');
  app.mountEl.replaceChildren(view);
  return view;
}

/** 首次进入时从 API 读取分页数据（统一 loading/error 处理）。 */
async function loadInto(container, loader, render) {
  showLoading(container, 6);
  try {
    const data = await loader();
    container.innerHTML = render(data);
    return data;
  } catch (error) {
    showError(container, error, () => loadInto(container, loader, render));
    return null;
  }
}

// ---------------------------------------------------------------------------
// 2.1 登录页（#/login）
// ---------------------------------------------------------------------------
const LOGIN_ERROR_TEXT = {
  invalid_credentials: '账号或密码错误',
  invalid_totp: '动态验证码错误或已过期',
  totp_required: '该账号已开启 2FA，请填写动态验证码',
  locked: '登录失败次数过多，请稍后再试',
  network_error: '网络连接失败，请检查网络后重试',
};

export function renderLogin(app) {
  const view = mountView(app);
  view.className = 'login-page';
  view.innerHTML = `
    <div class="login-shell">
      <div class="login-brand-col">
        <div class="brand-mark">${icon('shield', 24)}</div>
        <div>
          <h1>kids-cloud 商家后台</h1>
          <p>设备、家庭、订单、激活码与续费的一站式运营控制台。仅限内部授权人员使用。</p>
        </div>
        <div class="brand-points">
          <div class="brand-point">${icon('lock', 16)}HttpOnly Cookie 会话 + CSRF 双提交防护</div>
          <div class="brand-point">${icon('audit', 16)}所有写操作写入审计日志</div>
          <div class="brand-point">${icon('shield', 16)}不开放注册，账号由超级管理员创建</div>
        </div>
        <div class="login-foot">© kids-cloud · 商家后台 v1.0</div>
      </div>
      <div class="login-form-col">
        <h2>管理员登录</h2>
        <div class="login-sub">${app.sessionExpired ? '会话已失效，请重新登录' : '请输入管理员账号与密码'}</div>
        <form id="login-form" novalidate>
          <div class="form-grid">
            ${formField({ label: '账号', name: 'username', required: true, placeholder: '请输入管理员账号', autocomplete: 'username' })}
            ${formField({ label: '密码', name: 'password', type: 'password', required: true, placeholder: '请输入密码', autocomplete: 'current-password' })}
            ${formField({
              label: '动态验证码（2FA）',
              name: 'totp',
              placeholder: '6 位动态验证码',
              autocomplete: 'one-time-code',
              hint: '未开启 2FA 时留空即可',
            })}
          </div>
          <div class="form-error hidden" data-login-error style="margin-top:14px"></div>
          <div class="login-actions">
            <button class="btn btn-primary btn-block" type="submit" data-login-submit>登录</button>
            <div class="login-tip">连续失败 5 次将锁定 15 分钟 · 操作全程审计</div>
          </div>
        </form>
      </div>
    </div>`;

  const form = view.querySelector('#login-form');
  const errorBox = view.querySelector('[data-login-error]');
  const submitBtn = view.querySelector('[data-login-submit]');
  let busy = false;

  const showLoginError = (message, code = null) => {
    errorBox.classList.remove('hidden');
    errorBox.innerHTML = `${icon('alertTriangle', 18)}<div><div>${esc(message)}</div>${code ? `<code>${esc(code)}</code>` : ''}</div>`;
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    errorBox.classList.add('hidden');
    const data = Object.fromEntries(new FormData(form).entries());
    const username = String(data.username || '').trim();
    const password = String(data.password || '');
    const totp = String(data.totp || '').trim();
    if (!username || !password) {
      showLoginError('请填写账号与密码');
      return;
    }
    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '登录中…';
    try {
      await app.login({ username, password, ...(totp ? { totp } : {}) });
    } catch (error) {
      const code = error && error.code ? error.code : 'unknown_error';
      const message = LOGIN_ERROR_TEXT[code] || (error && error.message) || '登录失败，请稍后重试';
      showLoginError(message, code);
      const passwordInput = form.querySelector('[name="password"]');
      if (passwordInput) {
        passwordInput.focus();
        passwordInput.select();
      }
    } finally {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '登录';
    }
  });

  window.setTimeout(() => {
    const usernameInput = form.querySelector('[name="username"]');
    if (usernameInput) usernameInput.focus();
  }, 30);
}

// ---------------------------------------------------------------------------
// 2.2 仪表盘（#/）
// ---------------------------------------------------------------------------
export async function renderDashboard(app) {
  const view = mountView(app);
  view.innerHTML = pageHead(
    '仪表盘',
    '设备与家庭经营总览 · 数据实时来自 admin-api',
    `<button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  );
  const body = document.createElement('div');
  view.appendChild(body);
  bindActs(view, { refresh: () => renderDashboard(app) });

  showLoading(body, 8);
  let data;
  try {
    data = await app.api.dashboard();
  } catch (error) {
    showError(body, error, () => renderDashboard(app));
    return;
  }

  const stats = (data && data.stats) || {};
  const expiring = Array.isArray(data && data.expiring) ? data.expiring : [];
  const recentAudit = Array.isArray(data && data.recent_audit) ? data.recent_audit : [];
  const versions = Array.isArray(data && data.version_distribution) ? data.version_distribution : [];

  const statCards = [
    { key: 'devices_total', label: '设备总数', icon: 'device', href: '#/devices', desc: '已登记设备' },
    { key: 'devices_online', label: '在线设备', icon: 'wifi', tone: 'info', href: '#/devices', desc: '当前在线' },
    { key: 'families_total', label: '家庭总数', icon: 'family', href: '#/families', desc: '购买客户' },
    { key: 'devices_unactivated', label: '未激活设备', icon: 'clock', tone: 'warn', href: '#/devices', desc: '待首次激活' },
    { key: 'services_expiring_30d', label: '30 天内到期', icon: 'service', tone: 'warn', href: '#/service', desc: '需跟进续费' },
    { key: 'open_alerts', label: '未处理告警', icon: 'alert', tone: 'danger', href: '#/alerts', desc: '需要运营处理' },
  ];

  const cardsHtml = statCards
    .map((card) => {
      const tone = card.tone ? ` ${card.tone}` : '';
      return `<button class="stat-card" type="button" data-act="go" data-href="${esc(card.href)}">
        <div class="stat-top">
          <span class="stat-label">${esc(card.label)}</span>
          <span class="stat-icon${tone}">${icon(card.icon, 17)}</span>
        </div>
        <span class="stat-value">${fmtNumber(stats[card.key] ?? 0)}</span>
        <span class="stat-foot">${esc(card.desc)}</span>
      </button>`;
    })
    .join('');

  const metaLine = `<div class="row" style="margin-top:14px">
    <span class="pill">${icon('order', 13)}待处理订单 <b style="margin-left:2px">${fmtNumber(stats.orders_pending ?? 0)}</b></span>
    <span class="pill brand">${icon('service', 13)}本月续费 <b style="margin-left:2px">${fmtNumber(stats.renewals_this_month ?? 0)}</b></span>
    <span class="pill">${icon('alert', 13)}告警总数以未处理优先</span>
  </div>`;

  const expiringHtml = expiring.length
    ? dataTable({
        columns: [
          {
            label: '家庭',
            render: (row) => `<div class="cell-main">${esc(row.parent_nick || row.family_id || '—')}</div>
              <div class="cell-sub mono">${esc(row.family_id || '')}</div>`,
          },
          { label: '到期时间', render: (row) => `${fmtDate(row.service_expires_at)}` },
          {
            label: '剩余',
            render: (row) =>
              badge(row.days_left === undefined || row.days_left === null ? daysLeftText(row.service_expires_at) : `剩余 ${row.days_left} 天`, daysLeftTone(row.service_expires_at)),
          },
          {
            label: '',
            class: 'actions',
            render: (row) =>
              `<button class="btn btn-soft btn-sm" type="button" data-act="renew" data-id="${esc(row.family_id || '')}">续费</button>`,
          },
        ],
        rows: expiring,
        rowAttrs: (row) => `class="clickable" data-act="expire-row" data-id="${esc(row.family_id || '')}"`,
      })
    : emptyStateHtml({ iconName: 'service', title: '30 天内没有到期家庭', desc: '服务期管理很从容，保持关注即可。' });

  const auditHtml = recentAudit.length
    ? dataTable({
        columns: [
          { label: '时间', class: 'nowrap', render: (row) => fmtDateTime(row.ts) },
          { label: '操作员', render: (row) => esc(row.operator_name || '—') },
          { label: '动作', render: (row) => `<span class="mono small">${esc(row.action || '—')}</span>` },
          {
            label: '目标',
            render: (row) => `${esc(row.target_type || '—')}${row.target_id ? `<span class="cell-sub mono">${esc(row.target_id)}</span>` : ''}`,
          },
          { label: '结果', render: (row) => auditResultBadge(row.result) },
        ],
        rows: recentAudit.slice(0, 8),
      })
    : emptyStateHtml({ iconName: 'audit', title: '暂无审计记录' });

  const totalVersionCount = versions.reduce((sum, item) => sum + (Number(item.count) || 0), 0);
  const versionHtml = versions.length
    ? `<div class="bar-list">${versions
        .map((item) => {
          const count = Number(item.count) || 0;
          const percent = totalVersionCount > 0 ? Math.max(2, Math.round((count / totalVersionCount) * 100)) : 0;
          return `<div class="bar-row">
            <span class="bar-label mono" title="${esc(item.fw_version || '')}">${esc(item.fw_version || '未知')}</span>
            <span class="bar-track"><i class="bar-fill" style="width:${percent}%;background:${percent > 60 ? 'var(--brand)' : 'var(--info)'}"></i></span>
            <span class="bar-num">${fmtNumber(count)}</span>
          </div>`;
        })
        .join('')}</div>`
    : emptyStateHtml({ iconName: 'server', title: '暂无固件版本数据', desc: '设备上报固件版本后自动统计。' });

  body.innerHTML = `
    <div class="stat-grid">${cardsHtml}</div>
    ${metaLine}
    <div class="grid grid-2 mt-14">
      <div class="card">
        <div class="card-hd"><h3>即将到期（30 天内）</h3><span class="card-sub">点击行可进入家庭续费</span><span class="spacer"></span>
          <a class="btn-link" href="#/service">服务续费</a>
        </div>
        <div class="card-bd">${expiringHtml}</div>
      </div>
      <div class="card">
        <div class="card-hd"><h3>固件版本分布</h3><span class="card-sub">用于判断升级覆盖率</span></div>
        <div class="card-bd">${versionHtml}</div>
      </div>
    </div>
    <div class="card mt-14">
      <div class="card-hd"><h3>最近审计</h3><span class="card-sub">所有后台写操作留痕</span><span class="spacer"></span>
        <a class="btn-link" href="#/audit">查看全部</a>
      </div>
      <div class="card-bd">${auditHtml}</div>
    </div>
    <div class="grid grid-2 mt-14" data-v15-cards></div>`;

  bindActs(body, {
    go: (el) => app.navigate(el.dataset.href || '#/'),
    renew: (el, event) => {
      event.stopPropagation();
      openRenewModal(app, el.dataset.id, { onDone: () => renderDashboard(app) });
    },
    'expire-row': (el) => {
      if (el.dataset.id) app.navigate(`#/families/${encodeURIComponent(el.dataset.id)}?renew=1`);
    },
  });
  void renderV15Cards(app, body.querySelector('[data-v15-cards]'));
}


// ---------------------------------------------------------------------------
// 2.2b 经营仪表盘 v2（KPI + 趋势图 + 状态环图 + 快捷入口）
// ---------------------------------------------------------------------------
function _chartCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.round(rect.width));
  const h = Math.max(120, Math.round(rect.height));
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function _fmtDay(day) {
  const parts = String(day || '').split('-');
  return parts.length >= 2 ? `${Number(parts[0])}/${Number(parts[1])}` : String(day || '');
}

/** 折线图：series = [{label,color,data:number[]}]，labels = string[] */
export function drawTrendChart(canvas, labels, series) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const { ctx, w, h } = _chartCanvas(canvas);
  const pad = { l: 34, r: 14, t: 14, b: 24 };
  const cw = w - pad.l - pad.r;
  const ch = h - pad.t - pad.b;
  const max = Math.max(1, ...series.flatMap((s) => (s.data || []).map((v) => Number(v) || 0)));
  const stepX = labels.length > 1 ? cw / (labels.length - 1) : cw;
  ctx.clearRect(0, 0, w, h);
  // grid
  ctx.strokeStyle = '#EEF1F5';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#9AA3AF';
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (ch * i) / 4;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillText(String(Math.round((max * (4 - i)) / 4)), pad.l - 6, y + 4);
  }
  // x labels
  ctx.textAlign = 'center';
  labels.forEach((label, i) => {
    if (labels.length > 8 && i % 2 === 1) return;
    const x = pad.l + stepX * i;
    ctx.fillText(_fmtDay(label), x, h - 6);
  });
  // lines + area
  series.forEach((s) => {
    const vals = (s.data || []).map((v) => Number(v) || 0);
    if (vals.length === 0) return;
    const pts = vals.map((v, i) => [pad.l + stepX * i, pad.t + ch - (v / max) * ch]);
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 2.2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
    const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ch);
    grad.addColorStop(0, s.color + '33');
    grad.addColorStop(1, s.color + '00');
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pad.t + ch);
    pts.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(pts[pts.length - 1][0], pad.t + ch);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  });
}

/** 环图：segments = [{label,value,color}] */
export function drawDonutChart(canvas, segments, centerText) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const { ctx, w, h } = _chartCanvas(canvas);
  const cx = w / 2;
  const cy = h / 2;
  const radius = Math.min(w, h) / 2 - 12;
  const inner = radius * 0.64;
  const total = segments.reduce((s, seg) => s + (Number(seg.value) || 0), 0);
  ctx.clearRect(0, 0, w, h);
  if (total <= 0) {
    ctx.beginPath();
    ctx.arc(cx, cy, (radius + inner) / 2, 0, Math.PI * 2);
    ctx.strokeStyle = '#EEF1F5';
    ctx.lineWidth = radius - inner;
    ctx.stroke();
  } else {
    let start = -Math.PI / 2;
    segments.forEach((seg) => {
      const value = Number(seg.value) || 0;
      if (value <= 0) return;
      const angle = (value / total) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, start, start + angle);
      ctx.arc(cx, cy, inner, start + angle, start, true);
      ctx.closePath();
      ctx.fillStyle = seg.color;
      ctx.fill();
      start += angle;
    });
  }
  ctx.fillStyle = '#1A1D21';
  ctx.font = '600 22px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(String(total), cx, cy + 2);
  ctx.fillStyle = '#9AA3AF';
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillText(centerText || '总计', cx, cy + 20);
}

function dashKpi(items) {
  return `<div class="kpi-grid">${items
    .map(
      (it) => `<button class="kpi${it.tone ? ' is-' + it.tone : ''}" type="button" data-act="go" data-href="${esc(it.href || '#/')}">
        <span class="kpi-icon">${icon(it.icon || 'chart', 18)}</span>
        <span class="kpi-body">
          <span class="kpi-label">${esc(it.label)}</span>
          <span class="kpi-value">${fmtNumber(it.value ?? 0)}${it.unit ? `<small>${esc(it.unit)}</small>` : ''}</span>
          <span class="kpi-sub">${esc(it.sub || '')}</span>
        </span>
      </button>`,
    )
    .join('')}</div>`;
}

export async function renderDashboardV2(app) {
  const view = mountView(app);
  const hour = new Date().getHours();
  const greet = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好';
  const nickname = (app.profile && (app.profile.display_name || app.profile.username)) || '';
  view.innerHTML = pageHead(
    `经营总览`,
    `${greet}${nickname ? `，${nickname}` : ''} · 设备 / 客户 / 服务 / 收入的一站式看板`,
    `<button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  );
  const body = document.createElement('div');
  view.appendChild(body);
  bindActs(view, { refresh: () => renderDashboardV2(app) });
  showLoading(body, 10);

  let data;
  try {
    data = await app.api.dashboard();
  } catch (error) {
    showError(body, error, () => renderDashboardV2(app));
    return;
  }
  const stats = (data && data.stats) || {};
  const expiring = Array.isArray(data && data.expiring) ? data.expiring : [];
  const recentAudit = Array.isArray(data && data.recent_audit) ? data.recent_audit : [];
  const versions = Array.isArray(data && data.version_distribution) ? data.version_distribution : [];
  const trend = Array.isArray(data && data.trend) ? data.trend : [];
  const online = Number(stats.devices_online || 0);
  const unactivated = Number(stats.devices_unactivated || 0);
  // 以图例口径校正总量：dashboard API 的 devices_total 与
  // online/unactivated 计数可能来自不同快照，避免出现“中心 2 台、在线率 100%”。
  const total = Math.max(Number(stats.devices_total || 0), online + unactivated);
  const offline = Math.max(0, total - online - unactivated);
  const chartTotal = online + offline + unactivated;
  const onlineRate = chartTotal > 0 ? Math.round((online / chartTotal) * 100) : 0;

  const kpis = dashKpi([
    { label: '设备总数', value: total, icon: 'device', sub: '已登记设备', href: '#/devices', tone: 'brand' },
    { label: '在线设备', value: online, icon: 'wifi', sub: `在线率 ${onlineRate}%`, href: '#/devices', tone: 'info' },
    { label: '家庭/客户', value: stats.families_total ?? 0, icon: 'family', sub: '已购买客户', href: '#/families' },
    { label: '待激活设备', value: unactivated, icon: 'clock', sub: '待首次绑定', href: '#/devices', tone: 'warn' },
    { label: '30 天内到期', value: stats.services_expiring_30d ?? 0, icon: 'service', sub: '需跟进续费', href: '#/service', tone: 'warn' },
    { label: '待处理订单', value: stats.orders_pending ?? 0, icon: 'order', sub: '等待处理', href: '#/orders' },
    { label: '待处理工单', value: stats.open_tickets ?? 0, icon: 'message', sub: '客服待响应', href: '#/tickets' },
    { label: '未处理告警', value: stats.open_alerts ?? 0, icon: 'alert', sub: '需运营处理', href: '#/alerts', tone: 'danger' },
  ]);

  const quick = `<div class="quick-bar">
    <span class="quick-title">快捷操作</span>
    <button class="btn btn-primary btn-sm" type="button" data-act="go" data-href="#/orders">${icon('order', 14)}登记订单</button>
    <button class="btn btn-soft btn-sm" type="button" data-act="go" data-href="#/tickets">${icon('message', 14)}新建工单</button>
    <button class="btn btn-soft btn-sm" type="button" data-act="go" data-href="#/service">${icon('service', 14)}登记续费</button>
    <button class="btn btn-soft btn-sm" type="button" data-act="go" data-href="#/alerts">${icon('alert', 14)}生成告警</button>
    <button class="btn btn-ghost btn-sm" type="button" data-act="go" data-href="#/devices">${icon('device', 14)}设备管理</button>
  </div>`;

  const trendLabels = trend.map((row) => row.day);
  const trendSeries = [
    { label: '新增设备', color: '#1FA971', data: trend.map((row) => Number(row.devices) || 0) },
    { label: '新增订单', color: '#3B82F6', data: trend.map((row) => Number(row.orders) || 0) },
    { label: '续费', color: '#F59E0B', data: trend.map((row) => Number(row.renewals) || 0) },
  ];
  const hasTrend = trend.length > 0;

  const donutSegs = [
    { label: '在线', value: online, color: '#1FA971' },
    { label: '离线', value: offline, color: '#94A3B8' },
    { label: '待激活', value: unactivated, color: '#F59E0B' },
  ];
  const donutLegend = donutSegs
    .map(
      (seg) => `<li><i style="background:${seg.color}"></i><span>${esc(seg.label)}</span><b>${fmtNumber(seg.value)}</b></li>`,
    )
    .join('');

  const totalVersionCount = versions.reduce((sum, item) => sum + (Number(item.count) || 0), 0);
  const versionHtml = versions.length
    ? `<div class="bar-list">${versions
        .map((item) => {
          const count = Number(item.count) || 0;
          const percent = totalVersionCount > 0 ? Math.max(2, Math.round((count / totalVersionCount) * 100)) : 0;
          return `<div class="bar-row">
            <span class="bar-label mono" title="${esc(item.fw_version || '')}">${esc(item.fw_version || '未知')}</span>
            <span class="bar-track"><i class="bar-fill" style="width:${percent}%"></i></span>
            <span class="bar-num">${fmtNumber(count)}</span>
          </div>`;
        })
        .join('')}</div>`
    : `<div class="chart-empty">暂无固件版本数据</div>`;

  const expiringHtml = expiring.length
    ? dataTable({
        columns: [
          {
            label: '家庭',
            render: (row) => `<div class="cell-main">${esc(row.parent_nick || row.family_id || '—')}</div>
              <div class="cell-sub mono">${esc(row.family_id || '')}</div>`,
          },
          { label: '到期', render: (row) => fmtDate(row.service_expires_at) },
          {
            label: '剩余',
            render: (row) =>
              badge(
                row.days_left === undefined || row.days_left === null ? daysLeftText(row.service_expires_at) : `剩余 ${row.days_left} 天`,
                daysLeftTone(row.service_expires_at),
              ),
          },
          {
            label: '',
            class: 'actions',
            render: (row) => `<button class="btn btn-soft btn-sm" type="button" data-act="renew" data-id="${esc(row.family_id || '')}">续费</button>`,
          },
        ],
        rows: expiring.slice(0, 6),
      })
    : `<div class="chart-empty">30 天内没有到期家庭</div>`;

  const auditHtml = recentAudit.length
    ? dataTable({
        columns: [
          { label: '时间', class: 'nowrap', render: (row) => fmtDateTime(row.ts) },
          { label: '操作员', render: (row) => esc(row.operator_name || '—') },
          { label: '动作', render: (row) => `<span class="mono small">${esc(row.action || '—')}</span>` },
          { label: '结果', render: (row) => auditResultBadge(row.result) },
        ],
        rows: recentAudit.slice(0, 7),
      })
    : `<div class="chart-empty">暂无审计记录</div>`;

  const attention = [
    { label: '未处理告警', value: stats.open_alerts ?? 0, href: '#/alerts', tone: 'danger', icon: 'alert' },
    { label: '待处理工单', value: stats.open_tickets ?? 0, href: '#/tickets', tone: 'warn', icon: 'message' },
    { label: '待处理订单', value: stats.orders_pending ?? 0, href: '#/orders', tone: 'info', icon: 'order' },
    { label: '待激活设备', value: unactivated, href: '#/devices', tone: 'warn', icon: 'device' },
    { label: 'OTA 排队', value: stats.ota_jobs_queued ?? 0, href: '#/ota', tone: 'info', icon: 'chip' },
  ]
    .map(
      (it) => `<button class="mini-stat is-${it.tone}" type="button" data-act="go" data-href="${esc(it.href)}">
        <span class="mini-icon">${icon(it.icon, 16)}</span>
        <span class="mini-value">${fmtNumber(it.value)}</span>
        <span class="mini-label">${esc(it.label)}</span>
      </button>`,
    )
    .join('');

  body.innerHTML = `
    ${quick}
    ${kpis}
    <div class="dash-grid">
      <div class="card chart-card">
        <div class="card-hd"><h3>近 14 天经营趋势</h3><span class="card-sub">新增设备 / 订单 / 续费</span><span class="spacer"></span>
          <div class="legend">${trendSeries.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')}</div>
        </div>
        <div class="card-bd chart-bd">
          <canvas data-chart="trend" aria-label="近14天经营趋势"></canvas>
          ${hasTrend ? '' : '<div class="chart-empty-overlay">暂无趋势数据</div>'}
        </div>
      </div>
      <div class="card">
        <div class="card-hd"><h3>设备状态</h3><span class="card-sub">在线率 ${onlineRate}%</span><span class="spacer"></span><a class="btn-link" href="#/devices">管理设备</a></div>
        <div class="card-bd donut-bd">
          <canvas data-chart="donut" aria-label="设备状态分布"></canvas>
          <ul class="donut-legend">${donutLegend}</ul>
        </div>
      </div>
    </div>
    <div class="dash-grid">
      <div class="card">
        <div class="card-hd"><h3>即将到期（30 天内）</h3><span class="card-sub">点击续费</span><span class="spacer"></span><a class="btn-link" href="#/service">全部</a></div>
        <div class="card-bd">${expiringHtml}</div>
      </div>
      <div class="card">
        <div class="card-hd"><h3>固件版本分布</h3><span class="card-sub">升级覆盖率</span><span class="spacer"></span><a class="btn-link" href="#/firmware">固件</a></div>
        <div class="card-bd">${versionHtml}</div>
      </div>
    </div>
    <div class="dash-grid dash-grid-2-1">
      <div class="card">
        <div class="card-hd"><h3>最近审计</h3><span class="card-sub">后台写操作留痕</span><span class="spacer"></span><a class="btn-link" href="#/audit">查看全部</a></div>
        <div class="card-bd">${auditHtml}</div>
      </div>
      <div class="card">
        <div class="card-hd"><h3>待处理提醒</h3><span class="card-sub">优先处理红黄项</span></div>
        <div class="card-bd mini-grid">${attention}</div>
      </div>
    </div>`;

  bindActs(body, {
    go: (el) => app.navigate(el.dataset.href || '#/'),
    renew: (el, event) => {
      event.stopPropagation();
      openRenewModal(app, el.dataset.id, { onDone: () => renderDashboardV2(app) });
    },
  });

  const trendCanvas = body.querySelector('[data-chart="trend"]');
  const donutCanvas = body.querySelector('[data-chart="donut"]');
  const drawAll = () => {
    drawTrendChart(trendCanvas, trendLabels, trendSeries);
    drawDonutChart(donutCanvas, donutSegs, '设备');
  };
  requestAnimationFrame(drawAll);
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(drawAll);
    if (trendCanvas) ro.observe(trendCanvas);
    if (donutCanvas) ro.observe(donutCanvas);
  }
}

// ---------------------------------------------------------------------------
// 2.3 设备列表（#/devices）
// ---------------------------------------------------------------------------
function adminCsvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

function exportDevicesCsv(items) {
  if (!items || items.length === 0) { toast('当前没有可导出的数据', { type: 'info' }); return; }
  const header = ['device_id', 'display_name', 'model', 'fw_version', 'status', 'online', 'owner_user', 'last_seen_at'];
  const rows = items.map((row) => [
    row.device_id, row.display_name, row.model, row.fw_version, row.status,
    row.online === true ? 'online' : row.online === false ? 'offline' : '',
    row.owner_user, row.last_seen_at,
  ]);
  const csv = '\ufeff' + [header, ...rows].map((row) => row.map(adminCsvField).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'devices-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function renderDevices(app) {
  const view = mountView(app);
  const state = { q: '', status: 'all', online: '', page: 1, pageSize: 20 };

  view.innerHTML = `${pageHead('设备管理', '按设备编号 / 家庭搜索，查看在线与授权状态，执行远程动作', `<button class="btn btn-ghost btn-sm" type="button" data-act="export-devices">${icon('download', 14)}导出 CSV</button>`)}
    <div class="card mb-14">
      <div class="toolbar">
        <div class="search-box">
          ${icon('search', 16)}
          <input class="input" type="search" placeholder="搜索设备 ID / 型号 / 家庭" data-search autocomplete="off" />
        </div>
        <select class="select filter-select" data-filter-status>
          <option value="all">全部状态</option>
          <option value="active">已启用</option>
          <option value="disabled">已停用</option>
          <option value="unactivated">未激活</option>
        </select>
        <select class="select filter-select" data-filter-online>
          <option value="">全部在线状态</option>
          <option value="true">在线</option>
          <option value="false">离线</option>
        </select>
        <div class="toolbar-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button>
          <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>
        </div>
      </div>
    </div>
    <div data-list></div>`;

  const list = view.querySelector('[data-list]');
  const searchInput = view.querySelector('[data-search]');
  const statusSelect = view.querySelector('[data-filter-status]');
  const onlineSelect = view.querySelector('[data-filter-online]');
  let lastItems = [];
  const selected = new Set();
  view.querySelector('[data-act="export-devices"]').addEventListener('click', () => exportDevicesCsv(lastItems));
  const batchActionOptions = [
    ['net.block', '断网'], ['net.allow', '限时放行'], ['quiz.enable', '开启答题'],
    ['quiz.disable', '关闭答题'], ['config.resend', '重发配置'], ['ota.check', '检查 OTA'],
  ];

  async function load() {
    showLoading(list, 7);
    let payload;
    try {
      payload = await app.api.devices({
        q: state.q || undefined,
        status: state.status === 'all' ? undefined : state.status,
        online: state.online || undefined,
        page: state.page,
        page_size: state.pageSize,
      });
    } catch (error) {
      showError(list, error, load);
      return;
    }
    const page = normalizePage(payload);
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    lastItems = page.items;

    if (page.items.length === 0 && (state.q || state.status !== 'all' || state.online)) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'search',
        title: '没有匹配的设备',
        desc: '试试调整搜索关键词或筛选条件。',
        actionLabel: '清空筛选',
        actionAttr: 'data-act="reset"',
      })}</div>`;
      bindActs(list, { reset: () => resetFilters() });
      return;
    }
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'device',
        title: '还没有设备',
        desc: '请先在激活码/订单流程中登记整机，或通过 bind-api 创建设备。',
      })}</div>`;
      return;
    }

    for (const id of [...selected]) if (!page.items.some((row) => row.device_id === id)) selected.delete(id);
    const batchBar = `<div class="batch-bar" data-batch-bar>
      <label class="batch-check"><input type="checkbox" data-act="batch-all" /> 全选本页</label>
      <select class="select input-sm" data-batch-action>${batchActionOptions.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      <button class="btn btn-primary btn-sm" type="button" data-act="batch-submit" disabled>批量执行</button>
      <span class="batch-count" data-batch-count>已选 0 台</span>
      <span class="batch-hint">逐台下发到各自设备 topic，不广播；逐台审计</span>
    </div>`;
    list.innerHTML = `<div class="card">${batchBar}${dataTable({
      columns: [
        {
          label: '',
          class: 'batch-col',
          render: (row) => `<input type="checkbox" data-act="select-row" data-id="${esc(row.device_id)}" ${selected.has(row.device_id) ? 'checked' : ''} aria-label="选择设备 ${esc(row.device_id)}" />`,
        },
        {
          label: '设备 ID',
          render: (row) => `<div class="cell-main mono">${esc(row.device_id || '—')}</div>
            <div class="cell-sub">${esc(row.display_name || '')}${row.display_name ? ' · ' : ''}${esc(row.model || '未知型号')}</div>`,
        },
        { label: '固件', render: (row) => `<span class="mono small">${esc(row.fw_version || '—')}</span>` },
        {
          label: '归属家庭',
          render: (row) =>
            row.owner_user
              ? `<a href="#/families/${encodeURIComponent(row.owner_user)}" data-act="family" data-id="${esc(row.owner_user)}">${esc(row.parent_nick || row.owner_user)}</a>
                 <div class="cell-sub mono">${esc(row.owner_user)}</div>`
              : '<span class="cell-muted">未绑定</span>',
        },
        { label: '状态', render: (row) => deviceStatusBadge(row.status) },
        { label: '在线', render: (row) => onlineBadge(row.online) },
        {
          label: '服务到期',
          render: (row) =>
            row.service_expires_at
              ? `<span class="badge badge-${daysLeftTone(row.service_expires_at)}">${esc(daysLeftText(row.service_expires_at))}</span>
                 <div class="cell-sub">${fmtDate(row.service_expires_at)}</div>`
              : '<span class="cell-muted">—</span>',
        },
        { label: '最后在线', render: (row) => `<span title="${esc(fmtDateTime(row.last_seen_at))}">${esc(fmtRelative(row.last_seen_at))}</span>` },
        {
          label: '',
          class: 'actions',
          render: (row) =>
            `<button class="btn btn-ghost btn-sm" type="button" data-act="detail" data-id="${esc(row.device_id)}">详情</button>`,
        },
      ],
      rows: page.items,
      rowAttrs: (row) => `class="clickable" data-act="row" data-id="${esc(row.device_id)}"`,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'select-row': (el, event) => {
        event.preventDefault();
        event.stopPropagation();
        const id = el.dataset.id;
        if (selected.has(id)) selected.delete(id); else selected.add(id);
        el.checked = selected.has(id);
        syncBatchBar();
      },
      'batch-all': (el, event) => {
        event.preventDefault();
        const ids = page.items.map((row) => row.device_id);
        const all = ids.every((id) => selected.has(id));
        ids.forEach((id) => (all ? selected.delete(id) : selected.add(id)));
        list.querySelectorAll('[data-act="select-row"]').forEach((box) => { box.checked = selected.has(box.dataset.id); });
        syncBatchBar();
      },
      'batch-submit': () => {
        if (selected.size === 0) { toast('请先勾选设备', { type: 'error' }); return; }
        const action = list.querySelector('[data-batch-action]')?.value || 'net.block';
        openBatchActionModal(app, [...selected], action, batchActionOptions, load);
      },
      row: (el) => openDeviceDrawer(app, el.dataset.id, load),
      detail: (el, event) => {
        event.stopPropagation();
        openDeviceDrawer(app, el.dataset.id, load);
      },
      family: (el, event) => {
        event.stopPropagation();
        app.navigate(`#/families/${encodeURIComponent(el.dataset.id)}`);
      },
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.q = '';
    state.status = 'all';
    state.online = '';
    state.page = 1;
    searchInput.value = '';
    statusSelect.value = 'all';
    onlineSelect.value = '';
    load();
  }

  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      state.q = searchInput.value.trim();
      state.page = 1;
      load();
    }, 260);
  });
  statusSelect.addEventListener('change', () => {
    state.status = statusSelect.value;
    state.page = 1;
    load();
  });
  onlineSelect.addEventListener('change', () => {
    state.online = onlineSelect.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.toolbar'), { refresh: load, reset: resetFilters });

  await load();
}

// ---------------------------------------------------------------------------
// 2.4 设备详情（#/devices/:id + 列表抽屉共用）
// ---------------------------------------------------------------------------
/** 契约 §3.3：仅 router-agent 已支持的动作可下发；其余显示“待插件支持”。 */
export const DEVICE_ACTIONS = [
  { id: 'net.block', label: '断网', icon: 'ban', danger: true, desc: '阻断该设备外网' },
  { id: 'net.allow', label: '放行', icon: 'wifi', minutes: true, desc: '限时恢复外网' },
  { id: 'quiz.enable', label: '开启答题', icon: 'lock', desc: '恢复答题上网模式' },
  { id: 'quiz.disable', label: '关闭答题', icon: 'unlock', desc: '关闭答题限制' },
  { id: 'quiz.unlock', label: '解锁', icon: 'key', minutes: true, desc: '临时解锁答题' },
  { id: 'quiz.extend', label: '延长答题', icon: 'clock', minutes: true, desc: '延长本次答题时长' },
  { id: 'net.whitelist.set', label: '设置白名单', icon: 'filter', cidr: true, desc: '下发 IPv4 白名单' },
  { id: 'device.disable', label: '停用设备', icon: 'ban', danger: true, desc: 'DB 停用并踢会话' },
  { id: 'device.enable', label: '启用设备', icon: 'play', desc: '恢复设备服务' },
  { id: 'device.reboot', label: '远程重启', icon: 'refresh', danger: true, desc: '重启路由器（约 30 秒后重新上线）' },
  { id: 'config.resend', label: '重发配置', icon: 'server', desc: '让路由器立即重发当前状态与配置' },
  { id: 'ota.check', label: '检查 OTA', icon: 'download', desc: '立即拉取已签名 manifest，按 OTA 策略安装' },
  { id: 'ota.update', label: 'OTA 下发', icon: 'download', ota: true, desc: '按 manifest_id/version 下发 OTA 任务' },
];

/** 已无插件不支持动作；保留空数组兼容旧引用。 */
export const UNSUPPORTED_ACTIONS = [];

/** 设备详情主体（抽屉与详情页共用）。 */
function deviceDetailHtml(app, data) {
  const payload = data && typeof data === 'object' ? data : {};
  const device = payload.device || payload.item || {};
  const family = payload.family || null;
  const meta = payload.meta || {};
  const recentAudit = Array.isArray(payload.recent_audit) ? payload.recent_audit : [];
  const recentActions = Array.isArray(payload.recent_actions) ? payload.recent_actions : [];
  const service = family
    ? family.service || {
        status: family.service_status,
        service_start_at: family.service_start_at,
        service_expires_at: family.service_expires_at,
      }
    : {};
  const expiresAt = device.service_expires_at || service.service_expires_at;

  const familyHtml = family && (family.user_id || family.id)
    ? `<div class="kv-grid">
        <div class="kv-item"><div class="kv-label">家庭账号</div><div class="kv-value mono">${esc(family.user_id || family.id)}</div></div>
        <div class="kv-item"><div class="kv-label">家长昵称</div><div class="kv-value">${esc(family.nick || family.parent_nick || '—')}</div></div>
        <div class="kv-item"><div class="kv-label">服务状态</div><div class="kv-value">${serviceStatusBadge(service.status)}</div></div>
        <div class="kv-item"><div class="kv-label">服务到期</div><div class="kv-value">${fmtDate(expiresAt)} ${expiresAt ? badge(daysLeftText(expiresAt), daysLeftTone(expiresAt)) : ''}</div></div>
        <div class="kv-item"><div class="kv-label">续费次数</div><div class="kv-value">${fmtNumber(service.renewal_count ?? 0)}</div></div>
        <div class="kv-item"><div class="kv-label">家庭详情</div><div class="kv-value"><a href="#/families/${encodeURIComponent(family.user_id || family.id)}" data-act="family-link">查看家庭</a></div></div>
      </div>`
    : `<div class="banner info">${icon('info', 16)}该设备尚未绑定家庭（未激活/库存状态），不能进行家长侧远程操作。</div>`;

  const mainInfo = `<div class="kv-grid">
    <div class="kv-item"><div class="kv-label">设备 ID</div><div class="kv-value mono">${esc(device.device_id || '—')}</div></div>
    <div class="kv-item"><div class="kv-label">型号</div><div class="kv-value">${esc(device.model || '—')}</div></div>
    <div class="kv-item"><div class="kv-label">固件版本</div><div class="kv-value mono">${esc(device.fw_version || '—')}</div></div>
    <div class="kv-item"><div class="kv-label">设备状态</div><div class="kv-value">${deviceStatusBadge(device.status)} ${onlineBadge(device.online === true || meta.online === true)}</div></div>
    <div class="kv-item"><div class="kv-label">显示名称 / 别名</div><div class="kv-value">${esc(device.display_name || '—')} <button class="btn-link" type="button" data-act="edit-device" style="margin-left:6px">编辑</button></div></div>
    <div class="kv-item"><div class="kv-label">绑定时间</div><div class="kv-value">${fmtDateTime(device.bound_at)}</div></div>
    <div class="kv-item"><div class="kv-label">最后在线</div><div class="kv-value">${fmtDateTime(device.last_seen_at || meta.last_seen_at)} <span class="dim small">（${esc(fmtRelative(device.last_seen_at || meta.last_seen_at))}）</span></div></div>
    <div class="kv-item"><div class="kv-label">首次激活</div><div class="kv-value">${fmtDateTime(meta.activated_at)}</div></div>
    <div class="kv-item"><div class="kv-label">备注</div><div class="kv-value">${esc(meta.notes || '—')}</div></div>
  </div>`;

  const actionsHtml = (() => {
    const buttons = DEVICE_ACTIONS.map((action) => {
      const allowed = app.canDeviceAction(action.id);
      const disabled = !allowed ? 'disabled' : '';
      const title = allowed ? action.desc : '当前账号无此动作权限';
      return `<button class="action-btn${action.danger ? ' danger' : ''}" type="button" data-act="device-action" data-action="${esc(action.id)}" ${disabled} title="${esc(title)}">
        <span class="action-name">${icon(action.icon, 15)}${esc(action.label)}</span>
        <span class="action-desc">${esc(action.desc)}</span>
      </button>`;
    }).join('');
    const pending = UNSUPPORTED_ACTIONS.map(
      (action) => `<button class="action-btn" type="button" disabled title="待路由器插件支持，后端不会伪造成功">
        <span class="action-name">${icon(action.icon, 15)}${esc(action.label)} <span class="tag-soon">待插件支持</span></span>
        <span class="action-desc">router-agent 尚未支持</span>
      </button>`,
    ).join('');
    return `<div class="action-grid">${buttons}${pending}</div>
      <div class="hint mt-8">动作通过 QoS1 提交给设备，后台记录审计；不等待设备回执（V1.5 订阅 result）。</div>`;
  })();

  const actionsTable = recentActions.length
    ? dataTable({
        columns: [
          { label: '时间', render: (row) => fmtDateTime(row.ts || row.created_at) },
          { label: '动作', render: (row) => {
            const id = row.detail && row.detail.action ? row.detail.action : row.action;
            const known = DEVICE_ACTIONS.find((a) => a.id === id);
            return `<span class="small">${esc(known ? known.label : (id || '—'))}</span>${row.detail && row.detail.params && Object.keys(row.detail.params).length ? `<div class="cell-sub mono">${esc(JSON.stringify(row.detail.params))}</div>` : ''}`;
          } },
          { label: '来源', render: (row) => row.source === 'parent_app' ? badge('手机端', 'info') : (row.source ? badge(row.source === 'admin_console' ? '商家后台' : row.source, 'neutral') : '—') },
          { label: '操作员', render: (row) => esc(row.operator_name || row.operator || '—') },
          { label: '结果', render: (row) => auditResultBadge(row.result || 'ok') },
        ],
        rows: recentActions.slice(0, 12),
      })
    : emptyStateHtml({ iconName: 'play', title: '暂无动作记录' });

  const auditTable = recentAudit.length
    ? dataTable({
        columns: [
          { label: '时间', render: (row) => fmtDateTime(row.ts) },
          { label: '操作员', render: (row) => esc(row.operator_name || '—') },
          { label: '动作', render: (row) => `<span class="mono small">${esc(row.action || '—')}</span>` },
          { label: '结果', render: (row) => auditResultBadge(row.result) },
        ],
        rows: recentAudit.slice(0, 8),
      })
    : emptyStateHtml({ iconName: 'audit', title: '暂无审计记录' });

  return `
    <div class="detail-hero">
      <div class="hero-icon">${icon('device', 25)}</div>
      <div>
        <div class="hero-title mono">${esc(device.device_id || '未知设备')}</div>
        <div class="hero-sub">${esc(device.model || '未知型号')} · ${esc(device.fw_version || '未知固件')} · ${esc(device.display_name || '未命名')}</div>
      </div>
      <div class="spacer"></div>
      <div class="row tight">${deviceStatusBadge(device.status)} ${onlineBadge(device.online === true || meta.online === true)}</div>
    </div>
    <div class="divider"></div>
    <div class="section-title">${icon('info', 15)}基本信息</div>
    ${mainInfo}
    <div class="divider"></div>
    <div class="section-title">${icon('family', 15)}家庭与服务期</div>
    ${familyHtml}
    <div class="divider"></div>
    <div class="section-title">${icon('play', 15)}远程动作<span class="spacer"></span><span class="dim tiny">危险动作需二次确认并填写原因</span></div>
    ${actionsHtml}
    <div class="divider"></div>
    <div class="section-title">${icon('play', 15)}最近动作</div>
    ${actionsTable}
    <div class="divider"></div>
    <div class="section-title">${icon('audit', 15)}审计记录</div>
    ${auditTable}`;
}

/** 设备详情页（#/devices/:id）。 */
export async function renderDeviceDetail(app) {
  const deviceId = app.route.params.id;
  const view = mountView(app);
  view.innerHTML = pageHead(
    '设备详情',
    `设备 ${deviceId} · 远程动作与审计`,
    `<a class="btn btn-ghost btn-sm" href="#/devices" data-act="back">${icon('arrowLeft', 14)}返回列表</a>
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  );
  const body = document.createElement('div');
  view.appendChild(body);
  bindActs(view, {
    back: (el, event) => {
      event.preventDefault();
      app.navigate('#/devices');
    },
    refresh: () => renderDeviceDetail(app),
  });

  async function load() {
    showLoading(body, 8);
    let data;
    try {
      data = await app.api.device(deviceId);
    } catch (error) {
      showError(body, error, load);
      return;
    }
    body.innerHTML = `<div class="card"><div class="card-bd">${deviceDetailHtml(app, data)}</div></div>`;
    bindActs(body, {
      'family-link': (el, event) => {
        event.preventDefault();
        app.navigate(el.getAttribute('href'));
      },
      'device-action': (el) => openDeviceActionModal(app, deviceId, el.dataset.action, load),
      'edit-device': () => openDeviceAliasModal(app, deviceId, data.device?.display_name || '', load),
    });
  }

  await load();
}

/** 设备详情抽屉（列表行点击）。 */
export async function openDeviceDrawer(app, deviceId, onChanged) {
  const handle = openDrawer({
    title: '设备详情',
    subtitle: deviceId,
    bodyHtml: `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(6)}</div>`,
  });
  try {
    const data = await app.api.device(deviceId);
    handle.body.innerHTML = deviceDetailHtml(app, data);
    const footer = document.createElement('div');
    footer.className = 'drawer-ft';
    footer.innerHTML = `<button class="btn btn-ghost" type="button" data-act="close-drawer">关闭</button>
      <button class="btn btn-primary" type="button" data-act="open-page">${icon('external', 14)}打开详情页</button>`;
    handle.drawer.appendChild(footer);
    bindActs(handle.body, {
      'family-link': (el, event) => {
        event.preventDefault();
        handle.close();
        app.navigate(el.getAttribute('href'));
      },
      'device-action': (el) =>
        openDeviceActionModal(app, deviceId, el.dataset.action, async () => {
          if (onChanged) await onChanged();
          handle.close();
        }),
      'edit-device': () =>
        openDeviceAliasModal(app, deviceId, data.device?.display_name || '', async () => {
          if (onChanged) await onChanged();
          handle.close();
        }),
    });
    bindActs(footer, {
      'close-drawer': () => handle.close(),
      'open-page': () => {
        handle.close();
        app.navigate(`#/devices/${encodeURIComponent(deviceId)}`);
      },
    });
  } catch (error) {
    handle.body.innerHTML = errorStateHtml(error);
    const retry = handle.body.querySelector('[data-retry]');
    if (retry)
      retry.addEventListener('click', () => {
        handle.close();
        openDeviceDrawer(app, deviceId, onChanged);
      });
  }
}

function isValidIpv4Cidr(value) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(String(value || '').trim());
  if (!match) return false;
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  return octets.every((n) => n >= 0 && n <= 255) && prefix >= 0 && prefix <= 32;
}

/** 批量动作弹窗：确认影响台数 + 逐台结果；后端按 deviceId 逐台发布。 */
export function openBatchActionModal(app, deviceIds, actionId, options, onDone) {
  const label = (options.find(([id]) => id === actionId) || [actionId, actionId])[1];
  const fields = [];
  if (actionId === 'net.allow') {
    fields.push(formField({ label: '时长（分钟，1–240）', name: 'minutes', type: 'number', value: '30', required: true, min: 1, max: 240 }));
  }
  fields.push(formField({ label: '操作原因', name: 'reason', type: 'textarea', required: true, placeholder: '必填，将写入每台设备的审计日志' }));
  return formModal({
    title: `批量执行：${label}`,
    subtitle: `将影响 ${deviceIds.length} 台设备`,
    bodyHtml: `<div class="banner warn">${icon('alertTriangle', 16)}将逐台向各自设备 topic 下发，不会广播；每台单独审计。请确认设备清单。</div>
      <div class="batch-targets mono">${deviceIds.map(esc).join('、')}</div>
      <div class="form-grid" style="grid-template-columns:1fr">${fields.join('')}</div>`,
    submitText: `确认执行（${deviceIds.length} 台）`,
    danger: actionId === 'net.block' || actionId === 'quiz.disable',
    validate: (values) => {
      const errors = {};
      if (String(values.reason || '').trim().length < 2) errors.reason = '请填写至少 2 个字符的操作原因';
      if (actionId === 'net.allow') {
        const m = Number(values.minutes);
        if (!Number.isInteger(m) || m < 1 || m > 240) errors.minutes = '时长需为 1–240 的整数分钟';
      }
      return errors;
    },
    onSubmit: async (values) => {
      const params = actionId === 'net.allow' ? { minutes: Number(values.minutes) } : {};
      const result = await app.api.batchDeviceActions({ action: actionId, device_ids: deviceIds, params, reason: String(values.reason).trim() });
      const rows = (result.results || []).map((r) => `<div class="batch-result-row ${r.ok ? 'ok' : 'fail'}">${r.ok ? '✓' : '✗'} <span class="mono">${esc(r.device_id)}</span> <span>${r.ok ? '已提交' : esc(r.error || '失败')}</span></div>`).join('');
      openDrawer({ title: '批量执行结果', subtitle: `${label} · 成功 ${result.success || 0} / 失败 ${result.failed || 0}`, bodyHtml: `<div class="batch-results">${rows || '<div class="cell-muted">无结果</div>'}</div>` });
      toast(`批量动作完成：成功 ${result.success || 0} 台，失败 ${result.failed || 0} 台`);
      if (onDone) await onDone();
      return result;
    },
  });
}

/** 设备别名弹窗：同型号/同固件批量设备的人类可读标识（不改变 device_id）。 */
export function openDeviceAliasModal(app, deviceId, currentName, onDone) {
  return formModal({
    title: '编辑设备别名',
    subtitle: `设备 ${deviceId}`,
    bodyHtml: `<div class="banner info">${icon('info', 16)}别名只用于商家页识别，不改变 device_id / MQTT 主题 / 历史绑定。</div>
      <div class="form-grid" style="grid-template-columns:1fr">
        ${formField({ label: '显示名称 / 别名', name: 'display_name', value: currentName || '', placeholder: '如：客厅路由器 / 张女士家', maxlength: 64, hint: '最多 64 字；可留空清除' })}
      </div>`,
    submitText: '保存别名',
    validate: (values) => {
      const name = String(values.display_name || '').trim();
      return name.length > 64 ? { display_name: '别名最多 64 个字符' } : {};
    },
    onSubmit: async (values) => {
      const result = await app.api.updateDeviceAlias(deviceId, String(values.display_name || '').trim());
      toast(`别名已更新：${result.display_name || '已清除'}`);
      if (onDone) await onDone();
      return result;
    },
  });
}

/** 设备动作弹窗：参数 + 原因（必填）+ 二次确认 → POST actions。 */
export function openDeviceActionModal(app, deviceId, actionId, onDone) {
  const action = DEVICE_ACTIONS.find((item) => item.id === actionId);
  if (!action) {
    toastApiError(new ApiError({ code: 'invalid_action', message: '未知动作，已阻止提交' }));
    return;
  }
  if (!app.canDeviceAction(actionId)) {
    toast('当前账号无权执行该动作', { type: 'error', code: 'forbidden' });
    return;
  }
  const fields = [];
  if (action.minutes) {
    fields.push(
      formField({
        label: '时长（分钟，1–240）',
        name: 'minutes',
        type: 'number',
        value: '30',
        required: true,
        min: 1,
        max: 240,
        hint: '按契约限制在 1–240 分钟',
      }),
    );
  }
  if (action.ota) {
    fields.push(
      formField({ label: 'manifest_id', name: 'manifest_id', required: true, placeholder: 'OTA manifest ID' }),
      formField({ label: '目标版本', name: 'version', required: true, placeholder: '如 1.3.2' }),
    );
  }
  if (action.cidr) {
    fields.push(
      formField({
        label: 'IPv4 白名单 CIDR',
        name: 'cidr',
        placeholder: '例如 192.168.1.0/24',
        required: true,
        hint: '必须是合法 IPv4 CIDR（如 10.0.0.0/8）',
      }),
    );
  }
  fields.push(
    formField({
      label: '操作原因',
      name: 'reason',
      type: 'textarea',
      required: true,
      placeholder: '请填写操作原因（必填，将写入审计日志）',
    }),
  );

  return formModal({
    title: `确认执行：${action.label}`,
    subtitle: `设备 ${deviceId} · 动作 ${action.id}`,
    bodyHtml: `<div class="banner info">${icon('info', 16)}动作将提交到设备（MQTT QoS1），后台只记录“已提交”，不等待设备回执。</div>
      <div class="form-grid" style="grid-template-columns:1fr">${fields.join('')}</div>`,
    submitText: action.danger ? '确认执行（危险）' : '确认提交',
    danger: action.danger,
    validate: (values) => {
      const errors = {};
      const reason = String(values.reason || '').trim();
      if (reason.length < 2) errors.reason = '请填写至少 2 个字符的操作原因';
      if (action.minutes) {
        const minutes = Number(values.minutes);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) errors.minutes = '时长需为 1–240 的整数分钟';
      }
      if (action.cidr && !isValidIpv4Cidr(values.cidr)) errors.cidr = '请输入合法的 IPv4 CIDR（例如 192.168.1.0/24）';
      if (action.ota) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(values.manifest_id || '').trim())) errors.manifest_id = 'manifest_id 非法';
        if (!/^[A-Za-z0-9._-]{1,32}$/.test(String(values.version || '').trim())) errors.version = '版本号非法';
      }
      return errors;
    },
    onSubmit: async (values) => {
      const params = {};
      if (action.minutes) params.minutes = Number(values.minutes);
      if (action.cidr) params.cidr = String(values.cidr).trim();
      if (action.ota) { params.manifest_id = String(values.manifest_id).trim(); params.version = String(values.version).trim(); }
      const result = await app.api.deviceAction(deviceId, {
        action: actionId,
        ...(Object.keys(params).length > 0 ? { params } : {}),
        reason: String(values.reason).trim(),
      });
      const auditId = result && result.audit_id ? ` · 审计 #${result.audit_id}` : '';
      toast(`动作已提交：${action.label}${auditId}`);
      if (onDone) await onDone();
      return result;
    },
  });
}

// ---------------------------------------------------------------------------
// 2.5 家庭列表（#/families）
// ---------------------------------------------------------------------------
export async function renderFamilies(app) {
  const view = mountView(app);
  const state = { q: '', service: '', page: 1, pageSize: 20 };

  view.innerHTML = `${pageHead('家庭/客户', '按家庭账号或昵称检索，查看设备数、服务期与续费状态')}
    <div class="card mb-14">
      <div class="toolbar">
        <div class="search-box">
          ${icon('search', 16)}
          <input class="input" type="search" placeholder="搜索家庭账号 / 家长昵称" data-search autocomplete="off" />
        </div>
        <select class="select filter-select" data-filter-service>
          <option value="">全部服务状态</option>
          <option value="active">服务中</option>
          <option value="grace">宽限期</option>
          <option value="expired">已过期</option>
        </select>
        <div class="toolbar-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button>
          <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>
        </div>
      </div>
    </div>
    <div data-list></div>`;

  const list = view.querySelector('[data-list]');
  const searchInput = view.querySelector('[data-search]');
  const serviceSelect = view.querySelector('[data-filter-service]');

  async function load() {
    showLoading(list, 7);
    let payload;
    try {
      payload = await app.api.families({
        q: state.q || undefined,
        service: state.service || undefined,
        page: state.page,
        page_size: state.pageSize,
      });
    } catch (error) {
      showError(list, error, load);
      return;
    }
    const page = normalizePage(payload);
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;

    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'family',
        title: state.q || state.service ? '没有匹配的家庭' : '还没有家庭',
        desc: state.q || state.service ? '试试调整搜索或筛选条件。' : '客户激活绑定设备后会自动出现在这里。',
        actionLabel: state.q || state.service ? '清空筛选' : '',
        actionAttr: 'data-act="reset"',
      })}</div>`;
      bindActs(list, { reset: () => resetFilters() });
      return;
    }

    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        {
          label: '家庭账号',
          render: (row) => `<div class="cell-main mono">${esc(row.user_id || '—')}</div>
            <div class="cell-sub">${esc(row.nick || '未设置昵称')}</div>`,
        },
        { label: '设备数', class: 'num', render: (row) => fmtNumber(row.device_count ?? 0) },
        { label: '服务状态', render: (row) => serviceStatusBadge(row.status) },
        { label: '服务开始', render: (row) => fmtDate(row.service_start_at) },
        {
          label: '服务到期',
          render: (row) =>
            row.service_expires_at
              ? `${fmtDate(row.service_expires_at)}<div class="cell-sub">${badge(daysLeftText(row.service_expires_at), daysLeftTone(row.service_expires_at))}</div>`
              : '<span class="cell-muted">—</span>',
        },
        { label: '创建时间', render: (row) => fmtDateTime(row.created_at) },
        {
          label: '',
          class: 'actions',
          render: (row) => `<button class="btn btn-ghost btn-sm" type="button" data-act="detail" data-id="${esc(row.user_id)}">详情</button>`,
        },
      ],
      rows: page.items,
      rowAttrs: (row) => `class="clickable" data-act="row" data-id="${esc(row.user_id)}"`,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      row: (el) => app.navigate(`#/families/${encodeURIComponent(el.dataset.id)}`),
      detail: (el, event) => {
        event.stopPropagation();
        app.navigate(`#/families/${encodeURIComponent(el.dataset.id)}`);
      },
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.q = '';
    state.service = '';
    state.page = 1;
    searchInput.value = '';
    serviceSelect.value = '';
    load();
  }

  let timer = null;
  searchInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.q = searchInput.value.trim();
      state.page = 1;
      load();
    }, 260);
  });
  serviceSelect.addEventListener('change', () => {
    state.service = serviceSelect.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.toolbar'), { refresh: load, reset: resetFilters });

  await load();
}

// ---------------------------------------------------------------------------
// 2.6 家庭详情（#/families/:id）
// ---------------------------------------------------------------------------
function serviceProgressHtml(service) {
  const start = service && service.service_start_at ? Date.parse(service.service_start_at) : NaN;
  const end = service && service.service_expires_at ? Date.parse(service.service_expires_at) : NaN;
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return '';
  const ratio = Math.min(1, Math.max(0, (Date.now() - start) / (end - start)));
  const percent = Math.round(ratio * 100);
  const tone = ratio >= 0.95 ? 'danger' : ratio >= 0.8 ? 'warn' : '';
  return `<div class="progress ${tone}"><i style="width:${percent}%"></i></div>
    <div class="row" style="justify-content:space-between;margin-top:6px">
      <span class="dim tiny">已使用 ${percent}%</span>
      <span class="dim tiny">到期 ${fmtDate(service.service_expires_at)}</span>
    </div>`;
}

export async function renderFamilyDetail(app) {
  const userId = app.route.params.id;
  const view = mountView(app);
  view.innerHTML = pageHead(
    '家庭详情',
    `家庭 ${userId} · 设备、服务期、订单与续费记录`,
    `<a class="btn btn-ghost btn-sm" href="#/families" data-act="back">${icon('arrowLeft', 14)}返回列表</a>
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  );
  const body = document.createElement('div');
  view.appendChild(body);
  bindActs(view, {
    back: (el, event) => {
      event.preventDefault();
      app.navigate('#/families');
    },
    refresh: () => renderFamilyDetail(app),
  });

  async function load({ autoRenew = false } = {}) {
    showLoading(body, 8);
    let data;
    try {
      data = await app.api.family(userId);
    } catch (error) {
      showError(body, error, load);
      return;
    }
    const payload = data && typeof data === 'object' ? data : {};
    const family = payload.family || {};
    const service = payload.service || {};
    const devices = Array.isArray(payload.devices) ? payload.devices : [];
    const orders = Array.isArray(payload.orders) ? payload.orders : [];
    const renewals = Array.isArray(payload.renewals) ? payload.renewals : [];

    const devicesHtml = devices.length
      ? dataTable({
          columns: [
            {
              label: '设备',
              render: (row) => `<div class="cell-main mono">${esc(row.device_id)}</div>
                <div class="cell-sub">${esc(row.model || '')}${row.fw_version ? ` · ${esc(row.fw_version)}` : ''}</div>`,
            },
            { label: '状态', render: (row) => deviceStatusBadge(row.status) },
            { label: '在线', render: (row) => onlineBadge(row.online) },
            { label: '绑定时间', render: (row) => fmtDateTime(row.bound_at) },
            {
              label: '',
              class: 'actions',
              render: (row) => `<button class="btn btn-ghost btn-sm" type="button" data-act="device" data-id="${esc(row.device_id)}">详情</button>`,
            },
          ],
          rows: devices,
        })
      : emptyStateHtml({ iconName: 'device', title: '该家庭暂无设备' });

    const ordersHtml = orders.length
      ? dataTable({
          columns: [
            { label: '订单号', class: 'mono', render: (row) => esc(row.order_no || '—') },
            { label: '类型', render: (row) => orderKindBadge(row.kind) },
            { label: '金额', class: 'num', render: (row) => fmtMoney(row.amount_cents) },
            { label: '状态', render: (row) => orderStatusBadge(row.status) },
            { label: '创建时间', render: (row) => fmtDateTime(row.created_at) },
          ],
          rows: orders,
        })
      : emptyStateHtml({ iconName: 'order', title: '该家庭暂无订单' });

    const renewalsHtml = renewals.length
      ? dataTable({
          columns: [
            { label: '续费时间', render: (row) => fmtDateTime(row.paid_at || row.created_at) },
            { label: '服务期', render: (row) => `${fmtDate(row.period_start)} ~ ${fmtDate(row.period_end)}` },
            { label: '金额', class: 'num', render: (row) => fmtMoney(row.amount_cents) },
            { label: '关联订单', render: (row) => (row.order_no ? `<span class="mono small">${esc(row.order_no)}</span>` : '<span class="cell-muted">—</span>') },
            { label: '备注', render: (row) => esc(row.note || '—') },
          ],
          rows: renewals,
        })
      : emptyStateHtml({ iconName: 'service', title: '暂无续费记录' });

    body.innerHTML = `
      <div class="grid grid-2">
        <div class="card">
          <div class="card-bd">
            <div class="detail-hero">
              <div class="hero-icon">${icon('family', 25)}</div>
              <div>
                <div class="hero-title mono">${esc(family.user_id || userId)}</div>
                <div class="hero-sub">${esc(family.nick || '未设置昵称')} · 服务状态 ${esc(SERVICE_STATUS_LABELS[family.status] || '未开通')} · 家长 ${esc(family.parent_status || '—')}</div>
              </div>
              <div class="spacer"></div>
              ${serviceStatusBadge(service.status)}
            </div>
            <div class="divider"></div>
            <div class="kv-grid">
              <div class="kv-item"><div class="kv-label">家庭账号</div><div class="kv-value mono">${esc(family.user_id || userId)}</div></div>
              <div class="kv-item"><div class="kv-label">创建时间</div><div class="kv-value">${fmtDateTime(family.created_at)}</div></div>
              <div class="kv-item"><div class="kv-label">设备数量</div><div class="kv-value">${fmtNumber(devices.length)}</div></div>
            </div>
          </div>
        </div>
        <div class="card">
          <div class="card-hd"><h3>服务期与续费</h3><span class="spacer"></span>
            ${app.can('families:renew') && service && service.service_expires_at ? `<button class="btn btn-primary btn-sm" type="button" data-act="renew">${icon('service', 14)}续费登记</button>` : ''}
          </div>
          <div class="card-bd">
            <div class="kv-grid">
              <div class="kv-item"><div class="kv-label">服务状态</div><div class="kv-value">${serviceStatusBadge(service.status)} ${badge(daysLeftText(service.service_expires_at), daysLeftTone(service.service_expires_at))}</div></div>
              <div class="kv-item"><div class="kv-label">服务开始</div><div class="kv-value">${fmtDate(service.service_start_at)}</div></div>
              <div class="kv-item"><div class="kv-label">服务到期</div><div class="kv-value">${fmtDate(service.service_expires_at)}</div></div>
              <div class="kv-item"><div class="kv-label">续费次数</div><div class="kv-value">${fmtNumber(service.renewal_count ?? 0)}</div></div>
              <div class="kv-item"><div class="kv-label">最近续费</div><div class="kv-value">${fmtDateTime(service.last_renewed_at)}</div></div>
              <div class="kv-item"><div class="kv-label">家长账号状态</div><div class="kv-value">${esc(family.parent_status || '—')}</div></div>
            </div>
            ${service && service.service_expires_at ? `<div class="mt-14">${serviceProgressHtml(service)}</div>` : `<div class="banner warn" style="margin-top:14px">${icon('alertTriangle', 16)}该家庭暂无服务记录（未绑定设备或未激活），无法登记续费。</div>`}
            <div class="hint mt-8">续费规则：从 max(now, 到期日) 起加 1 年；闲鱼订单号需为已存在的服务费订单且未关联。</div>
          </div>
        </div>
      </div>
      <div class="card mt-14"><div class="card-hd"><h3>设备（${devices.length}）</h3></div><div class="card-bd">${devicesHtml}</div></div>
      <div class="grid grid-2 mt-14">
        <div class="card"><div class="card-hd"><h3>订单</h3></div><div class="card-bd">${ordersHtml}</div></div>
        <div class="card"><div class="card-hd"><h3>续费记录</h3></div><div class="card-bd">${renewalsHtml}</div></div>
      </div>`;

    bindActs(body, {
      renew: () => openRenewModal(app, family.user_id || userId, { onDone: () => load(), familyLabel: family.nick || family.user_id }),
      device: (el) => app.navigate(`#/devices/${encodeURIComponent(el.dataset.id)}`),
    });

    if (autoRenew && app.can('families:renew')) {
      openRenewModal(app, family.user_id || userId, { onDone: () => load(), familyLabel: family.nick || family.user_id });
    }
  }

  const autoRenew = app.route.query.get('renew') === '1';
  await load({ autoRenew });
}

/**
 * 续费弹窗（契约 §5.4）：固定 1 年 + 可选闲鱼订单号 + 备注。
 * @param {{onDone?:Function, familyLabel?:string}} [options]
 */
export function openRenewModal(app, familyId, options = {}) {
  if (!app.can('families:renew')) {
    toast('当前账号无权登记续费', { type: 'error', code: 'forbidden' });
    return;
  }
  const { onDone, familyLabel = '' } = options;
  return formModal({
    title: '续费登记',
    subtitle: `${familyLabel || familyId} · 服务续费 ${1} 年（¥20/年/家庭）`,
    bodyHtml: `<div class="banner info">${icon('info', 16)}续费生效：从 max(现在, 当前到期日) 起顺延 1 年；请先在闲鱼确认收款。</div>
      <div class="form-grid" style="grid-template-columns:1fr">
        ${formField({ label: '续费年限', name: 'years', type: 'select', value: '1', options: [{ value: '1', label: '1 年（标准）' }], hint: 'V1 仅支持 1 年' })}
        ${formField({ label: '闲鱼订单号', name: 'order_no', placeholder: '选填：填写已存在的服务费订单号（XY...）', hint: '订单号必须存在且为服务费订单、未关联其他家庭；留空则不关联订单' })}
        ${formField({ label: '备注', name: 'note', type: 'textarea', placeholder: '选填：例如 闲鱼客户续费 2026 年度' })}
      </div>`,
    submitText: '确认续费',
    validate: (values) => {
      const orderNo = String(values.order_no || '').trim();
      if (orderNo && orderNo.length < 4) return { order_no: '订单号格式不正确（至少 4 个字符）' };
      return {};
    },
    onSubmit: async (values) => {
      const payload = { years: Number(values.years) || 1 };
      const orderNo = String(values.order_no || '').trim();
      const note = String(values.note || '').trim();
      if (orderNo) payload.order_no = orderNo;
      if (note) payload.note = note;
      const result = await app.api.renewFamily(familyId, payload);
      const expiresAt = result && result.service ? result.service.service_expires_at : null;
      toast(`续费成功${expiresAt ? `，服务到期日 ${fmtDate(expiresAt)}` : ''}`);
      if (onDone) await onDone(result);
      return result;
    },
  });
}

// ===========================================================================
// 3. 业务页（二）：订单 / 激活码 / 服务续费 / 告警 / 审计 / 操作员 / 404
// ===========================================================================

/** 本次 SPA 会话内产生的续费记录（仅用于服务页展示；完整记录以家庭详情为准）。 */
const sessionRenewals = [];

/** 登录/退出时清理页面级缓存（由 app.js 调用）。 */
export function resetPageCaches() {
  sessionRenewals.length = 0;
}

// ---------------------------------------------------------------------------
// 3.1 订单（#/orders）
// ---------------------------------------------------------------------------
const ORDER_STATUS_OPTIONS = Object.entries(ORDER_STATUS_LABELS).map(([value, label]) => ({ value, label }));

export async function renderOrders(app) {
  const view = mountView(app);
  const state = { q: '', kind: '', status: '', page: 1, pageSize: 20, items: [] };

  view.innerHTML = `${pageHead(
    '订单',
    '登记闲鱼成交订单（硬件 / 服务费），维护订单状态与关联家庭',
    `${app.can('orders:write') ? `<button class="btn btn-primary btn-sm" type="button" data-act="create">${icon('plus', 14)}新建订单</button>` : ''}
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <div class="search-box">${icon('search', 16)}<input class="input" type="search" placeholder="搜索订单号 / 买家昵称" data-search autocomplete="off" /></div>
        <select class="select filter-select" data-filter-kind>
          <option value="">全部类型</option>
          <option value="hardware">硬件</option>
          <option value="service_fee">服务费</option>
        </select>
        <select class="select filter-select" data-filter-status>
          <option value="">全部状态</option>
          ${ORDER_STATUS_OPTIONS.map((opt) => `<option value="${esc(opt.value)}">${esc(opt.label)}</option>`).join('')}
        </select>
        <div class="toolbar-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button>
          <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>
        </div>
      </div>
    </div>
    <div data-list></div>`;

  const list = view.querySelector('[data-list]');
  const searchInput = view.querySelector('[data-search]');
  const kindSelect = view.querySelector('[data-filter-kind]');
  const statusSelect = view.querySelector('[data-filter-status]');

  async function load() {
    showLoading(list, 7);
    let payload;
    try {
      payload = await app.api.orders({
        q: state.q || undefined,
        kind: state.kind || undefined,
        status: state.status || undefined,
        page: state.page,
        page_size: state.pageSize,
      });
    } catch (error) {
      showError(list, error, load);
      return;
    }
    const page = normalizePage(payload);
    state.items = page.items;
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;

    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'order',
        title: state.q || state.kind || state.status ? '没有匹配的订单' : '还没有订单',
        desc: state.q || state.kind || state.status ? '试试调整搜索或筛选条件。' : '新建订单后会显示在这里，用于维护发货/激活/付款状态。',
        actionLabel: state.q || state.kind || state.status ? '清空筛选' : app.can('orders:write') ? '新建订单' : '',
        actionAttr: state.q || state.kind || state.status ? 'data-act="reset"' : 'data-act="create"',
      })}</div>`;
      bindActs(list, {
        reset: () => resetFilters(),
        create: () => openCreateOrderModal(app, () => load()),
      });
      return;
    }

    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: '订单号', render: (row) => `<span class="mono small">${esc(row.order_no || '—')}</span>` },
        { label: '类型', render: (row) => orderKindBadge(row.kind) },
        {
          label: '买家',
          render: (row) => `<div class="cell-main">${esc(row.buyer_nick || '—')}</div>${row.phone_tail ? `<div class="cell-sub">尾号 ${esc(row.phone_tail)}</div>` : ''}`,
        },
        { label: '型号', render: (row) => esc(row.model || '—') },
        { label: '金额', class: 'num', render: (row) => fmtMoney(row.amount_cents) },
        { label: '渠道', render: (row) => esc(row.channel || '—') },
        {
          label: '状态',
          render: (row) =>
            `${orderStatusBadge(row.status)}${app.can('orders:write') ? `<button class="btn-link" style="margin-left:8px" type="button" data-act="edit" data-id="${esc(row.id)}">修改</button>` : ''}`,
        },
        {
          label: '关联家庭',
          render: (row) =>
            row.family_id
              ? `<a href="#/families/${encodeURIComponent(row.family_id)}" class="mono small" data-act="family" data-id="${esc(row.family_id)}">${esc(row.family_id)}</a>`
              : '<span class="cell-muted">—</span>',
        },
        { label: '创建时间', render: (row) => fmtDateTime(row.created_at) },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      edit: (el) => {
        const order = state.items.find((item) => String(item.id) === String(el.dataset.id));
        if (order) openEditOrderModal(app, order, () => load());
      },
      family: (el, event) => {
        event.stopPropagation();
        app.navigate(`#/families/${encodeURIComponent(el.dataset.id)}`);
      },
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.q = '';
    state.kind = '';
    state.status = '';
    state.page = 1;
    searchInput.value = '';
    kindSelect.value = '';
    statusSelect.value = '';
    load();
  }

  let timer = null;
  searchInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.q = searchInput.value.trim();
      state.page = 1;
      load();
    }, 260);
  });
  kindSelect.addEventListener('change', () => {
    state.kind = kindSelect.value;
    state.page = 1;
    load();
  });
  statusSelect.addEventListener('change', () => {
    state.status = statusSelect.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.page-head'), { create: () => openCreateOrderModal(app, () => load()), refresh: () => load() });
  bindActs(view.querySelector('.toolbar'), { refresh: load, reset: resetFilters });

  await load();
}

function openCreateOrderModal(app, onDone) {
  if (!app.can('orders:write')) {
    toast('当前账号无权新建订单', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '新建订单',
    subtitle: '闲鱼成交记录；订单号留空时由服务端生成 XY{日期}{6位随机}',
    size: 'lg',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '订单号', name: 'order_no', placeholder: '选填，如 XY20261213000001', hint: '留空自动生成' })}
      ${formField({ label: '类型', name: 'kind', type: 'select', value: 'hardware', options: [{ value: 'hardware', label: '硬件' }, { value: 'service_fee', label: '服务费' }] })}
      ${formField({ label: '买家昵称', name: 'buyer_nick', required: true, placeholder: '闲鱼买家昵称' })}
      ${formField({ label: '手机尾号', name: 'phone_tail', placeholder: '选填 4 位数字', min: 0, max: 9999 })}
      ${formField({ label: '型号', name: 'model', placeholder: '选填，如 R1 / X86' })}
      ${formField({ label: '金额（元）', name: 'amount_yuan', type: 'number', value: '299.00', required: true, min: 0.01, step: '0.01' })}
      ${formField({ label: '备注', name: 'note', type: 'textarea', placeholder: '选填', span2: true })}
    </div>`,
    submitText: '创建订单',
    validate: (values) => {
      const errors = {};
      if (!String(values.buyer_nick || '').trim()) errors.buyer_nick = '请填写买家昵称';
      const amount = Number(values.amount_yuan);
      if (!Number.isFinite(amount) || amount <= 0) errors.amount_yuan = '金额必须大于 0';
      const phoneTail = String(values.phone_tail || '').trim();
      if (phoneTail && !/^\d{4}$/.test(phoneTail)) errors.phone_tail = '手机尾号需为 4 位数字';
      return errors;
    },
    onSubmit: async (values) => {
      const payload = {
        kind: values.kind,
        buyer_nick: String(values.buyer_nick).trim(),
        amount_cents: Math.round(Number(values.amount_yuan) * 100),
      };
      const orderNo = String(values.order_no || '').trim();
      const phoneTail = String(values.phone_tail || '').trim();
      const model = String(values.model || '').trim();
      const note = String(values.note || '').trim();
      if (orderNo) payload.order_no = orderNo;
      if (phoneTail) payload.phone_tail = phoneTail;
      if (model) payload.model = model;
      if (note) payload.note = note;
      const result = await app.api.createOrder(payload);
      const order = result && result.order ? result.order : null;
      toast(`订单已创建${order && order.order_no ? `：${order.order_no}` : ''}`);
      if (onDone) await onDone();
      return result;
    },
  });
}

function openEditOrderModal(app, order, onDone) {
  if (!app.can('orders:write')) {
    toast('当前账号无权修改订单', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '修改订单状态',
    subtitle: `${order.order_no || order.id} · ${ORDER_KIND_LABELS[order.kind] || order.kind || ''}`,
    bodyHtml: `<div class="form-grid" style="grid-template-columns:1fr">
      ${formField({ label: '订单状态', name: 'status', type: 'select', value: order.status, options: ORDER_STATUS_OPTIONS })}
      ${formField({ label: '关联家庭账号', name: 'family_id', placeholder: '选填，硬件激活后回填家长账号', hint: '留空表示不修改；格式如 u10001' })}
      ${formField({ label: '备注', name: 'note', type: 'textarea', value: order.note || '', placeholder: '选填' })}
    </div>`,
    submitText: '保存修改',
    validate: (values) => {
      const familyId = String(values.family_id || '').trim();
      if (familyId && !/^[A-Za-z0-9_-]{3,64}$/.test(familyId)) return { family_id: '家庭账号格式不正确（3-64 位字母/数字/_/-）' };
      return {};
    },
    onSubmit: async (values) => {
      const payload = {};
      if (values.status && values.status !== order.status) payload.status = values.status;
      const familyId = String(values.family_id || '').trim();
      if (familyId && familyId !== (order.family_id || '')) payload.family_id = familyId;
      const note = String(values.note || '').trim();
      if (note !== (order.note || '')) payload.note = note;
      if (Object.keys(payload).length === 0) {
        toast('没有修改内容', { type: 'info' });
        return false;
      }
      const result = await app.api.patchOrder(order.id, payload);
      toast('订单已更新');
      if (onDone) await onDone();
      return result;
    },
  });
}

// ---------------------------------------------------------------------------
// 3.2 激活码（#/codes）
// ---------------------------------------------------------------------------
export async function renderCodes(app) {
  const view = mountView(app);
  const state = { batch: '', status: '', page: 1, pageSize: 20 };

  view.innerHTML = `${pageHead(
    '激活码',
    '批量生成、导出 CSV 与作废整机激活码；预绑定设备时自动绑定 device_id',
    `${app.can('codes:write') ? `<button class="btn btn-primary btn-sm" type="button" data-act="generate">${icon('plus', 14)}批量生成</button>` : ''}
     <button class="btn btn-ghost btn-sm" type="button" data-act="export">${icon('download', 14)}导出 CSV</button>
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <div class="search-box">${icon('search', 16)}<input class="input" type="search" placeholder="按批次过滤，如 B20261213" data-search autocomplete="off" /></div>
        <select class="select filter-select" data-filter-status>
          <option value="">全部状态</option>
          <option value="unused">未使用</option>
          <option value="bound">已绑定</option>
          <option value="revoked">已作废</option>
        </select>
        <div class="toolbar-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button>
          <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>
        </div>
      </div>
    </div>
    <div data-list></div>`;

  const list = view.querySelector('[data-list]');
  const searchInput = view.querySelector('[data-search]');
  const statusSelect = view.querySelector('[data-filter-status]');

  async function load() {
    showLoading(list, 7);
    let payload;
    try {
      payload = await app.api.activationCodes({
        batch: state.batch || undefined,
        status: state.status || undefined,
        page: state.page,
        page_size: state.pageSize,
      });
    } catch (error) {
      showError(list, error, load);
      return;
    }
    const page = normalizePage(payload);
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;

    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'code',
        title: state.batch || state.status ? '没有匹配的激活码' : '还没有激活码',
        desc: state.batch || state.status ? '试试调整批次或状态筛选。' : '整机出厂前需批量生成激活码，导出 CSV 后随硬件交付。',
        actionLabel: state.batch || state.status ? '清空筛选' : app.can('codes:write') ? '批量生成' : '',
        actionAttr: state.batch || state.status ? 'data-act="reset"' : 'data-act="generate"',
      })}</div>`;
      bindActs(list, {
        reset: () => resetFilters(),
        generate: () => openGenerateCodesModal(app, () => load()),
      });
      return;
    }

    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        {
          label: '激活码',
          render: (row) => `<span class="mono">${esc(row.code || '—')}</span>
            <button class="btn-link" style="margin-left:8px" type="button" data-act="copy" data-code="${esc(row.code || '')}">复制</button>`,
        },
        { label: '预绑定设备', render: (row) => (row.device_id ? `<span class="mono small">${esc(row.device_id)}</span>` : '<span class="cell-muted">通用码</span>') },
        { label: '型号', render: (row) => esc(row.model || '—') },
        { label: '批次', render: (row) => `<span class="mono small">${esc(row.batch || '—')}</span>` },
        { label: '状态', render: (row) => codeStatusBadge(row.status) },
        {
          label: '绑定家庭',
          render: (row) =>
            row.bound_family_id
              ? `<a href="#/families/${encodeURIComponent(row.bound_family_id)}" class="mono small" data-act="family" data-id="${esc(row.bound_family_id)}">${esc(row.bound_family_id)}</a>`
              : '<span class="cell-muted">—</span>',
        },
        { label: '绑定时间', render: (row) => fmtDateTime(row.bound_at) },
        { label: '过期时间', render: (row) => fmtDate(row.expires_at) },
        {
          label: '',
          class: 'actions',
          render: (row) =>
            app.can('codes:write') && row.status === 'unused'
              ? `<button class="btn btn-danger btn-sm" type="button" data-act="revoke" data-code="${esc(row.code || '')}">作废</button>`
              : '',
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      copy: async (el) => {
        const okCopy = await copyText(el.dataset.code || '');
        toast(okCopy ? '激活码已复制' : '复制失败，请手动选择复制', { type: okCopy ? 'success' : 'error' });
      },
      revoke: (el) => revokeCode(app, el.dataset.code, () => load()),
      family: (el, event) => {
        event.stopPropagation();
        app.navigate(`#/families/${encodeURIComponent(el.dataset.id)}`);
      },
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.batch = '';
    state.status = '';
    state.page = 1;
    searchInput.value = '';
    statusSelect.value = '';
    load();
  }

  let timer = null;
  searchInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.batch = searchInput.value.trim();
      state.page = 1;
      load();
    }, 260);
  });
  statusSelect.addEventListener('change', () => {
    state.status = statusSelect.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.page-head'), {
    generate: () => openGenerateCodesModal(app, () => load()),
    export: () => exportCodes(app, state.batch, state.status),
    refresh: () => load(),
  });
  bindActs(view.querySelector('.toolbar'), { refresh: load, reset: resetFilters });

  await load();
}

async function exportCodes(app, batch, status) {
  try {
    const result = await app.api.exportActivationCodes(batch || undefined, status || undefined);
    toast(`已导出 ${result.filename || 'CSV'}${result.size ? `（${Math.max(1, Math.round(result.size / 1024))} KB）` : ''}`);
  } catch (error) {
    toastApiError(error, '导出失败');
  }
}

async function revokeCode(app, code, onDone) {
  const confirmed = await confirmModal({
    title: '作废激活码',
    message: `确认作废激活码 ${code}？\n作废后该码不可再用于激活，操作将写入审计日志。`,
    confirmText: '确认作废',
    danger: true,
  });
  if (!confirmed) return;
  try {
    await app.api.revokeActivationCode(code);
    toast(`激活码 ${code} 已作废`);
    if (onDone) await onDone();
  } catch (error) {
    toastApiError(error, '作废失败');
  }
}

function openGenerateCodesModal(app, onDone) {
  if (!app.can('codes:write')) {
    toast('当前账号无权生成激活码', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '批量生成激活码',
    subtitle: '16 位 [A-Z2-9]；可选预绑定设备（device_ids 与数量需一一对应）',
    size: 'lg',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '数量', name: 'count', type: 'number', value: '10', required: true, min: 1, max: 200, hint: '1–200' })}
      ${formField({ label: '批次', name: 'batch', required: true, placeholder: '如 B20261213', hint: '用于导出与库存管理' })}
      ${formField({ label: '型号', name: 'model', placeholder: '选填，如 R1 / X86' })}
      ${formField({ label: '有效期（天）', name: 'expires_in_days', type: 'number', placeholder: '选填，如 365' })}
      ${formField({
        label: '预绑定设备 ID',
        name: 'device_ids',
        type: 'textarea',
        placeholder: '选填：逗号或换行分隔，数量必须与“数量”一致；设备需存在且未绑定',
        span2: true,
      })}
    </div>`,
    submitText: '生成激活码',
    validate: (values) => {
      const errors = {};
      const count = Number(values.count);
      if (!Number.isInteger(count) || count < 1 || count > 200) errors.count = '数量必须为 1–200 的整数';
      const batchValue = String(values.batch || '').trim();
      if (!batchValue) errors.batch = '请填写批次';
      else if (!/^[A-Za-z0-9_.-]{1,64}$/.test(batchValue)) errors.batch = '批次仅允许字母/数字/_/./-（1-64 位）';
      if (values.expires_in_days) {
        const days = Number(values.expires_in_days);
        if (!Number.isInteger(days) || days < 1 || days > 3650) errors.expires_in_days = '有效期需为 1–3650 天的整数';
      }
      const deviceIds = String(values.device_ids || '')
        .split(/[\s,，]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      if (deviceIds.length > 0) {
        const invalid = deviceIds.filter((id) => !/^[A-Za-z0-9_-]{3,64}$/.test(id));
        if (invalid.length > 0) errors.device_ids = `设备 ID 格式不正确：${invalid.slice(0, 3).join(', ')}`;
        else if (deviceIds.length !== count) errors.device_ids = `预绑定设备数量（${deviceIds.length}）必须与生成数量（${count}）一致`;
      }
      return errors;
    },
    onSubmit: async (values) => {
      const payload = {
        count: Number(values.count),
        batch: String(values.batch).trim(),
      };
      const model = String(values.model || '').trim();
      const days = Number(values.expires_in_days);
      const deviceIds = String(values.device_ids || '')
        .split(/[\s,，]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      if (model) payload.model = model;
      if (Number.isInteger(days) && days > 0) payload.expires_in_days = days;
      if (deviceIds.length > 0) payload.device_ids = deviceIds;
      const result = await app.api.createActivationCodesBatch(payload);
      const codes = Array.isArray(result && result.codes) ? result.codes : [];
      const normalized = codes.map((item) => (typeof item === 'string' ? { code: item } : item || {}));
      showGeneratedCodesModal(app, { batch: (result && result.batch) || payload.batch, codes: normalized });
      toast(`已生成 ${normalized.length || payload.count} 个激活码`);
      if (onDone) await onDone();
      return result;
    },
  });
}

function showGeneratedCodesModal(app, { batch, codes }) {
  const codeLines = codes.map((item) => item.code).filter(Boolean);
  const bodyHtml = `<div class="banner info">${icon('info', 16)}批次 ${esc(batch)} · 共 ${codeLines.length} 个。请立即导出 CSV 并离线保存，页面刷新后仍可在列表中按批次查询。</div>
    <div class="code-block">${esc(codeLines.join('\n') || '（服务端未返回明文激活码）')}</div>`;
  formModal({
    title: '激活码生成结果',
    size: 'xl',
    bodyHtml,
    submitText: '复制全部',
    cancelText: '关闭',
    validate: () => ({}),
    onSubmit: async () => {
      if (codeLines.length === 0) {
        toast('没有可复制的激活码', { type: 'info' });
        return false;
      }
      const okCopy = await copyText(codeLines.join('\n'));
      toast(okCopy ? `已复制 ${codeLines.length} 个激活码` : '复制失败，请手动选择复制', { type: okCopy ? 'success' : 'error' });
      return false; // 不关闭弹窗，便于再次复制/核对
    },
  });
}

// ---------------------------------------------------------------------------
// 3.3 服务/续费（#/service）
// ---------------------------------------------------------------------------
export async function renderService(app) {
  const view = mountView(app);
  const state = { days: 30, page: 1, pageSize: 20, items: [], total: 0 };

  view.innerHTML = `${pageHead(
    '服务/续费',
    '按到期窗口查看家庭服务期，登记闲鱼续费并核对记录',
    `${app.can('families:renew') ? `<button class="btn btn-primary btn-sm" type="button" data-act="manual-renew">${icon('service', 14)}手动续费登记</button>` : ''}
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <div class="seg" data-days-seg>
          ${[30, 60, 90]
            .map(
              (days) =>
                `<button class="seg-item${days === state.days ? ' active' : ''}" type="button" data-days="${days}">${days} 天内到期</button>`,
            )
            .join('')}
        </div>
        <div class="toolbar-actions"><span class="dim tiny">到期列表按到期时间升序</span></div>
      </div>
    </div>
    <div data-list></div>
    <div class="card mt-14">
      <div class="card-hd"><h3>续费记录（本次会话）</h3><span class="card-sub">完整历史见各家庭详情；本列表仅保留当前页面会话内的登记结果</span></div>
      <div class="card-bd" data-renewals></div>
    </div>`;

  const list = view.querySelector('[data-list]');
  const renewalsEl = view.querySelector('[data-renewals]');

  function renderSessionRenewals() {
    if (sessionRenewals.length === 0) {
      renewalsEl.innerHTML = emptyStateHtml({ iconName: 'service', title: '本次会话暂无续费登记', desc: '完成续费后这里会显示本次会话的登记结果。' });
      return;
    }
    renewalsEl.innerHTML = dataTable({
      columns: [
        { label: '登记时间', render: (row) => fmtDateTime(row.at) },
        { label: '家庭', render: (row) => `<span class="mono small">${esc(row.family_id)}</span>` },
        { label: '新到期日', render: (row) => (row.expires_at ? fmtDate(row.expires_at) : '—') },
        { label: '关联订单', render: (row) => (row.order_no ? `<span class="mono small">${esc(row.order_no)}</span>` : '<span class="cell-muted">—</span>') },
      ],
      rows: sessionRenewals,
    });
  }

  async function load() {
    showLoading(list, 7);
    let page;
    try {
      page = normalizePage(await app.api.serviceExpiring(state.days, { page: state.page, page_size: state.pageSize }));
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'service',
        title: `${state.days} 天内没有到期家庭`,
        desc: '可以切换 60/90 天窗口查看更远期到期情况。',
      })}</div>`;
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        {
          label: '家庭',
          render: (row) => `<div class="cell-main mono">${esc(row.family_id || '—')}</div>
            <div class="cell-sub">${esc(row.parent_nick || '未设置昵称')}</div>`,
        },
        { label: '续费次数', class: 'num', render: (row) => fmtNumber(row.renewal_count ?? 0) },
        { label: '到期时间', render: (row) => fmtDate(row.service_expires_at) },
        {
          label: '剩余',
          render: (row) => {
            const left = row.days_left === undefined || row.days_left === null ? daysLeft(row.service_expires_at) : Number(row.days_left);
            const text = left === null ? '—' : row.expired || left < 0 ? `已过期 ${Math.abs(left)} 天` : left === 0 ? '今天到期' : `剩余 ${left} 天`;
            return badge(text, daysLeftTone(row.service_expires_at));
          },
        },
        { label: '状态', render: (row) => serviceStatusBadge(row.status) },
        {
          label: '',
          class: 'actions',
          render: (row) =>
            `${app.can('families:renew') ? `<button class="btn btn-primary btn-sm" type="button" data-act="renew" data-id="${esc(row.family_id || '')}">续费登记</button>` : ''}
             <button class="btn btn-ghost btn-sm" type="button" data-act="detail" data-id="${esc(row.family_id || '')}">详情</button>`,
        },
      ],
      rows: page.items,
      rowAttrs: (row) => `class="clickable" data-act="row" data-id="${esc(row.family_id || '')}"`,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      row: (el) => app.navigate(`#/families/${encodeURIComponent(el.dataset.id)}`),
      detail: (el, event) => {
        event.stopPropagation();
        app.navigate(`#/families/${encodeURIComponent(el.dataset.id)}`);
      },
      renew: (el, event) => {
        event.stopPropagation();
        openRenewModal(app, el.dataset.id, {
          onDone: (result) => {
            const service = result && result.service ? result.service : {};
            sessionRenewals.unshift({
              at: new Date().toISOString(),
              family_id: el.dataset.id,
              expires_at: service.service_expires_at || null,
            });
            renderSessionRenewals();
            load();
          },
        });
      },
    });
  }
  view.querySelectorAll('[data-days]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.days = Number(btn.dataset.days);
      state.page = 1;
      view.querySelectorAll('[data-days]').forEach((item) => item.classList.toggle('active', item === btn));
      load();
    });
  });
  bindActs(view.querySelector('.page-head'), {
    'manual-renew': () => openManualRenewModal(app),
    refresh: () => load(),
  });

  renderSessionRenewals();
  await load();
}

function openManualRenewModal(app) {
  if (!app.can('families:renew')) {
    toast('当前账号无权登记续费', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '手动续费登记',
    subtitle: '适用于已确认闲鱼收款但列表外/新到期的家庭',
    bodyHtml: `<div class="form-grid" style="grid-template-columns:1fr">
      ${formField({ label: '家庭账号', name: 'family_id', required: true, placeholder: '如 u10001', hint: '必须存在服务记录' })}
      ${formField({ label: '续费年限', name: 'years', type: 'select', value: '1', options: [{ value: '1', label: '1 年（标准）' }] })}
      ${formField({ label: '闲鱼订单号', name: 'order_no', placeholder: '选填：不为空时必须是已存在且未关联的服务费订单' })}
      ${formField({ label: '备注', name: 'note', type: 'textarea', placeholder: '选填' })}
    </div>`,
    submitText: '确认续费',
    validate: (values) => {
      const familyId = String(values.family_id || '').trim();
      if (!/^[A-Za-z0-9_-]{3,64}$/.test(familyId)) return { family_id: '家庭账号格式不正确' };
      return {};
    },
    onSubmit: async (values) => {
      const familyId = String(values.family_id).trim();
      const payload = { years: Number(values.years) || 1 };
      const orderNo = String(values.order_no || '').trim();
      const note = String(values.note || '').trim();
      if (orderNo) payload.order_no = orderNo;
      if (note) payload.note = note;
      const result = await app.api.renewFamily(familyId, payload);
      const service = result && result.service ? result.service : {};
      sessionRenewals.unshift({
        at: new Date().toISOString(),
        family_id: familyId,
        expires_at: service.service_expires_at || null,
        order_no: orderNo || null,
      });
      toast(`续费成功${service.service_expires_at ? `，服务到期日 ${fmtDate(service.service_expires_at)}` : ''}`);
      renderService(app);
      return result;
    },
  });
}

// ---------------------------------------------------------------------------
// 3.4 告警（#/alerts）
// ---------------------------------------------------------------------------
export async function renderAlerts(app) {
  const view = mountView(app);
  const state = { status: 'open', page: 1, pageSize: 20 };

  view.innerHTML = `${pageHead('告警', '离线、未激活、服务到期与认证异常，处理后请确认告警',
    app.can('alerts:refresh') ? `<button class="btn btn-primary btn-sm" type="button" data-act="refresh-alerts">${icon('refresh', 14)}生成告警</button>` : '')}
    <div class="card mb-14">
      <div class="toolbar">
        <select class="select filter-select" data-filter-status>
          <option value="open" selected>待处理</option>
          <option value="acked">已确认</option>
          <option value="closed">已关闭</option>
          <option value="">全部状态</option>
        </select>
        <div class="toolbar-actions"><button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button></div>
      </div>
    </div>
    <div data-list></div>`;

  const list = view.querySelector('[data-list]');
  const statusSelect = view.querySelector('[data-filter-status]');

  async function load() {
    showLoading(list, 7);
    let payload;
    try {
      payload = await app.api.alerts({ status: state.status || undefined, page: state.page, page_size: state.pageSize });
    } catch (error) {
      showError(list, error, load);
      return;
    }
    const page = normalizePage(payload);
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;

    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'alert',
        title: state.status === 'open' ? '没有待处理告警' : '没有匹配的告警',
        desc: state.status === 'open' ? '系统运行平稳，保持关注即可。' : '试试切换状态筛选。',
      })}</div>`;
      return;
    }

    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: '时间', render: (row) => fmtDateTime(row.created_at) },
        { label: '类型', render: (row) => esc(ALERT_TYPE_LABELS[row.type] || row.type || '—') },
        { label: '级别', render: (row) => alertLevelBadge(row.level) },
        {
          label: '对象',
          render: (row) => `<div class="mono small">${esc(row.device_id || row.family_id || '—')}</div>
            ${row.device_id && row.family_id ? `<div class="cell-sub mono">家庭 ${esc(row.family_id)}</div>` : ''}`,
        },
        {
          label: '详情',
          render: (row) =>
            row.payload
              ? `<details class="details"><summary>查看</summary><div class="code-block">${esc(formatDetail(row.payload))}</div></details>`
              : '<span class="cell-muted">—</span>',
        },
        { label: '状态', render: (row) => alertStatusBadge(row.status) },
        {
          label: '',
          class: 'actions',
          render: (row) =>
            row.status === 'open' && app.can('alerts:ack')
              ? `<button class="btn btn-primary btn-sm" type="button" data-act="ack" data-id="${esc(row.id)}">确认</button>`
              : '',
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      ack: async (el) => {
        const id = el.dataset.id;
        const confirmed = await confirmModal({
          title: '确认告警',
          message: '确认该告警已处理？确认后状态变为“已确认”，操作将写入审计日志。',
          confirmText: '确认处理',
        });
        if (!confirmed) return;
        try {
          await app.api.ackAlert(id);
          toast('告警已确认');
          await load();
        } catch (error) {
          toastApiError(error, '确认失败');
        }
      },
    });
  }

  statusSelect.addEventListener('change', () => {
    state.status = statusSelect.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.page-head'), {
    'refresh-alerts': () => refreshAlerts(app, load),
  });
  bindActs(view.querySelector('.toolbar'), { refresh: load });

  await load();
}

/** 生成告警（V1.5，docs/15 §2.5）：扫描服务到期/离线，幂等生成 open 告警。 */
async function refreshAlerts(app, reload) {
  const confirmed = await confirmModal({
    title: '生成告警',
    message: '将扫描 30 天内到期/已过期服务与超 24h 离线设备，生成未确认告警（幂等：同类型+目标已有 open 告警则跳过）。继续？',
    confirmText: '开始生成',
  });
  if (!confirmed) return;
  try {
    const result = await app.api.refreshAlerts();
    const created = result && typeof result.created === 'number' ? result.created : null;
    const skipped = result && typeof result.skipped === 'number' ? result.skipped : null;
    toast(created === null ? '告警生成任务已触发' : `已生成 ${created} 条告警${skipped === null ? '' : `，跳过 ${skipped} 条`}`);
    await reload();
  } catch (error) {
    toastApiError(error, '生成告警失败');
  }
}

// ---------------------------------------------------------------------------
// 3.5 审计（#/audit，只读）
// ---------------------------------------------------------------------------
export async function renderAudit(app) {
  const view = mountView(app);
  const state = { action: '', operator: '', from: '', to: '', page: 1, pageSize: 20 };

  view.innerHTML = `${pageHead('审计', '所有后台写操作留痕；只读查询，支持按动作/操作员/时间筛选')}
    <div class="card mb-14">
      <div class="toolbar">
        <input class="input filter-input" type="search" placeholder="动作，如 device.action" data-filter-action autocomplete="off" />
        <input class="input filter-input" type="search" placeholder="操作员用户名（精确匹配）" data-filter-operator autocomplete="off" />
        <label class="dim tiny">从 <input class="input filter-input" type="datetime-local" data-filter-from /></label>
        <label class="dim tiny">到 <input class="input filter-input" type="datetime-local" data-filter-to /></label>
        <div class="toolbar-actions">
          <button class="btn btn-primary btn-sm" type="button" data-act="query">${icon('search', 14)}查询</button>
          <button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button>
        </div>
      </div>
    </div>
    <div data-list></div>`;

  const list = view.querySelector('[data-list]');
  const actionInput = view.querySelector('[data-filter-action]');
  const operatorInput = view.querySelector('[data-filter-operator]');
  const fromInput = view.querySelector('[data-filter-from]');
  const toInput = view.querySelector('[data-filter-to]');

  async function load() {
    showLoading(list, 7);
    let payload;
    try {
      payload = await app.api.audit({
        action: state.action || undefined,
        operator: state.operator || undefined,
        from: state.from || undefined,
        to: state.to || undefined,
        page: state.page,
        page_size: state.pageSize,
      });
    } catch (error) {
      showError(list, error, load);
      return;
    }
    const page = normalizePage(payload);
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;

    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'audit',
        title: '没有匹配的审计记录',
        desc: '放宽筛选条件或清空筛选后重试。',
        actionLabel: '清空筛选',
        actionAttr: 'data-act="reset"',
      })}</div>`;
      bindActs(list, { reset: () => resetFilters() });
      return;
    }

    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: '时间', class: 'nowrap', render: (row) => fmtDateTime(row.ts) },
        { label: '操作员', render: (row) => `<div class="cell-main">${esc(row.operator_name || '—')}</div>${row.operator_id ? `<div class="cell-sub">#${esc(row.operator_id)}</div>` : ''}` },
        { label: '动作', render: (row) => `<span class="mono small">${esc(row.action || '—')}</span>` },
        {
          label: '目标',
          render: (row) => `<div>${esc(row.target_type || '—')}</div>${row.target_id ? `<div class="cell-sub mono">${esc(row.target_id)}</div>` : ''}`,
        },
        { label: '结果', render: (row) => auditResultBadge(row.result) },
        { label: 'IP', render: (row) => `<span class="mono small">${esc(row.ip || '—')}</span>` },
        {
          label: '详情',
          render: (row) =>
            row.detail
              ? `<details class="details"><summary>展开</summary><div class="code-block">${esc(formatDetail(row.detail))}</div></details>`
              : '<span class="cell-muted">—</span>',
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
  }

  function applyFilters() {
    state.action = actionInput.value.trim();
    state.operator = operatorInput.value.trim();
    state.from = localInputToIso(fromInput.value) || '';
    state.to = localInputToIso(toInput.value) || '';
    state.page = 1;
    load();
  }

  function resetFilters() {
    state.action = '';
    state.operator = '';
    state.from = '';
    state.to = '';
    state.page = 1;
    actionInput.value = '';
    operatorInput.value = '';
    fromInput.value = '';
    toInput.value = '';
    load();
  }

  bindActs(view.querySelector('.toolbar'), {
    query: applyFilters,
    reset: resetFilters,
  });

  await load();
}

// ---------------------------------------------------------------------------
// 3.6 操作员（#/operators，仅 superadmin）
// ---------------------------------------------------------------------------
const OPERATOR_ROLE_OPTIONS = Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label }));

export async function renderOperators(app) {
  if (!app.can('operators:read')) {
    renderForbidden(app, '仅超级管理员可以访问操作员管理');
    return;
  }
  const view = mountView(app);
  const state = { items: [] };

  view.innerHTML = `${pageHead(
    '操作员',
    '管理员账号与角色（仅超级管理员可见）；停用/改密后旧会话立即失效',
    `<button class="btn btn-primary btn-sm" type="button" data-act="create">${icon('plus', 14)}新建操作员</button>
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div data-list></div>`;

  const list = view.querySelector('[data-list]');

  async function load() {
    showLoading(list, 6);
    let data;
    try {
      data = await app.api.operators({ page: 1, page_size: 100 });
    } catch (error) {
      showError(list, error, load);
      return;
    }
    const items = Array.isArray(data && data.items) ? data.items : Array.isArray(data) ? data : [];
    state.items = items;
    if (items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'operator',
        title: '暂无操作员',
        desc: '至少保留一个超级管理员账号；建议为客服/技术分别建立最小权限账号。',
        actionLabel: '新建操作员',
        actionAttr: 'data-act="create"',
      })}</div>`;
      bindActs(list, { create: () => openCreateOperatorModal(app, () => load()) });
      return;
    }

    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: 'ID', class: 'nowrap', render: (row) => `<span class="mono small">#${esc(row.id)}</span>` },
        {
          label: '用户名',
          render: (row) => `<div class="cell-main mono">${esc(row.username)}</div>
            <div class="cell-sub">${esc(row.display_name || '未设置显示名')}${row.username === app.profile.username ? ' · 当前账号' : ''}</div>`,
        },
        { label: '角色', render: (row) => roleBadge(row.role) },
        { label: '状态', render: (row) => (row.status === 'active' ? badge('正常', 'success') : badge('已停用', 'muted')) },
        { label: '2FA', render: (row) => (row.totp_enabled ? badge('已启用', 'success') : badge('未启用', 'muted')) },
        { label: '最后登录', render: (row) => fmtDateTime(row.last_login_at) },
        { label: '创建时间', render: (row) => fmtDateTime(row.created_at) },
        {
          label: '',
          class: 'actions',
          render: (row) => {
            const isSelf = row.username === app.profile.username;
            const canReset2fa = row.totp_enabled && app.profile && app.profile.role === 'superadmin';
            return `<button class="btn btn-ghost btn-sm" type="button" data-act="edit" data-id="${esc(row.id)}">编辑</button>
              ${canReset2fa ? `<button class="btn btn-soft btn-sm" type="button" data-act="reset-2fa" data-id="${esc(row.id)}">重置 2FA</button>` : ''}
              <button class="btn ${row.status === 'active' ? 'btn-danger' : 'btn-soft'} btn-sm" type="button" data-act="toggle" data-id="${esc(row.id)}" ${isSelf ? 'disabled title="不能停用当前登录账号"' : ''}>
                ${row.status === 'active' ? '停用' : '启用'}
              </button>`;
          },
        },
      ],
      rows: items,
    })}</div>`;

    bindActs(list, {
      edit: (el) => {
        const operator = state.items.find((item) => String(item.id) === String(el.dataset.id));
        if (operator) openEditOperatorModal(app, operator, () => load());
      },
      toggle: async (el) => {
        const operator = state.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!operator) return;
        const nextStatus = operator.status === 'active' ? 'disabled' : 'active';
        const confirmed = await confirmModal({
          title: nextStatus === 'disabled' ? '停用操作员' : '启用操作员',
          message:
            nextStatus === 'disabled'
              ? `确认停用操作员 ${operator.username}？其当前会话将立即失效。`
              : `确认启用操作员 ${operator.username}？`,
          confirmText: nextStatus === 'disabled' ? '确认停用' : '确认启用',
          danger: nextStatus === 'disabled',
        });
        if (!confirmed) return;
        try {
          await app.api.patchOperator(operator.id, { status: nextStatus });
          toast(nextStatus === 'disabled' ? '操作员已停用' : '操作员已启用');
          await load();
        } catch (error) {
          toastApiError(error, '操作失败');
        }
      },
      'reset-2fa': async (el) => {
        const operator = state.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!operator) return;
        const confirmed = await confirmModal({
          title: '重置操作员两步验证',
          message: `确认重置操作员 ${operator.username} 的 2FA？\n重置后该账号登录不再需要动态码，需重新绑定；其当前会话将立即失效。`,
          confirmText: '确认重置',
          danger: true,
        });
        if (!confirmed) return;
        try {
          await app.api.resetOperator2fa(operator.id);
          toast('已重置该操作员的 2FA');
          await load();
        } catch (error) {
          toastApiError(error, '重置失败');
        }
      },
    });
  }

  bindActs(view.querySelector('.page-head'), {
    create: () => openCreateOperatorModal(app, () => load()),
    refresh: () => load(),
  });

  await load();
}

function openCreateOperatorModal(app, onDone) {
  if (!app.can('operators:write')) {
    toast('仅超级管理员可以创建操作员', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '新建操作员',
    subtitle: '遵循最小权限：客服 support / 技术 tech / 只读 viewer',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '登录用户名（唯一）', name: 'username', required: true, placeholder: '3-32 位字母/数字/_/./-', hint: '登录时输入这个，不是显示名称；创建后可在编辑中修改' })}
      ${formField({ label: '初始密码', name: 'password', type: 'password', required: true, placeholder: '至少 8 位' })}
      ${formField({ label: '显示名称', name: 'display_name', placeholder: '如 客服小林', hint: '仅用于列表/右上角展示，不用于登录' })}
      ${formField({ label: '角色', name: 'role', type: 'select', value: 'operator', options: OPERATOR_ROLE_OPTIONS })}
    </div>`,
    submitText: '创建操作员',
    validate: (values) => {
      const errors = {};
      if (!/^[A-Za-z0-9_.-]{3,32}$/.test(String(values.username || '').trim())) errors.username = '用户名需为 3-32 位字母/数字/_/./-';
      if (String(values.password || '').length < 8) errors.password = '密码至少 8 位';
      return errors;
    },
    onSubmit: async (values) => {
      const payload = {
        username: String(values.username).trim(),
        password: String(values.password),
        display_name: String(values.display_name || '').trim(),
        role: values.role,
      };
      const result = await app.api.createOperator(payload);
      toast(`操作员 ${payload.username} 已创建`);
      if (onDone) await onDone();
      return result;
    },
  });
}

function openEditOperatorModal(app, operator, onDone) {
  if (!app.can('operators:write')) {
    toast('仅超级管理员可以修改操作员', { type: 'error', code: 'forbidden' });
    return;
  }
  const isSelf = operator.username === app.profile.username;
  return formModal({
    title: '编辑操作员',
    subtitle: `${operator.username}${isSelf ? ' · 当前登录账号' : ''}`,
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '登录用户名', name: 'username', value: operator.username, required: true, hint: '修改后旧会话立即失效，需用新用户名重新登录' })}
      ${formField({ label: '角色', name: 'role', type: 'select', value: operator.role, options: OPERATOR_ROLE_OPTIONS })}
      ${formField({ label: '状态', name: 'status', type: 'select', value: operator.status, options: [{ value: 'active', label: '正常' }, { value: 'disabled', label: '停用' }] })}
      ${formField({ label: '显示名称', name: 'display_name', value: operator.display_name || '', placeholder: '留空表示不修改' })}
      ${formField({ label: '重置密码', name: 'password', type: 'password', placeholder: '留空表示不修改；填写则至少 8 位', span2: true })}
    </div>`,
    submitText: '保存修改',
    validate: (values) => {
      const errors = {};
      const username = String(values.username || '').trim();
      if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) errors.username = '登录用户名需为 3-32 位字母/数字/_/./-';
      const password = String(values.password || '');
      if (password && password.length < 8) errors.password = '密码至少 8 位';
      if (isSelf && values.status === 'disabled') errors.status = '不能停用当前登录账号';
      return errors;
    },
    onSubmit: async (values) => {
      const payload = {};
      const username = String(values.username || '').trim();
      if (username && username !== operator.username) payload.username = username;
      if (values.role !== operator.role) payload.role = values.role;
      if (values.status !== operator.status) payload.status = values.status;
      const displayName = String(values.display_name ?? '').trim();
      if (displayName && displayName !== (operator.display_name || '')) payload.display_name = displayName;
      const password = String(values.password || '');
      if (password) payload.password = password;
      if (Object.keys(payload).length === 0) {
        toast('没有修改内容', { type: 'info' });
        return false;
      }
      const result = await app.api.patchOperator(operator.id, payload);
      toast(payload.username ? `登录用户名已改为 ${payload.username}，请重新登录` : '操作员已更新');
      if (onDone) await onDone();
      return result;
    },
  });
}

// ---------------------------------------------------------------------------
// 3.7 403 / 404
// ---------------------------------------------------------------------------
export function renderForbidden(app, message = '当前账号无权访问该页面') {
  const view = mountView(app);
  view.innerHTML = `<div class="card">${emptyStateHtml({
    iconName: 'lock',
    title: '403 · 无权限',
    desc: message,
    actionLabel: '返回仪表盘',
    actionAttr: 'data-act="home"',
  })}</div>`;
  bindActs(view, { home: () => app.navigate('#/') });
}

export function renderNotFound(app) {
  const view = mountView(app);
  view.innerHTML = `<div class="card">${emptyStateHtml({
    iconName: 'search',
    title: '404 · 页面不存在',
    desc: '路由不存在或已被移除，请从左侧导航进入功能页面。',
    actionLabel: '返回仪表盘',
    actionAttr: 'data-act="home"',
  })}</div>`;
  bindActs(view, { home: () => app.navigate('#/') });
}

/** 路由名 → 页面渲染函数（由 app.js 的路由表调用）。 */
export const PAGES = Object.freeze({
  login: renderLogin,
  dashboard: renderDashboardV2,
  devices: renderDevices,
  device: renderDeviceDetail,
  families: renderFamilies,
  family: renderFamilyDetail,
  orders: renderOrders,
  codes: renderCodes,
  service: renderService,
  alerts: renderAlerts,
  audit: renderAudit,
  operators: renderOperators,
  firmware: renderFirmware,
  content: renderContent,
  tickets: renderTickets,
  examBank: renderExamBank,
  examTemplates: renderExamTemplates,
  examRecords: renderExamRecords,
  telemetry: renderTelemetry,
  events: renderEvents,
  commands: renderCommands,
  ota: renderOta,
  appVersions: renderAppVersions,
  emailSettings: renderEmailSettings,
  forbidden: renderForbidden,
  notFound: renderNotFound,
});

// ===========================================================================
// 4. V1.5 扩展（docs/15）：固件 / OTA、内容中心、工单、2FA 安全设置
// ===========================================================================

// ---------- 4.1 V1.5 图标（追加到基础图标表；无外部字体/CDN） ----------
Object.assign(ICON_PATHS, {
  chip: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M4 9h3M4 15h3M17 9h3M17 15h3M9 4v3M15 4v3M9 17v3M15 17v3"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 12l9 5 9-5"/><path d="M3 16.5l9 5 9-5"/>',
  message: '<path d="M21 12a8 8 0 01-8 8H7l-4 3V12a8 8 0 018-8h2a8 8 0 018 8z"/><path d="M8.5 10h7M8.5 13.5h4.5"/>',
  security: '<path d="M12 3l7 3v5c0 4.4-3 8.2-7 9-4-.8-7-4.6-7-9V6l7-3z"/><path d="M9.5 12l1.8 1.8 3.2-3.4"/>',
  upload: '<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/>',
  archive: '<path d="M3 4h18v4H3z"/><path d="M5 8v12h14V8"/><path d="M10 12h4"/>',
  send: '<path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/>',
});

// ---------- 4.2 V1.5 状态映射 ----------
export const FIRMWARE_STATUS_LABELS = { draft: '草稿', published: '已发布', archived: '已归档' };
const FIRMWARE_STATUS_TONES = { draft: 'muted', published: 'success', archived: 'info' };
export const OTA_STATUS_LABELS = {
  queued: '排队中',
  running: '进行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
};
const OTA_STATUS_TONES = { queued: 'warn', running: 'info', done: 'success', failed: 'danger', cancelled: 'muted' };
export const CONTENT_TYPE_LABELS = { quiz: '题库', app_catalog: '应用库', template: '模板' };
export const CONTENT_STATUS_LABELS = FIRMWARE_STATUS_LABELS;
const CONTENT_STATUS_TONES = FIRMWARE_STATUS_TONES;
export const TICKET_SOURCE_LABELS = { xianyu: '闲鱼', wechat: '微信', phone: '电话', other: '其他' };
const TICKET_SOURCE_TONES = { xianyu: 'warn', wechat: 'brand', phone: 'info', other: 'muted' };
export const TICKET_STATUS_LABELS = {
  open: '待处理',
  processing: '处理中',
  waiting: '等待客户',
  resolved: '已解决',
  closed: '已关闭',
};
const TICKET_STATUS_TONES = { open: 'warn', processing: 'info', waiting: 'brand', resolved: 'success', closed: 'muted' };

export function firmwareStatusBadge(status) {
  return badge(FIRMWARE_STATUS_LABELS[status] || status || '未知', FIRMWARE_STATUS_TONES[status] || 'muted');
}
export function otaStatusBadge(status) {
  return badge(OTA_STATUS_LABELS[status] || status || '未知', OTA_STATUS_TONES[status] || 'muted');
}
export function contentTypeBadge(type) {
  return badge(CONTENT_TYPE_LABELS[type] || type || '未知', type === 'quiz' ? 'brand' : type === 'app_catalog' ? 'info' : 'muted');
}
export function contentStatusBadge(status) {
  return badge(CONTENT_STATUS_LABELS[status] || status || '未知', CONTENT_STATUS_TONES[status] || 'muted');
}
export function ticketSourceBadge(source) {
  return badge(TICKET_SOURCE_LABELS[source] || source || '未知', TICKET_SOURCE_TONES[source] || 'muted');
}
export function ticketStatusBadge(status) {
  return badge(TICKET_STATUS_LABELS[status] || status || '未知', TICKET_STATUS_TONES[status] || 'muted');
}

/** 字节大小格式化（固件/内容 payload size）。 */
export function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** SHA256 显示：前 12 位 + 悬浮完整值。 */
function sha256Brief(sha) {
  const value = typeof sha === 'string' ? sha : '';
  if (!value) return '<span class="cell-muted">—</span>';
  return `<span class="mono small" title="${esc(value)}">${esc(value.slice(0, 12))}…</span>`;
}

/** OTA target 归一化（后端 target_json 可能是对象或字符串）。 */
export function normalizeOtaTarget(row) {
  let target = row && (row.target || row.target_json);
  if (typeof target === 'string') {
    try {
      target = JSON.parse(target);
    } catch {
      target = { type: 'unknown' };
    }
  }
  if (!target || typeof target !== 'object') target = { type: 'unknown' };
  const type = target.type || target.target_type || 'unknown';
  return { ...target, type };
}

export function otaTargetText(row) {
  const target = normalizeOtaTarget(row);
  if (target.type === 'all') return '全部设备';
  if (target.type === 'model') return `机型：${target.model || '—'}`;
  if (target.type === 'devices') {
    const ids = Array.isArray(target.device_ids) ? target.device_ids : [];
    if (ids.length === 0) return '指定设备（未提供）';
    return `指定设备 ${ids.length} 台：${ids.slice(0, 3).join('、')}${ids.length > 3 ? '…' : ''}`;
  }
  return '未知目标';
}

/** 固件行里的版本/机型（OTA 列表可能返回 firmware 对象或平铺字段）。 */
function otaFirmwareInfo(row) {
  const firmware = row && typeof row.firmware === 'object' && row.firmware ? row.firmware : {};
  return {
    id: row.firmware_id || firmware.id || null,
    version: row.firmware_version || firmware.version || row.version || '—',
    model: row.firmware_model || firmware.model || row.model || '—',
  };
}

// ---------------------------------------------------------------------------
// 4.3 固件 / OTA（#/firmware，docs/15 §2.1、§3）
// ---------------------------------------------------------------------------
export async function renderFirmware(app) {
  const view = mountView(app);
  const fwState = { status: '', page: 1, pageSize: 20 };
  const otaState = { status: '', page: 1, pageSize: 20 };
  const canWriteFw = app.can('firmware:write');
  const canWriteOta = app.can('ota:write');

  view.innerHTML = `${pageHead(
    '路由器固件与 OTA',
    '登记固件（sha256/签名/通道/下载 URL），创建 OTA 灰度任务；执行、暂停与进度在「路由器 OTA」页',
    `${canWriteFw ? `<button class="btn btn-primary btn-sm" type="button" data-act="create-firmware">${icon('plus', 14)}新建固件</button>` : ''}
     ${canWriteOta ? `<button class="btn btn-soft btn-sm" type="button" data-act="create-ota">${icon('chip', 14)}创建 OTA 任务</button>` : ''}
     <a class="btn btn-ghost btn-sm" href="#/ota">${icon('download', 14)}去执行 OTA</a>
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="card-hd"><h3>固件列表</h3><span class="card-sub">版本 + 机型唯一；sha256 必须 64 位小写十六进制</span><span class="spacer"></span>
        <select class="select filter-select" data-fw-status>
          <option value="">全部状态</option>
          <option value="draft">草稿</option>
          <option value="published">已发布</option>
          <option value="archived">已归档</option>
        </select>
      </div>
      <div class="card-bd" data-fw-list></div>
    </div>
    <div class="card">
      <div class="card-hd"><h3>OTA 任务</h3><span class="card-sub">创建后状态为 queued；仅排队中/进行中可取消</span><span class="spacer"></span>
        <select class="select filter-select" data-ota-status>
          <option value="">全部状态</option>
          <option value="queued">排队中</option>
          <option value="running">进行中</option>
          <option value="done">已完成</option>
          <option value="failed">失败</option>
          <option value="cancelled">已取消</option>
        </select>
      </div>
      <div class="card-bd" data-ota-list></div>
    </div>`;

  const fwList = view.querySelector('[data-fw-list]');
  const otaList = view.querySelector('[data-ota-list]');
  const fwStatusSel = view.querySelector('[data-fw-status]');
  const otaStatusSel = view.querySelector('[data-ota-status]');

  // ---- 固件列表 ----
  async function loadFirmware() {
    showLoading(fwList, 5);
    let page;
    try {
      page = normalizePage(await app.api.firmware({ status: fwState.status || undefined, page: fwState.page, page_size: fwState.pageSize }));
    } catch (error) {
      showError(fwList, error, loadFirmware);
      return;
    }
    fwState.page = page.page || fwState.page;
    fwState.pageSize = page.pageSize || fwState.pageSize;
    if (page.items.length === 0) {
      fwList.innerHTML = emptyStateHtml({
        iconName: 'chip',
        title: fwState.status ? '没有匹配的固件' : '还没有固件记录',
        desc: fwState.status ? '试试切换状态筛选。' : '新建固件并发布后，即可创建 OTA 任务。',
        actionLabel: !fwState.status && canWriteFw ? '新建固件' : '',
        actionAttr: 'data-act="create-firmware"',
      });
      bindActs(fwList, { 'create-firmware': () => openCreateFirmwareModal(app, () => refreshAll()) });
      return;
    }
    fwList.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr>
        <th>版本</th><th>机型</th><th>SHA256（前 12 位）</th><th>大小</th><th>状态</th><th>OTA 任务</th><th>创建时间</th><th class="actions">操作</th>
      </tr></thead><tbody>${page.items
        .map((row) => {
          const id = row.id;
          const actions = [];
          if (canWriteFw) actions.push(`<button class="btn btn-ghost btn-sm" type="button" data-act="fw-notes" data-id="${esc(id)}">发布说明</button>`);
          if (canWriteFw && row.status === 'draft') actions.push(`<button class="btn btn-primary btn-sm" type="button" data-act="fw-publish" data-id="${esc(id)}">发布</button>`);
          if (canWriteFw && row.status !== 'archived') actions.push(`<button class="btn btn-danger btn-sm" type="button" data-act="fw-archive" data-id="${esc(id)}">归档</button>`);
          return `<tr>
            <td><span class="cell-main mono">${esc(row.version || '—')}</span></td>
            <td>${esc(row.model || 'all')}</td>
            <td>${sha256Brief(row.sha256)}</td>
            <td class="num">${formatBytes(row.size_bytes)}</td>
            <td>${firmwareStatusBadge(row.status)}</td>
            <td class="num">${fmtNumber(row.ota_jobs_count ?? 0)}</td>
            <td class="nowrap">${fmtDateTime(row.created_at)}</td>
            <td class="actions"><span class="inline-actions">${actions.join('') || '<span class="cell-muted">只读</span>'}</span></td>
          </tr>`;
        })
        .join('')}</tbody></table></div>${pagerHtml({ page: page.page, pageSize: fwState.pageSize, total: page.total })}`;

    bindPager(fwList, {
      onPage: (pageNumber) => {
        fwState.page = pageNumber;
        loadFirmware();
      },
      onPageSize: (size) => {
        fwState.pageSize = size;
        fwState.page = 1;
        loadFirmware();
      },
    });
    bindActs(fwList, {
      'fw-publish': async (el) => {
        const firm = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!firm) return;
        const confirmed = await confirmModal({
          title: '发布固件',
          message: `确认发布固件 ${firm.version}（${firm.model || 'all'}）？发布后可用于创建 OTA 任务。`,
          confirmText: '确认发布',
        });
        if (!confirmed) return;
        try {
          await app.api.patchFirmware(firm.id, { status: 'published' });
          toast(`固件 ${firm.version} 已发布`);
          await Promise.all([loadFirmware(), loadOtaJobs()]);
        } catch (error) {
          toastApiError(error, '发布失败');
        }
      },
      'fw-archive': async (el) => {
        const firm = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!firm) return;
        const confirmed = await confirmModal({
          title: '归档固件',
          message: `确认归档固件 ${firm.version}（${firm.model || 'all'}）？归档后不能再创建新 OTA 任务。`,
          confirmText: '确认归档',
          danger: true,
        });
        if (!confirmed) return;
        try {
          await app.api.patchFirmware(firm.id, { status: 'archived' });
          toast(`固件 ${firm.version} 已归档`);
          await loadFirmware();
        } catch (error) {
          toastApiError(error, '归档失败');
        }
      },
      'fw-notes': (el) => {
        const firm = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (firm) openFirmwareNotesModal(app, firm, () => loadFirmware());
      },
      'create-firmware': () => openCreateFirmwareModal(app, () => refreshAll()),
    });
  }

  // ---- OTA 任务列表 ----
  async function loadOtaJobs() {
    showLoading(otaList, 5);
    let page;
    try {
      page = normalizePage(await app.api.otaJobs({ status: otaState.status || undefined, page: otaState.page, page_size: otaState.pageSize }));
    } catch (error) {
      showError(otaList, error, loadOtaJobs);
      return;
    }
    otaState.page = page.page || otaState.page;
    otaState.pageSize = page.pageSize || otaState.pageSize;
    if (page.items.length === 0) {
      otaList.innerHTML = emptyStateHtml({
        iconName: 'chip',
        title: otaState.status ? '没有匹配的 OTA 任务' : '还没有 OTA 任务',
        desc: otaState.status ? '试试切换状态筛选。' : '发布固件后点击「创建 OTA 任务」登记灰度下发计划。',
        actionLabel: !otaState.status && canWriteOta ? '创建 OTA 任务' : '',
        actionAttr: 'data-act="create-ota"',
      });
      bindActs(otaList, { 'create-ota': () => openCreateOtaModal(app, () => refreshAll()) });
      return;
    }
    otaList.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr>
        <th>ID</th><th>固件</th><th>目标</th><th>灰度</th><th>状态</th><th>统计</th><th>创建/更新</th><th class="actions">操作</th>
      </tr></thead><tbody>${page.items
        .map((row) => {
          const firm = otaFirmwareInfo(row);
          const cancellable = row.status === 'queued' || row.status === 'running';
          return `<tr>
            <td class="mono small">#${esc(row.id)}</td>
            <td><span class="cell-main mono">${esc(firm.version)}</span><div class="cell-sub">${esc(firm.model)}</div></td>
            <td><span class="target-lines">${esc(otaTargetText(row))}</span></td>
            <td class="num">${fmtNumber(row.rollout_percent ?? 100)}%</td>
            <td>${otaStatusBadge(row.status)}</td>
            <td><span class="ota-stats" title="stats_json">${esc(JSON.stringify(row.stats_json || row.stats || {}).slice(0, 40))}…</span></td>
            <td class="nowrap">${fmtDateTime(row.created_at)}<div class="cell-sub">${fmtDateTime(row.updated_at)}</div></td>
            <td class="actions"><span class="inline-actions">
              <button class="btn btn-ghost btn-sm" type="button" data-act="ota-detail" data-id="${esc(row.id)}">详情</button>
              ${canWriteOta && cancellable ? `<button class="btn btn-danger btn-sm" type="button" data-act="ota-cancel" data-id="${esc(row.id)}">取消</button>` : ''}
            </span></td>
          </tr>`;
        })
        .join('')}</tbody></table></div>${pagerHtml({ page: page.page, pageSize: otaState.pageSize, total: page.total })}`;

    bindPager(otaList, {
      onPage: (pageNumber) => {
        otaState.page = pageNumber;
        loadOtaJobs();
      },
      onPageSize: (size) => {
        otaState.pageSize = size;
        otaState.page = 1;
        loadOtaJobs();
      },
    });
    bindActs(otaList, {
      'ota-detail': (el) => {
        const job = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!job) return;
        const firm = otaFirmwareInfo(job);
        const bodyHtml = `<div class="form-grid" style="grid-template-columns:1fr">
            ${formField({ label: '任务 ID', name: 'id', value: `#${job.id}` })}
            ${formField({ label: '固件', name: 'firmware', value: `${firm.version} / ${firm.model}` })}
            ${formField({ label: '目标', name: 'target', value: otaTargetText(job) })}
            ${formField({ label: '灰度比例', name: 'rollout', value: `${job.rollout_percent ?? 100}%` })}
            ${formField({ label: '状态', name: 'status', value: OTA_STATUS_LABELS[job.status] || job.status })}
          </div>
          <div class="section-title mt-14">${icon('info', 15)}target_json</div>
          <div class="code-block">${esc(JSON.stringify(normalizeOtaTarget(job), null, 2))}</div>
          <div class="section-title mt-14">${icon('info', 15)}stats_json</div>
          <div class="code-block">${esc(JSON.stringify(job.stats_json || job.stats || {}, null, 2))}</div>`;
        formModal({
          title: 'OTA 任务详情',
          size: 'lg',
          bodyHtml,
          submitText: '复制 JSON',
          cancelText: '关闭',
          onSubmit: async () => {
            const okCopy = await copyText(JSON.stringify(job, null, 2));
            toast(okCopy ? '任务 JSON 已复制' : '复制失败，请手动选择', { type: okCopy ? 'success' : 'error' });
            return false;
          },
        });
      },
      'ota-cancel': async (el) => {
        const job = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!job) return;
        const confirmed = await confirmModal({
          title: '取消 OTA 任务',
          message: `确认取消任务 #${job.id}（${otaFirmwareInfo(job).version}）？仅排队中/进行中任务可取消。`,
          confirmText: '确认取消',
          danger: true,
        });
        if (!confirmed) return;
        try {
          await app.api.cancelOtaJob(job.id);
          toast(`OTA 任务 #${job.id} 已取消`);
          await loadOtaJobs();
        } catch (error) {
          toastApiError(error, '取消失败');
        }
      },
      'create-ota': () => openCreateOtaModal(app, () => refreshAll()),
    });
  }

  async function refreshAll() {
    await Promise.all([loadFirmware(), loadOtaJobs()]);
  }

  fwStatusSel.addEventListener('change', () => {
    fwState.status = fwStatusSel.value;
    fwState.page = 1;
    loadFirmware();
  });
  otaStatusSel.addEventListener('change', () => {
    otaState.status = otaStatusSel.value;
    otaState.page = 1;
    loadOtaJobs();
  });
  bindActs(view.querySelector('.page-head'), {
    'create-firmware': () => openCreateFirmwareModal(app, () => refreshAll()),
    'create-ota': () => openCreateOtaModal(app, () => refreshAll()),
    refresh: () => refreshAll(),
  });

  await refreshAll();
}

function openCreateFirmwareModal(app, onDone) {
  if (!app.can('firmware:write')) {
    toast('当前账号无权创建固件', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '新建固件',
    subtitle: 'version+model 唯一；sha256 需 64 位小写十六进制',
    size: 'lg',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '版本号', name: 'version', required: true, placeholder: '如 1.2.4', hint: '1-32 位 [0-9A-Za-z._-]' })}
      ${formField({ label: '机型', name: 'model', value: 'all', placeholder: 'all / R1 / X86', hint: 'all 表示通用' })}
      ${formField({ label: 'SHA256', name: 'sha256', required: true, placeholder: '64 位小写十六进制', span2: true, hint: '前端会校验 ^[0-9a-f]{64}$' })}
      ${formField({ label: '大小（字节）', name: 'size_bytes', type: 'number', placeholder: '选填，如 8388608', min: 0 })}
      ${formField({ label: '下载地址 URL', name: 'url', placeholder: '选填，http(s)://…' })}
      ${formField({ label: '最低版本', name: 'min_version', placeholder: '选填，如 1.2.0', hint: '低于该版本的设备强制升级' })}
      ${formField({ label: '通道', name: 'channel', type: 'select', value: 'release', options: [{ value: 'release', label: 'release' }, { value: 'internal', label: 'internal' }, { value: 'staging', label: 'staging' }] })}
      ${formField({ label: 'Ed25519 签名', name: 'signature', type: 'textarea', placeholder: '选填：离线签好的 base64/hex 签名', span2: true, hint: 'scripts/sign-firmware-manifest.mjs 离线生成；路由器验签失败会拒绝升级' })}
      ${formField({ label: '发布说明', name: 'release_notes', type: 'textarea', placeholder: '选填：本次更新内容', span2: true })}
      ${formField({ label: '初始状态', name: 'status', type: 'select', value: 'draft', options: [{ value: 'draft', label: '草稿' }, { value: 'published', label: '直接发布' }] })}
    </div>`,
    submitText: '创建固件',
    validate: (values) => {
      const errors = {};
      const version = String(values.version || '').trim();
      if (!/^[0-9A-Za-z._-]{1,32}$/.test(version)) errors.version = '版本号仅允许字母/数字/./_/-（1-32 位）';
      const sha = String(values.sha256 || '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha)) errors.sha256 = 'SHA256 必须为 64 位小写十六进制';
      if (values.size_bytes !== '' && values.size_bytes !== undefined) {
        const size = Number(values.size_bytes);
        if (!Number.isInteger(size) || size < 0) errors.size_bytes = '大小必须为非负整数（字节）';
      }
      const url = String(values.url || '').trim();
      if (url && !/^https?:\/\/\S+$/i.test(url)) errors.url = '下载地址需为 http(s) URL';
      const minVersion = String(values.min_version || '').trim();
      if (minVersion && !/^[0-9A-Za-z._-]{1,32}$/.test(minVersion)) errors.min_version = '最低版本格式非法';
      const signature = String(values.signature || '').trim();
      if (signature && !/^[A-Za-z0-9+/=._-]{16,4096}$/.test(signature)) errors.signature = '签名格式非法（base64/hex）';
      return errors;
    },
    onSubmit: async (values) => {
      const payload = {
        version: String(values.version).trim(),
        sha256: String(values.sha256).trim().toLowerCase(),
      };
      const model = String(values.model || '').trim();
      if (model) payload.model = model;
      if (values.size_bytes !== '' && values.size_bytes !== undefined) payload.size_bytes = Number(values.size_bytes);
      const url = String(values.url || '').trim();
      const notes = String(values.release_notes || '').trim();
      if (url) payload.url = url;
      if (notes) payload.release_notes = notes;
      const minVersion = String(values.min_version || '').trim();
      if (minVersion) payload.min_version = minVersion;
      if (values.channel) payload.channel = values.channel;
      const signature = String(values.signature || '').trim();
      if (signature) payload.signature = signature;
      if (values.status) payload.status = values.status;
      const result = await app.api.createFirmware(payload);
      const firm = result && result.firmware ? result.firmware : null;
      toast(`固件已创建${firm ? `：${firm.version}` : ''}`);
      if (onDone) await onDone();
      return result;
    },
  });
}

function openFirmwareNotesModal(app, firm, onDone) {
  if (!app.can('firmware:write')) {
    toast('当前账号无权修改固件', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '编辑发布说明',
    subtitle: `${firm.version} / ${firm.model || 'all'}`,
    bodyHtml: `<div class="form-grid" style="grid-template-columns:1fr">
      ${formField({ label: '发布说明', name: 'release_notes', type: 'textarea', value: firm.release_notes || '', placeholder: '本次固件更新内容', rows: 5 })}
      ${formField({ label: '状态', name: 'status', type: 'select', value: firm.status, options: [{ value: 'draft', label: '草稿' }, { value: 'published', label: '已发布' }, { value: 'archived', label: '已归档' }] })}
    </div>`,
    submitText: '保存',
    validate: () => ({}),
    onSubmit: async (values) => {
      const payload = { release_notes: String(values.release_notes || '') };
      if (values.status && values.status !== firm.status) payload.status = values.status;
      const result = await app.api.patchFirmware(firm.id, payload);
      toast('固件信息已更新');
      if (onDone) await onDone();
      return result;
    },
  });
}

async function openCreateOtaModal(app, onDone) {
  if (!app.can('ota:write')) {
    toast('当前账号无权创建 OTA 任务', { type: 'error', code: 'forbidden' });
    return;
  }
  let firmwareItems = [];
  try {
    const page = normalizePage(await app.api.firmware({ status: 'published', page: 1, page_size: 100 }));
    firmwareItems = page.items;
  } catch (error) {
    toastApiError(error, '加载已发布固件失败');
    return;
  }
  if (firmwareItems.length === 0) {
    toast('暂无已发布固件，请先发布固件后再创建 OTA 任务', { type: 'info' });
    return;
  }
  const firmwareOptions = firmwareItems.map((item) => ({
    value: String(item.id),
    label: `${item.version || '?'} · ${item.model || 'all'}${item.sha256 ? ` · ${String(item.sha256).slice(0, 8)}` : ''}`,
  }));
  return formModal({
    title: '创建 OTA 任务',
    subtitle: 'V1.5 仅登记下发计划（不会真实推送固件）',
    size: 'lg',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '固件（仅已发布）', name: 'firmware_id', type: 'select', options: firmwareOptions, value: firmwareOptions[0].value, required: true })}
      ${formField({ label: '目标类型', name: 'target_type', type: 'select', value: 'all', options: [{ value: 'all', label: '全部设备' }, { value: 'model', label: '按机型' }, { value: 'devices', label: '指定设备' }] })}
      ${formField({ label: '机型（目标=机型时必填）', name: 'model', placeholder: '如 R1' })}
      ${formField({ label: '灰度比例（%）', name: 'rollout_percent', type: 'number', value: '100', min: 1, max: 100, hint: '1–100' })}
      ${formField({ label: '指定设备 ID（目标=指定设备时必填）', name: 'device_ids', type: 'textarea', placeholder: '逗号或换行分隔，如 KIDS-TEST01,KIDS-TEST02', span2: true, hint: '设备必须已存在' })}
    </div>
    <div class="ota-target-preview" data-target-preview>目标设备数：计算中…</div>`,
    submitText: '创建任务',
    onMount: ({ form }) => {
      const typeSelect = form.querySelector('[name="target_type"]');
      const modelField = form.querySelector('#f-model');
      const deviceField = form.querySelector('#f-device_ids');
      const rolloutField = form.querySelector('#f-rollout_percent');
      const preview = form.querySelector('[data-target-preview]');
      let activeDevices = null;
      const sync = () => {
        const type = typeSelect.value;
        if (modelField) modelField.closest('.field').style.display = type === 'model' ? '' : 'none';
        if (deviceField) deviceField.closest('.field').style.display = type === 'devices' ? '' : 'none';
      };
      const updatePreview = () => {
        if (!preview) return;
        if (activeDevices === null) {
          preview.textContent = '目标设备数：设备列表加载中…（不影响创建）';
          return;
        }
        const type = typeSelect.value;
        const rollout = Math.min(100, Math.max(1, Number(rolloutField && rolloutField.value) || 100));
        if (type === 'all') {
          const count = activeDevices.length;
          const hit = Math.ceil((count * rollout) / 100);
          preview.textContent = `目标设备数：active 设备约 ${count} 台；灰度 ${rollout}% 预计命中约 ${hit} 台（服务端按设备哈希分流）。`;
          return;
        }
        if (type === 'model') {
          const model = modelField ? modelField.value.trim() : '';
          const count = model ? activeDevices.filter((row) => String(row.model || '') === model).length : 0;
          const hit = Math.ceil((count * rollout) / 100);
          preview.textContent = model ? `目标设备数：机型 ${model} 的 active 设备约 ${count} 台；灰度 ${rollout}% 预计命中约 ${hit} 台。` : '目标设备数：请填写机型后查看。';
          return;
        }
        const ids = String(deviceField ? deviceField.value : '')
          .split(/[\s,，]+/)
          .map((item) => item.trim())
          .filter(Boolean);
        const known = ids.filter((id) => activeDevices.some((row) => row.device_id === id)).length;
        const hit = Math.ceil((ids.length * rollout) / 100);
        preview.textContent = `目标设备数：已填 ${ids.length} 个设备 ID（其中 active ${known} 台）；灰度 ${rollout}% 预计命中约 ${hit} 台。`;
      };
      typeSelect.addEventListener('change', () => {
        sync();
        updatePreview();
      });
      if (modelField) modelField.addEventListener('input', updatePreview);
      if (deviceField) deviceField.addEventListener('input', updatePreview);
      if (rolloutField) rolloutField.addEventListener('input', updatePreview);
      sync();
      updatePreview();
      void (async () => {
        try {
          // A16：active 设备同样循环分页（page_size 上限 100），避免 >100 台时目标数被截断
          activeDevices = await fetchAllDeviceRows(app, { status: 'active' });
        } catch {
          activeDevices = [];
        }
        updatePreview();
      })();
    },
    validate: (values) => {
      const errors = {};
      if (!values.firmware_id) errors.firmware_id = '请选择固件';
      const rollout = Number(values.rollout_percent);
      if (!Number.isInteger(rollout) || rollout < 1 || rollout > 100) errors.rollout_percent = '灰度比例需为 1–100 的整数';
      if (values.target_type === 'model' && !String(values.model || '').trim()) errors.model = '目标为机型时必须填写机型';
      if (values.target_type === 'devices') {
        const ids = String(values.device_ids || '')
          .split(/[\s,，]+/)
          .map((item) => item.trim())
          .filter(Boolean);
        if (ids.length === 0) errors.device_ids = '目标为指定设备时至少填写一个设备 ID';
        else if (ids.some((id) => !/^[A-Za-z0-9_-]{3,64}$/.test(id))) errors.device_ids = '设备 ID 需为 3-64 位字母/数字/_/-';
      }
      return errors;
    },
    onSubmit: async (values) => {
      const target = { type: values.target_type };
      if (values.target_type === 'model') target.model = String(values.model).trim();
      if (values.target_type === 'devices') {
        target.device_ids = String(values.device_ids || '')
          .split(/[\s,，]+/)
          .map((item) => item.trim())
          .filter(Boolean);
      }
      const payload = { firmware_id: Number(values.firmware_id), target };
      const rollout = Number(values.rollout_percent);
      if (Number.isInteger(rollout)) payload.rollout_percent = rollout;
      const result = await app.api.createOtaJob(payload);
      toast(`OTA 任务已创建${result && result.job && result.job.status ? `（${OTA_STATUS_LABELS[result.job.status] || result.job.status}）` : ''}`);
      if (onDone) await onDone();
      return result;
    },
  });
}

// ---------------------------------------------------------------------------
// 4.4 内容中心（#/content，docs/15 §2.2、§3）
// ---------------------------------------------------------------------------
const CONTENT_TYPE_OPTIONS = Object.entries(CONTENT_TYPE_LABELS).map(([value, label]) => ({ value, label }));
const CONTENT_STATUS_OPTIONS = [
  { value: 'draft', label: '草稿' },
  { value: 'published', label: '已发布' },
  { value: 'archived', label: '已归档' },
];

function contentPayloadSize(row) {
  if (row && row.payload_size !== undefined && row.payload_size !== null) return Number(row.payload_size);
  if (row && row.payload !== undefined) {
    try {
      return JSON.stringify(row.payload).length;
    } catch {
      return null;
    }
  }
  return null;
}

function contentPreview(row) {
  const source = row && (row.payload_preview || row.payload_summary || row.summary);
  if (typeof source === 'string' && source.length > 0) return source;
  if (row && row.payload !== undefined) {
    try {
      return truncate(JSON.stringify(row.payload), 90);
    } catch {
      return '—';
    }
  }
  return '—';
}

export async function renderContent(app) {
  const view = mountView(app);
  const state = { type: 'quiz', status: '', page: 1, pageSize: 20 };
  const canWrite = app.can('content:write');

  view.innerHTML = `${pageHead(
    '内容中心',
    '题库 / 应用库 / 模板的版本管理；同 type 仅一个 published，发布时自动归档旧版本',
    `${canWrite ? `<button class="btn btn-primary btn-sm" type="button" data-act="create-content">${icon('plus', 14)}新建内容</button>` : ''}
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="content-tabs">
      <div class="seg" data-type-seg>
        ${CONTENT_TYPE_OPTIONS.map(
          (opt) => `<button class="seg-item${opt.value === state.type ? ' active' : ''}" type="button" data-content-type="${esc(opt.value)}">${esc(opt.label)}</button>`,
        ).join('')}
      </div>
      <select class="select filter-select" data-content-status>
        <option value="">全部状态</option>
        ${CONTENT_STATUS_OPTIONS.map((opt) => `<option value="${esc(opt.value)}">${esc(opt.label)}</option>`).join('')}
      </select>
    </div>
    <div data-content-list></div>`;

  const list = view.querySelector('[data-content-list]');
  const statusSel = view.querySelector('[data-content-status]');

  async function load() {
    showLoading(list, 6);
    let page;
    try {
      page = normalizePage(await app.api.contents({ type: state.type, status: state.status || undefined, page: state.page, page_size: state.pageSize }));
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'layers',
        title: state.status ? '没有匹配的内容版本' : `暂无${CONTENT_TYPE_LABELS[state.type] || ''}内容`,
        desc: state.status ? '试试切换状态筛选。' : '新建并发布后，设备/APP 可拉取对应内容包。',
        actionLabel: !state.status && canWrite ? '新建内容' : '',
        actionAttr: 'data-act="create-content"',
      })}</div>`;
      bindActs(list, { 'create-content': () => openCreateContentModal(app, state.type, () => load()) });
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: '版本', render: (row) => `<span class="cell-main mono">${esc(row.version || '—')}</span>` },
        { label: '类型', render: (row) => contentTypeBadge(row.type || state.type) },
        { label: '状态', render: (row) => contentStatusBadge(row.status) },
        { label: '大小', class: 'num', render: (row) => formatBytes(contentPayloadSize(row)) },
        { label: '摘要', render: (row) => `<div class="content-preview" title="${esc(contentPreview(row))}">${esc(contentPreview(row))}</div>` },
        { label: '发布时间', render: (row) => fmtDateTime(row.published_at) },
        { label: '创建时间', render: (row) => fmtDateTime(row.created_at) },
        {
          label: '',
          class: 'actions',
          render: (row) => {
            const actions = [`<button class="btn btn-ghost btn-sm" type="button" data-act="content-view" data-id="${esc(row.id)}">${canWrite ? '查看/编辑' : '查看'}</button>`];
            if (canWrite && row.status !== 'published') actions.push(`<button class="btn btn-primary btn-sm" type="button" data-act="content-publish" data-id="${esc(row.id)}">发布</button>`);
            if (canWrite && row.status !== 'archived') actions.push(`<button class="btn btn-danger btn-sm" type="button" data-act="content-archive" data-id="${esc(row.id)}">归档</button>`);
            return `<span class="inline-actions">${actions.join('')}</span>`;
          },
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'content-view': (el) => {
        const item = page.items.find((entry) => String(entry.id) === String(el.dataset.id));
        if (item) openContentEditor(app, item, () => load());
      },
      'content-publish': async (el) => {
        const item = page.items.find((entry) => String(entry.id) === String(el.dataset.id));
        if (!item) return;
        const confirmed = await confirmModal({
          title: '发布内容版本',
          message: `确认发布${CONTENT_TYPE_LABELS[state.type] || ''} ${item.version}？同类型其他已发布版本将自动归档，设备/APP 拉取将切换到该版本。`,
          confirmText: '确认发布',
        });
        if (!confirmed) return;
        try {
          await app.api.patchContent(item.id, { status: 'published' });
          toast(`${CONTENT_TYPE_LABELS[state.type] || '内容'} ${item.version} 已发布`);
          await load();
        } catch (error) {
          toastApiError(error, '发布失败');
        }
      },
      'content-archive': async (el) => {
        const item = page.items.find((entry) => String(entry.id) === String(el.dataset.id));
        if (!item) return;
        const confirmed = await confirmModal({
          title: '归档内容版本',
          message: `确认归档 ${item.version}？归档后不可再被拉取，可以重新发布（会再次自动归档其他版本）。`,
          confirmText: '确认归档',
          danger: true,
        });
        if (!confirmed) return;
        try {
          await app.api.patchContent(item.id, { status: 'archived' });
          toast(`${item.version} 已归档`);
          await load();
        } catch (error) {
          toastApiError(error, '归档失败');
        }
      },
      'create-content': () => openCreateContentModal(app, state.type, () => load()),
    });
  }

  view.querySelectorAll('[data-content-type]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.type = btn.dataset.contentType;
      state.page = 1;
      view.querySelectorAll('[data-content-type]').forEach((item) => item.classList.toggle('active', item === btn));
      load();
    });
  });
  statusSel.addEventListener('change', () => {
    state.status = statusSel.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.page-head'), {
    'create-content': () => openCreateContentModal(app, state.type, () => load()),
    refresh: () => load(),
  });

  await load();
}

/** payload JSON 编辑器（查看/编辑共用；校验 + 格式化 + 保存）。 */
function openContentEditor(app, item, onDone) {
  const canWrite = app.can('content:write');
  const typeLabel = CONTENT_TYPE_LABELS[item.type] || item.type || '内容';
  const submitText = canWrite ? '保存 payload' : '关闭';
  return formModal({
    title: `${typeLabel} · ${item.version || ''}`,
    subtitle: canWrite ? '编辑 payload（JSON）；保存后版本/状态不变' : '只读查看 payload',
    size: 'editor',
    bodyHtml: `<div class="editor-toolbar">
        <button class="btn btn-ghost btn-sm" type="button" data-editor="validate">${icon('check', 14)}解析校验</button>
        <button class="btn btn-ghost btn-sm" type="button" data-editor="format">格式化</button>
        <span class="spacer"></span>
        <span class="editor-status" data-editor-status></span>
      </div>
      <textarea class="textarea code" name="payload_json" spellcheck="false" placeholder="粘贴 JSON，如 {\\"items\\": []}"></textarea>
      <div class="hint mt-8">payload JSON 序列化长度 ≤ 65536 字符；保存前会做 JSON 解析校验。</div>`,
    submitText,
    validate: () => ({}),
    onMount: ({ form, showError }) => {
      const textarea = form.querySelector('[name="payload_json"]');
      const statusEl = form.querySelector('[data-editor-status]');
      let loaded = false;
      const setStatus = (message, ok) => {
        statusEl.textContent = message;
        statusEl.className = `editor-status ${ok ? 'ok' : 'bad'}`;
      };
      const readJson = () => {
        try {
          return { ok: true, value: JSON.parse(textarea.value) };
        } catch (error) {
          return { ok: false, error };
        }
      };
      (async () => {
        try {
          const detail = await app.api.content(item.id);
          const payload = detail && detail.content && detail.content.payload !== undefined
            ? detail.content.payload
            : detail && detail.payload !== undefined
              ? detail.payload
              : detail;
          const value = payload && payload.content ? payload.content : payload;
          textarea.value = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
          setStatus('已加载', true);
        } catch (error) {
          setStatus(`加载失败：${error.code || ''} ${error.message || ''}`.trim(), false);
        } finally {
          loaded = true;
        }
      })();
      form.querySelector('[data-editor="validate"]').addEventListener('click', () => {
        const parsed = readJson();
        if (parsed.ok) setStatus(`JSON 合法（${textarea.value.length} 字符）`, true);
        else setStatus(`JSON 解析失败：${parsed.error.message}`, false);
      });
      form.querySelector('[data-editor="format"]').addEventListener('click', () => {
        const parsed = readJson();
        if (!parsed.ok) {
          setStatus(`JSON 解析失败：${parsed.error.message}`, false);
          return;
        }
        textarea.value = JSON.stringify(parsed.value, null, 2);
        setStatus('已格式化', true);
      });
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!canWrite) return;
        const parsed = readJson();
        if (!parsed.ok) {
          showError(`JSON 解析失败：${parsed.error.message}`, 'invalid_json');
          return;
        }
      });
      if (!canWrite) textarea.setAttribute('readonly', 'readonly');
      return loaded;
    },
    onSubmit: async (values) => {
      if (!canWrite) return {};
      const text = String(values.payload_json || '');
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new ApiError({ code: 'invalid_json', message: `JSON 解析失败：${error.message}` });
      }
      if (text.length > 65536) throw new ApiError({ code: 'payload_too_large', message: 'payload 超过 65536 字符上限' });
      const result = await app.api.patchContent(item.id, { payload: parsed });
      toast('内容 payload 已保存');
      if (onDone) await onDone();
      return result;
    },
  });
}

function openCreateContentModal(app, defaultType, onDone) {
  if (!app.can('content:write')) {
    toast('当前账号无权创建内容', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '新建内容版本',
    subtitle: 'payload 为 JSON；发布后同类型旧版本自动归档',
    size: 'editor',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '类型', name: 'type', type: 'select', value: defaultType, options: CONTENT_TYPE_OPTIONS })}
      ${formField({ label: '版本', name: 'version', required: true, placeholder: '如 2026.12.1', hint: '1-32 位 [0-9A-Za-z._-]' })}
      ${formField({ label: '初始状态', name: 'status', type: 'select', value: 'draft', options: [{ value: 'draft', label: '草稿' }, { value: 'published', label: '直接发布' }] })}
    </div>
    <div class="editor-toolbar mt-14">
      <button class="btn btn-ghost btn-sm" type="button" data-editor="validate">${icon('check', 14)}解析校验</button>
      <button class="btn btn-ghost btn-sm" type="button" data-editor="format">格式化</button>
      <span class="spacer"></span><span class="editor-status" data-editor-status></span>
    </div>
    <textarea class="textarea code" name="payload_json" spellcheck="false" placeholder='{"items": []}'></textarea>
    <div class="hint mt-8">payload JSON 序列化长度 ≤ 65536 字符。</div>`,
    submitText: '创建内容',
    onMount: ({ form }) => {
      const textarea = form.querySelector('[name="payload_json"]');
      const statusEl = form.querySelector('[data-editor-status]');
      const setStatus = (message, ok) => {
        statusEl.textContent = message;
        statusEl.className = `editor-status ${ok ? 'ok' : 'bad'}`;
      };
      const readJson = () => {
        try {
          return { ok: true, value: JSON.parse(textarea.value) };
        } catch (error) {
          return { ok: false, error };
        }
      };
      form.querySelector('[data-editor="validate"]').addEventListener('click', () => {
        const parsed = readJson();
        if (parsed.ok) setStatus(`JSON 合法（${textarea.value.length} 字符）`, true);
        else setStatus(`JSON 解析失败：${parsed.error.message}`, false);
      });
      form.querySelector('[data-editor="format"]').addEventListener('click', () => {
        const parsed = readJson();
        if (!parsed.ok) {
          setStatus(`JSON 解析失败：${parsed.error.message}`, false);
          return;
        }
        textarea.value = JSON.stringify(parsed.value, null, 2);
        setStatus('已格式化', true);
      });
    },
    validate: (values) => {
      const errors = {};
      if (!/^[0-9A-Za-z._-]{1,32}$/.test(String(values.version || '').trim())) errors.version = '版本仅允许字母/数字/./_/-（1-32 位）';
      try {
        JSON.parse(String(values.payload_json || ''));
      } catch (error) {
        errors.payload_json = `JSON 解析失败：${error.message}`;
      }
      if (String(values.payload_json || '').length > 65536) errors.payload_json = 'payload 超过 65536 字符上限';
      return errors;
    },
    onSubmit: async (values) => {
      const parsed = JSON.parse(String(values.payload_json || ''));
      const payload = { type: values.type, version: String(values.version).trim(), payload: parsed };
      if (values.status) payload.status = values.status;
      const result = await app.api.createContent(payload);
      toast('内容版本已创建');
      if (onDone) await onDone();
      return result;
    },
  });
}

// ---------------------------------------------------------------------------
// 4.5 工单（#/tickets，docs/15 §2.3、§3）
// ---------------------------------------------------------------------------
const TICKET_SOURCE_OPTIONS = Object.entries(TICKET_SOURCE_LABELS).map(([value, label]) => ({ value, label }));
const TICKET_STATUS_OPTIONS = Object.entries(TICKET_STATUS_LABELS).map(([value, label]) => ({ value, label }));

export async function renderTickets(app) {
  const view = mountView(app);
  const state = { q: '', status: '', page: 1, pageSize: 20 };
  const canWrite = app.can('tickets:write');

  view.innerHTML = `${pageHead(
    '工单',
    '客户售后工单：创建、回复、状态与处理人维护；所有操作写入审计',
    `${canWrite ? `<button class="btn btn-primary btn-sm" type="button" data-act="create-ticket">${icon('plus', 14)}新建工单</button>` : ''}
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <div class="search-box">${icon('search', 16)}<input class="input" type="search" placeholder="搜索工单号 / 主题" data-search autocomplete="off" /></div>
        <select class="select filter-select" data-ticket-status>
          <option value="">全部状态</option>
          ${TICKET_STATUS_OPTIONS.map((opt) => `<option value="${esc(opt.value)}">${esc(opt.label)}</option>`).join('')}
        </select>
        <div class="toolbar-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button>
          <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>
        </div>
      </div>
    </div>
    <div data-ticket-list></div>`;

  const list = view.querySelector('[data-ticket-list]');
  const searchInput = view.querySelector('[data-search]');
  const statusSel = view.querySelector('[data-ticket-status]');

  async function load() {
    showLoading(list, 7);
    let page;
    try {
      page = normalizePage(await app.api.tickets({ status: state.status || undefined, q: state.q || undefined, page: state.page, page_size: state.pageSize }));
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'message',
        title: state.q || state.status ? '没有匹配的工单' : '还没有工单',
        desc: state.q || state.status ? '试试调整搜索或状态筛选。' : '客户售后问题可在此登记、回复并跟踪到关闭。',
        actionLabel: state.q || state.status ? '清空筛选' : canWrite ? '新建工单' : '',
        actionAttr: state.q || state.status ? 'data-act="reset"' : 'data-act="create-ticket"',
      })}</div>`;
      bindActs(list, { reset: () => resetFilters(), 'create-ticket': () => openCreateTicketModal(app, () => load()) });
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: '工单号', render: (row) => `<span class="mono small">${esc(row.ticket_no || `#${row.id}`)}</span>` },
        {
          label: '主题',
          render: (row) => `<div class="cell-main">${esc(row.subject || '—')}</div>
            <div class="cell-sub">${row.reply_count !== undefined ? `回复 ${fmtNumber(row.reply_count)} 条` : ''}</div>`,
        },
        { label: '来源', render: (row) => ticketSourceBadge(row.source) },
        { label: '状态', render: (row) => ticketStatusBadge(row.status) },
        { label: '处理人', render: (row) => (row.assignee ? esc(row.assignee) : '<span class="cell-muted">未分配</span>') },
        {
          label: '关联',
          render: (row) =>
            [
              row.family_id ? `<div class="mono small">家庭 ${esc(row.family_id)}</div>` : '',
              row.device_id ? `<div class="mono small">设备 ${esc(row.device_id)}</div>` : '',
              row.order_id ? `<div class="mono small">订单 #${esc(row.order_id)}</div>` : '',
            ].join('') || '<span class="cell-muted">—</span>',
        },
        { label: '更新时间', render: (row) => fmtDateTime(row.updated_at || row.created_at) },
        {
          label: '',
          class: 'actions',
          render: (row) => `<button class="btn btn-ghost btn-sm" type="button" data-act="ticket-detail" data-id="${esc(row.id)}">详情</button>`,
        },
      ],
      rows: page.items,
      rowAttrs: (row) => `class="clickable" data-act="ticket-row" data-id="${esc(row.id)}"`,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'ticket-row': (el) => openTicketDrawer(app, el.dataset.id, load),
      'ticket-detail': (el, event) => {
        event.stopPropagation();
        openTicketDrawer(app, el.dataset.id, load);
      },
      reset: () => resetFilters(),
      'create-ticket': () => openCreateTicketModal(app, () => load()),
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.q = '';
    state.status = '';
    state.page = 1;
    searchInput.value = '';
    statusSel.value = '';
    load();
  }

  let timer = null;
  searchInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.q = searchInput.value.trim();
      state.page = 1;
      load();
    }, 260);
  });
  statusSel.addEventListener('change', () => {
    state.status = statusSel.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.page-head'), {
    'create-ticket': () => openCreateTicketModal(app, () => load()),
    refresh: () => load(),
  });
  bindActs(view.querySelector('.toolbar'), { refresh: load, reset: resetFilters });

  await load();
}

function openCreateTicketModal(app, onDone, prefill = {}) {
  if (!app.can('tickets:write')) {
    toast('当前账号无权新建工单', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '新建工单',
    subtitle: '首条内容会作为工单的第一条回复；工单号由后端生成 TK{yyyymmdd}{4 位}',
    size: 'lg',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '来源', name: 'source', type: 'select', value: prefill.source || 'wechat', options: TICKET_SOURCE_OPTIONS, required: true })}
      ${formField({ label: '主题', name: 'subject', value: prefill.subject || '', required: true, placeholder: '一句话描述客户问题', max: 120 })}
      ${formField({ label: '家庭账号', name: 'family_id', value: prefill.family_id || '', placeholder: '选填，如 u10001' })}
      ${formField({ label: '设备 ID', name: 'device_id', value: prefill.device_id || '', placeholder: '选填，如 KIDS-TEST01' })}
      ${formField({ label: '订单 ID', name: 'order_id', type: 'number', value: prefill.order_id || '', placeholder: '选填，数字 ID', min: 1 })}
      ${formField({ label: '处理人', name: 'assignee', placeholder: '选填；也可创建后再分配' })}
      ${formField({ label: '客户问题内容', name: 'content', type: 'textarea', value: prefill.content || '', required: true, placeholder: '记录客户原话/现象/已做排查', span2: true })}
    </div>`,
    submitText: '创建工单',
    validate: (values) => {
      const errors = {};
      if (!String(values.subject || '').trim()) errors.subject = '请填写主题';
      if (!String(values.content || '').trim()) errors.content = '请填写问题内容';
      const familyId = String(values.family_id || '').trim();
      if (familyId && !/^[A-Za-z0-9_-]{3,64}$/.test(familyId)) errors.family_id = '家庭账号格式不正确';
      const deviceId = String(values.device_id || '').trim();
      if (deviceId && !/^[A-Za-z0-9_-]{3,64}$/.test(deviceId)) errors.device_id = '设备 ID 格式不正确';
      if (values.order_id !== '' && values.order_id !== undefined) {
        const orderId = Number(values.order_id);
        if (!Number.isInteger(orderId) || orderId < 1) errors.order_id = '订单 ID 需为正整数';
      }
      return errors;
    },
    onSubmit: async (values) => {
      const payload = {
        source: values.source,
        subject: String(values.subject).trim(),
        content: String(values.content).trim(),
      };
      const familyId = String(values.family_id || '').trim();
      const deviceId = String(values.device_id || '').trim();
      const assignee = String(values.assignee || '').trim();
      if (familyId) payload.family_id = familyId;
      if (deviceId) payload.device_id = deviceId;
      if (values.order_id !== '' && values.order_id !== undefined) payload.order_id = Number(values.order_id);
      if (assignee) payload.assignee = assignee;
      const result = await app.api.createTicket(payload);
      const ticket = result && result.ticket ? result.ticket : null;
      toast(`工单已创建${ticket && ticket.ticket_no ? `：${ticket.ticket_no}` : ''}`);
      if (onDone) await onDone();
      return result;
    },
  });
}

/** 工单详情抽屉：基本信息 + 状态/处理人 + 回复时间线 + 回复框。 */
export function openTicketDrawer(app, ticketId, onChanged) {
  const canWrite = app.can('tickets:write');
  const handle = openDrawer({
    title: '工单详情',
    subtitle: `#${ticketId}`,
    bodyHtml: `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(6)}</div>`,
  });
  handle.drawer.classList.add('drawer-lg');
  const body = handle.body;
  let current = null;
  let busy = false;

  const placeholder = (message) => `<div class="small muted">${esc(message)}</div>`;

  function kv(label, value) {
    return `<div class="kv-item"><div class="kv-label">${esc(label)}</div><div class="kv-value">${value}</div></div>`;
  }

  function render() {
    if (!current) return;
    const { ticket, replies } = current;
    const timeline = replies.length
      ? `<div class="timeline">${replies
          .map(
            (reply) => `<div class="timeline-item">
              <div class="timeline-meta"><b>${esc(reply.operator_name || (reply.operator_id ? `#${reply.operator_id}` : '系统'))}</b>
                <span>${esc(fmtDateTime(reply.created_at))}</span></div>
              <div class="timeline-content">${esc(reply.content || '')}</div>
            </div>`,
          )
          .join('')}</div>`
      : emptyStateHtml({ iconName: 'message', title: '暂无回复', desc: '在下方回复框输入内容，客户沟通记录会显示在这里。' });

    const editor = canWrite
      ? `<div class="card mt-14"><div class="card-hd"><h3>状态 / 处理人</h3></div><div class="card-bd">
          <div class="form-grid">
            ${formField({ label: '状态', name: 'ticket_status', type: 'select', value: ticket.status, options: TICKET_STATUS_OPTIONS })}
            ${formField({ label: '处理人', name: 'ticket_assignee', value: ticket.assignee || '', placeholder: '如 客服小林；留空表示未分配' })}
          </div>
          <div class="row mt-14"><button class="btn btn-primary btn-sm" type="button" data-act="ticket-save">${icon('check', 14)}保存变更</button></div>
        </div></div>`
      : '';

    const replyBox = canWrite
      ? `<div class="card mt-14"><div class="card-hd"><h3>回复客户</h3><span class="card-sub">回复后工单更新时间自动刷新</span></div><div class="card-bd">
          <textarea class="textarea" name="reply_content" placeholder="输入回复内容（必填）" style="min-height:100px"></textarea>
          <div class="row mt-8" style="justify-content:space-between">
            <span class="hint">所有回复写入审计</span>
            <button class="btn btn-primary btn-sm" type="button" data-act="ticket-reply">${icon('send', 14)}发送回复</button>
          </div>
        </div></div>`
      : '';

    body.innerHTML = `
      <div class="detail-hero">
        <div class="hero-icon">${icon('message', 24)}</div>
        <div>
          <div class="hero-title">${esc(ticket.subject || '工单')}</div>
          <div class="hero-sub mono">${esc(ticket.ticket_no || `#${ticket.id}`)} · ${esc(TICKET_SOURCE_LABELS[ticket.source] || ticket.source || '—')}</div>
        </div>
        <div class="spacer"></div>
        <div class="row tight">${ticketStatusBadge(ticket.status)}${canWrite ? `<button class="btn btn-ghost btn-sm" type="button" data-act="ticket-refresh">${icon('refresh', 14)}刷新</button>` : ''}</div>
      </div>
      <div class="divider"></div>
      <div class="section-title">${icon('info', 15)}基本信息</div>
      <div class="kv-grid">
        ${kv('工单号', `<span class="mono">${esc(ticket.ticket_no || `#${ticket.id}`)}</span>`)}
        ${kv('来源', ticketSourceBadge(ticket.source))}
        ${kv('状态', ticketStatusBadge(ticket.status))}
        ${kv('处理人', ticket.assignee ? esc(ticket.assignee) : '<span class="cell-muted">未分配</span>')}
        ${kv('家庭账号', ticket.family_id ? `<a href="#/families/${encodeURIComponent(ticket.family_id)}" class="mono" data-act="goto-family">${esc(ticket.family_id)}</a>` : '—')}
        ${kv('设备 ID', ticket.device_id ? `<a href="#/devices/${encodeURIComponent(ticket.device_id)}" class="mono" data-act="goto-device">${esc(ticket.device_id)}</a>` : '—')}
        ${kv('订单 ID', ticket.order_id ? `<span class="mono">#${esc(ticket.order_id)}</span>` : '—')}
        ${kv('创建时间', esc(fmtDateTime(ticket.created_at)))}
        ${kv('更新时间', esc(fmtDateTime(ticket.updated_at)))}
      </div>
      <div class="divider"></div>
      <div class="section-title">${icon('message', 15)}回复时间线<span class="spacer"></span><span class="dim tiny">最新回复在前</span></div>
      ${timeline}
      ${editor}
      ${replyBox}`;

    bindActs(body, {
      'ticket-refresh': () => load(),
      'ticket-save': async () => {
        if (busy) return;
        const status = body.querySelector('[name="ticket_status"]').value;
        const assignee = body.querySelector('[name="ticket_assignee"]').value.trim();
        if (status === ticket.status && assignee === (ticket.assignee || '')) {
          toast('没有修改内容', { type: 'info' });
          return;
        }
        busy = true;
        try {
          await app.api.patchTicket(ticket.id, { status, assignee });
          toast('工单状态已更新');
          if (onChanged) await onChanged();
          await load();
        } catch (error) {
          toastApiError(error, '更新失败');
        } finally {
          busy = false;
        }
      },
      'ticket-reply': async () => {
        if (busy) return;
        const textarea = body.querySelector('[name="reply_content"]');
        const content = String(textarea.value || '').trim();
        if (!content) {
          toast('回复内容不能为空', { type: 'error' });
          textarea.focus();
          return;
        }
        busy = true;
        try {
          await app.api.replyTicket(ticket.id, { content });
          toast('回复已发送');
          if (onChanged) await onChanged();
          await load();
        } catch (error) {
          toastApiError(error, '回复失败');
        } finally {
          busy = false;
        }
      },
      'goto-family': () => {
        handle.close();
        app.navigate(`#/families/${encodeURIComponent(ticket.family_id)}`);
      },
      'goto-device': () => {
        handle.close();
        app.navigate(`#/devices/${encodeURIComponent(ticket.device_id)}`);
      },
    });
    // 让回复输入框在渲染后可聚焦（不自动滚动）
    const replyArea = body.querySelector('[name="reply_content"]');
    if (replyArea) replyArea.placeholder = placeholder('回复内容将写入时间线并触发审计').replace(/<[^>]+>/g, '');
  }

  async function load() {
    body.innerHTML = `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(6)}</div>`;
    try {
      const data = await app.api.ticket(ticketId);
      const ticket = data && (data.ticket || data.item) ? data.ticket || data.item : data;
      const replies = data && Array.isArray(data.replies) ? data.replies : Array.isArray(ticket.replies) ? ticket.replies : [];
      current = { ticket: ticket || {}, replies };
      handle.drawer.querySelector('.modal-sub').textContent = current.ticket.ticket_no || `#${ticketId}`;
      render();
    } catch (error) {
      body.innerHTML = `<div class="card">${errorStateHtml(error)}</div>`;
      const retry = body.querySelector('[data-retry]');
      if (retry) retry.addEventListener('click', () => load());
    }
  }

  void load();
  return handle;
}

// ---------------------------------------------------------------------------
// 4.6 2FA 安全设置（顶栏入口；docs/15 §2.4）
// ---------------------------------------------------------------------------
/** 打开「安全设置」抽屉：未启用→setup(secret/otpauth)→验证码启用；已启用→关闭（密码确认）。 */
export function openSecurityDrawer(app) {
  const handle = openDrawer({
    title: '安全设置',
    subtitle: '当前账号 · 两步验证（2FA / TOTP）',
    bodyHtml: `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(4)}</div>`,
  });
  const body = handle.body;
  const state = { phase: 'loading', user: null, totpEnabled: false, unknown: false, secret: null, otpauthUrl: null, error: null, setupError: null, disableError: null };
  let busy = false;

  const clearSecret = () => {
    state.secret = null;
    state.otpauthUrl = null;
    state.setupError = null;
  };

  async function loadProfile() {
    state.phase = 'loading';
    state.setupError = null;
    state.disableError = null;
    render();
    try {
      const profile = await app.refreshProfile();
      state.user = profile || {};
      state.totpEnabled = Boolean(profile && profile.totp_enabled === true);
      state.unknown = Boolean(profile) && profile.totp_enabled === undefined;
      state.phase = 'ready';
    } catch (error) {
      state.phase = 'error';
      state.error = error;
    }
    render();
  }

  function errorBox(error) {
    if (!error) return '';
    return `<div class="form-error" style="margin-bottom:14px">${icon('alertTriangle', 18)}<div><div>${esc(error.message || '操作失败')}</div>${error.code ? `<code>${esc(error.code)}</code>` : ''}</div></div>`;
  }

  function copyButton(label, value, action) {
    return `<button class="btn btn-ghost btn-sm" type="button" data-act="${action}" data-copy="${esc(value)}">${icon('copy', 14)}${esc(label)}</button>`;
  }

  function render() {
    if (state.phase === 'loading') {
      body.innerHTML = `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(4)}</div>`;
      return;
    }
    if (state.phase === 'error') {
      body.innerHTML = `<div class="card">${errorStateHtml(state.error)}</div>`;
      const retry = body.querySelector('[data-retry]');
      if (retry) retry.addEventListener('click', () => loadProfile());
      return;
    }
    const userName = state.user && (state.user.username || '');
    const role = state.user && state.user.role ? roleBadge(state.user.role) : '';
    const unknownBanner = state.unknown
      ? `<div class="banner warn">${icon('alertTriangle', 16)}后端暂未返回 2FA 状态字段（V1.5 接口未就绪时可能出现），以下显示可能不准确。</div>`
      : '';

    let content = '';
    if (!state.totpEnabled) {
      if (state.phase === 'setup') {
        content = `
          ${errorBox(state.setupError)}
          <div class="banner info">${icon('info', 16)}请用支持 TOTP 的验证器（Google Authenticator / 1Password 等）扫描或手动录入 secret，然后输入 6 位动态码完成启用。</div>
          <div class="section-title mt-14">${icon('key', 15)}Secret（仅本次显示，关闭后不再出现）</div>
          <div class="secret-box">
            <span class="secret-value" data-secret-value>${esc(state.secret || '')}</span>
            ${copyButton('复制 secret', state.secret || '', 'copy-secret')}
          </div>
          <div class="section-title">${icon('layers', 15)}otpauth URL</div>
          <div class="otpauth-url" data-otpauth-url>${esc(state.otpauthUrl || '')}</div>
          <div class="row mt-8">${copyButton('复制 otpauth URL', state.otpauthUrl || '', 'copy-url')}</div>
          <div class="divider"></div>
          <div class="form-grid">
            ${formField({ label: '6 位动态验证码', name: 'totp_code', required: true, placeholder: '000000', hint: 'TOTP：SHA1 / 6 位 / 30 秒' })}
          </div>
          <div class="banner warn mt-14">${icon('alertTriangle', 16)}<div><b>开启前请务必完成导入</b>：请先在验证器 App 中扫描/录入上面的 secret，并确认能生成 6 位动态码。开启后每次登录都必须输入动态码；<b>如果验证器丢失，将无法登录</b>，普通操作员需超级管理员在「操作员管理」重置 2FA（超管自己丢失需服务器管理员重置）。</div></div>
          <label class="row mt-14 small" style="gap:8px;align-items:flex-start">
            <input type="checkbox" data-2fa-ack style="margin-top:3px" />
            <span>我已将密钥导入验证器，并确认能生成 6 位动态码（未导入就启用会导致账号无法登录）</span>
          </label>
          <div class="row mt-14">
            <button class="btn btn-ghost btn-sm" type="button" data-act="cancel-setup">取消</button>
            <button class="btn btn-primary btn-sm" type="button" data-act="enable-2fa">${icon('check', 14)}启用两步验证</button>
          </div>`;
      } else {
        content = `${errorBox(state.setupError)}
          <div class="security-status">
            <div class="security-icon">${icon('lock', 20)}</div>
            <div><div class="strong">两步验证未启用</div><div class="small muted">启用后登录需额外输入验证器动态码，可显著降低账号被盗风险。</div></div>
            <div class="spacer"></div>
            <button class="btn btn-primary btn-sm" type="button" data-act="start-setup">${icon('security', 14)}启用两步验证</button>
          </div>
          <div class="note-list mt-14">
            <li>绑定后每次登录需输入 6 位动态验证码（仅本账号）。</li>
            <li>请先安装验证器；secret 只在此处显示一次，不会保存到浏览器本地存储。</li>
            <li>启用后可通过本页「关闭两步验证」并输入登录密码来停用。</li>
          </div>`;
      }
    } else {
      content = `${errorBox(state.disableError)}
        <div class="security-status enabled">
          <div class="security-icon">${icon('security', 20)}</div>
          <div><div class="strong">两步验证已启用</div><div class="small muted">登录时需要验证器动态码；如需关闭需输入当前登录密码。</div></div>
          <div class="spacer"></div>${badge('已启用', 'success')}
        </div>
        <div class="section-title mt-14">${icon('lock', 15)}关闭两步验证</div>
        <div class="form-grid">
          ${formField({ label: '登录密码', name: 'disable_password', type: 'password', required: true, placeholder: '输入当前账号密码', autocomplete: 'current-password' })}
        </div>
        <div class="row mt-14">
          <button class="btn btn-danger btn-sm" type="button" data-act="disable-2fa">${icon('ban', 14)}关闭两步验证</button>
        </div>
        <div class="hint mt-8">关闭后登录不再校验动态验证码；操作已写入审计。</div>`;
    }

    body.innerHTML = `
      <div class="detail-hero">
        <div class="hero-icon">${icon('security', 24)}</div>
        <div>
          <div class="hero-title">${esc(userName || '当前账号')}</div>
          <div class="hero-sub">${icon('user', 12)} 账号安全 · 两步验证（2FA）</div>
        </div>
        <div class="spacer"></div>${role}
      </div>
      ${unknownBanner}
      <div class="divider"></div>
      ${content}`;

    bindActs(body, {
      'start-setup': async () => {
        if (busy) return;
        busy = true;
        try {
          const result = await app.api.setup2fa();
          const secret = result && (result.secret || result.secret_base32);
          const otpauthUrl = result && (result.otpauth_url || result.otpauthUrl);
          if (!secret && !otpauthUrl) throw new ApiError({ code: 'setup_incomplete', message: '后端未返回 secret / otpauth_url' });
          state.secret = secret || null;
          state.otpauthUrl = otpauthUrl || null;
          state.phase = 'setup';
          state.setupError = null;
          render();
        } catch (error) {
          state.setupError = error;
          render();
        } finally {
          busy = false;
        }
      },
      'cancel-setup': () => {
        clearSecret();
        state.phase = 'ready';
        render();
      },
      'copy-secret': async (el) => {
        const okCopy = await copyText(el.dataset.copy || '');
        toast(okCopy ? 'secret 已复制' : '复制失败，请手动选择', { type: okCopy ? 'success' : 'error' });
      },
      'copy-url': async (el) => {
        const okCopy = await copyText(el.dataset.copy || '');
        toast(okCopy ? 'otpauth URL 已复制' : '复制失败，请手动选择', { type: okCopy ? 'success' : 'error' });
      },
      'enable-2fa': async () => {
        if (busy) return;
        const input = body.querySelector('[name="totp_code"]');
        const code = String(input ? input.value : '').replace(/\s+/g, '');
        if (!/^\d{6}$/.test(code)) {
          toast('请输入 6 位数字动态验证码', { type: 'error', code: 'invalid_code' });
          if (input) input.focus();
          return;
        }
        const ack = body.querySelector('[data-2fa-ack]');
        if (!ack || !ack.checked) {
          toast('请先勾选确认：已将密钥导入验证器', { type: 'error', code: 'need_ack' });
          return;
        }
        const confirmed = await confirmModal({
          title: '二次确认：开启两步验证',
          message:
            '开启后每次登录都必须输入验证器动态码。\n如果你丢失验证器，将无法登录：普通操作员需超级管理员在「操作员管理」重置 2FA；超级管理员自己丢失需服务器管理员重置。\n\n请确认验证器里已经能看到本账号的动态码，确定开启？',
          confirmText: '我已确认，开启',
          danger: true,
        });
        if (!confirmed) return;
        busy = true;
        try {
          await app.api.enable2fa({ code });
          clearSecret();
          toast('两步验证已启用');
          await loadProfile();
        } catch (error) {
          state.setupError = error;
          render();
        } finally {
          busy = false;
        }
      },
      'disable-2fa': async () => {
        if (busy) return;
        const input = body.querySelector('[name="disable_password"]');
        const password = String(input ? input.value : '');
        if (!password) {
          toast('请输入登录密码', { type: 'error' });
          if (input) input.focus();
          return;
        }
        const confirmed = await confirmModal({
          title: '关闭两步验证',
          message: '确认关闭两步验证？关闭后登录不再需要动态验证码，账号安全性下降。',
          confirmText: '确认关闭',
          danger: true,
        });
        if (!confirmed) return;
        busy = true;
        try {
          await app.api.disable2fa({ password });
          toast('两步验证已关闭');
          await loadProfile();
        } catch (error) {
          state.disableError = error;
          render();
        } finally {
          busy = false;
        }
      },
    });
  }

  void loadProfile();
  return handle;
}

// ---------------------------------------------------------------------------
// 4.7 仪表盘 V1.5 概览卡（OTA 任务 / 待处理工单；接口未就绪时降级空态）
// ---------------------------------------------------------------------------
async function renderV15Cards(app, host) {
  if (!host) return;
  const cardShell = (inner) => `<div class="card"><div class="card-bd">${inner}</div></div>`;
  host.innerHTML = cardShell(`<div class="loading-inline"><span class="spinner"></span>加载 OTA / 工单概览…</div>`) + cardShell('');
  const [otaResult, ticketResult] = await Promise.allSettled([
    app.api.otaJobs({ page: 1, page_size: 1 }),
    app.api.tickets({ status: 'open', page: 1, page_size: 1 }),
  ]);
  const otaOk = otaResult.status === 'fulfilled';
  const ticketOk = ticketResult.status === 'fulfilled';
  const otaTotal = otaOk ? normalizePage(otaResult.value).total : 0;
  const openTickets = ticketOk ? normalizePage(ticketResult.value).total : 0;
  const card = (title, iconName, value, hint, href, ok, error) => `
    <div class="card">
      <div class="card-hd"><h3>${esc(title)}</h3>${ok ? `<span class="spacer"></span><a class="btn-link" href="${href}">查看</a>` : ''}</div>
      <div class="card-bd">${
        ok
          ? `<div class="row"><span class="stat-icon">${icon(iconName, 17)}</span><div><div class="stat-value">${fmtNumber(value)}</div><div class="stat-foot">${esc(hint)}</div></div></div>`
          : `<div class="state" style="padding:18px 6px"><div class="state-icon">${icon('info', 22)}</div><h4>V1.5 接口未启用</h4><p>${esc((error && error.code) || '后端升级后自动显示')}</p></div>`
      }</div>
    </div>`;
  host.innerHTML =
    card('OTA 任务', 'chip', otaTotal, '累计 OTA 下发任务（V1.5）', '#/firmware', otaOk, otaResult.reason) +
    card('待处理工单', 'message', openTickets, '当前 open 状态工单（V1.5）', '#/tickets', ticketOk, ticketResult.reason);
}

// ===========================================================================
// 5. V1.8 考试模块（docs/02 §6.5、README-exam-api.md）：题库 / 试卷模板 / 考试记录
//    安全：题库答案仅管理端编辑态可见；试卷/记录/导出永不含答案。
// ===========================================================================

// ---------- 5.1 图标/状态映射 ----------
Object.assign(ICON_PATHS, {
  book: '<path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 3H20v18H6.5A2.5 2.5 0 014 18.5v-13A2.5 2.5 0 016.5 3z"/><path d="M9 7h7M9 11h5"/>',
  clipboard: '<path d="M9 4h6v3H9z"/><path d="M9 5H7a2 2 0 00-2 2v13a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/><path d="M8.5 12h7M8.5 16h5"/>',
  history: '<path d="M3 12a9 9 0 109-9 9 9 0 00-7.6 4.2"/><path d="M3 4v5h5"/><path d="M12 7v5l3.5 2"/>',
});

export const QUESTION_TYPE_LABELS = { single: '单选', multi: '多选', judge: '判断' };
const QUESTION_TYPE_TONES = { single: 'brand', multi: 'info', judge: 'warn' };
export const QUESTION_STATUS_LABELS = { draft: '草稿', published: '已发布', archived: '已归档' };
const QUESTION_STATUS_TONES = { draft: 'muted', published: 'success', archived: 'info' };
export const EXAM_TEMPLATE_STATUS_LABELS = { draft: '草稿', published: '已发布', archived: '已归档' };
const EXAM_TEMPLATE_STATUS_TONES = { draft: 'muted', published: 'success', archived: 'info' };
export const PAPER_STATUS_LABELS = { issued: '已下发', submitted: '已交卷', expired: '已过期', void: '已作废' };
const PAPER_STATUS_TONES = { issued: 'info', submitted: 'success', expired: 'warn', void: 'muted' };
export const ATTEMPT_SOURCE_LABELS = { browser: '浏览器', router: '路由器' };
const ATTEMPT_SOURCE_TONES = { browser: 'brand', router: 'info' };

export function questionTypeBadge(type) {
  return badge(QUESTION_TYPE_LABELS[type] || type || '未知', QUESTION_TYPE_TONES[type] || 'muted');
}
export function questionStatusBadge(status) {
  return badge(QUESTION_STATUS_LABELS[status] || status || '未知', QUESTION_STATUS_TONES[status] || 'muted');
}
export function examTemplateStatusBadge(status) {
  return badge(EXAM_TEMPLATE_STATUS_LABELS[status] || status || '未知', EXAM_TEMPLATE_STATUS_TONES[status] || 'muted');
}
export function paperStatusBadge(status) {
  return badge(PAPER_STATUS_LABELS[status] || status || '未知', PAPER_STATUS_TONES[status] || 'muted');
}
export function attemptSourceBadge(source) {
  return badge(ATTEMPT_SOURCE_LABELS[source] || source || '—', ATTEMPT_SOURCE_TONES[source] || 'muted');
}
export function difficultyBadge(level) {
  const value = Number(level);
  const tone = value <= 2 ? 'success' : value === 3 ? 'brand' : value === 4 ? 'warn' : 'danger';
  return badge(Number.isFinite(value) ? `难度 ${value}` : '—', tone);
}
export function passedBadge(passed) {
  return passed ? badge('通过', 'success') : badge('未通过', 'danger');
}
export function durationText(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const minutes = Math.floor(value / 60);
  const rest = value % 60;
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`;
}
function durationMsText(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '—';
  return durationText(Math.round(value / 1000));
}

const EXAM_GRADE_PATTERN = /^[A-Za-z0-9_-]{1,16}$/;
const EXAM_SUBJECT_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

// ---------------------------------------------------------------------------
// 5.2 题库管理（#/exam/bank）
// ---------------------------------------------------------------------------
export async function renderExamBank(app) {
  const view = mountView(app);
  const state = { grade: '', subject: '', difficulty: '', type: '', status: '', q: '', page: 1, pageSize: 20 };
  const canWrite = app.can('exam:write');

  view.innerHTML = `${pageHead(
    '题库管理',
    '题目录入与导入；答案仅管理端编辑态可见，试卷下发/考试记录/CSV 导出永不含答案',
    `${canWrite ? `<button class="btn btn-soft btn-sm" type="button" data-act="import-questions">${icon('upload', 14)}导入题目</button>
     <button class="btn btn-primary btn-sm" type="button" data-act="create-question">${icon('plus', 14)}新建题目</button>` : ''}
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <div class="search-box">${icon('search', 16)}<input class="input" type="search" placeholder="搜索题干关键字" data-search autocomplete="off" /></div>
        <input class="input filter-input" type="text" placeholder="年级（如 g5）" data-grade />
        <input class="input filter-input" type="text" placeholder="学科（如 math）" data-subject />
        <select class="select filter-select" data-difficulty>
          <option value="">全部难度</option>
          <option value="1">难度 1</option><option value="2">难度 2</option><option value="3">难度 3</option>
          <option value="4">难度 4</option><option value="5">难度 5</option>
        </select>
        <select class="select filter-select" data-type>
          <option value="">全部题型</option>
          <option value="single">单选</option><option value="multi">多选</option><option value="judge">判断</option>
        </select>
        <select class="select filter-select" data-status>
          <option value="">全部状态</option>
          <option value="draft">草稿</option><option value="published">已发布</option><option value="archived">已归档</option>
        </select>
        <div class="toolbar-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button>
        </div>
      </div>
    </div>
    <div data-bank-list></div>`;

  const list = view.querySelector('[data-bank-list]');
  const searchInput = view.querySelector('[data-search]');
  const gradeInput = view.querySelector('[data-grade]');
  const subjectInput = view.querySelector('[data-subject]');
  const difficultySel = view.querySelector('[data-difficulty]');
  const typeSel = view.querySelector('[data-type]');
  const statusSel = view.querySelector('[data-status]');

  const query = () => ({
    grade: state.grade || undefined,
    subject: state.subject || undefined,
    difficulty: state.difficulty || undefined,
    type: state.type || undefined,
    status: state.status || undefined,
    q: state.q || undefined,
    page: state.page,
    page_size: state.pageSize,
  });

  async function load() {
    showLoading(list, 6);
    let page;
    try {
      page = normalizePage(await app.api.questionBank(query()));
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'book',
        title: '没有匹配的题目',
        desc: state.grade || state.subject || state.q || state.status ? '试试调整筛选条件。' : '新建题目或从 CSV/JSON 批量导入。',
        actionLabel: canWrite ? '新建题目' : '',
        actionAttr: 'data-act="create-question"',
      })}</div>`;
      bindActs(list, { 'create-question': () => openQuestionEditor(app, null, load) });
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: 'ID', render: (row) => `<span class="mono small">#${esc(row.id)}</span>` },
        { label: '年级/学科', render: (row) => `<div class="mono small">${esc(row.grade || '—')}</div><div class="cell-sub">${esc(row.subject || '—')}</div>` },
        { label: '难度', render: (row) => difficultyBadge(row.difficulty) },
        { label: '题型', render: (row) => questionTypeBadge(row.type) },
        { label: '题干摘要', render: (row) => `<div class="cell-main">${esc(truncate(row.stem || '', 64))}</div><div class="cell-sub">${esc((row.knowledge_points || []).slice(0, 3).join(' / ') || '')}</div>` },
        { label: '状态', render: (row) => questionStatusBadge(row.status) },
        { label: '更新时间', render: (row) => fmtDateTime(row.updated_at || row.created_at) },
        {
          label: '',
          class: 'actions',
          render: (row) =>
            `<span class="inline-actions">${
              canWrite
                ? `<button class="btn btn-ghost btn-sm" type="button" data-act="edit-question" data-id="${esc(row.id)}">编辑</button>
                   <button class="btn btn-danger btn-sm" type="button" data-act="archive-question" data-id="${esc(row.id)}">归档</button>`
                : `<button class="btn btn-ghost btn-sm" type="button" data-act="view-question" data-id="${esc(row.id)}">查看</button>`
            }</span>`,
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'edit-question': async (el) => {
        const item = page.items.find((row) => String(row.id) === String(el.dataset.id));
        if (!item) return;
        try {
          const detail = await app.api.question(item.id);
          const question = detail.question || detail.item || detail;
          openQuestionEditor(app, question, load);
        } catch (error) {
          toastApiError(error, '加载题目失败');
        }
      },
      'view-question': (el) => {
        const item = page.items.find((row) => String(row.id) === String(el.dataset.id));
        if (item) openQuestionReadonlyModal(item);
      },
      'archive-question': async (el) => {
        const item = page.items.find((row) => String(row.id) === String(el.dataset.id));
        if (!item) return;
        const confirmed = await confirmModal({
          title: '归档题目',
          message: `确认归档题目 #${item.id}？归档为软删除（status=archived），不会被组卷使用。`,
          confirmText: '确认归档',
          danger: true,
        });
        if (!confirmed) return;
        try {
          await app.api.deleteQuestion(item.id);
          toast(`题目 #${item.id} 已归档`);
          await load();
        } catch (error) {
          toastApiError(error, '归档失败');
        }
      },
      'create-question': () => openQuestionEditor(app, null, load),
    });
  }

  let timer = null;
  searchInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.q = searchInput.value.trim();
      state.page = 1;
      load();
    }, 260);
  });
  const bindFilter = (element, key) => {
    element.addEventListener('change', () => {
      state[key] = element.value.trim ? element.value.trim() : element.value;
      state.page = 1;
      load();
    });
  };
  bindFilter(gradeInput, 'grade');
  bindFilter(subjectInput, 'subject');
  bindFilter(difficultySel, 'difficulty');
  bindFilter(typeSel, 'type');
  bindFilter(statusSel, 'status');

  function resetFilters() {
    state.grade = '';
    state.subject = '';
    state.difficulty = '';
    state.type = '';
    state.status = '';
    state.q = '';
    state.page = 1;
    searchInput.value = '';
    gradeInput.value = '';
    subjectInput.value = '';
    difficultySel.value = '';
    typeSel.value = '';
    statusSel.value = '';
    load();
  }

  bindActs(view.querySelector('.page-head'), {
    'create-question': () => openQuestionEditor(app, null, load),
    'import-questions': () => openQuestionImportModal(app, load),
    refresh: () => load(),
  });
  bindActs(view.querySelector('.toolbar'), { reset: resetFilters });

  await load();
}

/** 只读查看（viewer）：仅展示题干/选项/解析/知识点，不含答案。 */
function openQuestionReadonlyModal(item) {
  const options = Array.isArray(item.options) ? item.options : [];
  return formModal({
    title: `题目 #${item.id}`,
    subtitle: `${QUESTION_TYPE_LABELS[item.type] || item.type || '—'} · ${item.grade || '—'} / ${item.subject || '—'} · ${QUESTION_STATUS_LABELS[item.status] || item.status || '—'}`,
    size: 'lg',
    bodyHtml: `<div class="form-grid" style="grid-template-columns:1fr">
        ${formField({ label: '题干', name: 'stem', type: 'textarea', value: item.stem || '', rows: 3 })}
        ${options.length ? formField({ label: '选项', name: 'options', type: 'textarea', value: options.map((option, index) => `${String.fromCharCode(65 + index)}. ${option}`).join('\n'), rows: options.length + 1 }) : ''}
        ${formField({ label: '解析（不含答案）', name: 'explain', type: 'textarea', value: item.explain || '', rows: 3 })}
        ${formField({ label: '知识点', name: 'knowledge_points', value: (item.knowledge_points || []).join(', ') })}
      </div>
      <div class="banner info mt-14">${icon('lock', 16)}当前账号只读：答案仅在编辑态展示，接口列表/详情对只读用户仍不显示答案。</div>`,
    submitText: '关闭',
    cancelText: '关闭',
    validate: () => ({}),
    onSubmit: async () => ({}),
  });
}

const QUESTION_ANSWER_HINTS = {
  single: '单选：{"correct": 1}（correct = 选项下标，从 0 开始）',
  multi: '多选：{"correct": [0, 2]}（correct = 正确选项下标数组）',
  judge: '判断：{"correct": true} 或 {"correct": false}',
};

function parseOptionsText(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function questionAnswerValidator(type, options) {
  return (answer) => {
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return '答案必须是 JSON 对象，如 {"correct": 1}';
    const correct = answer.correct;
    if (type === 'single') {
      if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) return `单选答案需为 0 到 ${Math.max(options.length - 1, 0)} 的整数下标`;
      return null;
    }
    if (type === 'multi') {
      if (!Array.isArray(correct) || correct.length === 0) return '多选答案需为非空下标数组，如 [0, 2]';
      if (correct.some((index) => !Number.isInteger(index) || index < 0 || index >= options.length)) return '多选答案下标越界';
      return null;
    }
    if (typeof correct !== 'boolean') return '判断答案需为布尔值 true/false';
    return null;
  };
}

/** 新建/编辑题目（答案仅编辑态可见）。 */
function openQuestionEditor(app, question, onDone) {
  if (!app.can('exam:write')) {
    toast('当前账号无权编辑题库', { type: 'error', code: 'forbidden' });
    return;
  }
  const editing = Boolean(question && question.id);
  const options = editing && Array.isArray(question.options) ? question.options : [];
  const answerJson = editing && question.answer !== undefined ? JSON.stringify(question.answer, null, 2) : '';
  return formModal({
    title: editing ? `编辑题目 #${question.id}` : '新建题目',
    subtitle: '答案仅编辑态可见；服务端按 grade|subject|题干 计算 content_hash 去重',
    size: 'lg',
    bodyHtml: `<div class="form-grid">
        ${formField({ label: '年级', name: 'grade', value: editing ? question.grade : '', required: true, placeholder: '如 g5', hint: '1-16 位 [A-Za-z0-9_-]' })}
        ${formField({ label: '学科', name: 'subject', value: editing ? question.subject : '', required: true, placeholder: '如 math', hint: '1-32 位 [A-Za-z0-9_-]' })}
        ${formField({ label: '难度', name: 'difficulty', type: 'select', value: String(editing ? question.difficulty : 2), options: [1, 2, 3, 4, 5].map((level) => ({ value: String(level), label: `难度 ${level}` })) })}
        ${formField({ label: '题型', name: 'type', type: 'select', value: editing ? question.type : 'single', options: [{ value: 'single', label: '单选' }, { value: 'multi', label: '多选' }, { value: 'judge', label: '判断' }] })}
        ${formField({ label: '题干', name: 'stem', type: 'textarea', value: editing ? question.stem : '', required: true, span2: true, rows: 3, hint: '1-2000 字符' })}
        ${formField({ label: '选项（每行一个；判断题可留空）', name: 'options', type: 'textarea', value: options.join('\n'), span2: true, rows: 4, hint: '单选/多选 2-10 个选项' })}
        ${formField({ label: '答案 JSON（仅编辑态可见）', name: 'answer_json', type: 'textarea', value: answerJson, span2: true, rows: 3, required: true, placeholder: '{"correct": 1}' })}
        ${formField({ label: '解析（学生不可见）', name: 'explain', type: 'textarea', value: editing ? question.explain || '' : '', span2: true, rows: 2 })}
        ${formField({ label: '知识点（逗号分隔）', name: 'knowledge_points', value: editing ? (question.knowledge_points || []).join(', ') : '', span2: true, placeholder: 'kp-A, kp-B' })}
        ${formField({ label: '状态', name: 'status', type: 'select', value: editing ? question.status : 'draft', options: [{ value: 'draft', label: '草稿' }, { value: 'published', label: '已发布' }, { value: 'archived', label: '已归档' }] })}
      </div>
      <div class="hint mt-8" data-answer-hint>${esc(QUESTION_ANSWER_HINTS[editing ? question.type : 'single'])}</div>`,
    submitText: editing ? '保存题目' : '创建题目',
    onMount: ({ form }) => {
      const typeField = form.querySelector('#f-type');
      const hint = form.querySelector('[data-answer-hint]');
      if (typeField && hint) {
        const sync = () => {
          hint.textContent = QUESTION_ANSWER_HINTS[typeField.value] || '';
        };
        typeField.addEventListener('change', sync);
      }
    },
    validate: (values) => {
      const errors = {};
      if (!EXAM_GRADE_PATTERN.test(String(values.grade || '').trim())) errors.grade = '年级需为 1-16 位字母/数字/_/-';
      if (!EXAM_SUBJECT_PATTERN.test(String(values.subject || '').trim())) errors.subject = '学科需为 1-32 位字母/数字/_/-';
      const type = values.type;
      const optionList = parseOptionsText(values.options);
      if ((type === 'single' || type === 'multi') && (optionList.length < 2 || optionList.length > 10)) errors.options = '单选/多选需 2-10 个选项';
      const stem = String(values.stem || '').trim();
      if (!stem) errors.stem = '题干不能为空';
      else if (stem.length > 2000) errors.stem = '题干最长 2000 字符';
      let answer = null;
      try {
        answer = JSON.parse(String(values.answer_json || ''));
      } catch (error) {
        errors.answer_json = `答案 JSON 解析失败：${error.message}`;
      }
      if (answer !== null && !errors.answer_json) {
        const answerError = questionAnswerValidator(type, optionList)(answer);
        if (answerError) errors.answer_json = answerError;
      }
      const points = String(values.knowledge_points || '').split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean);
      if (points.length > 20) errors.knowledge_points = '知识点最多 20 个';
      return errors;
    },
    onSubmit: async (values) => {
      const optionList = parseOptionsText(values.options);
      const points = String(values.knowledge_points || '').split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean);
      const payload = {
        grade: String(values.grade).trim(),
        subject: String(values.subject).trim(),
        difficulty: Number(values.difficulty),
        type: values.type,
        stem: String(values.stem).trim(),
        answer: JSON.parse(String(values.answer_json || '')),
        status: values.status,
      };
      if (values.type === 'single' || values.type === 'multi') payload.options = optionList;
      const explain = String(values.explain || '').trim();
      if (explain) payload.explain = explain;
      if (points.length > 0) payload.knowledge_points = points;
      const result = editing ? await app.api.patchQuestion(question.id, payload) : await app.api.createQuestion(payload);
      toast(editing ? '题目已更新' : '题目已创建');
      if (onDone) await onDone();
      return result;
    },
  });
}

/** 导入题目：JSON / CSV，≤500，错误行提示。 */
function openQuestionImportModal(app, onDone) {
  if (!app.can('exam:write')) {
    toast('当前账号无权导入题库', { type: 'error', code: 'forbidden' });
    return;
  }
  let format = 'json';
  return formModal({
    title: '导入题目',
    subtitle: '支持 JSON 数组与 CSV（同 grade+subject+题干 自动跳过重复，≤500 行）',
    size: 'editor',
    bodyHtml: `<div class="form-grid">
        ${formField({ label: '导入格式', name: 'format', type: 'select', value: 'json', options: [{ value: 'json', label: 'JSON' }, { value: 'csv', label: 'CSV' }] })}
      </div>
      <div class="editor-toolbar mt-14">
        <label class="btn btn-ghost btn-sm" style="cursor:pointer">${icon('upload', 14)}选择文件<input type="file" data-import-file accept=".json,.csv,application/json,text/csv" style="display:none" /></label>
        <span class="spacer"></span>
        <span class="editor-status" data-import-status></span>
      </div>
      <div data-json-wrap>
        <textarea class="textarea code" name="json_items" spellcheck="false" style="min-height:180px" placeholder='[{"grade":"g5","subject":"math","type":"single","stem":"1+1=?","options":["1","2"],"answer":{"correct":1}}]'></textarea>
        <div class="hint mt-8">JSON：题目对象数组，或 {"items":[...]}；每项字段同「新建题目」。</div>
      </div>
      <div data-csv-wrap style="display:none">
        <textarea class="textarea code" name="csv_data" spellcheck="false" style="min-height:180px" placeholder="grade,subject,difficulty,type,stem,options,answer,knowledge_points"></textarea>
        <div class="hint mt-8">CSV：表头 grade,subject,difficulty,type,stem,options,answer,knowledge_points,explain,status；options/answer/knowledge_points 为 JSON 字符串（判断题 options 请填 []，空字段后端会报错）。</div>
      </div>`,
    submitText: '开始导入',
    onMount: ({ form }) => {
      const formatField = form.querySelector('#f-format');
      const jsonWrap = form.querySelector('[data-json-wrap]');
      const csvWrap = form.querySelector('[data-csv-wrap]');
      const statusEl = form.querySelector('[data-import-status]');
      const fileInput = form.querySelector('[data-import-file]');
      const sync = () => {
        format = formatField.value;
        jsonWrap.style.display = format === 'json' ? '' : 'none';
        csvWrap.style.display = format === 'csv' ? '' : 'none';
      };
      formatField.addEventListener('change', sync);
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        try {
          const text = await file.text();
          if (format === 'json') form.querySelector('[name="json_items"]').value = text;
          else form.querySelector('[name="csv_data"]').value = text;
          statusEl.textContent = `已读取 ${file.name}（${formatBytes(text.length)}）`;
          statusEl.className = 'editor-status ok';
        } catch (error) {
          statusEl.textContent = `文件读取失败：${error.message}`;
          statusEl.className = 'editor-status bad';
        }
      });
    },
    validate: (values) => {
      const errors = {};
      if (format === 'json') {
        let items = null;
        try {
          const parsed = JSON.parse(String(values.json_items || ''));
          items = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.items) ? parsed.items : null;
        } catch (error) {
          errors.json_items = `JSON 解析失败：${error.message}`;
        }
        if (items === null && !errors.json_items) errors.json_items = 'JSON 需为题目数组或 {"items":[...]}';
        else if (items && items.length === 0) errors.json_items = '题目列表为空';
        else if (items && items.length > 500) errors.json_items = '单次导入最多 500 条';
      } else {
        const data = String(values.csv_data || '').trim();
        if (!data) errors.csv_data = 'CSV 内容不能为空';
        else {
          const lines = data.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          if (lines.length < 2) errors.csv_data = 'CSV 至少包含表头与一行数据';
          else if (lines.length - 1 > 500) errors.csv_data = '单次导入最多 500 行';
        }
      }
      return errors;
    },
    onSubmit: async (values) => {
      const payload = format === 'json' ? { format, items: (() => { const parsed = JSON.parse(String(values.json_items)); return Array.isArray(parsed) ? parsed : parsed.items; })() } : { format, data: String(values.csv_data) };
      const result = await app.api.importQuestions(payload);
      const imported = result && typeof result.imported === 'number' ? result.imported : 0;
      const skipped = result && typeof result.skipped === 'number' ? result.skipped : 0;
      const errorCount = result && typeof result.error_count === 'number' ? result.error_count : 0;
      toast(`导入完成：成功 ${imported} 条，跳过 ${skipped} 条，失败 ${errorCount} 条`, { type: errorCount > 0 ? 'warn' : 'success' });
      if (onDone) await onDone();
      return result;
    },
  }).then((result) => {
    if (!result) return;
    const errorCount = Number(result.error_count || 0);
    if (errorCount > 0 && Array.isArray(result.errors)) {
      formModal({
        title: '导入结果',
        subtitle: `接收 ${result.received ?? '—'} 条 · 成功 ${result.imported ?? 0} · 跳过 ${result.skipped ?? 0} · 失败 ${errorCount}`,
        size: 'lg',
        bodyHtml: `<div class="banner warn">${icon('alertTriangle', 16)}以下行导入失败，可修正后重新导入。</div>
          <div class="table-wrap mt-14"><table class="table"><thead><tr><th style="width:90px">行号</th><th>错误</th></tr></thead><tbody>${result.errors
            .map((item) => `<tr><td class="mono">${esc(item.row ?? '—')}</td><td>${esc(item.error || '')}</td></tr>`)
            .join('')}</tbody></table></div>`,
        submitText: '关闭',
        cancelText: '关闭',
        validate: () => ({}),
        onSubmit: async () => ({}),
      });
    }
  });
}

// ---------------------------------------------------------------------------
// 5.3 试卷模板（#/exam/templates）
// ---------------------------------------------------------------------------
const EXAM_TEMPLATE_STATUS_OPTIONS = [
  { value: 'draft', label: '草稿' },
  { value: 'published', label: '已发布' },
  { value: 'archived', label: '已归档' },
];

function templateConfigView(config) {
  const value = config && typeof config === 'object' ? config : {};
  const questionCount = Number(value.question_count ?? 10);
  const totalScore = Number(value.total_score ?? 100);
  const passScore = Number(value.pass_score ?? 60);
  const durationSec = Number(value.duration_sec ?? 1800);
  const cooldown = Number(value.cooldown_minutes ?? 10);
  const daily = Number(value.max_attempts_per_day ?? 3);
  const coverage = Number(value.knowledge_coverage ?? 0.8);
  return { questionCount, totalScore, passScore, durationSec, cooldown, daily, coverage };
}

export async function renderExamTemplates(app) {
  const view = mountView(app);
  const state = { grade: '', subject: '', status: '', page: 1, pageSize: 20 };
  const canWrite = app.can('exam:write');

  view.innerHTML = `${pageHead(
    '试卷模板',
    '总分固定 100、通过线 60；发布后 config 不可改，灰度按设备哈希分流，归档后可重新发布（version+1）',
    `${canWrite ? `<button class="btn btn-primary btn-sm" type="button" data-act="create-template">${icon('plus', 14)}新建模板</button>` : ''}
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <input class="input filter-input" type="text" placeholder="年级（如 g5）" data-grade />
        <input class="input filter-input" type="text" placeholder="学科（如 math）" data-subject />
        <select class="select filter-select" data-status>
          <option value="">全部状态</option>
          <option value="draft">草稿</option><option value="published">已发布</option><option value="archived">已归档</option>
        </select>
        <div class="toolbar-actions"><button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button></div>
      </div>
    </div>
    <div data-template-list></div>`;

  const list = view.querySelector('[data-template-list]');
  const gradeInput = view.querySelector('[data-grade]');
  const subjectInput = view.querySelector('[data-subject]');
  const statusSel = view.querySelector('[data-status]');

  async function load() {
    showLoading(list, 7);
    let page;
    try {
      page = normalizePage(
        await app.api.examTemplates({
          grade: state.grade || undefined,
          subject: state.subject || undefined,
          status: state.status || undefined,
          page: state.page,
          page_size: state.pageSize,
        }),
      );
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'clipboard',
        title: '没有匹配的试卷模板',
        desc: state.grade || state.subject || state.status ? '试试调整筛选条件。' : '新建模板并发布后，设备端按年级/学科拉取组卷。',
        actionLabel: canWrite ? '新建模板' : '',
        actionAttr: 'data-act="create-template"',
      })}</div>`;
      bindActs(list, { 'create-template': () => openExamTemplateEditor(app, null, load) });
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: 'ID', render: (row) => `<span class="mono small">#${esc(row.id)}</span>` },
        { label: '名称', render: (row) => `<div class="cell-main">${esc(row.name || '—')}</div><div class="cell-sub">${esc(row.grade || '—')} / ${esc(row.subject || '—')}</div>` },
        {
          label: '配置',
          render: (row) => {
            const config = templateConfigView(row.config);
            return `<div class="small">${config.questionCount} 题 · 总分 ${config.totalScore} · 通过 ${config.passScore}</div>
              <div class="cell-sub">${durationText(config.durationSec)} · 冷却 ${config.cooldown} 分 · 日限 ${config.daily} 次</div>`;
          },
        },
        { label: '状态', render: (row) => examTemplateStatusBadge(row.status) },
        { label: '灰度', render: (row) => (row.status === 'published' ? `${fmtNumber(row.gray_percent ?? 100)}%` : '—') },
        { label: '版本', render: (row) => `<span class="mono small">v${esc(row.version ?? 1)}</span>` },
        { label: '发布时间', render: (row) => fmtDateTime(row.published_at) },
        {
          label: '',
          class: 'actions',
          render: (row) => {
            if (!canWrite) return '<span class="cell-muted">只读</span>';
            const actions = [];
            if (row.status !== 'published') actions.push(`<button class="btn btn-ghost btn-sm" type="button" data-act="edit-template" data-id="${esc(row.id)}">编辑</button>`);
            else actions.push(`<button class="btn btn-ghost btn-sm" type="button" disabled title="已发布模板不可改 config">编辑</button>`);
            if (row.status !== 'published') actions.push(`<button class="btn btn-primary btn-sm" type="button" data-act="publish-template" data-id="${esc(row.id)}">发布</button>`);
            if (row.status === 'published') actions.push(`<button class="btn btn-soft btn-sm" type="button" data-act="gray-template" data-id="${esc(row.id)}">灰度</button>`);
            if (row.status !== 'archived') actions.push(`<button class="btn btn-danger btn-sm" type="button" data-act="archive-template" data-id="${esc(row.id)}">归档</button>`);
            return `<span class="inline-actions">${actions.join('')}</span>`;
          },
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'edit-template': (el) => {
        const item = page.items.find((row) => String(row.id) === String(el.dataset.id));
        if (item) openExamTemplateEditor(app, item, load);
      },
      'publish-template': (el) => {
        const item = page.items.find((row) => String(row.id) === String(el.dataset.id));
        if (item) openPublishTemplateModal(app, item, load);
      },
      'gray-template': (el) => {
        const item = page.items.find((row) => String(row.id) === String(el.dataset.id));
        if (item) openGrayTemplateModal(app, item, load);
      },
      'archive-template': async (el) => {
        const item = page.items.find((row) => String(row.id) === String(el.dataset.id));
        if (!item) return;
        const confirmed = await confirmModal({
          title: '归档试卷模板',
          message: `确认归档模板「${item.name}」？归档后设备端回落到旧版模板；之后重新发布会自动 version+1。`,
          confirmText: '确认归档',
          danger: true,
        });
        if (!confirmed) return;
        try {
          await app.api.archiveExamTemplate(item.id);
          toast(`模板「${item.name}」已归档`);
          await load();
        } catch (error) {
          toastApiError(error, '归档失败');
        }
      },
      'create-template': () => openExamTemplateEditor(app, null, load),
    });
  }

  const bindFilter = (element, key) => {
    element.addEventListener('change', () => {
      state[key] = element.value.trim ? element.value.trim() : element.value;
      state.page = 1;
      load();
    });
  };
  bindFilter(gradeInput, 'grade');
  bindFilter(subjectInput, 'subject');
  bindFilter(statusSel, 'status');

  function resetFilters() {
    state.grade = '';
    state.subject = '';
    state.status = '';
    state.page = 1;
    gradeInput.value = '';
    subjectInput.value = '';
    statusSel.value = '';
    load();
  }

  bindActs(view.querySelector('.page-head'), {
    'create-template': () => openExamTemplateEditor(app, null, load),
    refresh: () => load(),
  });
  bindActs(view.querySelector('.toolbar'), { reset: resetFilters });

  await load();
}

/** 新建/编辑试卷模板（config 编辑；发布后不可改，前端隐藏入口）。 */
function openExamTemplateEditor(app, template, onDone) {
  if (!app.can('exam:write')) {
    toast('当前账号无权编辑试卷模板', { type: 'error', code: 'forbidden' });
    return;
  }
  const editing = Boolean(template && template.id);
  const config = editing ? templateConfigView(template.config) : templateConfigView({});
  const mix = editing && template.config && template.config.difficulty_mix ? template.config.difficulty_mix : { 1: 2, 2: 3, 3: 3, 4: 2, 5: 0 };
  const mixValue = (level) => Number(mix[level] ?? mix[String(level)] ?? 0);
  return formModal({
    title: editing ? `编辑模板 #${template.id}` : '新建试卷模板',
    subtitle: '总分固定 100 且能被题数整除；通过线默认 60；时长按分钟填写（发布后 config 不可再改）',
    size: 'lg',
    bodyHtml: `<div class="form-grid">
        ${formField({ label: '模板名称', name: 'name', value: editing ? template.name : '', required: true, placeholder: '如 五年级数学期末模板', span2: true })}
        ${formField({ label: '年级', name: 'grade', value: editing ? template.grade : '', required: true, placeholder: '如 g5' })}
        ${formField({ label: '学科', name: 'subject', value: editing ? template.subject : '', required: true, placeholder: '如 math' })}
        ${formField({ label: '题目数量', name: 'question_count', type: 'number', value: String(config.questionCount), min: 1, max: 50, required: true, hint: '1–50' })}
        ${formField({ label: '总分', name: 'total_score', type: 'number', value: String(config.totalScore), min: 100, max: 100, hint: '固定 100（且可被题数整除）' })}
        ${formField({ label: '通过分', name: 'pass_score', type: 'number', value: String(config.passScore), min: 0, max: 100, hint: '默认 60，≤总分' })}
        ${formField({ label: '考试时长（分钟）', name: 'duration_minutes', type: 'number', value: String(Math.round(config.durationSec / 60)), min: 1, max: 120, required: true, hint: '1–120 分钟（60–7200 秒）' })}
        ${formField({ label: '冷却时间（分钟）', name: 'cooldown_minutes', type: 'number', value: String(config.cooldown), min: 0, max: 60, hint: '0–60，未过冷却由路由器拒绝再次考试' })}
        ${formField({ label: '每日最多次数', name: 'max_attempts_per_day', type: 'number', value: String(config.daily), min: 1, max: 20, hint: '1–20' })}
        ${formField({ label: '知识点覆盖目标（%）', name: 'knowledge_coverage_percent', type: 'number', value: String(Math.round(config.coverage * 100)), min: 0, max: 100, hint: '0–100，组卷覆盖目标' })}
        <div class="field span-2"><label>难度配比（各难度题数，总和 ≤ 题目数量）</label>
          <div class="form-grid" style="grid-template-columns:repeat(5,1fr);gap:8px">
            ${[1, 2, 3, 4, 5].map((level) => formField({ label: `难度 ${level}`, name: `mix_${level}`, type: 'number', value: String(mixValue(level)), min: 0, max: 50 })).join('')}
          </div>
        </div>
      </div>`,
    submitText: editing ? '保存模板' : '创建模板',
    validate: (values) => {
      const errors = {};
      if (!String(values.name || '').trim()) errors.name = '请填写模板名称';
      if (!/^[A-Za-z0-9_-]{1,16}$/.test(String(values.grade || '').trim())) errors.grade = '年级需为 1-16 位字母/数字/_/-';
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(String(values.subject || '').trim())) errors.subject = '学科需为 1-32 位字母/数字/_/-';
      const count = Number(values.question_count);
      if (!Number.isInteger(count) || count < 1 || count > 50) errors.question_count = '题目数量需为 1–50 的整数';
      const total = Number(values.total_score);
      if (total !== 100) errors.total_score = '总分固定为 100';
      else if (Number.isInteger(count) && count > 0 && total % count !== 0) errors.total_score = '总分必须能被题目数量整除';
      const pass = Number(values.pass_score);
      if (!Number.isInteger(pass) || pass < 0 || pass > 100) errors.pass_score = '通过分需为 0–100';
      else if (pass > total) errors.pass_score = '通过分不能超过总分';
      const minutes = Number(values.duration_minutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) errors.duration_minutes = '时长需为 1–120 分钟';
      const cooldown = Number(values.cooldown_minutes);
      if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > 60) errors.cooldown_minutes = '冷却需为 0–60 分钟';
      const daily = Number(values.max_attempts_per_day);
      if (!Number.isInteger(daily) || daily < 1 || daily > 20) errors.max_attempts_per_day = '日限需为 1–20 次';
      const coverage = Number(values.knowledge_coverage_percent);
      if (!Number.isFinite(coverage) || coverage < 0 || coverage > 100) errors.knowledge_coverage_percent = '覆盖率需为 0–100';
      let mixSum = 0;
      for (const level of [1, 2, 3, 4, 5]) {
        const value = Number(values[`mix_${level}`]);
        if (!Number.isInteger(value) || value < 0) errors[`mix_${level}`] = '需为非负整数';
        else mixSum += value;
      }
      if (Number.isInteger(count) && count > 0 && mixSum > count) errors.mix_1 = '难度配比总和不能超过题目数量';
      return errors;
    },
    onSubmit: async (values) => {
      const difficultyMix = {};
      for (const level of [1, 2, 3, 4, 5]) difficultyMix[String(level)] = Number(values[`mix_${level}`]);
      const payload = {
        name: String(values.name).trim(),
        grade: String(values.grade).trim(),
        subject: String(values.subject).trim(),
        config: {
          question_count: Number(values.question_count),
          total_score: Number(values.total_score),
          pass_score: Number(values.pass_score),
          duration_sec: Number(values.duration_minutes) * 60,
          cooldown_minutes: Number(values.cooldown_minutes),
          max_attempts_per_day: Number(values.max_attempts_per_day),
          knowledge_coverage: Number(values.knowledge_coverage_percent) / 100,
          difficulty_mix: difficultyMix,
        },
      };
      const result = editing ? await app.api.patchExamTemplate(template.id, payload) : await app.api.createExamTemplate(payload);
      toast(editing ? '模板已更新' : '模板已创建');
      if (onDone) await onDone();
      return result;
    },
  });
}

function openPublishTemplateModal(app, template, onDone) {
  return formModal({
    title: '发布试卷模板',
    subtitle: `「${template.name}」发布后 config 不可再修改`,
    bodyHtml: `<div class="form-grid">
        ${formField({ label: '灰度比例（%）', name: 'gray_percent', type: 'number', value: '100', min: 0, max: 100, required: true, hint: '100 = 全量；0 = 暂停新卷使用该模板，按 hash(device|grade|subject)%100 分流' })}
      </div>
      <div class="banner info mt-14">${icon('info', 16)}发布后设备端按灰度命中最新模板；命中失败时回落旧版并记录 template_fallback 事件。</div>`,
    submitText: '确认发布',
    validate: (values) => {
      const gray = Number(values.gray_percent);
      if (!Number.isInteger(gray) || gray < 0 || gray > 100) return { gray_percent: '灰度需为 0–100 的整数' };
      return {};
    },
    onSubmit: async (values) => {
      const result = await app.api.publishExamTemplate(template.id, { gray_percent: Number(values.gray_percent) });
      toast(`模板「${template.name}」已发布（灰度 ${values.gray_percent}%）`);
      if (onDone) await onDone();
      return result;
    },
  });
}

function openGrayTemplateModal(app, template, onDone) {
  return formModal({
    title: '调整灰度',
    subtitle: `「${template.name}」当前灰度 ${template.gray_percent ?? 100}%`,
    bodyHtml: `<div class="form-grid">
        ${formField({ label: '灰度比例（%）', name: 'gray_percent', type: 'number', value: String(template.gray_percent ?? 100), min: 0, max: 100, required: true })}
      </div>`,
    submitText: '保存灰度',
    validate: (values) => {
      const gray = Number(values.gray_percent);
      if (!Number.isInteger(gray) || gray < 0 || gray > 100) return { gray_percent: '灰度需为 0–100 的整数' };
      return {};
    },
    onSubmit: async (values) => {
      const result = await app.api.setExamTemplateGray(template.id, { gray_percent: Number(values.gray_percent) });
      toast(`灰度已调整为 ${values.gray_percent}%`);
      if (onDone) await onDone();
      return result;
    },
  });
}

// ---------------------------------------------------------------------------
// 5.4 考试记录（#/exam/records：试卷记录 + 答题成绩，CSV 导出不含答案）
// ---------------------------------------------------------------------------
export async function renderExamRecords(app) {
  const view = mountView(app);
  const paperState = { device_id: '', family_id: '', status: '', from: '', to: '', page: 1, pageSize: 20 };
  const attemptState = { device_id: '', family_id: '', passed: '', grade: '', subject: '', from: '', to: '', page: 1, pageSize: 20 };
  let tab = 'papers';
  let papersLoaded = false;
  let attemptsLoaded = false;
  const canRead = app.can('exam:read');

  view.innerHTML = `${pageHead(
    '考试记录',
    '试卷下发/交卷记录与答题成绩；管理端接口与 CSV 导出永不包含答案，仅展示题干、选项与成绩',
    `<button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="content-tabs">
      <div class="seg" data-record-seg>
        <button class="seg-item active" type="button" data-tab="papers">试卷记录</button>
        <button class="seg-item" type="button" data-tab="attempts">答题成绩</button>
      </div>
    </div>
    <section data-papers-section>
      <div class="card mb-14">
        <div class="toolbar">
          <input class="input filter-input" type="text" placeholder="设备 ID" data-p-device />
          <input class="input filter-input" type="text" placeholder="家庭账号" data-p-family />
          <select class="select filter-select" data-p-status>
            <option value="">全部状态</option>
            <option value="issued">已下发</option><option value="submitted">已交卷</option>
            <option value="expired">已过期</option><option value="void">已作废</option>
          </select>
          <input class="input filter-input" type="datetime-local" data-p-from title="发放时间起" />
          <input class="input filter-input" type="datetime-local" data-p-to title="发放时间止" />
          <div class="toolbar-actions">
            <button class="btn btn-soft btn-sm" type="button" data-act="export-papers">${icon('download', 14)}导出 CSV</button>
            <button class="btn btn-ghost btn-sm" type="button" data-act="reset-papers">重置</button>
          </div>
        </div>
      </div>
      <div data-papers-list></div>
    </section>
    <section data-attempts-section style="display:none">
      <div class="card mb-14">
        <div class="toolbar">
          <input class="input filter-input" type="text" placeholder="设备 ID" data-a-device />
          <input class="input filter-input" type="text" placeholder="家庭账号" data-a-family />
          <select class="select filter-select" data-a-passed>
            <option value="">全部结果</option>
            <option value="true">通过</option><option value="false">未通过</option>
          </select>
          <input class="input filter-input" type="text" placeholder="年级（如 g5）" data-a-grade />
          <input class="input filter-input" type="text" placeholder="学科（如 math）" data-a-subject />
          <input class="input filter-input" type="datetime-local" data-a-from title="交卷时间起" />
          <input class="input filter-input" type="datetime-local" data-a-to title="交卷时间止" />
          <div class="toolbar-actions">
            <button class="btn btn-soft btn-sm" type="button" data-act="export-attempts">${icon('download', 14)}导出 CSV</button>
            <button class="btn btn-ghost btn-sm" type="button" data-act="reset-attempts">重置</button>
          </div>
        </div>
      </div>
      <div data-attempts-list></div>
    </section>`;

  const papersSection = view.querySelector('[data-papers-section]');
  const attemptsSection = view.querySelector('[data-attempts-section]');
  const papersList = view.querySelector('[data-papers-list]');
  const attemptsList = view.querySelector('[data-attempts-list]');

  const paperQuery = () => ({
    device_id: paperState.device_id || undefined,
    family_id: paperState.family_id || undefined,
    status: paperState.status || undefined,
    from: paperState.from || undefined,
    to: paperState.to || undefined,
  });

  async function loadPapers() {
    showLoading(papersList, 6);
    let page;
    try {
      page = normalizePage(await app.api.examPapers({ ...paperQuery(), page: paperState.page, page_size: paperState.pageSize }));
    } catch (error) {
      showError(papersList, error, loadPapers);
      return;
    }
    papersLoaded = true;
    paperState.page = page.page || paperState.page;
    paperState.pageSize = page.pageSize || paperState.pageSize;
    if (page.items.length === 0) {
      papersList.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'clipboard',
        title: '没有匹配的试卷记录',
        desc: '试卷由设备端拉卷后生成；可调整筛选条件或检查设备是否已发起考试。',
      })}</div>`;
      return;
    }
    papersList.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: '试卷 ID', render: (row) => `<span class="mono small" title="${esc(row.paper_uid || '')}">${esc(truncate(row.paper_uid || '—', 22))}</span>` },
        { label: '家庭/设备', render: (row) => `<div class="mono small">${esc(row.family_id || '—')}</div><div class="cell-sub">${esc(row.device_id || '—')}</div>` },
        { label: '年级/学科', render: (row) => `<span class="small">${esc(row.grade || '—')} / ${esc(row.subject || '—')}</span>` },
        { label: '状态', render: (row) => paperStatusBadge(row.status) },
        { label: '分数', render: (row) => `<span class="num">${fmtNumber(row.total_score)}</span><span class="cell-sub"> / 通过 ${fmtNumber(row.pass_score)}</span>` },
        { label: '题数', render: (row) => fmtNumber(row.question_count) },
        { label: '时长', render: (row) => durationText(row.duration_sec) },
        { label: '发放时间', render: (row) => fmtDateTime(row.issued_at) },
        { label: '交卷时间', render: (row) => fmtDateTime(row.submitted_at) },
        {
          label: '',
          class: 'actions',
          render: (row) => `<button class="btn btn-ghost btn-sm" type="button" data-act="paper-detail" data-uid="${esc(row.paper_uid)}">详情</button>`,
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: paperState.pageSize, total: page.total })}</div>`;

    bindPager(papersList, {
      onPage: (pageNumber) => {
        paperState.page = pageNumber;
        loadPapers();
      },
      onPageSize: (size) => {
        paperState.pageSize = size;
        paperState.page = 1;
        loadPapers();
      },
    });
    bindActs(papersList, {
      'paper-detail': (el) => openPaperDetailModal(app, el.dataset.uid),
    });
  }

  async function loadAttempts() {
    showLoading(attemptsList, 6);
    let page;
    try {
      page = normalizePage(
        await app.api.examAttempts({
          device_id: attemptState.device_id || undefined,
          family_id: attemptState.family_id || undefined,
          passed: attemptState.passed || undefined,
          grade: attemptState.grade || undefined,
          subject: attemptState.subject || undefined,
          from: attemptState.from || undefined,
          to: attemptState.to || undefined,
          page: attemptState.page,
          page_size: attemptState.pageSize,
        }),
      );
    } catch (error) {
      showError(attemptsList, error, loadAttempts);
      return;
    }
    attemptsLoaded = true;
    attemptState.page = page.page || attemptState.page;
    attemptState.pageSize = page.pageSize || attemptState.pageSize;
    if (page.items.length === 0) {
      attemptsList.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'history',
        title: '没有匹配的答题成绩',
        desc: '成绩由设备端交卷后上报；可调整筛选条件。',
      })}</div>`;
      return;
    }
    attemptsList.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: 'ID', render: (row) => `<span class="mono small">#${esc(row.id)}</span>` },
        { label: '试卷 ID', render: (row) => `<span class="mono small" title="${esc(row.paper_uid || '')}">${esc(truncate(row.paper_uid || '—', 18))}</span>` },
        { label: '家庭/设备', render: (row) => `<div class="mono small">${esc(row.family_id || '—')}</div><div class="cell-sub">${esc(row.device_id || '—')}</div>` },
        { label: '年级/学科', render: (row) => `<span class="small">${esc(row.grade || '—')} / ${esc(row.subject || '—')}</span>` },
        { label: '分数', class: 'num', render: (row) => `<span class="cell-main num">${fmtNumber(row.score)}</span>` },
        { label: '结果', render: (row) => passedBadge(row.passed) },
        { label: '用时', render: (row) => durationMsText(row.duration_ms) },
        { label: '来源', render: (row) => attemptSourceBadge(row.source) },
        { label: '交卷时间', render: (row) => fmtDateTime(row.submitted_at) },
        {
          label: '',
          class: 'actions',
          render: (row) => `<button class="btn btn-ghost btn-sm" type="button" data-act="attempt-detail" data-id="${esc(row.id)}">详情</button>`,
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: attemptState.pageSize, total: page.total })}</div>`;

    bindPager(attemptsList, {
      onPage: (pageNumber) => {
        attemptState.page = pageNumber;
        loadAttempts();
      },
      onPageSize: (size) => {
        attemptState.pageSize = size;
        attemptState.page = 1;
        loadAttempts();
      },
    });
    bindActs(attemptsList, {
      'attempt-detail': (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (row) openAttemptDetailModal(row);
      },
    });
  }

  function readPaperFilters() {
    paperState.device_id = view.querySelector('[data-p-device]').value.trim();
    paperState.family_id = view.querySelector('[data-p-family]').value.trim();
    paperState.status = view.querySelector('[data-p-status]').value;
    paperState.from = localInputToIso(view.querySelector('[data-p-from]').value) || '';
    paperState.to = localInputToIso(view.querySelector('[data-p-to]').value) || '';
    paperState.page = 1;
  }
  function readAttemptFilters() {
    attemptState.device_id = view.querySelector('[data-a-device]').value.trim();
    attemptState.family_id = view.querySelector('[data-a-family]').value.trim();
    attemptState.passed = view.querySelector('[data-a-passed]').value;
    attemptState.grade = view.querySelector('[data-a-grade]').value.trim();
    attemptState.subject = view.querySelector('[data-a-subject]').value.trim();
    attemptState.from = localInputToIso(view.querySelector('[data-a-from]').value) || '';
    attemptState.to = localInputToIso(view.querySelector('[data-a-to]').value) || '';
    attemptState.page = 1;
  }
  function resetPaperFilters() {
    view.querySelector('[data-p-device]').value = '';
    view.querySelector('[data-p-family]').value = '';
    view.querySelector('[data-p-status]').value = '';
    view.querySelector('[data-p-from]').value = '';
    view.querySelector('[data-p-to]').value = '';
    paperState.device_id = '';
    paperState.family_id = '';
    paperState.status = '';
    paperState.from = '';
    paperState.to = '';
    paperState.page = 1;
    loadPapers();
  }
  function resetAttemptFilters() {
    for (const selector of ['[data-a-device]', '[data-a-family]', '[data-a-passed]', '[data-a-grade]', '[data-a-subject]', '[data-a-from]', '[data-a-to]']) {
      view.querySelector(selector).value = '';
    }
    Object.assign(attemptState, { device_id: '', family_id: '', passed: '', grade: '', subject: '', from: '', to: '', page: 1 });
    loadAttempts();
  }

  function switchTab(next) {
    tab = next;
    view.querySelectorAll('[data-tab]').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === next));
    papersSection.style.display = next === 'papers' ? '' : 'none';
    attemptsSection.style.display = next === 'attempts' ? '' : 'none';
    if (next === 'papers' && !papersLoaded) void loadPapers();
    if (next === 'attempts' && !attemptsLoaded) void loadAttempts();
  }
  view.querySelectorAll('[data-tab]').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

  for (const [selector, action] of [
    ['[data-p-device]', () => { readPaperFilters(); loadPapers(); }],
    ['[data-p-family]', () => { readPaperFilters(); loadPapers(); }],
    ['[data-p-status]', () => { readPaperFilters(); loadPapers(); }],
    ['[data-p-from]', () => { readPaperFilters(); loadPapers(); }],
    ['[data-p-to]', () => { readPaperFilters(); loadPapers(); }],
    ['[data-a-device]', () => { readAttemptFilters(); loadAttempts(); }],
    ['[data-a-family]', () => { readAttemptFilters(); loadAttempts(); }],
    ['[data-a-passed]', () => { readAttemptFilters(); loadAttempts(); }],
    ['[data-a-grade]', () => { readAttemptFilters(); loadAttempts(); }],
    ['[data-a-subject]', () => { readAttemptFilters(); loadAttempts(); }],
    ['[data-a-from]', () => { readAttemptFilters(); loadAttempts(); }],
    ['[data-a-to]', () => { readAttemptFilters(); loadAttempts(); }],
  ]) {
    const element = view.querySelector(selector);
    if (element) element.addEventListener('change', action);
  }

  bindActs(view.querySelector('.page-head'), {
    refresh: () => (tab === 'papers' ? loadPapers() : loadAttempts()),
  });

  const actions = {
    'export-papers': async () => {
      readPaperFilters();
      try {
        const result = await app.api.exportExamPapers(paperQuery());
        toast(`已导出试卷记录 CSV（${result.filename}）`);
      } catch (error) {
        toastApiError(error, '导出失败');
      }
    },
    'export-attempts': async () => {
      readAttemptFilters();
      try {
        const result = await app.api.exportExamAttempts({
          device_id: attemptState.device_id || undefined,
          family_id: attemptState.family_id || undefined,
          passed: attemptState.passed || undefined,
          grade: attemptState.grade || undefined,
          subject: attemptState.subject || undefined,
          from: attemptState.from || undefined,
          to: attemptState.to || undefined,
        });
        toast(`已导出答题成绩 CSV（${result.filename}）`);
      } catch (error) {
        toastApiError(error, '导出失败');
      }
    },
    'reset-papers': resetPaperFilters,
    'reset-attempts': resetAttemptFilters,
  };
  bindActs(papersSection, actions);
  bindActs(attemptsSection, actions);

  if (canRead) await loadPapers();
}

function openPaperDetailModal(app, paperUid) {
  return formModal({
    title: '试卷详情',
    subtitle: `paper_uid：${paperUid}`,
    size: 'editor',
    bodyHtml: `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(4)}</div>`,
    submitText: '关闭',
    cancelText: '关闭',
    validate: () => ({}),
    onSubmit: async () => ({}),
    onMount: ({ form }) => {
      void (async () => {
        try {
          const data = await app.api.examPaper(paperUid);
          const paper = data.paper || data.item || data;
          const questions = Array.isArray(paper.questions) ? paper.questions : [];
          const kv = (label, value) => `<div class="kv-item"><div class="kv-label">${esc(label)}</div><div class="kv-value">${value}</div></div>`;
          form.innerHTML = `
            <div class="kv-grid">
              ${kv('试卷 ID', `<span class="mono small">${esc(paper.paper_uid || '—')}</span>`)}
              ${kv('状态', paperStatusBadge(paper.status))}
              ${kv('家庭账号', esc(paper.family_id || '—'))}
              ${kv('设备 ID', `<span class="mono">${esc(paper.device_id || '—')}</span>`)}
              ${kv('年级/学科', `${esc(paper.grade || '—')} / ${esc(paper.subject || '—')}`)}
              ${kv('模板', `#${esc(paper.template_id ?? '—')} v${esc(paper.template_version ?? '—')}`)}
              ${kv('分数', `${fmtNumber(paper.total_score)} 分 / 通过 ${fmtNumber(paper.pass_score)} 分`)}
              ${kv('题数/时长', `${fmtNumber(paper.question_count)} 题 · ${durationText(paper.duration_sec)}`)}
              ${kv('发放时间', esc(fmtDateTime(paper.issued_at)))}
              ${kv('过期时间', esc(fmtDateTime(paper.expires_at)))}
              ${kv('交卷时间', esc(fmtDateTime(paper.submitted_at)))}
            </div>
            <div class="banner info mt-14">${icon('lock', 16)}管理端仅展示题干与选项；答案不会出现在任何试卷/记录接口或导出中。</div>
            <div class="section-title mt-14">${icon('book', 15)}题目列表（${questions.length} 题）</div>
            <div class="question-list">${questions
              .map((question, index) => {
                const options = Array.isArray(question.options) ? question.options : [];
                const points = Array.isArray(question.knowledge_points) ? question.knowledge_points : [];
                return `<div class="question-item">
                  <div class="question-head">
                    <span class="q-index">${index + 1}</span>
                    ${questionTypeBadge(question.type)}
                    <span class="cell-sub">${fmtNumber(question.score)} 分</span>
                    <span class="spacer"></span>
                    ${points.slice(0, 3).map((point) => badge(point, 'muted')).join('')}
                  </div>
                  <div class="question-stem">${esc(question.stem || '')}</div>
                  ${options.length ? `<div class="question-options">${options.map((option, optionIndex) => `<div class="question-option"><span class="option-letter">${String.fromCharCode(65 + optionIndex)}</span><span>${esc(option)}</span></div>`).join('')}</div>` : ''}
                </div>`;
              })
              .join('')}</div>`;
        } catch (error) {
          form.innerHTML = `<div class="card">${errorStateHtml(error)}</div>`;
        }
      })();
    },
  });
}

function openAttemptDetailModal(row) {
  const kv = (label, value) => `<div class="kv-item"><div class="kv-label">${esc(label)}</div><div class="kv-value">${value}</div></div>`;
  return formModal({
    title: '答题成绩详情',
    subtitle: `attempt #${row.id}`,
    size: 'lg',
    bodyHtml: `<div class="kv-grid">
        ${kv('成绩 ID', `<span class="mono">#${esc(row.id)}</span>`)}
        ${kv('试卷 ID', `<span class="mono small">${esc(row.paper_uid || '—')}</span>`)}
        ${kv('家庭账号', esc(row.family_id || '—'))}
        ${kv('设备 ID', `<span class="mono">${esc(row.device_id || '—')}</span>`)}
        ${kv('年级/学科', `${esc(row.grade || '—')} / ${esc(row.subject || '—')}`)}
        ${kv('分数', `<span class="cell-main num">${fmtNumber(row.score)}</span>`)}
        ${kv('结果', passedBadge(row.passed))}
        ${kv('用时', durationMsText(row.duration_ms))}
        ${kv('来源', attemptSourceBadge(row.source))}
        ${kv('交卷时间', esc(fmtDateTime(row.submitted_at)))}
        ${kv('answers_hash', `<span class="mono small">${esc(row.answers_hash || '—')}</span>`)}
      </div>
      <div class="banner info mt-14">${icon('lock', 16)}成绩记录不包含答案；云端不判分，成绩由分数上报/路由器本地判分后同步。</div>`,
    submitText: '关闭',
    cancelText: '关闭',
    validate: () => ({}),
    onSubmit: async () => ({}),
  });
}

// ===========================================================================
// 6. T50b 云运营（README-t50b-api.md）：遥测看板 / 事件中心 / 命令队列 / OTA 执行器 / APP 版本
// ===========================================================================

// ---------- 6.1 图标 / 状态映射 / 通用小工具 ----------
Object.assign(ICON_PATHS, {
  chart: '<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>',
  terminal: '<path d="M4 5h16v14H4z"/><path d="M7.5 9l3 3-3 3"/><path d="M13 15h4"/>',
  phone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
});

export const SEVERITY_LABELS = { info: '信息', warning: '警告', critical: '严重' };
const SEVERITY_TONES = { info: 'info', warning: 'warn', critical: 'danger' };
export const COMMAND_STATUS_LABELS = {
  pending: '待发送',
  sent: '已发送',
  done: '已完成',
  failed: '失败',
  expired: '已过期',
  cancelled: '已取消',
  offline: '离线待补',
};
const COMMAND_STATUS_TONES = { pending: 'muted', sent: 'info', done: 'success', failed: 'danger', expired: 'warn', cancelled: 'muted', offline: 'warn' };
export const APP_VERSION_STATUS_LABELS = { gray: '灰度中', published: '已发布', archived: '已归档' };
const APP_VERSION_STATUS_TONES = { gray: 'warn', published: 'success', archived: 'muted' };
export const APP_CHANNEL_LABELS = { release: '正式', internal: '内部', staging: '预发' };
const APP_CHANNEL_TONES = { release: 'brand', internal: 'info', staging: 'warn' };
export const OTA_EXECUTOR_LABELS = { idle: '未执行', running: '执行中', paused: '已暂停', done: '已完成' };
const OTA_EXECUTOR_TONES = { idle: 'muted', running: 'info', paused: 'warn', done: 'success' };
export const OTA_DEVICE_STATUS_LABELS = {
  pending: '等待下发',
  sent: '已下发',
  downloading: '下载中',
  verifying: '校验中',
  installing: '安装中',
  reboot: '重启中',
  installed: '已安装',
  failed: '失败',
  rollback: '已回滚',
};
const OTA_DEVICE_STATUS_TONES = {
  pending: 'muted',
  sent: 'info',
  downloading: 'info',
  verifying: 'info',
  installing: 'brand',
  reboot: 'brand',
  installed: 'success',
  failed: 'danger',
  rollback: 'warn',
};
export const EVENT_TYPE_LABELS = {
  'night.connect': '深夜连接',
  'quiz.pass': '答题通过',
  'quiz.fail': '答题未通过',
  'fw.failed': '固件升级失败',
  'device.online': '设备上线',
};
const DEVICE_ACTION_LABELS = {
  'net.block': '断网',
  'net.allow': '临时放行',
  'net.whitelist.set': '白名单',
  'quiz.enable': '开启答题',
  'quiz.disable': '关闭答题',
  'quiz.unlock': '答题解锁',
  'quiz.extend': '延长答题',
  'quiz.grade.set': '设置年级',
  'app.block': '应用阻断',
  'app.allow': '应用放行',
  'category.block': '类别阻断',
  'category.allow': '类别放行',
  'apps.set': '应用列表设置',
  'exam.begin': '进入考试',
  'ota.update': 'OTA 升级',
};

export function severityBadge(severity) {
  return badge(SEVERITY_LABELS[severity] || severity || '信息', SEVERITY_TONES[severity] || 'info');
}
export function commandStatusBadge(status) {
  return badge(COMMAND_STATUS_LABELS[status] || status || '未知', COMMAND_STATUS_TONES[status] || 'muted');
}
export function appVersionStatusBadge(status) {
  return badge(APP_VERSION_STATUS_LABELS[status] || status || '未知', APP_VERSION_STATUS_TONES[status] || 'muted');
}
export function appChannelBadge(channel) {
  return badge(APP_CHANNEL_LABELS[channel] || channel || '—', APP_CHANNEL_TONES[channel] || 'muted');
}
export function otaExecutorBadge(state) {
  return badge(OTA_EXECUTOR_LABELS[state] || state || '—', OTA_EXECUTOR_TONES[state] || 'muted');
}
export function otaDeviceStatusBadge(status) {
  return badge(OTA_DEVICE_STATUS_LABELS[status] || status || '未知', OTA_DEVICE_STATUS_TONES[status] || 'muted');
}
export function eventTypeText(type) {
  return EVENT_TYPE_LABELS[type] || type || '—';
}
export function deviceActionText(action) {
  return DEVICE_ACTION_LABELS[action] || action || '—';
}

/** 循环分页拉取设备（A16：后端 page_size 上限 100，不能一次拉 200；最多 100 页/1 万台保护）。 */
async function fetchAllDeviceRows(app, params = {}) {
  const rows = [];
  let total = Infinity;
  for (let pageNo = 1; pageNo <= 100; pageNo += 1) {
    const page = normalizePage(await app.api.devices({ page: pageNo, page_size: 100, ...params }));
    rows.push(...page.items);
    total = Number(page.total) || rows.length;
    if (page.items.length === 0 || rows.length >= total || page.items.length < 100) break;
  }
  return rows;
}

/** 设备基础信息映射（在线/家庭/型号）：分页拉全量设备列表用于各云的关联列。 */
async function fetchDeviceMap(app) {
  const map = new Map();
  try {
    const rows = await fetchAllDeviceRows(app);
    for (const row of rows) map.set(row.device_id, row);
  } catch {
    /* 关联信息缺失时列显示 — */
  }
  return map;
}
function deviceFamilyOf(map, deviceId) {
  const row = map && map.get(deviceId);
  return row ? row.owner_user || row.parent_nick || '—' : '—';
}
function deviceOnlineBadgeOf(map, deviceId) {
  const row = map && map.get(deviceId);
  if (!row) return badge('—', 'muted');
  if (row.owner_user === null || row.owner_user === undefined) return badge('未激活', 'muted');
  return row.online ? badge('在线', 'success') : badge('离线', 'muted');
}
function deviceLastSeenOf(map, deviceId) {
  const row = map && map.get(deviceId);
  return row && row.last_seen_at ? fmtDateTime(row.last_seen_at) : '—';
}
function minutesText(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 60) return `${value} 分钟`;
  return `${(value / 60).toFixed(1)} 小时`;
}
function trafficText(rx, tx) {
  return `${formatBytes(Number(rx) || 0)} / ${formatBytes(Number(tx) || 0)}`;
}

// ---------------------------------------------------------------------------
// 6.2 遥测看板（#/telemetry）
// ---------------------------------------------------------------------------
const TELEMETRY_RANGES = [
  { days: 1, label: '24 小时' },
  { days: 7, label: '7 天' },
  { days: 30, label: '30 天' },
];
const TELEMETRY_METRICS = [
  { key: 'traffic', label: '流量', pick: (row) => Number(row.traffic_rx_bytes || 0) + Number(row.traffic_tx_bytes || 0), format: formatBytes },
  { key: 'online', label: '在线时长', pick: (row) => Number(row.online_minutes || 0), format: minutesText },
  { key: 'events', label: '事件数', pick: (row) => Number(row.event_count || 0), format: fmtNumber },
];

export async function renderTelemetry(app) {
  const view = mountView(app);
  const state = { days: 7, metric: 'traffic' };

  view.innerHTML = `${pageHead(
    '遥测看板',
    '设备流量/在线时长/事件趋势与 Top 设备；数据来自 telemetry_daily 聚合（T50b）',
    `<button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="content-tabs">
      <div class="seg" data-range-seg>${TELEMETRY_RANGES.map((range) => `<button class="seg-item${range.days === state.days ? ' active' : ''}" type="button" data-days="${range.days}">${range.label}</button>`).join('')}</div>
      <span class="spacer"></span>
    </div>
    <div class="stat-grid mb-14" data-kpi></div>
    <div class="card mb-14">
      <div class="card-hd"><h3>趋势</h3><span class="card-sub" data-trend-sub>按日聚合</span><span class="spacer"></span>
        <div class="seg" data-metric-seg>${TELEMETRY_METRICS.map((metric) => `<button class="seg-item${metric.key === state.metric ? ' active' : ''}" type="button" data-metric="${metric.key}">${metric.label}</button>`).join('')}</div>
      </div>
      <div class="card-bd" data-trend></div>
    </div>
    <div class="card">
      <div class="card-hd"><h3>Top 设备</h3><span class="card-sub">按接收流量排序（前 10）；点击行查看单设备遥测</span></div>
      <div class="card-bd" data-top></div>
    </div>`;

  const kpiHost = view.querySelector('[data-kpi]');
  const trendHost = view.querySelector('[data-trend]');
  const trendSub = view.querySelector('[data-trend-sub]');
  const topHost = view.querySelector('[data-top]');
  let latestOverview = null;
  let deviceMap = new Map();

  function renderKpi(overview, dashboardStats) {
    const stats = dashboardStats || {};
    const online = Number(stats.devices_online ?? 0);
    const total = Number(stats.devices_total ?? 0);
    const offline = Math.max(0, total - online);
    const totals = overview.totals || {};
    const cards = [
      { label: '在线设备', value: fmtNumber(online), sub: `设备总数 ${fmtNumber(total)}`, icon: 'wifi' },
      { label: '未在线', value: fmtNumber(offline), sub: '含未激活/离线设备', icon: 'wifiOff' },
      { label: '总流量', value: formatBytes(Number(totals.traffic_rx_bytes || 0) + Number(totals.traffic_tx_bytes || 0)), sub: `接收 ${formatBytes(totals.traffic_rx_bytes || 0)} / 发送 ${formatBytes(totals.traffic_tx_bytes || 0)}`, icon: 'chart' },
      { label: '在线时长', value: minutesText(totals.online_minutes || 0), sub: '各设备累计', icon: 'clock' },
      { label: '事件数', value: fmtNumber(totals.event_count || 0), sub: `统计范围 ${overview.range_days} 天`, icon: 'alert' },
      { label: '未确认事件', value: fmtNumber(overview.unacked_events_7d || 0), sub: '最近 7 天', icon: 'inbox' },
    ];
    kpiHost.innerHTML = cards
      .map(
        (card) => `<div class="stat-card"><div class="stat-icon">${icon(card.icon, 17)}</div><div><div class="stat-label">${esc(card.label)}</div>
          <div class="stat-value">${esc(String(card.value))}</div><div class="stat-foot">${esc(card.sub)}</div></div></div>`,
      )
      .join('');
  }

  function renderTrend() {
    const metric = TELEMETRY_METRICS.find((item) => item.key === state.metric) || TELEMETRY_METRICS[0];
    const daily = latestOverview ? latestOverview.daily || [] : [];
    trendSub.textContent = `${metric.label} · 按日聚合（${latestOverview ? latestOverview.range_days : 0} 天）`;
    if (daily.length === 0) {
      trendHost.innerHTML = emptyStateHtml({ iconName: 'chart', title: '暂无遥测趋势', desc: '设备上报遥测后，ingest-worker 聚合写入 telemetry_daily，这里会显示按日趋势。' });
      return;
    }
    const values = daily.map((row) => Number(metric.pick(row) || 0));
    const maxValue = Math.max(...values, 1);
    const width = 720;
    const height = 220;
    const padX = 44;
    const padY = 22;
    const innerWidth = width - padX - 16;
    const innerHeight = height - padY * 2;
    const stepX = values.length > 1 ? innerWidth / (values.length - 1) : 0;
    const points = values.map((value, index) => [padX + index * stepX, padY + innerHeight - (value / maxValue) * innerHeight]);
    const line = points.map((point) => `${point[0].toFixed(1)},${point[1].toFixed(1)}`).join(' ');
    const area = `M${padX},${padY + innerHeight} L${line.replaceAll(' ', ' L')} L${padX + innerWidth},${padY + innerHeight} Z`;
    const gridLines = [0, 0.25, 0.5, 0.75, 1]
      .map((ratio) => {
        const y = padY + innerHeight * ratio;
        const label = metric.format(Math.round(maxValue * (1 - ratio)));
        return `<line x1="${padX}" y1="${y}" x2="${padX + innerWidth}" y2="${y}" class="chart-grid" /><text x="${padX - 8}" y="${y + 4}" class="chart-label" text-anchor="end">${esc(String(label))}</text>`;
      })
      .join('');
    const firstDay = daily[0].day || '';
    const lastDay = daily[daily.length - 1].day || '';
    const markers = points
      .map((point, index) => `<circle cx="${point[0]}" cy="${point[1]}" r="3" class="chart-dot"><title>${esc(String(daily[index].day || ''))}：${esc(String(metric.format(Math.round(values[index]))))}</title></circle>`)
      .join('');
    trendHost.innerHTML = `<div class="telemetry-chart"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="遥测趋势图">
        ${gridLines}
        <path d="${area}" class="chart-area" />
        <polyline points="${line}" class="chart-line" />
        ${markers}
        <text x="${padX}" y="${height - 4}" class="chart-label" text-anchor="start">${esc(firstDay)}</text>
        <text x="${padX + innerWidth}" y="${height - 4}" class="chart-label" text-anchor="end">${esc(lastDay)}</text>
      </svg></div>
      <div class="chart-summary">
        <span>峰值：<b>${esc(String(metric.format(Math.round(maxValue))))}</b></span>
        <span>最新：<b>${esc(String(metric.format(Math.round(values[values.length - 1] || 0))))}</b></span>
        <span>数据点：<b>${daily.length}</b> 天</span>
      </div>`;
  }

  function renderTop() {
    const rows = latestOverview ? latestOverview.top_devices || [] : [];
    if (rows.length === 0) {
      topHost.innerHTML = emptyStateHtml({ iconName: 'device', title: '暂无设备遥测', desc: '设备上报遥测后按流量排序展示；也可在设备详情查看实时状态。' });
      return;
    }
    topHost.innerHTML = `<div class="table-wrap"><table class="table"><thead><tr>
        <th>设备</th><th>家庭</th><th>在线</th><th>接收 / 发送</th><th>在线时长</th><th>事件数</th><th class="actions">操作</th>
      </tr></thead><tbody>${rows
        .map(
          (row) => `<tr class="clickable" data-act="device-telemetry" data-id="${esc(row.device_id)}">
            <td><span class="cell-main mono">${esc(row.device_id)}</span></td>
            <td>${esc(deviceFamilyOf(deviceMap, row.device_id))}</td>
            <td>${deviceOnlineBadgeOf(deviceMap, row.device_id)}</td>
            <td class="small">${esc(trafficText(row.traffic_rx_bytes, row.traffic_tx_bytes))}</td>
            <td>${esc(minutesText(row.online_minutes))}</td>
            <td class="num">${fmtNumber(row.event_count)}</td>
            <td class="actions"><button class="btn btn-ghost btn-sm" type="button" data-act="device-telemetry" data-id="${esc(row.device_id)}">${icon('chart', 14)}遥测</button></td>
          </tr>`,
        )
        .join('')}</tbody></table></div>`;
    bindActs(topHost, {
      'device-telemetry': (el) => openTelemetryDeviceDrawer(app, el.dataset.id, state.days),
    });
  }

  async function load() {
    showLoading(kpiHost, 2);
    trendHost.innerHTML = `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(4)}</div>`;
    topHost.innerHTML = `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(4)}</div>`;
    try {
      const [overview, dashboard, map] = await Promise.all([
        app.api.telemetryOverview({ days: state.days }),
        app.api.dashboard().catch(() => null),
        fetchDeviceMap(app),
      ]);
      latestOverview = overview;
      deviceMap = map;
      renderKpi(overview, dashboard && dashboard.stats ? dashboard.stats : {});
      renderTrend();
      renderTop();
    } catch (error) {
      kpiHost.innerHTML = '';
      trendHost.innerHTML = `<div class="card">${errorStateHtml(error)}</div>`;
      const retry = trendHost.querySelector('[data-retry]');
      if (retry) retry.addEventListener('click', load);
      topHost.innerHTML = '';
    }
  }

  view.querySelectorAll('[data-days]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.days = Number(btn.dataset.days);
      view.querySelectorAll('[data-days]').forEach((item) => item.classList.toggle('active', item === btn));
      load();
    });
  });
  view.querySelectorAll('[data-metric]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.metric = btn.dataset.metric;
      view.querySelectorAll('[data-metric]').forEach((item) => item.classList.toggle('active', item === btn));
      renderTrend();
    });
  });
  bindActs(view.querySelector('.page-head'), { refresh: load });

  await load();
}

/** 单设备遥测抽屉：设备信息 + 日趋势 + Top 应用/类别 + 最新原始 payload。 */
export async function openTelemetryDeviceDrawer(app, deviceId, days = 7) {
  const handle = openDrawer({
    title: '设备遥测',
    subtitle: deviceId,
    bodyHtml: `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(6)}</div>`,
  });
  const body = handle.body;
  const state = { days };

  function renderTopApps(dailyRows, latest) {
    const appTotals = new Map();
    for (const row of dailyRows) {
      const apps = row.top_apps && typeof row.top_apps === 'object' ? row.top_apps : {};
      for (const [key, value] of Object.entries(apps)) appTotals.set(key, (appTotals.get(key) || 0) + Number(value || 0));
    }
    if (appTotals.size === 0 && latest && latest.payload && latest.payload.apps && typeof latest.payload.apps === 'object') {
      for (const [key, value] of Object.entries(latest.payload.apps)) appTotals.set(key, Number(value) || 0);
    }
    const entries = [...appTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (entries.length === 0) return '<span class="cell-muted">暂无应用数据</span>';
    return `<div class="chip-list">${entries.map(([name, value]) => `<span class="chip">${esc(name)} · ${esc(minutesText(value))}</span>`).join('')}</div>`;
  }

  function renderCategories(latest) {
    const categories = latest && latest.payload && latest.payload.categories && typeof latest.payload.categories === 'object' ? latest.payload.categories : null;
    if (!categories) return '<span class="cell-muted">暂无类别数据</span>';
    return `<div class="chip-list">${Object.entries(categories)
      .sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0))
      .slice(0, 8)
      .map(([name, value]) => `<span class="chip">${esc(name)} · ${esc(minutesText(value))}</span>`)
      .join('')}</div>`;
  }

  async function load() {
    body.innerHTML = `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(6)}</div>`;
    try {
      const data = await app.api.telemetryDevice(deviceId, { days: state.days });
      const device = data.device || {};
      const daily = Array.isArray(data.daily) ? data.daily : [];
      const latest = data.latest || null;
      const kv = (label, value) => `<div class="kv-item"><div class="kv-label">${esc(label)}</div><div class="kv-value">${value}</div></div>`;
      body.innerHTML = `
        <div class="detail-hero">
          <div class="hero-icon">${icon('wifi', 22)}</div>
          <div><div class="hero-title mono">${esc(device.device_id || deviceId)}</div>
            <div class="hero-sub">${esc(device.model || '—')} · 固件 ${esc(device.fw_version || '—')} · ${esc(device.owner_user || '未绑定家庭')}</div></div>
          <span class="spacer"></span>
          <div class="seg" data-days-seg>${TELEMETRY_RANGES.map((range) => `<button class="seg-item${range.days === state.days ? ' active' : ''}" type="button" data-days="${range.days}">${range.label}</button>`).join('')}</div>
        </div>
        <div class="kv-grid mt-14">
          ${kv('设备状态', esc(device.status || '—'))}
          ${kv('家庭账号', esc(device.owner_user || '—'))}
          ${kv('最新遥测', latest ? `seq ${esc(latest.seq)} · ${esc(fmtDateTime(latest.ts))}` : '—')}
          ${kv('在线时长合计', esc(minutesText(daily.reduce((sum, row) => sum + Number(row.online_minutes || 0), 0))))}
        </div>
        <div class="section-title mt-14">${icon('chart', 15)}按日遥测</div>
        ${
          daily.length === 0
            ? emptyStateHtml({ iconName: 'chart', title: '暂无该设备的遥测数据', desc: '设备上报遥测后这里显示按日流量/在线时长与 Top 应用。' })
            : `<div class="table-wrap"><table class="table"><thead><tr><th>日期</th><th>接收 / 发送</th><th>在线时长</th><th>事件</th></tr></thead><tbody>${daily
                .map((row) => `<tr><td class="mono small">${esc(row.day)}</td><td class="small">${esc(trafficText(row.traffic_rx_bytes, row.traffic_tx_bytes))}</td><td>${esc(minutesText(row.online_minutes))}</td><td class="num">${fmtNumber(row.event_count)}</td></tr>`)
                .join('')}</tbody></table></div>`
        }
        <div class="section-title mt-14">${icon('layers', 15)}Top 应用</div>
        ${renderTopApps(daily, latest)}
        <div class="section-title mt-14">${icon('layers', 15)}类别</div>
        ${renderCategories(latest)}
        <div class="section-title mt-14">${icon('info', 15)}最新原始遥测（payload）</div>
        <div class="code-block">${esc(latest ? JSON.stringify(latest.payload, null, 2) : '（无）')}</div>`;

      bindActs(body, {
        refresh: load,
      });
      bindActs(body.querySelector('.detail-hero'), {
        refresh: load,
      });
      body.querySelectorAll('[data-days]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.days = Number(btn.dataset.days);
          body.querySelectorAll('[data-days]').forEach((item) => item.classList.toggle('active', item === btn));
          load();
        });
      });
    } catch (error) {
      body.innerHTML = `<div class="card">${errorStateHtml(error)}</div>`;
      const retry = body.querySelector('[data-retry]');
      if (retry) retry.addEventListener('click', () => load());
    }
  }

  await load();
  return handle;
}

// ---------------------------------------------------------------------------
// 6.3 事件中心（#/events）
// ---------------------------------------------------------------------------
export async function renderEvents(app) {
  const view = mountView(app);
  const state = { type: '', device_id: '', acked: '', page: 1, pageSize: 20 };
  const canManage = app.can('events:manage');
  const canTicket = app.can('tickets:write');
  let deviceMap = new Map();

  view.innerHTML = `${pageHead(
    '事件中心',
    '设备事件列表：类型/级别/状态；确认写审计；可一键转工单（T50b）',
    `<button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <input class="input filter-input" type="text" placeholder="事件类型，如 night.connect" data-type />
        <input class="input filter-input" type="text" placeholder="设备 ID" data-device />
        <select class="select filter-select" data-acked>
          <option value="">全部状态</option>
          <option value="false">未确认</option>
          <option value="true">已确认</option>
        </select>
        <div class="toolbar-actions"><button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button></div>
      </div>
    </div>
    <div data-event-list></div>`;

  const list = view.querySelector('[data-event-list]');
  const typeInput = view.querySelector('[data-type]');
  const deviceInput = view.querySelector('[data-device]');
  const ackedSel = view.querySelector('[data-acked]');

  async function load() {
    showLoading(list, 7);
    let page;
    try {
      page = normalizePage(
        await app.api.events({
          type: state.type || undefined,
          device_id: state.device_id || undefined,
          acked: state.acked || undefined,
          page: state.page,
          page_size: state.pageSize,
        }),
      );
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (deviceMap.size === 0) deviceMap = await fetchDeviceMap(app);
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'alert',
        title: state.type || state.device_id || state.acked ? '没有匹配的事件' : '暂无事件',
        desc: state.type || state.device_id || state.acked ? '试试调整筛选条件。' : '设备上报事件后由 ingest-worker 写入，事件规则命中还会生成告警。',
        actionLabel: state.type || state.device_id || state.acked ? '清空筛选' : '',
        actionAttr: state.type || state.device_id || state.acked ? 'data-act="reset"' : '',
      })}</div>`;
      bindActs(list, { reset: resetFilters });
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: 'ID', render: (row) => `<span class="mono small">#${esc(row.id)}</span>` },
        { label: '事件类型', render: (row) => `<div class="cell-main">${esc(eventTypeText(row.event_type))}</div><div class="cell-sub mono">${esc(row.event_type || '')}</div>` },
        { label: '级别', render: (row) => severityBadge(row.severity) },
        { label: '设备', render: (row) => `<div class="mono small">${esc(row.device_id || '—')}</div><div class="cell-sub">${esc(row.model || '')}</div>` },
        { label: '家庭', render: (row) => esc(deviceFamilyOf(deviceMap, row.device_id)) },
        { label: '时间', render: (row) => esc(fmtDateTime(row.ts)) },
        { label: '状态', render: (row) => (row.acked ? `${badge('已确认', 'muted')}<div class="cell-sub">${esc(fmtDateTime(row.acked_at))}</div>` : badge('未确认', 'warn')) },
        {
          label: '',
          class: 'actions',
          render: (row) => {
            const actions = [`<button class="btn btn-ghost btn-sm" type="button" data-act="event-detail" data-id="${esc(row.id)}">详情</button>`];
            if (canManage && !row.acked) actions.push(`<button class="btn btn-primary btn-sm" type="button" data-act="event-ack" data-id="${esc(row.id)}">确认</button>`);
            if (canTicket) actions.push(`<button class="btn btn-ghost btn-sm" type="button" data-act="event-ticket" data-id="${esc(row.id)}">转工单</button>`);
            return `<span class="inline-actions">${actions.join('')}</span>`;
          },
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'event-detail': (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (row) openEventDetailModal(row, deviceMap);
      },
      'event-ack': async (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!row) return;
        const confirmed = await confirmModal({
          title: '确认事件',
          message: `确认事件 #${row.id}（${eventTypeText(row.event_type)} · ${row.device_id}）？确认后状态变为已确认并写入审计。`,
          confirmText: '确认事件',
        });
        if (!confirmed) return;
        try {
          await app.api.ackEvent(row.id);
          toast(`事件 #${row.id} 已确认`);
          await load();
        } catch (error) {
          toastApiError(error, '确认失败');
        }
      },
      'event-ticket': (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!row) return;
        openCreateTicketModal(
          app,
          () => load(),
          {
            source: 'other',
            subject: `事件 ${eventTypeText(row.event_type)} · ${row.device_id}`,
            device_id: row.device_id || '',
            family_id: deviceFamilyOf(deviceMap, row.device_id) === '—' ? '' : deviceFamilyOf(deviceMap, row.device_id),
            content: `事件类型：${row.event_type}\n级别：${SEVERITY_LABELS[row.severity] || row.severity}\n设备：${row.device_id}\n时间：${fmtDateTime(row.ts)}\n事件数据：${JSON.stringify(row.data || {}, null, 2)}`,
          },
        );
      },
      reset: resetFilters,
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.type = '';
    state.device_id = '';
    state.acked = '';
    state.page = 1;
    typeInput.value = '';
    deviceInput.value = '';
    ackedSel.value = '';
    load();
  }

  let timer = null;
  typeInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.type = typeInput.value.trim();
      state.page = 1;
      load();
    }, 300);
  });
  deviceInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.device_id = deviceInput.value.trim();
      state.page = 1;
      load();
    }, 300);
  });
  ackedSel.addEventListener('change', () => {
    state.acked = ackedSel.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.page-head'), { refresh: load });
  bindActs(view.querySelector('.toolbar'), { reset: resetFilters });

  await load();
}

function openEventDetailModal(row, deviceMap) {
  const kv = (label, value) => `<div class="kv-item"><div class="kv-label">${esc(label)}</div><div class="kv-value">${value}</div></div>`;
  return formModal({
    title: `事件 #${row.id}`,
    subtitle: `${eventTypeText(row.event_type)} · ${row.device_id}`,
    size: 'lg',
    bodyHtml: `<div class="kv-grid">
        ${kv('事件类型', `<span class="mono">${esc(row.event_type || '—')}</span>`)}
        ${kv('级别', severityBadge(row.severity))}
        ${kv('设备', `<span class="mono">${esc(row.device_id || '—')}</span>`)}
        ${kv('型号', esc(row.model || '—'))}
        ${kv('家庭', esc(deviceFamilyOf(deviceMap, row.device_id)))}
        ${kv('发生时间', esc(fmtDateTime(row.ts)))}
        ${kv('状态', row.acked ? `已确认 · ${esc(fmtDateTime(row.acked_at))}` : '未确认')}
      </div>
      <div class="section-title mt-14">${icon('info', 15)}事件数据</div>
      <div class="code-block">${esc(JSON.stringify(row.data || {}, null, 2))}</div>`,
    submitText: '关闭',
    cancelText: '关闭',
    validate: () => ({}),
    onSubmit: async () => ({}),
  });
}

// ---------------------------------------------------------------------------
// 6.4 命令中心（#/commands）
// ---------------------------------------------------------------------------
export async function renderCommands(app) {
  const view = mountView(app);
  const state = { status: '', device_id: '', page: 1, pageSize: 20 };
  const canRetry = app.can('remote:execute');
  let deviceMap = new Map();

  view.innerHTML = `${pageHead(
    '命令中心',
    '云→设备命令队列：状态/尝试次数/结果；仅 failed/expired 可重试（重试会立即发布并写审计）',
    `<button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <select class="select filter-select" data-status>
          <option value="">全部状态</option>
          <option value="pending">待发送</option><option value="sent">已发送</option><option value="done">已完成</option>
          <option value="failed">失败</option><option value="expired">已过期</option><option value="cancelled">已取消</option>
          <option value="offline">离线待补</option>
        </select>
        <input class="input filter-input" type="text" placeholder="设备 ID" data-device />
        <div class="toolbar-actions"><button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button></div>
      </div>
    </div>
    <div data-command-list></div>`;

  const list = view.querySelector('[data-command-list]');
  const statusSel = view.querySelector('[data-status]');
  const deviceInput = view.querySelector('[data-device]');

  async function load() {
    showLoading(list, 7);
    let page;
    try {
      page = normalizePage(
        await app.api.commands({
          status: state.status || undefined,
          device_id: state.device_id || undefined,
          page: state.page,
          page_size: state.pageSize,
        }),
      );
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (deviceMap.size === 0) deviceMap = await fetchDeviceMap(app);
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'terminal',
        title: state.status || state.device_id ? '没有匹配的命令' : '暂无命令',
        desc: state.status || state.device_id ? '试试调整筛选条件。' : '管理端动作/设备命令会写入 command_jobs 队列，由 ingest-worker 下发。',
        actionLabel: state.status || state.device_id ? '清空筛选' : '',
        actionAttr: state.status || state.device_id ? 'data-act="reset"' : '',
      })}</div>`;
      bindActs(list, { reset: resetFilters });
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: '命令 ID', render: (row) => `<span class="mono small" title="${esc(row.id || '')}">${esc(truncate(row.id || '—', 14))}</span>` },
        { label: '调用方', render: (row) => `<span class="small">${esc(row.caller_type || '—')}</span><div class="cell-sub mono">${esc(row.caller_id || '')}</div>` },
        { label: '设备 / 家庭', render: (row) => `<div class="mono small">${esc(row.device_id || '—')}</div><div class="cell-sub">${esc(deviceFamilyOf(deviceMap, row.device_id))}</div>` },
        { label: '动作', render: (row) => `<div class="cell-main">${esc(deviceActionText(row.action))}</div><div class="cell-sub mono">${esc(row.action || '')}</div>` },
        { label: '状态', render: (row) => commandStatusBadge(row.status) },
        { label: '尝试', render: (row) => `<span class="small">${fmtNumber(row.attempts)} / ${fmtNumber(row.max_attempts)}</span>` },
        { label: '创建时间', render: (row) => esc(fmtDateTime(row.created_at)) },
        { label: '过期时间', render: (row) => esc(fmtDateTime(row.expires_at)) },
        {
          label: '',
          class: 'actions',
          render: (row) => {
            const actions = [`<button class="btn btn-ghost btn-sm" type="button" data-act="command-detail" data-id="${esc(row.id)}">详情</button>`];
            if (canRetry && (row.status === 'failed' || row.status === 'expired')) {
              actions.push(`<button class="btn btn-primary btn-sm" type="button" data-act="command-retry" data-id="${esc(row.id)}">重试</button>`);
            }
            return `<span class="inline-actions">${actions.join('')}</span>`;
          },
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'command-detail': (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (row) openCommandDetailModal(row, deviceMap);
      },
      'command-retry': async (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!row) return;
        const confirmed = await confirmModal({
          title: '重试命令',
          message: `确认重试命令 ${row.id}（${deviceActionText(row.action)} → ${row.device_id}）？将立即调用发布器重发，并写入 command.retry 审计；失败时会退回 pending 由 worker 重试。`,
          confirmText: '确认重试',
        });
        if (!confirmed) return;
        try {
          const result = await app.api.retryCommand(row.id);
          const status = (result && result.status) || '';
          toast(`命令已重试${status ? `（${COMMAND_STATUS_LABELS[status] || status}）` : ''}${result && result.published === false ? '，发布器暂不可用，已转入待发送' : ''}`);
          await load();
        } catch (error) {
          toastApiError(error, '重试失败');
        }
      },
      reset: resetFilters,
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.status = '';
    state.device_id = '';
    state.page = 1;
    statusSel.value = '';
    deviceInput.value = '';
    load();
  }

  statusSel.addEventListener('change', () => {
    state.status = statusSel.value;
    state.page = 1;
    load();
  });
  let timer = null;
  deviceInput.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.device_id = deviceInput.value.trim();
      state.page = 1;
      load();
    }, 300);
  });
  bindActs(view.querySelector('.page-head'), { refresh: load });
  bindActs(view.querySelector('.toolbar'), { reset: resetFilters });

  await load();
}

function openCommandDetailModal(row, deviceMap) {
  const kv = (label, value) => `<div class="kv-item"><div class="kv-label">${esc(label)}</div><div class="kv-value">${value}</div></div>`;
  return formModal({
    title: '命令详情',
    subtitle: `${row.action} → ${row.device_id}`,
    size: 'editor',
    bodyHtml: `<div class="kv-grid">
        ${kv('命令 ID', `<span class="mono small">${esc(row.id || '—')}</span>`)}
        ${kv('动作', `${esc(deviceActionText(row.action))} <span class="mono small">(${esc(row.action || '')})</span>`)}
        ${kv('设备', `<span class="mono">${esc(row.device_id || '—')}</span>`)}
        ${kv('家庭', esc(deviceFamilyOf(deviceMap, row.device_id)))}
        ${kv('调用方', `${esc(row.caller_type || '—')} / ${esc(row.caller_id || '—')}`)}
        ${kv('状态', commandStatusBadge(row.status))}
        ${kv('尝试次数', `${fmtNumber(row.attempts)} / ${fmtNumber(row.max_attempts)}`)}
        ${kv('创建时间', esc(fmtDateTime(row.created_at)))}
        ${kv('发送时间', esc(fmtDateTime(row.sent_at)))}
        ${kv('过期时间', esc(fmtDateTime(row.expires_at)))}
      </div>
      <div class="section-title mt-14">${icon('info', 15)}params</div>
      <div class="code-block">${esc(JSON.stringify(row.params || {}, null, 2))}</div>
      <div class="section-title mt-14">${icon('info', 15)}result</div>
      <div class="code-block">${esc(row.result === null || row.result === undefined ? '（无）' : JSON.stringify(row.result, null, 2))}</div>`,
    submitText: '关闭',
    cancelText: '关闭',
    validate: () => ({}),
    onSubmit: async () => ({}),
  });
}

// ---------------------------------------------------------------------------
// 6.5 OTA 执行器（#/ota）
// ---------------------------------------------------------------------------
export async function renderOta(app) {
  const view = mountView(app);
  const state = { status: '', page: 1, pageSize: 20 };
  const canWrite = app.can('ota:write');

  view.innerHTML = `${pageHead(
    '路由器 OTA',
    '按目标与灰度生成 ota.update 命令，执行/暂停/查看进度。新建任务与固件登记在「路由器固件」页',
    `<a class="btn btn-soft btn-sm" href="#/firmware">${icon('chip', 14)}固件/OTA 页</a>
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <select class="select filter-select" data-status>
          <option value="">全部状态</option>
          <option value="queued">排队中</option><option value="running">执行中</option><option value="done">已完成</option>
          <option value="failed">失败</option><option value="cancelled">已取消</option>
        </select>
        <div class="toolbar-actions"><button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button></div>
      </div>
    </div>
    <div data-ota-list></div>`;

  const list = view.querySelector('[data-ota-list]');
  const statusSel = view.querySelector('[data-status]');

  async function load() {
    showLoading(list, 7);
    let page;
    try {
      page = normalizePage(await app.api.otaJobs({ status: state.status || undefined, page: state.page, page_size: state.pageSize }));
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'chip',
        title: state.status ? '没有匹配的 OTA 任务' : '暂无 OTA 任务',
        desc: state.status ? '试试调整状态筛选。' : '先到「固件/OTA」页创建任务并发布固件，再回到这里执行与查看进度。',
        actionLabel: state.status ? '重置筛选' : '去创建任务',
        actionAttr: state.status ? 'data-act="reset"' : 'data-act="goto-firmware"',
      })}</div>`;
      bindActs(list, {
        reset: resetFilters,
        'goto-firmware': () => app.navigate('#/firmware'),
      });
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: 'ID', render: (row) => `<span class="mono small">#${esc(row.id)}</span>` },
        {
          label: '固件',
          render: (row) => {
            const firmware = otaFirmwareInfo(row);
            return `<div class="cell-main mono">${esc(firmware.version)}</div><div class="cell-sub">${esc(firmware.model)}</div>`;
          },
        },
        { label: '目标', render: (row) => `<span class="target-lines">${esc(otaTargetText(row))}</span>` },
        { label: '灰度', render: (row) => `<span class="num">${fmtNumber(row.rollout_percent ?? 100)}%</span>` },
        { label: '状态', render: (row) => otaStatusBadge(row.status) },
        { label: '创建时间', render: (row) => esc(fmtDateTime(row.created_at)) },
        { label: '更新时间', render: (row) => esc(fmtDateTime(row.updated_at)) },
        {
          label: '',
          class: 'actions',
          render: (row) => {
            const actions = [`<button class="btn btn-ghost btn-sm" type="button" data-act="ota-progress" data-id="${esc(row.id)}">${icon('chart', 14)}进度</button>`];
            if (canWrite && row.status === 'queued') {
              actions.push(`<button class="btn btn-primary btn-sm" type="button" data-act="ota-execute" data-id="${esc(row.id)}">执行</button>`);
            }
            if (canWrite && row.status === 'running') {
              actions.push(`<button class="btn btn-danger btn-sm" type="button" data-act="ota-pause" data-id="${esc(row.id)}">暂停</button>`);
            }
            return `<span class="inline-actions">${actions.join('')}</span>`;
          },
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'ota-progress': (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (row) openOtaProgressModal(app, row);
      },
      'ota-execute': async (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!row) return;
        const confirmed = await confirmModal({
          title: '执行 OTA 任务',
          message: `确认执行 OTA 任务 #${row.id}（固件 ${otaFirmwareInfo(row).version}）？\n将按目标（${otaTargetText(row)}）与灰度 ${row.rollout_percent ?? 100}% 选择 active 设备，生成 ota.update 命令并写审计。此操作不会等待设备安装完成。`,
          confirmText: '确认执行',
        });
        if (!confirmed) return;
        try {
          const result = await app.api.executeOtaJob(row.id);
          toast(`已执行：目标 ${result.targeted} 台，生成命令 ${result.commands_created} 条`);
          await load();
          showOtaExecuteResultModal(row, result);
        } catch (error) {
          toastApiError(error, '执行失败');
        }
      },
      'ota-pause': async (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!row) return;
        const confirmed = await confirmModal({
          title: '暂停 OTA 执行器',
          message: `确认暂停 OTA 任务 #${row.id} 的执行器？已下发命令不受影响，仅停止后续设备推进（可继续通过进度查看）。`,
          confirmText: '确认暂停',
          danger: true,
        });
        if (!confirmed) return;
        try {
          await app.api.pauseOtaJob(row.id);
          toast(`OTA 任务 #${row.id} 执行器已暂停`);
          await load();
        } catch (error) {
          toastApiError(error, '暂停失败');
        }
      },
      reset: resetFilters,
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.status = '';
    state.page = 1;
    statusSel.value = '';
    load();
  }

  statusSel.addEventListener('change', () => {
    state.status = statusSel.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.page-head'), { refresh: load });
  bindActs(view.querySelector('.toolbar'), { reset: resetFilters });

  await load();
}

function showOtaExecuteResultModal(job, result) {
  const devices = Array.isArray(result.devices) ? result.devices : [];
  return formModal({
    title: 'OTA 执行结果',
    subtitle: `任务 #${result.job_id || job.id} · 目标 ${result.targeted} 台 · 命令 ${result.commands_created} 条`,
    size: 'lg',
    bodyHtml: `<div class="banner info">${icon('info', 16)}已生成 ota.update 命令，设备安装进度可在「进度」中查看；结果由 ingest-worker 回收更新。${result.audit_id ? ` 审计 ID：${esc(String(result.audit_id))}` : ''}</div>
      ${
        devices.length === 0
          ? emptyStateHtml({ iconName: 'chip', title: '没有命中目标设备', desc: '目标设备可能非 active 或未命中灰度比例。' })
          : `<div class="table-wrap mt-14"><table class="table"><thead><tr><th>设备 ID</th><th>命令 ID</th></tr></thead><tbody>${devices
              .map((device) => `<tr><td class="mono small">${esc(device.device_id)}</td><td class="mono small">${esc(device.command_id)}</td></tr>`)
              .join('')}</tbody></table></div>`
      }`,
    submitText: '关闭',
    cancelText: '关闭',
    validate: () => ({}),
    onSubmit: async () => ({}),
  });
}

function openOtaProgressModal(app, job) {
  // A15：renderProgress 必须提升到 modal 作用域：onSubmit（刷新）与 onMount 共用同一实现，
  // 原先只在 onMount 内声明 const，点击“刷新”会 ReferenceError。
  let renderProgress = async () => {};
  return formModal({
    title: 'OTA 进度',
    subtitle: `任务 #${job.id} · 固件 ${otaFirmwareInfo(job).version}`,
    size: 'editor',
    bodyHtml: `<div class="skeleton-rows">${'<div class="skeleton skeleton-row"></div>'.repeat(4)}</div>`,
    submitText: '刷新',
    cancelText: '关闭',
    validate: () => ({}),
    onSubmit: async () => {
      await renderProgress();
      return false;
    },
    onMount: ({ form }) => {
      renderProgress = async () => {
        try {
          const data = await app.api.otaJobProgress(job.id);
          const progress = data.progress || data;
          const stats = progress.stats || {};
          const devices = Array.isArray(progress.devices) ? progress.devices : [];
          const progressJob = progress.job || {};
          form.innerHTML = `
            <div class="kv-grid">
              <div class="kv-item"><div class="kv-label">任务状态</div><div class="kv-value">${otaStatusBadge(progressJob.status)} ${otaExecutorBadge(progressJob.executor_state)}</div></div>
              <div class="kv-item"><div class="kv-label">固件版本</div><div class="kv-value mono">${esc(progressJob.firmware_version || '—')}</div></div>
              <div class="kv-item"><div class="kv-label">总设备</div><div class="kv-value">${fmtNumber(stats.total)}</div></div>
              <div class="kv-item"><div class="kv-label">完成度</div><div class="kv-value">${fmtNumber(stats.percent)}%（已装 ${fmtNumber(stats.installed)} / 失败 ${fmtNumber(stats.failed)} / 进行中 ${fmtNumber(stats.in_progress)} / 待发 ${fmtNumber(stats.pending)}）</div></div>
            </div>
            <div class="progress mt-14"><i style="width:${Math.min(100, Math.max(0, Number(stats.percent) || 0))}%"></i></div>
            <div class="section-title mt-14">${icon('chip', 15)}设备进度（失败设备标红）</div>
            ${
              devices.length === 0
                ? emptyStateHtml({ iconName: 'chip', title: '还没有设备进度', desc: '点击「执行」后按目标设备生成 ota_devices 与命令，worker 回传进度。' })
                : `<div class="table-wrap"><table class="table"><thead><tr><th>设备 ID</th><th>状态</th><th>进度</th><th>错误</th><th>更新时间</th></tr></thead><tbody>${devices
                    .map(
                      (device) => `<tr class="${device.status === 'failed' ? 'row-danger' : ''}">
                        <td class="mono small">${esc(device.device_id)}</td>
                        <td>${otaDeviceStatusBadge(device.status)}</td>
                        <td class="num">${fmtNumber(device.progress)}%</td>
                        <td class="small danger-text">${esc(device.error || '—')}</td>
                        <td class="nowrap small">${esc(fmtDateTime(device.updated_at))}</td>
                      </tr>`,
                    )
                    .join('')}</tbody></table></div>`
            }`;
        } catch (error) {
          form.innerHTML = `<div class="card">${errorStateHtml(error)}</div>`;
        }
      };
      void renderProgress();
    },
  });
}

// ---------------------------------------------------------------------------
// 6.6 APP 版本（#/app-versions）
// ---------------------------------------------------------------------------
const APP_CHANNEL_OPTIONS = Object.entries(APP_CHANNEL_LABELS).map(([value, label]) => ({ value, label }));
const APP_STATUS_OPTIONS = [
  { value: 'gray', label: '灰度中' },
  { value: 'published', label: '已发布' },
  { value: 'archived', label: '已归档' },
];

export async function renderAppVersions(app) {
  const view = mountView(app);
  const state = { platform: 'android', channel: '', status: '', page: 1, pageSize: 20 };
  const canWrite = app.can('appver:write');

  view.innerHTML = `${pageHead(
    '软件 OTA / APP 版本',
    'Android APK 版本、渠道、灰度与强更；发布/归档写审计。客户端通过 /api/app/version 检查升级（下载统计待客户端上报）',
    `${canWrite ? `<button class="btn btn-primary btn-sm" type="button" data-act="create-appver">${icon('plus', 14)}新建版本</button>` : ''}
     <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon('refresh', 14)}刷新</button>`,
  )}
    <div class="card mb-14">
      <div class="toolbar">
        <select class="select filter-select" data-channel>
          <option value="">全部渠道</option>
          ${APP_CHANNEL_OPTIONS.map((option) => `<option value="${esc(option.value)}">${esc(option.label)}</option>`).join('')}
        </select>
        <select class="select filter-select" data-status>
          <option value="">全部状态</option>
          ${APP_STATUS_OPTIONS.map((option) => `<option value="${esc(option.value)}">${esc(option.label)}</option>`).join('')}
        </select>
        <div class="toolbar-actions"><button class="btn btn-ghost btn-sm" type="button" data-act="reset">重置</button></div>
      </div>
    </div>
    <div data-appver-list></div>`;

  const list = view.querySelector('[data-appver-list]');
  const channelSel = view.querySelector('[data-channel]');
  const statusSel = view.querySelector('[data-status]');

  async function load() {
    showLoading(list, 6);
    let page;
    try {
      page = normalizePage(
        await app.api.appVersions({
          platform: state.platform,
          channel: state.channel || undefined,
          status: state.status || undefined,
          page: state.page,
          page_size: state.pageSize,
        }),
      );
    } catch (error) {
      showError(list, error, load);
      return;
    }
    state.page = page.page || state.page;
    state.pageSize = page.pageSize || state.pageSize;
    if (page.items.length === 0) {
      list.innerHTML = `<div class="card">${emptyStateHtml({
        iconName: 'phone',
        title: '暂无 APP 版本',
        desc: state.channel || state.status ? '试试调整筛选条件。' : '新建 Android 版本并发布/灰度后，客户端升级查询接口会返回最新可用版本。',
        actionLabel: canWrite ? '新建版本' : '',
        actionAttr: canWrite ? 'data-act="create-appver"' : '',
      })}</div>`;
      bindActs(list, { 'create-appver': () => openAppVersionCreateModal(app, load) });
      return;
    }
    list.innerHTML = `<div class="card">${dataTable({
      columns: [
        { label: '版本', render: (row) => `<div class="cell-main mono">${esc(row.version_name || '—')}</div><div class="cell-sub mono">code ${fmtNumber(row.version_code)}</div>` },
        { label: '渠道', render: (row) => appChannelBadge(row.channel) },
        { label: '状态', render: (row) => appVersionStatusBadge(row.status) },
        { label: '灰度', render: (row) => `<span class="num">${fmtNumber(row.gray_percent)}%</span>` },
        { label: '强更', render: (row) => (row.force ? badge('强制更新', 'danger') : badge('普通', 'muted')) },
        { label: '最低版本', render: (row) => `<span class="mono small">${row.min_version_code ? fmtNumber(row.min_version_code) : '—'}</span>` },
        { label: '大小', render: (row) => formatBytes(row.size_bytes) },
        { label: '变更说明', render: (row) => `<div class="content-preview" title="${esc(row.changelog || '')}">${esc(truncate(row.changelog || '—', 48))}</div>` },
        { label: '发布时间', render: (row) => esc(fmtDateTime(row.published_at)) },
        {
          label: '下载统计',
          render: () => '<span class="cell-muted" title="需客户端上报下载/安装统计接口">—</span>',
        },
        {
          label: '',
          class: 'actions',
          render: (row) => {
            if (!canWrite) return '<span class="cell-muted">只读</span>';
            const actions = [`<button class="btn btn-ghost btn-sm" type="button" data-act="edit-appver" data-id="${esc(row.id)}">编辑</button>`];
            if (row.status !== 'published') actions.push(`<button class="btn btn-primary btn-sm" type="button" data-act="publish-appver" data-id="${esc(row.id)}">发布</button>`);
            if (row.status !== 'archived') actions.push(`<button class="btn btn-danger btn-sm" type="button" data-act="archive-appver" data-id="${esc(row.id)}">归档</button>`);
            return `<span class="inline-actions">${actions.join('')}</span>`;
          },
        },
      ],
      rows: page.items,
    })}${pagerHtml({ page: page.page, pageSize: state.pageSize, total: page.total })}</div>`;

    bindPager(list, {
      onPage: (pageNumber) => {
        state.page = pageNumber;
        load();
      },
      onPageSize: (size) => {
        state.pageSize = size;
        state.page = 1;
        load();
      },
    });
    bindActs(list, {
      'create-appver': () => openAppVersionCreateModal(app, load),
      'edit-appver': (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (row) openAppVersionEditModal(app, row, load);
      },
      'publish-appver': (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (row) openAppVersionPublishModal(app, row, load);
      },
      'archive-appver': async (el) => {
        const row = page.items.find((item) => String(item.id) === String(el.dataset.id));
        if (!row) return;
        const confirmed = await confirmModal({
          title: '归档 APP 版本',
          message: `确认归档 ${row.version_name}（code ${row.version_code} · ${APP_CHANNEL_LABELS[row.channel] || row.channel}）？归档后客户端升级查询不会再返回该版本。`,
          confirmText: '确认归档',
          danger: true,
        });
        if (!confirmed) return;
        try {
          await app.api.archiveAppVersion(row.id);
          toast(`版本 ${row.version_name} 已归档`);
          await load();
        } catch (error) {
          toastApiError(error, '归档失败');
        }
      },
    });
    syncBatchBar();
  }

  function syncBatchBar() {
    const bar = list.querySelector('[data-batch-bar]');
    if (!bar) return;
    const boxes = [...list.querySelectorAll('[data-act="select-row"]')];
    const countEl = bar.querySelector('[data-batch-count]');
    const submit = bar.querySelector('[data-act="batch-submit"]');
    const all = bar.querySelector('[data-act="batch-all"]');
    const ids = boxes.map((box) => box.dataset.id);
    const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
    if (countEl) countEl.textContent = `已选 ${selected.size} 台`;
    if (submit) submit.disabled = selected.size === 0;
    if (all) all.checked = allChecked;
  }

  function resetFilters() {
    state.channel = '';
    state.status = '';
    state.page = 1;
    channelSel.value = '';
    statusSel.value = '';
    load();
  }

  channelSel.addEventListener('change', () => {
    state.channel = channelSel.value;
    state.page = 1;
    load();
  });
  statusSel.addEventListener('change', () => {
    state.status = statusSel.value;
    state.page = 1;
    load();
  });
  bindActs(view.querySelector('.page-head'), {
    'create-appver': () => openAppVersionCreateModal(app, load),
    refresh: load,
  });
  bindActs(view.querySelector('.toolbar'), { reset: resetFilters });

  await load();
}

function appVersionForceField(value) {
  return formField({
    label: '强制更新',
    name: 'force',
    type: 'select',
    value: value ? 'true' : 'false',
    options: [{ value: 'false', label: '否（普通更新）' }, { value: 'true', label: '是（强制更新）' }],
  });
}

function appVersionBaseFields(app, prefill = {}) {
  return `<div class="form-grid">
    ${formField({ label: '平台', name: 'platform', type: 'select', value: 'android', options: [{ value: 'android', label: 'Android' }] })}
    ${formField({ label: '渠道', name: 'channel', type: 'select', value: prefill.channel || 'release', options: APP_CHANNEL_OPTIONS })}
    ${formField({ label: 'versionCode', name: 'version_code', type: 'number', value: prefill.version_code ?? '', min: 1, required: true, hint: '正整数，必须递增且同渠道唯一' })}
    ${formField({ label: 'versionName', name: 'version_name', value: prefill.version_name || '', required: true, placeholder: '如 1.0.6' })}
    ${formField({ label: '最低兼容 versionCode', name: 'min_version_code', type: 'number', value: prefill.min_version_code ?? 0, min: 0, hint: '当前版本低于此值时强制更新' })}
    ${formField({ label: 'APK 下载地址（https）', name: 'url', value: prefill.url || '', required: true, span2: true, placeholder: 'download.example.com/kids-cloud-1.0.6.apk（必须 https）' })}
    ${formField({ label: 'SHA256（64 位小写 hex）', name: 'sha256', value: prefill.sha256 || '', required: true, span2: true, hint: '客户端/商店校验用' })}
    ${formField({ label: '大小（字节）', name: 'size_bytes', type: 'number', value: prefill.size_bytes ?? '', min: 0 })}
    ${formField({ label: '灰度比例（%）', name: 'gray_percent', type: 'number', value: prefill.gray_percent ?? 100, min: 0, max: 100, hint: '按 versionCode%100 分流' })}
    ${appVersionForceField(Boolean(prefill.force))}
    ${formField({ label: '状态', name: 'status', type: 'select', value: prefill.status || 'gray', options: APP_STATUS_OPTIONS })}
    ${formField({ label: '变更说明', name: 'changelog', type: 'textarea', value: prefill.changelog || '', span2: true, rows: 3 })}
  </div>`;
}

function validateAppVersionBase(values) {
  const errors = {};
  const versionCode = Number(values.version_code);
  if (!Number.isInteger(versionCode) || versionCode < 1) errors.version_code = 'versionCode 需为正整数';
  if (!/^[0-9A-Za-z._-]{1,32}$/.test(String(values.version_name || '').trim())) errors.version_name = 'versionName 需为 1-32 位字母/数字/./_/-';
  if (!/^https:\/\/\S+$/i.test(String(values.url || '').trim())) errors.url = '下载地址必须为 https URL';
  if (!/^[0-9a-f]{64}$/.test(String(values.sha256 || '').trim().toLowerCase())) errors.sha256 = 'SHA256 必须为 64 位小写十六进制';
  if (String(values.size_bytes) !== '' && values.size_bytes !== undefined) {
    const size = Number(values.size_bytes);
    if (!Number.isInteger(size) || size < 0) errors.size_bytes = '大小需为非负整数（字节）';
  }
  const gray = Number(values.gray_percent);
  if (!Number.isInteger(gray) || gray < 0 || gray > 100) errors.gray_percent = '灰度需为 0-100';
  const minCode = Number(values.min_version_code);
  if (!Number.isInteger(minCode) || minCode < 0) errors.min_version_code = '最低兼容 versionCode 需为非负整数';
  return errors;
}

function appVersionBasePayload(values) {
  const payload = {
    version_code: Number(values.version_code),
    version_name: String(values.version_name).trim(),
    min_version_code: Number(values.min_version_code),
    url: String(values.url).trim(),
    sha256: String(values.sha256).trim().toLowerCase(),
    gray_percent: Number(values.gray_percent),
    force: String(values.force) === 'true',
    changelog: String(values.changelog || ''),
  };
  if (String(values.size_bytes) !== '' && values.size_bytes !== undefined) payload.size_bytes = Number(values.size_bytes);
  return payload;
}

function openAppVersionCreateModal(app, onDone) {
  if (!app.can('appver:write')) {
    toast('当前账号无权新建 APP 版本', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '新建 APP 版本',
    subtitle: 'Android APK：同渠道 versionCode 唯一；灰度/发布后可被客户端升级查询命中',
    size: 'lg',
    bodyHtml: appVersionBaseFields(app, { status: 'gray', gray_percent: 100 }),
    submitText: '创建版本',
    validate: validateAppVersionBase,
    onSubmit: async (values) => {
      const payload = { platform: values.platform, channel: values.channel, status: values.status, ...appVersionBasePayload(values) };
      const result = await app.api.createAppVersion(payload);
      toast(`APP 版本 ${payload.version_name} 已创建`);
      if (onDone) await onDone();
      return result;
    },
  });
}

function openAppVersionEditModal(app, row, onDone) {
  if (!app.can('appver:write')) {
    toast('当前账号无权编辑 APP 版本', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '编辑 APP 版本',
    subtitle: `${row.version_name}（code ${row.version_code} · ${APP_CHANNEL_LABELS[row.channel] || row.channel}）`,
    size: 'lg',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '状态', name: 'status', type: 'select', value: row.status, options: APP_STATUS_OPTIONS })}
      ${formField({ label: '灰度比例（%）', name: 'gray_percent', type: 'number', value: row.gray_percent, min: 0, max: 100 })}
      ${formField({ label: '最低兼容 versionCode', name: 'min_version_code', type: 'number', value: row.min_version_code, min: 0 })}
      ${appVersionForceField(Boolean(row.force))}
      ${formField({ label: '变更说明', name: 'changelog', type: 'textarea', value: row.changelog || '', span2: true, rows: 3 })}
    </div>`,
    submitText: '保存',
    validate: (values) => {
      const errors = {};
      const gray = Number(values.gray_percent);
      if (!Number.isInteger(gray) || gray < 0 || gray > 100) errors.gray_percent = '灰度需为 0-100';
      const minCode = Number(values.min_version_code);
      if (!Number.isInteger(minCode) || minCode < 0) errors.min_version_code = '最低兼容 versionCode 需为非负整数';
      return errors;
    },
    onSubmit: async (values) => {
      const payload = {
        status: values.status,
        gray_percent: Number(values.gray_percent),
        min_version_code: Number(values.min_version_code),
        force: String(values.force) === 'true',
        changelog: String(values.changelog || ''),
      };
      const result = await app.api.patchAppVersion(row.id, payload);
      toast('APP 版本已更新');
      if (onDone) await onDone();
      return result;
    },
  });
}

function openAppVersionPublishModal(app, row, onDone) {
  return formModal({
    title: '发布 APP 版本',
    subtitle: `${row.version_name}（code ${row.version_code}）`,
    bodyHtml: `<div class="form-grid">
        ${formField({ label: '灰度比例（%）', name: 'gray_percent', type: 'number', value: row.gray_percent ?? 100, min: 0, max: 100, hint: '按 versionCode%100 分流；100 = 全量' })}
        ${appVersionForceField(Boolean(row.force))}
      </div>
      <div class="banner info mt-14">${icon('info', 16)}发布后状态变为 published；客户端升级查询会按渠道与灰度返回该版本。</div>`,
    submitText: '确认发布',
    validate: (values) => {
      const gray = Number(values.gray_percent);
      if (!Number.isInteger(gray) || gray < 0 || gray > 100) return { gray_percent: '灰度需为 0-100' };
      return {};
    },
    onSubmit: async (values) => {
      const result = await app.api.publishAppVersion(row.id, { gray_percent: Number(values.gray_percent), force: String(values.force) === 'true' });
      toast(`版本 ${row.version_name} 已发布（灰度 ${values.gray_percent}%）`);
      if (onDone) await onDone();
      return result;
    },
  });
}


// ===========================================================================
// 6.7 系统 → 邮件发送（SMTP 配置，docs/31；仅 superadmin）
// ===========================================================================
export async function renderEmailSettings(app) {
  const view = mountView(app);
  if (!app.profile || app.profile.role !== 'superadmin') {
    view.innerHTML = pageHead('邮件发送', 'SMTP 配置与测试发送') + '<div class="card"><div class="state">当前账号无权访问该页面（仅超级管理员）。</div></div>';
    return;
  }
  view.innerHTML = pageHead(
    '邮件发送',
    'SMTP 配置用于注册验证码与找回密码邮件；密码加密保存且不回显。发件人名称默认“小树守护”。',
    '<button class="btn btn-ghost btn-sm" type="button" data-act="refresh">' + icon('refresh', 14) + '刷新</button>',
  ) + '<div data-email-settings></div>';
  const host = view.querySelector('[data-email-settings]');

  async function load() {
    showLoading(host, 5);
    let payload;
    try {
      payload = await app.api.emailSettings();
    } catch (error) {
      showError(host, error, load);
      return;
    }
    const email = (payload && payload.email) || {};
    const configured = Boolean(payload && payload.smtp_configured);
    host.innerHTML = `${configured ? '' : '<div class="banner warn">' + icon('alertTriangle', 16) + ' SMTP 尚未配置：注册/找回验证码将不可用。请填写并保存配置后点“测试发送”验证。</div>'}
      <div class="card">
        <div class="card-hd"><h3>SMTP 服务器</h3><span class="card-sub">密码加密存储（AES-256-GCM），留空表示不修改</span></div>
        <div class="card-bd">
          <div class="form-grid">
            <div class="field"><label>SMTP Host</label><input class="input" name="host" value="${esc(email.host || '')}" placeholder="smtp.example.com" /></div>
            <div class="field"><label>端口</label><input class="input" name="port" type="number" value="${esc(String(email.port || 587))}" min="1" max="65535" /></div>
            <div class="field"><label>加密方式</label><select class="select" name="security">
              <option value="tls" ${email.security === 'tls' ? 'selected' : ''}>TLS（465）</option>
              <option value="starttls" ${email.security === 'starttls' ? 'selected' : ''}>STARTTLS（587）</option>
              <option value="none" ${email.security === 'none' ? 'selected' : ''}>不加密（不推荐）</option>
            </select></div>
            <div class="field"><label>用户名</label><input class="input" name="username" value="${esc(email.username || '')}" placeholder="选填；无认证可留空" /></div>
            <div class="field"><label>密码</label><input class="input" name="password" type="password" value="" placeholder="${email.password_set ? '已设置，留空不修改' : '未设置'}" autocomplete="new-password" /></div>
            <div class="field"><label>发件人邮箱</label><input class="input" name="from_email" value="${esc(email.from_email || '')}" placeholder="noreply@example.com" /></div>
            <div class="field"><label>发件人名称</label><input class="input" name="from_name" value="${esc(email.from_name || '小树守护')}" placeholder="小树守护" /></div>
          </div>
          <div class="inline-actions mt-14">
            <button class="btn btn-primary" type="button" data-act="save">保存配置</button>
            <button class="btn btn-soft" type="button" data-act="test">测试发送</button>
            ${email.updated_at ? '<span class="small muted">最后更新：' + esc(fmtDateTime(email.updated_at)) + '</span>' : ''}
          </div>
        </div>
      </div>`;
    bindActs(host, {
      save: async () => {
        const get = (name) => (host.querySelector(`[name="${name}"]`) || {}).value;
        const payload = {
          host: String(get('host') || '').trim(),
          port: Number(get('port')),
          security: String(get('security') || 'starttls'),
          username: String(get('username') || '').trim(),
          from_email: String(get('from_email') || '').trim(),
          from_name: String(get('from_name') || '').trim() || '小树守护',
        };
        const password = String(get('password') || '');
        if (password) payload.password = password;
        try {
          await app.api.updateEmailSettings(payload);
          toast('SMTP 配置已保存');
          await load();
        } catch (error) {
          toastApiError(error, '保存失败');
        }
      },
      test: () => {
        formModal({
          title: '测试发送',
          subtitle: '使用当前已保存配置发送一封测试邮件',
          bodyHtml: '<div class="form-grid">' + formField({ label: '收件人邮箱', name: 'to', required: true, placeholder: 'you@example.com' }) + '</div>',
          submitText: '发送',
          validate: (values) => (/^\S+@\S+\.\S+$/.test(String(values.to || '').trim()) ? {} : { to: '邮箱格式不正确' }),
          onSubmit: async (values) => {
            try {
              await app.api.testEmailSettings({ to: String(values.to).trim() });
              toast('测试邮件已发送');
            } catch (error) {
              toastApiError(error, '测试发送失败');
            }
            return false;
          },
        });
      },
    });
  }

  bindActs(view.querySelector('.page-head'), { refresh: load });
  await load();
}
