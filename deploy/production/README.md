# 生产云固化与运维 Runbook（kids-cloud / 8.213.238.8）

> 生成：2026-12-14（UTC）｜状态：**只读检查 + 交付文件**（本轮未重启/未删除任何生产容器、未改线上 `.env`/密钥/配置、未 commit）。
> 适用：阿里云 ECS `8.213.238.8`（`api.jaynb.com` / `mqtt.jaynb.com` / `admin.jaynb.com`，1Panel v2.6，Docker Compose v5.7.1）。
> 结论：postgres/admin 已在 compose；EMQX、bind-api、status-bridge 是手工容器；nginx api 站点在 1Panel OpenResty；证书续期与备份/监控未闭环。
> **执行检查期间生产发生并发变更**：容器 IP 已漂移（emqx `.2→.4`、bind `.4→.3`、admin `.3→.2`），`admin.jaynb.com` 经 CF 返回挑战 403
> （源站 127.0.0.1:3001=200），磁盘由 96% 恶化到 **99%/576MB**；本目录默认 IP 已按 01:1x 实测值更新，执行前务必复核。

## 0. 先看：生产现状与风险（2026-12-14 只读检查）

| 项 | 事实 | 风险/动作 |
|---|---|---|
| 主机 | 2 vCPU / 1.6G 内存 / 40G 盘 / 8G swap；**检查期间根盘 96%→99%（仅 576MB 可用）** | **立即清盘/扩容（首要阻塞）**；建议升 2C4G（docs/16/25） |
| compose（已固化） | `/opt/1panel/docker/compose/kids-admin/docker-compose.yml`：`kids-admin-postgres`、`kids-admin-api`（项目 kids-admin，网络 `kids_admin_net` 172.21.0.0/16，卷 `kids-admin_kids_admin_pg_data`） | 保持不动；本轮不重建 |
| 手工容器（待固化） | `kids-emqx`（emqx/emqx:5.8.9）、`kids-bind-api`（`kids-cloud/bind-api:test`）、`kids-status-bridge`（node:22-alpine） | 用本目录 `docker-compose.yml` 接管（项目 `kids-edge`，复用现有网络/容器名/端口） |
| bind-api | 网络别名 `bind-api`（EMQX 回调 `http://bind-api:3000/mqtt/auth|acl`）；env：`PG_*`、`DB_APP_PASSWORD`、`API_TOKEN_SECRET`、`INTERNAL_TOKEN`、`EMQX_API_*`、`INGEST_MQTT_PASSWORD`、`MQTT_CALLBACK_ALLOW_CIDR=172.16.0.0/12`、`TRUST_PROXY=127.0.0.1,172.16.0.0/12`；镜像构建自 deepseek-harness 工作区的 `WiFi答题管控/bind-api` | 密钥只在容器 env，需 `extract-env.sh` 提取；镜像标签 `:test` 后续按 commit 重建固定 |
| EMQX | 配置/证书挂自 `kids-admin/emqx-prod.conf`、`emqx-prod-certs/`；data/log 为**匿名卷**（mnesia 有 `emqx@172.21.0.2/.4/.5`，当前 `.4`）；dash/cookie 走 env；无 healthcheck | 迁命名卷；固定 IP `.4` 保持节点名；容器内 1883 给 status-bridge 用（**宿主未发布**，不能直接关） |
| status-bridge | 挂载 `status-bridge.mjs` + **agent 工作区 `ingest-worker/node_modules`**（脆弱）；env：`MQTT_URL=mqtt://kids-emqx:1883`、`MQTT_USERNAME=svc:ingest`、`MQTT_PASSWORD`、`PG*` | 改为服务目录内 `status-bridge/`（脚本+node_modules），不依赖工作区 |
| api 站点 | 1Panel OpenResty（host 网络）：`/opt/1panel/www/conf.d/api.jaynb.com.conf` → `127.0.0.1:3000`；**含 `/firmware/` 静态目录** `/opt/1panel/www/sites/api/firmware/`（现有 `kids-1.3.2-efi.img.gz`）；证书 `/opt/1panel/www/sites/api/ssl/` | 本目录 `nginx/api.jaynb.com.conf` = 现网 + 安全头/HTTP2/80→443；用 `install-api-site.sh` 安装 |
| 证书 | `api.jaynb.com`（SAN 含 `mqtt.jaynb.com`）LE，acme.sh DNS-01（`/root/.acme.sh`，cron 0/6/12/18）；**无 Le_Real/reload hook**，现网证书是手工拷到 1Panel 与 `emqx-prod-certs/`；admin 为独立证书（1Panel） | 续期不会自动生效；用 `scripts/sync-certs.sh` + cron 同步并 reload |
| 备份/监控 | **无 postgres 备份 cron、无监控**；只有 acme cron | 用 `scripts/backup-postgres.sh` + `scripts/check-prod.sh` + cron |
| CF | `api`/`mqtt` 当前**灰云**（DNS 直连 8.213.238.8）；`https://api.jaynb.com/healthz` 200；`http://api…` 404（未加 80 跳转）；无 CF 代理/WAF | 见 §6：短期维持灰云 + 源站加固；回橙云需 WAF skip `/api/*` + real_ip/trust 同步 |
| admin / CF | **实测 `https://admin.jaynb.com/api/admin/health` 返回 403 `cf-mitigated: challenge`**（浏览器 UA 也 403）；源站 `127.0.0.1:3001/api/admin/health` = 200 | 需 Lead 检查 CF 安全规则/Bot 模式或临时灰云；与 api 灰云决策一并处理（本次未改 CF） |
| status-bridge | 日志有周期性 `ECONNREFUSED 172.21.0.2/.4:1883` + `Not authorized` + `connected`（容器重建期间 DNS/IP 漂移）；当前已连接 `svc:test-status-bridge` | 固化后 IP 稳定应消失；若仍 flapping 查 EMQX 认证/`INGEST_MQTT_PASSWORD` 与 bind-api 可用性 |

