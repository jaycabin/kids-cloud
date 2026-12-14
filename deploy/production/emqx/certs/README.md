# EMQX 生产配置

- `emqx.conf` 是生产 `/opt/1panel/docker/compose/kids-admin/emqx-prod.conf` 的只读快照（2026-12-14）；
  与现网行为一致，未改任何监听/认证参数。
- 敏感项（dashboard 初始密码、node cookie）不在配置内，由 `.env` 注入
  （`EMQX_DASHBOARD__DEFAULT_PASSWORD`、`EMQX_NODE__COOKIE`）。
- 证书目录 `certs/` 不入库：宿主部署目录下放 `fullchain.pem` 与 `privkey.pem`（来自 LE `api.jaynb.com`，
  SAN 含 mqtt），权限 `644`/`600`；由 `scripts/sync-certs.sh` 保持与 1Panel 站点证书同步。
- **已知偏差（不要直接改）**：`listeners.tcp.default.enable = true`（bind 0.0.0.0:1883）是给同网络
  `status-bridge`（`mqtt://kids-emqx:1883`）用的，宿主未发布 1883；后续如把 bridge 切到 8883 TLS，
  可把该 listener 改为 `enable = false`。外部 1883 不可达（`ss -ltnp` 无 1883 映射）。
- EMQX 节点名由容器 IP 生成（mnesia 中有 `emqx@172.21.0.2/.4/.5`）；compose 固定 EMQX 为
  `172.21.0.2` 以稳定节点名，避免重建后匿名/命名卷 mnesia 不匹配（详见 README「EMQX 状态迁移」）。
