/**
 * admin-web · API 客户端（原生 ES module，无依赖）
 *
 * 契约：docs/14-商家后台接口与页面契约.md §5
 * - 同源部署：由 admin-api 托管本目录，所有请求走 /api/admin/*（fetch credentials: same-origin）。
 * - 会话：HttpOnly Cookie（JWT），前端不可读、不落 localStorage / sessionStorage。
 * - CSRF：登录响应 body.csrf 仅保存在内存（模块变量），写请求带 `x-admin-csrf`。
 * - 统一响应：成功 {ok:true,...}；错误 {ok:false,error:{code,message?},request_id}；
 *   分页 {items,total,page,page_size}。
 *
 * 端点（契约 §5，全部为实际请求路径）：
 *   POST   /api/admin/auth/login
 *   POST   /api/admin/auth/logout
 *   GET    /api/admin/auth/me
 *   GET    /api/admin/dashboard
 *   GET    /api/admin/devices
 *   GET    /api/admin/devices/{device_id}
 *   POST   /api/admin/devices/{device_id}/actions
 *   GET    /api/admin/families
 *   GET    /api/admin/families/{user_id}
 *   POST   /api/admin/families/{user_id}/renew
 *   GET    /api/admin/service/expiring
 *   GET    /api/admin/orders
 *   POST   /api/admin/orders
 *   PATCH  /api/admin/orders/{id}
 *   GET    /api/admin/activation-codes
 *   POST   /api/admin/activation-codes/batch
 *   POST   /api/admin/activation-codes/{code}/revoke
 *   GET    /api/admin/activation-codes/export   (text/csv, 走 blob 下载)
 *   GET    /api/admin/alerts
 *   POST   /api/admin/alerts/{id}/ack
 *   GET    /api/admin/audit
 *   GET    /api/admin/operators
 *   POST   /api/admin/operators
 *   PATCH  /api/admin/operators/{id}
 *
 * V1.5（docs/15）新增：
 *   GET    /api/admin/firmware            POST /api/admin/firmware        PATCH /api/admin/firmware/{id}
 *   GET    /api/admin/ota-jobs            POST /api/admin/ota-jobs
 *   GET    /api/admin/ota-jobs/{id}       POST /api/admin/ota-jobs/{id}/cancel
 *   GET    /api/admin/content             POST /api/admin/content         PATCH /api/admin/content/{id}
 *   GET    /api/admin/content/{id}
 *   GET    /api/admin/tickets             POST /api/admin/tickets
 *   GET    /api/admin/tickets/{id}        POST /api/admin/tickets/{id}/replies
 *   PATCH  /api/admin/tickets/{id}
 *   POST   /api/admin/auth/2fa/setup      POST /api/admin/auth/2fa/enable  POST /api/admin/auth/2fa/disable
 *   POST   /api/admin/alerts/refresh

 * V1.8（docs/02 §6.5、README-exam-api.md）新增：
 *   GET    /api/admin/question-bank           POST /api/admin/question-bank
 *   GET    /api/admin/question-bank/{id}      PATCH /api/admin/question-bank/{id}
 *   DELETE /api/admin/question-bank/{id}      POST /api/admin/question-bank/import
 *   GET    /api/admin/exam-templates          POST /api/admin/exam-templates
 *   GET    /api/admin/exam-templates/{id}     PATCH /api/admin/exam-templates/{id}
 *   POST   /api/admin/exam-templates/{id}/publish   POST /api/admin/exam-templates/{id}/gray
 *   POST   /api/admin/exam-templates/{id}/archive
 *   GET    /api/admin/exam-papers             GET /api/admin/exam-papers/{id}
 *   GET    /api/admin/exam-papers/export      GET /api/admin/exam-attempts
 *   GET    /api/admin/exam-attempts/export
 *
 * T50b（README-t50b-api.md）新增：
 *   GET    /api/admin/telemetry/overview     GET /api/admin/telemetry/devices/{device_id}
 *   GET    /api/admin/events                 POST /api/admin/events/{id}/ack
 *   GET    /api/admin/commands               POST /api/admin/commands/{id}/retry
 *   POST   /api/admin/ota-jobs/{id}/execute  POST /api/admin/ota-jobs/{id}/pause
 *   GET    /api/admin/ota-jobs/{id}/progress
 *   GET    /api/admin/app-versions           POST /api/admin/app-versions
 *   PATCH  /api/admin/app-versions/{id}      POST /api/admin/app-versions/{id}/publish
 *   POST   /api/admin/app-versions/{id}/archive
 */