## 1. 交付文件（都在 `deploy/production/`，均未部署到生产）

| 文件 | 用途 |
|---|---|
| `docker-compose.yml` | **kids-edge** 项目：emqx / bind-api / status-bridge；复用外部 `kids_admin_net`、固定 IP `.4/.3/.5`（执行前复核）、命名卷、healthcheck、日志轮转、mem/cpu 限额；不触碰 postgres/admin；已用生产 `docker compose -f - config -q` 校验通过（dummy env，不落盘） |
| `.env.production.example` | 新 `.env` 的键清单/来源说明（占位符，禁止真实值入库） |
| `emqx/emqx.conf` | 生产 `emqx-prod.conf` 快照（未改监听/认证；1883 为 status-bridge 内部使用） |
| `emqx/certs/README.md` | 证书目录说明（证书由 `sync-certs.sh` 同步，不入库） |
| `status-bridge/status-bridge.mjs`、`package.json` | 生产 bridge 脚本快照 + 精确依赖（mqtt 5.14.1 / pg 8.23.1） |
| `nginx/api.jaynb.com.conf` | 加固版 api 站点（保留 `/firmware/`）；`api.jaynb.com.conf.current` 为切换前快照 |
| `nginx/admin.conf.ref`、`admin-proxy-root.conf.ref` | admin 站点与 `/www/sites/admin/proxy/root.conf` 参考快照（不自动安装） |
| `scripts/extract-env.sh` | 从现网 3 个容器 + `kids-admin/.env` 提取密钥写 600 新 `.env`（不回显值） |
| `scripts/backup-postgres.sh` | pg_dump -Fc + sha256 + `pg_restore --list` 校验 + 14 天保留 + 磁盘保护 |
| `scripts/sync-certs.sh` | acme 证书 → 1Panel/EMQX 证书目录（hash 比对、原子替换、`nginx -t`+reload） |
| `scripts/install-api-site.sh` | 备份→安装 api 站点→`nginx -t`→reload；失败自动回滚 |
| `scripts/check-prod.sh` | 只读巡检（容器/HTTPS/8883 TLS/证书/磁盘/备份/EMQX/DB/bridge 日志） |

## 2. Lead 执行顺序（**低峰窗口**；本轮未执行任何一步）

**Step 0：先腾磁盘（当前 96%，备份/切换前提）**
```bash
df -h /; du -xh --max-depth=1 / 2>/dev/null | sort -h | tail -15
# 安全清理候选（人工确认后再删）：旧日志/旧镜像/旧 admin-web.bak-* / 过期备份/大日志
docker system df; docker image prune -a -f        # 注意：会删除未使用镜像（保留在用 kids-cloud/bind-api:test）
journalctl --disk-usage; journalctl --vacuum-size=200M
# 目标：根盘可用 ≥3GB（备份+切换余量）；扩容 ECS 云盘后：growpart + resize2fs
```
> 不要删 `kids_admin_kids_admin_pg_data`、`kids-edge_emqx_*`、`/opt/1panel/www/sites/api/firmware`、1Panel 站点目录。

