/**
 * index.js — bind-api 组合根 / 入口。
 * 只做真实装配与进程生命周期：加载配置 → 创建 pino logger → 创建 pg Pool 适配器 →
 * 创建 EMQX REST 客户端 → buildApp() 组装 Fastify → 监听端口 → 优雅关闭。
 *
 * 应用装配逻辑与依赖注入在 ./app.js（测试用 PGlite + fastify.inject，不经过本文件）。
 */

import { pathToFileURL } from 'node:url';

import { buildApp, createLogger } from './app.js';
import { createEmqxClient, createEmqxPublisher } from './clients/emqx.js';
import { loadConfig } from './config.js';
import { createDb } from './db.js';

/**
 * 启动服务（监听端口）。导出以便将来被进程管理器/测试以自定义 env 调用。
 * @param {Record<string, string|undefined>} [env]
 */
export async function start(env = process.env) {
  const config = loadConfig(env);
  const logger = createLogger(config);

  // --- 真实依赖装配（测试走 app.js 的注入路径，不会执行到这里）---
  const db = createDb(config, logger); // pg Pool（kids_app 最小权限）
  const emqxClient = createEmqxClient(config.emqx, logger); // EMQX 5 REST（未配置则降级告警）
  // 家长动作立即下发；未配置/发布失败时 command_jobs 仍为 pending，由 ingest-worker 泵送重试。
  const commandPublisher = createEmqxPublisher(config.emqx, logger);
  const app = await buildApp({ config, db, emqxClient, logger, commandPublisher });
  // app.close() → onClose → db.close()（结束连接池）；见 app.js

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ event: 'shutdown', signal }, 'graceful shutdown started');
    try {
      await app.close();
      process.exitCode = 0;
    } catch (error) {
      app.log.error({ event: 'shutdown', err: error && error.name }, 'graceful shutdown failed');
      process.exitCode = 1;
    }
    // 兜底：10s 内仍未退出则强制结束（Docker stop 默认 10s 后 SIGKILL）
    setTimeout(() => process.exit(process.exitCode ?? 0), 10000).unref();
  };

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      void shutdown(signal);
    });
  }
  process.on('unhandledRejection', (error) => {
    app.log.error({ event: 'unhandled_rejection', err: error && error.name }, 'unhandled promise rejection');
  });

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    { event: 'started', host: config.host, port: config.port, version: config.serviceVersion },
    'bind-api listening',
  );
  return app;
}

const isEntrypoint = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isEntrypoint) {
  start().catch((error) => {
    // 启动失败只打印错误消息（配置错误仅含变量名，不含密钥值）
    console.error(`[bind-api] failed to start: ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
}
