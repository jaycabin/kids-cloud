/**
 * errors.js — 统一错误类型与 HTTP 错误响应约定（契约 §6.1）。
 * 错误响应固定形状：{"error":"snake_case_code","message":"可选","request_id":"..."}
 * 5xx 永不返回堆栈/数据库细节；日志中也禁止出现密码/token 明文。
 */

/** 业务/协议错误：由 index.js 的 errorHandler 统一序列化。 */
export class AppError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} code snake_case 错误码
   * @param {{message?: string, headers?: Record<string,string>, cause?: unknown}} [options]
   */
  constructor(statusCode, code, options = {}) {
    super(options.message ?? code, { cause: options.cause });
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.headers = options.headers ?? null;
    this.expose = statusCode < 500;
  }
}

/** 数据库访问错误（连接失败/超时/SQL 错误）→ 503 service_unavailable（fail-closed）。 */
export class DbError extends Error {
  constructor(message = 'database_error', options = {}) {
    super(message, { cause: options.cause });
    this.name = 'DbError';
    this.causeCode = options.causeCode ?? null;
    this.isDbError = true;
  }
}

/** 启动期配置错误：进程快速失败，不打印任何密钥值。 */
export class ConfigError extends Error {
  constructor(issues) {
    super(`invalid configuration: ${issues.join('; ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** 429 locked：必须携带 Retry-After（契约 §6.2 P1/P5）。 */
export function lockedError(retryAfterSeconds) {
  return new AppError(429, 'locked', {
    message: 'too many failed attempts, retry later',
    headers: { 'retry-after': String(Math.max(1, Math.trunc(retryAfterSeconds))) },
  });
}
