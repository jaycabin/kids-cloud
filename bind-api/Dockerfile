# syntax=docker/dockerfile:1
# bind-api: Node 22 Alpine 多阶段构建（契约 §1：容器端口 3000，仅容器网络访问）
# 说明：@node-rs/argon2 通过 napi 预编译产物分发（package-lock 已含 musl 变体），
#      构建阶段不需要编译工具链；npm ci --omit=dev 生产依赖，运行阶段 USER node。

# ---- 阶段 1：安装生产依赖（利用缓存层）----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---- 阶段 2：运行镜像（仅 node_modules + src，无 npm 缓存/构建工具）----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0
WORKDIR /app

# 源码与依赖均归 node 用户，容器内不以 root 运行
COPY --chown=node:node --from=deps /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src

USER node
EXPOSE 3000

# 健康检查：只用 Node 22 内置 fetch（不依赖 wget/curl）；失败非 0 退出码
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "src/index.js"]
