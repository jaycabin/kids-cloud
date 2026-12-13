/**
 * routes/helpers.js — 路由公共工具：zod 校验、分页、请求元信息、CIDR 校验、统一成功响应。
 */

import { isIP } from 'node:net';

import { AppError } from '../errors.js';

/** 分页参数：page>=1，page_size 1..100（默认 20）。 */
export function parsePagination(query = {}) {
  const rawPage = Number(query.page ?? 1);
  const rawSize = Number(query.page_size ?? 20);
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  let pageSize = Number.isInteger(rawSize) && rawSize >= 1 ? rawSize : 20;
  if (pageSize > 100) pageSize = 100;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** zod 校验：失败抛 400 invalid_request（message 只含字段路径与规则，不含值）。 */
export function parseBody(schema, input) {
  const parsed = schema.safeParse(input ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('; ');
    throw new AppError(400, 'invalid_request', { message });
  }
  return parsed.data;
}

/** query 对象（Fastify 已解析为 object）安全取值。 */
export function parseQuery(schema, query) {
  return parseBody(schema, query ?? {});
}

/** 请求来源 IP（信任代理由 config.trustProxy 决定）。 */
export function requestIp(request) {
  return typeof request.ip === 'string' ? request.ip : null;
}

/** 审计操作者信息。 */
export function actor(request) {
  return {
    operatorId: request.admin ? request.admin.id : null,
    operatorName: request.admin ? request.admin.username : null,
    ip: requestIp(request),
  };
}

/** 权限断言（路由内显式调用；与 preHandler 等价但便于组合）。 */
export function assertCan(auth, request, permission) {
  if (!auth.can(request.admin.role, permission)) {
    throw new AppError(403, 'forbidden', { message: `role_${request.admin.role}_lacks_${permission}` });
  }
}

/** normalize 字段：数字字符串转 int，空串→undefined。 */
export function toInt(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  return Number.isInteger(num) ? num : undefined;
}

/** IPv4 CIDR 校验（返回规范字符串或 null）。契约 §5.3 net.whitelist.set 仅要求 IPv4 CIDR。 */
export function parseIpv4Cidr(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value.trim());
  if (!match) return null;
  const address = match.slice(1, 5).join('.');
  if (isIP(address) !== 4) return null;
  const prefix = Number(match[5]);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  return `${address}/${prefix}`;
}

/** 生成订单号：XY{yyyymmdd}{6 位数字}。 */
export function generateOrderNo(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const random = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  return `XY${y}${m}${d}${random}`;
}

/** CSV 单元格转义。 */
export function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}