/** 内部 API 前缀：仅用于深层路径拼接，避免静态检查把模板基路径误识别为真实端点。 */
export const API_BASE = '/api/admin';

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

const STATUS_MESSAGES = {
  400: '请求参数有误',
  401: '登录状态已失效',
  403: '没有权限执行该操作',
  404: '资源不存在',
  409: '数据冲突，请刷新后重试',
  429: '操作过于频繁，请稍后再试',
  500: '服务器内部错误',
  502: '网关错误',
  503: '服务暂不可用，请稍后再试',
};

/** 统一的 API 错误：code 来自后端 error.code，可直接展示给运营人员。 */
export class ApiError extends Error {
  constructor({ code, message, status = 0, requestId = null, payload = null } = {}) {
    super(message || code || '请求失败');
    this.name = 'ApiError';
    this.code = code || 'unknown_error';
    this.status = status;
    this.requestId = requestId || null;
    this.payload = payload || null;
  }
}

// ---- 会话态（仅内存）----
let csrfToken = null;
let unauthorizedHandler = null;
let csrfMissingHandler = null;

export function setCsrf(token) {
  csrfToken = typeof token === 'string' && token.length > 0 ? token : null;
}
export function clearCsrf() {
  csrfToken = null;
}
export function hasCsrf() {
  return csrfToken !== null;
}
/** 全局 401 处理（登录态过期）；由 app.js 注册。 */
export function onUnauthorized(handler) {
  unauthorizedHandler = typeof handler === 'function' ? handler : null;
}
/** CSRF 缺失（页面刷新后内存令牌丢失）处理；由 app.js 注册。 */
export function onCsrfMissing(handler) {
  csrfMissingHandler = typeof handler === 'function' ? handler : null;
}

function buildQuery(query) {
  if (!query || typeof query !== 'object') return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

async function readBody(response) {
  if (response.status === 204) return null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }
  const text = await response.text();
  return text.length > 0 ? text : null;
}

function toApiError(response, data) {
  const errorPart = data && typeof data === 'object' && data.error && typeof data.error === 'object' ? data.error : {};
  return new ApiError({
    code: errorPart.code || (typeof data?.error === 'string' ? data.error : `http_${response.status}`),
    message: errorPart.message || STATUS_MESSAGES[response.status] || `请求失败（HTTP ${response.status}）`,
    status: response.status,
    requestId: (data && data.request_id) || response.headers.get('x-request-id'),
    payload: data,
  });
}

/**
 * 发起请求。
 * @param {'GET'|'POST'|'PATCH'|'DELETE'|'PUT'} method
 * @param {string} path 完整路径，如 '/api/admin/devices'
 * @param {{query?:object, body?:unknown, signal?:AbortSignal, csrfOptional?:boolean,
 *          skipUnauthorizedHandler?:boolean}} [options]
 */
