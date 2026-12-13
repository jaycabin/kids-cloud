#!/usr/bin/env bash
# =============================================================================
# kids-cloud · postgres 初始化：创建最小权限应用角色 kids_app
#
# 执行时机：仅当数据卷为空时由官方镜像 docker-entrypoint.sh 按文件名字典序
#   依次执行 /docker-entrypoint-initdb.d/*.sh|*.sql —— 即本文件先于
#   002_schema.sql 执行。**已有数据的卷永远不会再执行本目录**（契约 §7 迁移策略），
#   上线后改权限/加角色必须手工 psql 执行（见 docs/03）。
#
# 环境变量（由 compose 传入）：
#   POSTGRES_USER / POSTGRES_DB  —— 超级用户与库名（镜像 entrypoint 已保证存在）
#   DB_APP_PASSWORD              —— kids_app 密码（来自 .env，禁止写死）
#   DB_APP_USER                  —— 角色名，默认 kids_app
#
# 权限设计（契约 §7）：
#   - LOGIN，无 SUPERUSER / CREATEDB / CREATEROLE，无法执行 DDL/CREATE
#   - CONNECT 库、USAGE schema、DML（SELECT/INSERT/UPDATE/DELETE）
#   - sequence: USAGE,SELECT（nextval/currval 需要）
#   - 通过 ALTER DEFAULT PRIVILEGES 覆盖 002 之后才创建的表/序列
#   - 失败即退出（set -euo pipefail + ON_ERROR_STOP），不允许"带病"初始化
# =============================================================================
set -euo pipefail

: "${POSTGRES_USER:?POSTGRES_USER 未设置}"
: "${POSTGRES_DB:?POSTGRES_DB 未设置}"
: "${DB_APP_PASSWORD:?DB_APP_PASSWORD 未设置（init 脚本需要该环境变量，见 .env）}"

APP_ROLE="${DB_APP_USER:-kids_app}"

echo "[001_roles] 开始创建/校正最小权限角色: ${APP_ROLE} (db=${POSTGRES_DB})"

# 用 psql 变量 + format()/gexec 组合，避免 SQL 注入且保持幂等；
# psql 的 :'var' 在字符串字面量之外可用，%I/%L 负责标识符/字面量转义。
psql -v ON_ERROR_STOP=1 \
     --username "${POSTGRES_USER}" \
     --dbname "${POSTGRES_DB}" \
     -v app_role="${APP_ROLE}" \
     -v app_password="${DB_APP_PASSWORD}" \
     -v db_name="${POSTGRES_DB}" <<'EOSQL'
-- 1) 幂等创建角色（仅在不存在时创建）
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'app_role', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_role')
\gexec

-- 2) 已存在时校正密码（保证与 .env 一致；首次初始化路径同样安全）
SELECT format('ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT BYPASSRLS', :'app_role')
\gexec
SELECT format('ALTER ROLE %I WITH PASSWORD %L', :'app_role', :'app_password')
\gexec

-- 3) 库/schema 级权限
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db_name', :'app_role')
\gexec
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'app_role')
\gexec

-- 4) 现有对象权限（首启时为空；手工重跑本脚本时可补齐）
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', :'app_role')
\gexec
SELECT format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', :'app_role')
\gexec

-- 5) 未来对象权限：002_schema.sql 由同一超级用户在本脚本之后创建，
--    默认权限会自动覆盖它建出的表/序列
SELECT format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', :'app_role')
\gexec
SELECT format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', :'app_role')
\gexec

-- 6) 显式撤销 DDL 能力；public schema 不再允许该角色建对象
SELECT format('REVOKE CREATE ON SCHEMA public FROM %I', :'app_role')
\gexec

-- 7) 收紧库连接：默认 PUBLIC 拥有 CONNECT，这里只保留应用角色（超级用户不受限）
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'db_name')
\gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db_name', :'app_role')
\gexec
EOSQL

echo "[001_roles] 完成：${APP_ROLE} 已创建并授予最小权限（DML + sequence，无 DDL）"
