/**
 * errors.js — admin-api 统一错误类型。
 * 响应约定（docs/14 §5）：成功 {ok:true,...}；错误 {ok:false,error:{code,message?},request_id}
 * 5xx 不泄漏堆栈/数据库细节；所有错误由 app.js errorHandler 序列化。
 */

/** 业务错误（可暴露 code/message 给前端）。 */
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

/** 数据库访问错误 → 503 service_unavailable（fail-closed）。 */
export class DbError extends Error {
  constructor(message = 'database_error', options = {}) {
    super(message, { cause: options.cause });
    this.name = 'DbError';
    this.causeCode = options.causeCode ?? null;
    this.isDbError = true;
  }
}

/** 配置错误：启动快速失败，消息只含变量名不含密钥值。 */
export class ConfigError extends Error {
  constructor(issues) {
    super(`invalid configuration: ${issues.join('; ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** 429 登录锁定：带 Retry-After。 */
export function lockedError(retryAfterSeconds) {
  return new AppError(429, 'locked', {
    message: 'too many failed attempts, retry later',
    headers: { 'retry-after': String(Math.max(1, Math.trunc(retryAfterSeconds))) },
  });
}