**Step 1：部署目录与静态资料（不启停容器）**
```bash
# 仓库里 deploy/production 拷到生产（示例：本仓库 checkout 在 deepseek-harness 工作区）
SRC=<repo>/deploy/production
DEST=/opt/1panel/docker/compose/kids-cloud
mkdir -p "$DEST" && cp -a "$SRC/." "$DEST/" && chmod 700 "$DEST"
# EMQX 证书（现网已有；随 sync-certs 保持一致）
cp -a /opt/1panel/docker/compose/kids-admin/emqx-prod-certs/. "$DEST/emqx/certs/"
chmod 600 "$DEST/emqx/certs/privkey.pem"; chmod 644 "$DEST/emqx/certs/fullchain.pem"
# status-bridge node_modules（优先复用现网 ingest-worker 的，避免联网 npm）
cp -a /opt/1panel/apps/deepseek-harness/deepseek-harness/data/dsh/home/WiFi答题管控/ingest-worker/node_modules "$DEST/status-bridge/node_modules"
# 若无上述目录：cd "$DEST/status-bridge" && npm install --omit=dev --no-audit --no-fund
```

**Step 2：提取密钥到新 `.env`（不打印、不覆盖已有）**
```bash
cd "$DEST"
scripts/extract-env.sh --dry-run                  # 确认 8 个必需项均可取
scripts/extract-env.sh --out "$DEST/.env"         # 600；只输出键名
# 检查：stat -c '%a' .env（应为 600）；docker compose config -q 可校验插值
docker compose config -q
```

**Step 3：先做一次数据库备份（必须）**
```bash
mkdir -p /var/backups/kids-cloud && chmod 700 /var/backups/kids-cloud
scripts/backup-postgres.sh                        # 生成 kids-<ts>.dump + .sha256；校验 --list
scripts/backup-postgres.sh --list
```
恢复步骤（仅在需要时，维护窗口）：先停 `kids-bind-api kids-status-bridge kids-admin-api`（避免写入）→
`docker exec -i kids-admin-postgres pg_restore -U kids -d kids --clean --if-exists --single-transaction < <dump>` →
重启三服务 → `check-prod.sh` + 抽样 API 验证；恢复前先另存当前库。

**Step 4：切换边缘容器（停旧→迁 EMQX 状态→起新；postgres/admin 不动）**
```bash
# 4.0 记录现网（回滚依据）
docker inspect kids-emqx kids-bind-api kids-status-bridge > /root/kids-edge-rollback-$(date +%s).json
docker inspect kids-emqx --format '{{range .Mounts}}{{.Destination}} {{.Name}}{{println}}{{end}}'  # 记下 data/log 匿名卷 ID
# 4.1 停旧容器（保持 postgres/admin 运行）
docker stop kids-status-bridge kids-bind-api kids-emqx
# 4.2 复制 EMQX 匿名卷 → 新命名卷（可跳过=重置 retained/配置；保留需执行）
docker volume create kids-edge_emqx_data kids-edge_emqx_log
OLD_DATA=$(docker inspect kids-emqx --format '{{range .Mounts}}{{if eq .Destination "/opt/emqx/data"}}{{.Name}}{{end}}{{end}}')
OLD_LOG=$(docker inspect kids-emqx --format '{{range .Mounts}}{{if eq .Destination "/opt/emqx/log"}}{{.Name}}{{end}}{{end}}')
docker run --rm -v "$OLD_DATA":/from:ro -v kids-edge_emqx_data:/to node:22-alpine sh -c 'cp -a /from/. /to/'
docker run --rm -v "$OLD_LOG":/from:ro -v kids-edge_emqx_log:/to node:22-alpine sh -c 'cp -a /from/. /to/'
# 4.3 删除旧容器（不加 -v：旧匿名卷保留，供回滚/核对）
docker rm kids-emqx kids-bind-api kids-status-bridge
# 4.4 启动 kids-edge（默认固定 IP：emqx=.4 bind=.3 bridge=.5，与当前实测一致；如已被占/漂移，先复核 docker inspect 再改 .env 或去掉固定 IP）
cd /opt/1panel/docker/compose/kids-cloud && docker compose up -d
docker compose ps                          # 期望 emqx healthy、bind-api healthy、status-bridge running
scripts/check-prod.sh
docker logs --tail 30 kids-status-bridge   # 期望 connected/status 日志；无 error
```
> 若 EMQX 起不来：先看 `docker logs kids-emqx`；网络/别名/证书/节点名问题按 §4 排查。
> **回滚**：`docker compose down`（保留命名卷/外部网络）→ 用 Step 4.0 记录的旧匿名卷与镜像重建旧手工容器（见 §5 Rollback）；或修好前滚。

