/**
 * static.js — 同源静态托管 admin-web（SPA；hash 路由，未知路径回退 index.html）。
 * 无 @fastify/static 依赖：手写只读文件服务，防目录穿越；admin-web 缺失时 API 仍可用（503 文本提示）。
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
});

function contentTypeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * 在 app 上注册静态路由（必须在 API 路由之后调用；`/*` 兜底不覆盖具体路由）。
 * @param {import('fastify').FastifyInstance} app
 * @param {{dir: string, logger: object}} options
 */
export function registerStatic(app, { dir, logger }) {
  const root = path.resolve(dir);
  const available = existsSync(root) && statSync(root).isDirectory();
  if (!available) {
    logger.warn(
      { event: 'admin_web_missing', dir: root },
      'admin-web 静态目录不存在（前端未构建/路径错误）：API 正常，页面请求返回 503 提示',
    );
  }

  async function serve(request, reply) {
    if (request.url.startsWith('/api/') || request.url === '/healthz') {
      return reply.code(404).send({ ok: false, error: { code: 'not_found' }, request_id: request.id });
    }
    if (!available) {
      return reply.code(503).type('text/plain; charset=utf-8').send('admin-web not built (静态目录不存在)');
    }
    let pathname = '/';
    try {
      pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    } catch {
      pathname = '/';
    }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    let filePath = path.resolve(root, relative);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
      return reply.code(403).type('text/plain; charset=utf-8').send('forbidden');
    }
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = path.join(root, 'index.html'); // SPA fallback
    }
    if (!existsSync(filePath)) {
      return reply.code(404).type('text/plain; charset=utf-8').send('not found');
    }
    reply.header('cache-control', filePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600');
    return reply.type(contentTypeFor(filePath)).send(createReadStream(filePath));
  }

  // exposeHeadRoutes=false（app.js）：显式注册 GET + HEAD，避免 Fastify 自动 HEAD 造成重复路由
  app.get('/*', serve);
  app.head('/*', serve);
}
