# syntax=docker/dockerfile:1.7
# =============================================================================
# kids-cloud · admin-api（商家后台）+ 同源静态 admin-web（docs/14 §2）
#
# 基础镜像选 node:24-bookworm-slim（glibc）而不是 alpine：
#   - @node-rs/argon2 2.2.2 使用 napi 预编译二进制，官方矩阵以 linux-x64-gnu（glibc）为主；
#     Alpine/musl 需要额外的 @node-rs/argon2-linux-*-musl 可选依赖，未在本仓库验证。
#   - bookworm-slim 自带 glibc 与 ca-certificates，体积可控（配合多阶段只留生产依赖）。
#
# 构建：admin-web 在 admin-api/ 之外，必须作为命名构建上下文 adminweb 传入。
#   compose（生产/推荐，见 docker-compose.yml）：
#     admin.build.context=./admin-api
#     admin.build.additional_contexts={ adminweb: ./admin-web }
#   手工 buildx（在仓库根）：
#     docker buildx build --build-context adminweb=./admin-web \
#       -f admin-api/Dockerfile -t kids-cloud/admin-api:0.1.0 ./admin-api
#
# 运行约束（与 bind-api 一致）：
#   - 非 root（node 用户 uid/gid 1000）、只读根文件系统（/tmp 由 compose tmpfs 提供）
#   - 仅生产依赖（npm ci --omit=dev）：pg 模式不会加载 devDependency PGlite
# =============================================================================

# -----------------------------------------------------------------------------
# 构建层：只装生产依赖（不把 devDependencies / 源码缓存带进运行镜像）
# -----------------------------------------------------------------------------
FROM node:24-bookworm-slim AS deps
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# -----------------------------------------------------------------------------
# 运行层：非 root、只读友好；admin-web 由 compose 的 additional context 静态复制
# -----------------------------------------------------------------------------
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    ADMIN_HOST=0.0.0.0 \
    ADMIN_PORT=3001 \
    ADMIN_STATIC_DIR=/app/admin-web \
    HOME=/tmp \
    NPM_CONFIG_UPDATE_NOTIFIER=false

WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --from=adminweb --chown=node:node . ./admin-web

USER node
EXPOSE 3001

# 健康检查：admin-api 的 /api/admin/health（DB 正常 200；DB 异常 503 → 视为不健康）
# 用 node 自带 fetch，无需在镜像内安装 curl/wget。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3001/api/admin/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "src/index.js"]