**Step 5：安装 api 站点配置（含安全头/80→443，保留 `/firmware/`）**
```bash
cd /opt/1panel/docker/compose/kids-cloud
scripts/install-api-site.sh --check       # 先看 diff
scripts/install-api-site.sh --apply       # 自动备份 + nginx -t + reload；失败自动回滚
curl -sS -D - -o /dev/null https://api.jaynb.com/healthz | grep -iE 'HTTP/|strict-transport|x-frame|nosniff'
curl -sS https://api.jaynb.com/healthz; curl -sSI https://api.jaynb.com/firmware/kids-1.3.2-efi.img.gz | head -3
```
> admin 站点（`admin.conf`+`/www/sites/admin/proxy/root.conf`）由 1Panel 管理，仅留快照在 `nginx/*.ref`，本轮不改。

**Step 6：备份 / 证书同步 / 巡检 cron（root）**
```bash
crontab -e
# 每日 03:15 备份；4h 一次证书同步（acme cron 为 0/6/12/18 点）；15min 只读巡检
15 3 * * * /opt/1panel/docker/compose/kids-cloud/scripts/backup-postgres.sh >> /var/backups/kids-cloud/cron.log 2>&1
15 1,7,13,19 * * * /opt/1panel/docker/compose/kids-cloud/scripts/sync-certs.sh >> /var/log/kids-sync-certs.log 2>&1
*/15 * * * * /opt/1panel/docker/compose/kids-cloud/scripts/check-prod.sh >> /var/log/kids-check.log 2>&1
```
> `check-prod.sh` 有 FAIL 时退出 1，请接入告警（邮件/企业微信/webhook；本轮未配置）。日志目录需先 `mkdir -p /var/log && touch` 并确保权限。
> 首次手动各跑一次：`scripts/sync-certs.sh --check`、`scripts/check-prod.sh`。

## 3. 证书续期说明（现状与闭环）

- 现网：`/root/.acme.sh` 的 `api.jaynb.com`（EC-256，SAN=`api.jaynb.com,mqtt.jaynb.com`，DNS-01 Cloudflare）由 cron `0/6/12/18` 续期；当前到期 **2027-03-14**，下次续期 2027-02-12。admin 证书（到期 2027-03-13）为独立证书（1Panel），不在本脚本范围。
- 缺口：acme 配置无 `Le_Real*`/reload hook；`/opt/1panel/www/sites/api/ssl/` 与 EMQX 证书目录是 2026-12-14 手工拷贝；续期后不会自动更新。
- 闭环：`scripts/sync-certs.sh`（cron 每 4h 在 acme 续期后运行）比较 hash → 原子更新 `/opt/1panel/www/sites/api/ssl/{fullchain,privkey}.pem`、`kids-cloud/emqx/certs/`（及旧 `kids-admin/emqx-prod-certs/`）→ `nginx -t` + `nginx -s reload`；EMQX 证书约 120s 自动重载（必要时维护窗口重启 `kids-emqx`）。
- 验证：`scripts/sync-certs.sh --check`（0=一致）；`echo | openssl s_client -connect mqtt.jaynb.com:8883 -servername mqtt.jaynb.com 2>/dev/null | openssl x509 -noout -dates`；`curl -sI https://api.jaynb.com/healthz` 看证书到期。
- 备选：把 `--reloadcmd` 写入 acme（`acme.sh --install-cert ... --reloadcmd`），本脚本已覆盖该能力且无需改 acme 配置。

## 4. 日常运维（检查命令）