export async function request(method, path, options = {}) {
  const upper = String(method || 'GET').toUpperCase();
  const { query, body, signal, csrfOptional = false, skipUnauthorizedHandler = false } = options;
  const headers = { Accept: 'application/json' };
  const isWrite = WRITE_METHODS.has(upper);
  let payload;

  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (isWrite) {
    if (!csrfToken && !csrfOptional) {
      if (csrfMissingHandler) csrfMissingHandler();
      throw new ApiError({
        code: 'csrf_missing',
        message: '页面已刷新，CSRF 令牌仅保存在内存中；请重新登录后再执行写操作。',
      });
    }
    if (csrfToken) headers['x-admin-csrf'] = csrfToken;
  }

  let response;
  try {
    response = await fetch(`${path}${buildQuery(query)}`, {
      method: upper,
      headers,
      body: payload,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    throw new ApiError({ code: 'network_error', message: '网络连接失败，请检查网络后重试' });
  }

  const data = await readBody(response);
  if (!response.ok) {
    const apiError = toApiError(response, data);
    if (response.status === 401 && !skipUnauthorizedHandler && unauthorizedHandler) {
      unauthorizedHandler(apiError);
    }
    throw apiError;
  }
  if (data && typeof data === 'object' && data.ok === false) {
    // 兼容后端以 200 + ok:false 返回错误的实现
    const apiError = toApiError(response, data);
    throw apiError;
  }
  return data ?? { ok: true };
}

function filenameFromDisposition(header) {
  if (!header) return null;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return utf8[1];
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1] : null;
}

/**
 * 下载二进制/CSV（用于激活码导出）。失败时解析 JSON 错误并抛 ApiError。
 * @param {string} path 完整路径
 * @param {{query?:object, filename?:string}} [options]
 */
export async function downloadFile(path, options = {}) {
  const { query, filename } = options;
  let response;
  try {
    response = await fetch(`${path}${buildQuery(query)}`, {
      method: 'GET',
      headers: { Accept: 'text/csv,application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError({ code: 'network_error', message: '网络连接失败，导出失败' });
  }
  if (!response.ok) {
    const data = await readBody(response);
    throw toApiError(response, data);
  }
  const blob = await response.blob();
  const downloadName = filename || filenameFromDisposition(response.headers.get('content-disposition')) || 'export.csv';
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = downloadName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
  return { filename: downloadName, size: blob.size };
}

const enc = encodeURIComponent;

/** API 方法集（路径与契约 §5 一一对应）。 */
export const api = {
  // ---- 5.1 认证 ----
  login(payload) {
    return request('POST', '/api/admin/auth/login', {
      body: payload,
      csrfOptional: true,
      skipUnauthorizedHandler: true,
    });
  },
  logout() {
    return request('POST', '/api/admin/auth/logout', { csrfOptional: true, skipUnauthorizedHandler: true });
  },
  me(options = {}) {
    return request('GET', '/api/admin/auth/me', options);
  },

  // ---- 5.2 仪表盘 ----
  dashboard() {
    return request('GET', '/api/admin/dashboard');
  },

  // ---- 5.3 设备 ----
  devices(params = {}) {
    return request('GET', '/api/admin/devices', { query: params });
  },
  device(deviceId) {
    return request('GET', `/api/admin/devices/${enc(deviceId)}`);
  },
  deviceAction(deviceId, payload) {
    return request('POST', `/api/admin/devices/${enc(deviceId)}/actions`, { body: payload });
  },
  batchDeviceActions(payload) {
    return request('POST', '/api/admin/devices/batch-actions', { body: payload });
  },
  updateDeviceAlias(deviceId, displayName) {
    return request('PATCH', `/api/admin/devices/${enc(deviceId)}`, { body: { display_name: displayName } });
  },

  // ---- 5.4 家庭 / 服务 / 续费 ----
  families(params = {}) {
    return request('GET', '/api/admin/families', { query: params });
  },
  family(userId) {
    return request('GET', `/api/admin/families/${enc(userId)}`);
  },
  renewFamily(userId, payload) {
    return request('POST', `/api/admin/families/${enc(userId)}/renew`, { body: payload });
  },
  serviceExpiring(days = 30, params = {}) {
    return request('GET', '/api/admin/service/expiring', { query: { days, ...params } });
  },

  // ---- 5.5 订单 / 激活码 ----
  orders(params = {}) {
    return request('GET', '/api/admin/orders', { query: params });
  },
  createOrder(payload) {
    return request('POST', '/api/admin/orders', { body: payload });
  },
  patchOrder(id, payload) {
    return request('PATCH', `/api/admin/orders/${enc(id)}`, { body: payload });
  },
  activationCodes(params = {}) {
    return request('GET', '/api/admin/activation-codes', { query: params });
  },
  createActivationCodesBatch(payload) {
    return request('POST', '/api/admin/activation-codes/batch', { body: payload });
  },
  revokeActivationCode(code) {
    return request('POST', `/api/admin/activation-codes/${enc(code)}/revoke`, { body: undefined });
  },
  exportActivationCodes(batch, status) {
    return downloadFile('/api/admin/activation-codes/export', {
      query: { ...(batch ? { batch } : {}), ...(status ? { status } : {}) },
      filename: batch ? `activation-codes-${batch}${status ? `-${status}` : ''}.csv` : 'activation-codes.csv',
    });
  },

  // ---- 5.6 告警 / 审计 / 操作员 ----
  alerts(params = {}) {
    return request('GET', '/api/admin/alerts', { query: params });
  },
  ackAlert(id) {
    return request('POST', `/api/admin/alerts/${enc(id)}/ack`, { body: undefined });
  },
  /** V1.5：手动触发生成告警（service_expiring/service_expired/offline），幂等。 */
  refreshAlerts() {
    return request('POST', '/api/admin/alerts/refresh', {});
  },

  // ---- V1.8 题库（docs/02 §6.5、README-exam-api.md §2）----
  questionBank(params = {}) {
    return request('GET', '/api/admin/question-bank', { query: params });
  },
  question(id) {
    return request('GET', `/api/admin/question-bank/${enc(id)}`);
  },
  createQuestion(payload) {
    return request('POST', '/api/admin/question-bank', { body: payload });
  },
  patchQuestion(id, payload) {
    return request('PATCH', `/api/admin/question-bank/${enc(id)}`, { body: payload });
  },
  deleteQuestion(id) {
    return request('DELETE', `/api/admin/question-bank/${enc(id)}`, {});
  },
  importQuestions(payload) {
    return request('POST', '/api/admin/question-bank/import', { body: payload });
  },

  // ---- V1.8 试卷模板（README-exam-api.md §3）----
  examTemplates(params = {}) {
    return request('GET', '/api/admin/exam-templates', { query: params });
  },
  examTemplate(id) {
    return request('GET', `/api/admin/exam-templates/${enc(id)}`);
  },
  createExamTemplate(payload) {
    return request('POST', '/api/admin/exam-templates', { body: payload });
  },
  patchExamTemplate(id, payload) {
    return request('PATCH', `/api/admin/exam-templates/${enc(id)}`, { body: payload });
  },
  publishExamTemplate(id, payload) {
    return request('POST', `/api/admin/exam-templates/${enc(id)}/publish`, { body: payload });
  },
  setExamTemplateGray(id, payload) {
    return request('POST', `/api/admin/exam-templates/${enc(id)}/gray`, { body: payload });
  },
  archiveExamTemplate(id) {
    return request('POST', `/api/admin/exam-templates/${enc(id)}/archive`, {});
  },

  // ---- V1.8 试卷 / 考试记录（README-exam-api.md §4）----
  examPapers(params = {}) {
    return request('GET', '/api/admin/exam-papers', { query: params });
  },
  examPaper(paperUid) {
    return request('GET', `/api/admin/exam-papers/${enc(paperUid)}`);
  },
  examAttempts(params = {}) {
    return request('GET', '/api/admin/exam-attempts', { query: params });
  },
  exportExamPapers(params = {}) {
    return downloadFile('/api/admin/exam-papers/export', { query: params, filename: 'exam-papers.csv' });
  },
  exportExamAttempts(params = {}) {
    return downloadFile('/api/admin/exam-attempts/export', { query: params, filename: 'exam-attempts.csv' });
  },

  // ---- T50b 遥测看板（README-t50b-api.md §2）----
  telemetryOverview(params = {}) {
    return request('GET', '/api/admin/telemetry/overview', { query: params });
  },
  telemetryDevice(deviceId, params = {}) {
    return request('GET', `${API_BASE}/telemetry/devices/${enc(deviceId)}`, { query: params });
  },

  // ---- T50b 事件中心 ----
  events(params = {}) {
    return request('GET', '/api/admin/events', { query: params });
  },
  ackEvent(id) {
    return request('POST', `/api/admin/events/${enc(id)}/ack`, {});
  },

  // ---- T50b 命令队列 ----
  commands(params = {}) {
    return request('GET', '/api/admin/commands', { query: params });
  },
  retryCommand(id) {
    return request('POST', `/api/admin/commands/${enc(id)}/retry`, {});
  },

  // ---- T50b OTA 执行器 ----
  executeOtaJob(id) {
    return request('POST', `/api/admin/ota-jobs/${enc(id)}/execute`, {});
  },
  pauseOtaJob(id) {
    return request('POST', `/api/admin/ota-jobs/${enc(id)}/pause`, {});
  },
  otaJobProgress(id) {
    return request('GET', `/api/admin/ota-jobs/${enc(id)}/progress`);
  },

  // ---- T50b APP 版本 ----
  appVersions(params = {}) {
    return request('GET', '/api/admin/app-versions', { query: params });
  },
  createAppVersion(payload) {
    return request('POST', '/api/admin/app-versions', { body: payload });
  },
  patchAppVersion(id, payload) {
    return request('PATCH', `/api/admin/app-versions/${enc(id)}`, { body: payload });
  },
  publishAppVersion(id, payload) {
    return request('POST', `/api/admin/app-versions/${enc(id)}/publish`, { body: payload });
  },
  archiveAppVersion(id) {
    return request('POST', `/api/admin/app-versions/${enc(id)}/archive`, {});
  },
  audit(params = {}) {
    return request('GET', '/api/admin/audit', { query: params });
  },
  operators(params = {}) {
    return request('GET', '/api/admin/operators', { query: params });
  },
  createOperator(payload) {
    return request('POST', '/api/admin/operators', { body: payload });
  },
  patchOperator(id, payload) {
    return request('PATCH', `/api/admin/operators/${enc(id)}`, { body: payload });
  },
  resetOperator2fa(id) {
    return request('POST', `/api/admin/operators/${enc(id)}/2fa/reset`, {});
  },

  // ---- 系统：邮件发送（SMTP 配置，docs/31）----
  emailSettings() {
    return request('GET', '/api/admin/settings/email');
  },
  updateEmailSettings(payload) {
    return request('PUT', '/api/admin/settings/email', { body: payload });
  },
  testEmailSettings(payload) {
    return request('POST', '/api/admin/settings/email/test', { body: payload });
  },

  // ---- V1.5 固件 / OTA（docs/15 §2.1）----
  firmware(params = {}) {
    return request('GET', '/api/admin/firmware', { query: params });
  },
  createFirmware(payload) {
    return request('POST', '/api/admin/firmware', { body: payload });
  },
  patchFirmware(id, payload) {
    return request('PATCH', `/api/admin/firmware/${enc(id)}`, { body: payload });
  },
  otaJobs(params = {}) {
    return request('GET', '/api/admin/ota-jobs', { query: params });
  },
  otaJob(id) {
    return request('GET', `/api/admin/ota-jobs/${enc(id)}`);
  },
  createOtaJob(payload) {
    return request('POST', '/api/admin/ota-jobs', { body: payload });
  },
  cancelOtaJob(id) {
    return request('POST', `/api/admin/ota-jobs/${enc(id)}/cancel`, {});
  },

  // ---- V1.5 内容中心（docs/15 §2.2）----
  contents(params = {}) {
    return request('GET', '/api/admin/content', { query: params });
  },
  content(id) {
    return request('GET', `/api/admin/content/${enc(id)}`);
  },
  createContent(payload) {
    return request('POST', '/api/admin/content', { body: payload });
  },
  patchContent(id, payload) {
    return request('PATCH', `/api/admin/content/${enc(id)}`, { body: payload });
  },

  // ---- V1.5 工单（docs/15 §2.3）----
  tickets(params = {}) {
    return request('GET', '/api/admin/tickets', { query: params });
  },
  ticket(id) {
    return request('GET', `/api/admin/tickets/${enc(id)}`);
  },
  createTicket(payload) {
    return request('POST', '/api/admin/tickets', { body: payload });
  },
  replyTicket(id, payload) {
    return request('POST', `/api/admin/tickets/${enc(id)}/replies`, { body: payload });
  },
  patchTicket(id, payload) {
    return request('PATCH', `/api/admin/tickets/${enc(id)}`, { body: payload });
  },

  // ---- V1.5 当前账号 2FA（docs/15 §2.4）----
  setup2fa() {
    return request('POST', '/api/admin/auth/2fa/setup', {});
  },
  enable2fa(payload) {
    return request('POST', '/api/admin/auth/2fa/enable', { body: payload });
  },
  disable2fa(payload) {
    return request('POST', '/api/admin/auth/2fa/disable', { body: payload });
  },
};

export default api;
