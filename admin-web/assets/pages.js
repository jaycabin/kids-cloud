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

import { ApiError, api } from './api.js?v=1.5.0';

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

/** 剩余天数（向上取整，负数=已过期）。 */
export function daysLeft(value) {
  const ts = toTs(value);
  if (ts === null) return null;
  return Math.ceil((ts - Date.now()) / DAY_MS);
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
  return result === 'ok' ? badge('成功', 'success') : badge(result || '异常', 'danger');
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
// 2.3 设备列表（#/devices）
// ---------------------------------------------------------------------------
export async function renderDevices(app) {
  const view = mountView(app);
  const state = { q: '', status: 'all', online: '', page: 1, pageSize: 20 };

  view.innerHTML = `${pageHead('设备管理', '按设备编号 / 家庭搜索，查看在线与授权状态，执行远程动作')}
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

    list.innerHTML = `<div class="card">${dataTable({
      columns: [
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
];

/** 契约 §3.3：明确不支持的动作，不允许伪造成功。 */
export const UNSUPPORTED_ACTIONS = [
  { label: '远程重启', icon: 'refresh' },
  { label: '重发配置', icon: 'server' },
  { label: 'OTA 下发', icon: 'download' },
];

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
    <div class="kv-item"><div class="kv-label">显示名称</div><div class="kv-value">${esc(device.display_name || '—')}</div></div>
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
          { label: '动作', render: (row) => `<span class="mono small">${esc(row.action || '—')}</span>` },
          { label: '操作员', render: (row) => esc(row.operator_name || row.operator || '—') },
          { label: '结果', render: (row) => auditResultBadge(row.result || 'ok') },
        ],
        rows: recentActions.slice(0, 6),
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
      return errors;
    },
    onSubmit: async (values) => {
      const params = {};
      if (action.minutes) params.minutes = Number(values.minutes);
      if (action.cidr) params.cidr = String(values.cidr).trim();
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
            app.can('codes:write') && row.status !== 'revoked'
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
    export: () => exportCodes(app, state.batch),
    refresh: () => load(),
  });
  bindActs(view.querySelector('.toolbar'), { refresh: load, reset: resetFilters });

  await load();
}

async function exportCodes(app, batch) {
  try {
    const result = await app.api.exportActivationCodes(batch || undefined);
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
          render: (row) =>
            badge(
              row.days_left === undefined || row.days_left === null ? daysLeftText(row.service_expires_at) : `剩余 ${row.days_left} 天`,
              daysLeftTone(row.service_expires_at),
            ),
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
        { label: '最后登录', render: (row) => fmtDateTime(row.last_login_at) },
        { label: '创建时间', render: (row) => fmtDateTime(row.created_at) },
        {
          label: '',
          class: 'actions',
          render: (row) => {
            const isSelf = row.username === app.profile.username;
            return `<button class="btn btn-ghost btn-sm" type="button" data-act="edit" data-id="${esc(row.id)}">编辑</button>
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
      ${formField({ label: '用户名', name: 'username', required: true, placeholder: '3-32 位字母/数字/_/./-' })}
      ${formField({ label: '初始密码', name: 'password', type: 'password', required: true, placeholder: '至少 8 位' })}
      ${formField({ label: '显示名称', name: 'display_name', placeholder: '如 客服小林' })}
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
      ${formField({ label: '角色', name: 'role', type: 'select', value: operator.role, options: OPERATOR_ROLE_OPTIONS })}
      ${formField({ label: '状态', name: 'status', type: 'select', value: operator.status, options: [{ value: 'active', label: '正常' }, { value: 'disabled', label: '停用' }] })}
      ${formField({ label: '显示名称', name: 'display_name', value: operator.display_name || '', placeholder: '留空表示不修改' })}
      ${formField({ label: '重置密码', name: 'password', type: 'password', placeholder: '留空表示不修改；填写则至少 8 位', span2: true })}
    </div>`,
    submitText: '保存修改',
    validate: (values) => {
      const errors = {};
      const password = String(values.password || '');
      if (password && password.length < 8) errors.password = '密码至少 8 位';
      if (isSelf && values.status === 'disabled') errors.status = '不能停用当前登录账号';
      return errors;
    },
    onSubmit: async (values) => {
      const payload = {};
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
      toast('操作员已更新');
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
  dashboard: renderDashboard,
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
    '固件 / OTA',
    '固件版本登记与 OTA 任务下发（V1.5 仅登记任务，路由器 OTA 未实现，不会真实下发）',
    `${canWriteFw ? `<button class="btn btn-primary btn-sm" type="button" data-act="create-firmware">${icon('plus', 14)}新建固件</button>` : ''}
     ${canWriteOta ? `<button class="btn btn-soft btn-sm" type="button" data-act="create-ota">${icon('chip', 14)}创建 OTA 任务</button>` : ''}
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
    </div>`,
    submitText: '创建任务',
    onMount: ({ form }) => {
      const typeSelect = form.querySelector('[name="target_type"]');
      const modelField = form.querySelector('#f-model');
      const deviceField = form.querySelector('#f-device_ids');
      const sync = () => {
        const type = typeSelect.value;
        if (modelField) modelField.closest('.field').style.display = type === 'model' ? '' : 'none';
        if (deviceField) deviceField.closest('.field').style.display = type === 'devices' ? '' : 'none';
      };
      typeSelect.addEventListener('change', sync);
      sync();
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

function openCreateTicketModal(app, onDone) {
  if (!app.can('tickets:write')) {
    toast('当前账号无权新建工单', { type: 'error', code: 'forbidden' });
    return;
  }
  return formModal({
    title: '新建工单',
    subtitle: '首条内容会作为工单的第一条回复；工单号由后端生成 TK{yyyymmdd}{4 位}',
    size: 'lg',
    bodyHtml: `<div class="form-grid">
      ${formField({ label: '来源', name: 'source', type: 'select', value: 'wechat', options: TICKET_SOURCE_OPTIONS, required: true })}
      ${formField({ label: '主题', name: 'subject', required: true, placeholder: '一句话描述客户问题', max: 120 })}
      ${formField({ label: '家庭账号', name: 'family_id', placeholder: '选填，如 u10001' })}
      ${formField({ label: '设备 ID', name: 'device_id', placeholder: '选填，如 KIDS-TEST01' })}
      ${formField({ label: '订单 ID', name: 'order_id', type: 'number', placeholder: '选填，数字 ID', min: 1 })}
      ${formField({ label: '处理人', name: 'assignee', placeholder: '选填；也可创建后再分配' })}
      ${formField({ label: '客户问题内容', name: 'content', type: 'textarea', required: true, placeholder: '记录客户原话/现象/已做排查', span2: true })}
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