```bash
cd /opt/1panel/docker/compose/kids-cloud
scripts/check-prod.sh                 # 只读巡检；FAIL 需处理
docker compose ps; docker compose logs --tail 50 emqx bind-api status-bridge
docker logs --tail 50 kids-admin-api; docker logs --tail 50 kids-emqx
docker exec kids-emqx emqx ctl status; docker exec kids-emqx emqx ctl clients list | head
docker exec kids-admin-postgres psql -U kids -d kids -c 'select count(*) from devices;'   # 只读
```
- 日志：json-file 10m×5（compose 已配）；1Panel nginx 日志在 `/opt/1panel/www/sites/api/log/`。
- 监控最小集：`check-prod.sh`（cron/告警）+ EMQX 客户端数/消息速率（`emqx ctl broker metrics`）+ 磁盘/内存；**告警通道待 Lead 配置**。
- 2C4G：当前 1.6G 内存 + 8G swap；建议扩容到 2C4G（内存上限合计：postgres 384m + admin 192m + emqx 512m + bind 192m + bridge 64m ≈ 1.34G，当前主机余量紧张）。

## 5. 回滚

| 对象 | 操作 |
|---|---|
| 边缘容器 | `cd kids-cloud && docker compose down`（不删命名卷/外部网络）；用旧镜像+旧匿名卷按 `docker inspect` 记录重建手工容器（`docker run` 参数：`kids-emqx` 原镜像/卷/端口/网络；`kids-bind-api` 镜像 `kids-cloud/bind-api:test`、网络别名 `bind-api`、`127.0.0.1:3000:3000`；`kids-status-bridge` node:22-alpine、旧挂载 `kids-admin/status-bridge.mjs`+旧 node_modules）→ `docker start`；或直接沿用旧容器重建前记录 |
| api 站点 | `cp -a /opt/1panel/www/conf.d/api.jaynb.com.conf.bak-<ts> /opt/1panel/www/conf.d/api.jaynb.com.conf && docker exec <OpenResty> nginx -t && docker exec <OpenResty> nginx -s reload`；`nginx/api.jaynb.com.conf.current` 为切换前内容 |
| EMQX 状态 | 旧匿名卷（Step 4.0 记录的 ID）未被删除；新命名卷 `kids-edge_emqx_*` 保留；核对/回退时按卷挂载 |
| 数据库 | 恢复备份（Step 3 流程）；**不要** `docker compose down -v`、不要删 `kids-admin_kids_admin_pg_data` |
| 证书 | 旧证书仍在 1Panel/EMQX 目录；`sync-certs --check` 若漂移先人工比对；acme 旧证书在 `/root/.acme.sh/api.jaynb.com_ecc/` |

## 6. CF 方案：api 灰云 vs 回橙云 + WAF

- **现状**：`api.jaynb.com`/`mqtt.jaynb.com` 均为灰云（DNS 直连 8.213.238.8）；源站 LE 证书有效；`mqtt:8883` 必须保持灰云（TCP/TLS 不走 CF HTTP 代理）；`admin` 由 CF 正常代理。
- **方案 A（推荐短期）：api 保持灰云 + 源站加固**。优点：不触发 CF Bot/挑战（此前橙云 403 的根因）、无 real_ip/TRUST_PROXY 变更风险；缺点：源站 IP 暴露、无 CF WAF/DDoS 层（依赖安全组/1Panel/OpenResty 限流）。动作：按 §2 Step 5 安装 api 站点安全头；确认安全组仅 80/443/8883（+22 受限）；如需限流可在 api 站点加 `limit_req`（先压测）。
- **方案 B（后续）：api 回橙云 + WAF 跳过 API**。前置：①CF 代理 api A 记录（mqtt 保持灰云）；②SSL/TLS=Full(strict)；③WAF 自定义规则（示例表达式）：`(http.host eq "api.jaynb.com" and (starts_with(http.request.uri.path, "/api/") or http.request.uri.path eq "/healthz"))` → Skip → 跳过 `Super Bot Fight Mode / Bot Fight Mode / Managed Challenge / Security Level`（若当前套餐不支持逐项 skip，需升级或仅对非 API 路径挑战）；④关闭该域 Bot Fight Mode/自动挑战；⑤源站恢复 CF 真实 IP：OpenResty 配置 CF `set_real_ip_from`（ips-v4/v6 快照）或保持 nginx `X-Forwarded-For` 语义并确认 bind-api `TRUST_PROXY`（当前 `127.0.0.1,172.16.0.0/12`，橙云后客户端 IP 会变 CF 节点，需加 CF 网段/开启 real_ip，否则限流/审计按 CF IP 计）；⑥验证：`curl -sI https://api.jaynb.com/healthz | grep -i cf-ray`、APP 登录/绑定/设备动作、429/审计日志 IP；保留灰云回退（改 DNS 即可）。
- **决策建议**：本轮先 A（稳定交付）；B 作为独立变更，先小流量验证 `/api/*` 不被挑战再切。CF 权限/套餐由 Lead 确认；WAF 规则未在本轮实测。

## 7. 已知未完成 / 需 Lead 决策

1. **磁盘 96%→99%（仅 576MB）**：首要阻塞；生产仍在写日志/上传，随时写满；未清理/未扩容（本轮只读）。
2. **未执行任何切换/备份/证书同步/nginx 安装**：全部为文件与检查命令；`check-prod.sh`/`backup-postgres.sh`/`sync-certs.sh`/`extract-env.sh` 尚未在生产实跑（本机无 docker/无生产写入权限）。
3. **EMQX 匿名卷迁移**依赖窗口；mnesia 含多个历史节点名（`emqx@172.21.0.2/.4/.5`，当前 `.4`），固定 IP `.4` 降低节点名变化风险；若新起失败可按 §5 回滚。
4. **容器 IP 会随重建漂移**（本轮检查期间已发生 admin/emqx/bind 换 IP，导致 bridge 短暂 ECONNREFUSED）；切换前务必 `docker inspect` 复核并更新 `EMQX_IP/BIND_IP/BRIDGE_IP`，或删除固定 IP（代价：EMQX 节点名可能变）。
4. **bind 镜像 `kids-cloud/bind-api:test`** 构建自 agent 工作区副本；后续需按仓库 commit 重建并固定 tag/digest（本轮未重建，避免影响测试）。
5. **证书自动同步 cron 未安装**；acme.sh 无 reload hook；§3 脚本待安装。
6. **备份未实跑、未做恢复演练**；未接异地/加密副本；备份与 DB 同盘（盘满风险）。
7. **监控告警未接通道**（仅脚本）；CF WAF 方案未实测；admin 站点无 HSTS/安全头（按需另做）。
8. **`/firmware/` 已有 `kids-1.3.2-efi.img.gz`**（另一任务上传，00:48）；安装 api 配置时保留该 location；manifest/签名托管未在本轮范围。
9. **`status-bridge` 走 MQTT 明文 1883（仅 docker 内网）**；后续可切 8883 TLS 后关闭 1883（需同步改 bridge 与环境）。
10. 未 commit（按要求）；全部变更仅在 `deploy/production/` 新文件。


## 2026-12-15 上线记录

- `kids-ingest-worker` 已上线并健康：镜像 `kids-cloud/ingest-worker:test`，网络 `kids_admin_net`，`127.0.0.1:3003/healthz` 返回 `{"ok":true,"mqtt":true}`；消费 telemetry/event/cmd/result、泵送 command_jobs、更新 OTA 进度/告警。
- 实测：APP 家长动作 `app.block` → bind-api 202 → ingest 泵送 → 设备收到 cmd → 设备回 `cmd/result` → `command_jobs` 变 `done`（result code 0）；商家详情可显示“已完成”。
- `ingest-worker` 生产镜像构建修复：`db.js` 的 PGlite 改为测试/本地动态 import，生产镜像不装 devDependencies 也能启动。
- `bind-api` 镜像已按仓库源码重建并原地替换（保留 172.21.0.3 / bind-api 别名）；注册接口已进入镜像，不再依赖容器内热更新；EMQX API key 已同步为新 key。
- 仍待：生产 compose 尚未实际接管（当前 ingest/bind 为 docker run + 手工 env 文件 `/root/kids-ingest.env`、`/root/kids-bind.env`，600）；备份/监控/证书同步未执行；磁盘约 1.5GB。

- `bind-api` 发布器已接线：家长动作 `/api/device/actions` 现在立即 `published:true`（EMQX REST `/api/v5/publish`），不再固定 202 pending；ingest-worker 仍兜底离线/发布失败重试。
- 备份已实跑：`/var/backups/kids-cloud/kids-20261214T205138Z.dump`（120K，pg_restore --list 通过）。
- 证书检查：api 站点与 `kids-admin/emqx-prod-certs` 已最新；新 compose 路径 `kids-cloud/emqx/certs` 尚未创建。

- 2026-12-15 05:40：磁盘清理后可用 3.9GB（90%）；`check-prod` PASS=23/WARN=3/FAIL=0。已清理旧 openclaw compose 备份（815MB）、旧 1Panel 安装目录、旧 btmp 与 journal；保留 app 备份。
