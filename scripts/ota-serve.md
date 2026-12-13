# OTA / APK 发布托管：`firmware.` 与 `media.` 子域 + 签名 URL

> 配套：`router-agent/build-image.sh`（manifest/签名）、`scripts/release-manifest.mjs`（发布清单）、
> `.github/workflows/release.yml`（构建/草稿）、`docs/03` §3.6/§10、`docs/09` §3.6。
> 本文是**运维落地说明**，不含真实密钥；示例域名/桶名均为占位符。生产发布链路见 docs/16 §4.7。

## 1. 域名与流量入口

| 域名 | 用途 | 建议 | 缓存 |
|---|---|---|---|
| `firmware.<DOMAIN>` | 固件镜像、`manifest.json`、`*.sig`、`SHA256SUMS`、SBOM | CDN 回源对象存储（阿里 OSS/腾讯 COS/七牛） | 镜像不可变长缓存；manifest 60s |
| `media.<DOMAIN>` | APK/release manifest、题库包、下载页/二维码 | 同上（或静态站点 + CDN） | APK 长缓存；manifest 60s |
| `api.` / `admin.` / `mqtt.` | 既有云接口（不在本文范围） | 见 docs/03 §1 | — |

- DNS：Cloudflare 橙云（代理）或 CDN CNAME；**需 ICP 备案主体**；证书优先复用 `*.<DOMAIN>` 通配符。
- 对象存储桶：**写私有、读经 CDN**；生产发布由 CI/人工用短期凭证上传，仓库不保存对象存储密钥。
- 目录约定（发布清单中的 `url` 均指向不可变文件）：

```
/releases/firmware/<model>/<version>/<image-file>
/releases/firmware/<model>/<version>/manifest.json  (+ .sig / SHA256SUMS / sbom.json)
/releases/app/<channel>/<apk-file>
/releases/content/<type>/<version>/<payload>
/releases/manifest.json                              (release manifest; 短缓存唯一指针)
```

## 2. 签名 URL 方案（推荐顺序）

1. **CDN 私有回源 + 短时签名 URL（首选）**：manifest 里每个 `url` 由发布脚本按对象存储/CDN 规则预签名
   （`Expires` 5–60min，按下载耗时留余量）；manifest 本身也走签名 URL；`cmd` 只传 `manifest_id/version`，
   设备不接收任意 URL（契约 D19/D20）。
2. **CDN 鉴权（URL 鉴权/Referer 白名单）**：包公开读但只允许 CDN 回源；manifest 与镜像均做 Ed25519 签名，
   传输层被劫持也无法安装未签名包（完整性不依赖 CDN 鉴权）。
3. **兜底（无 CDN 的小规模）**：`firmware.`/`media.` 由 nginx 反代对象存储或本地磁盘，仍强制 HTTPS +
   manifest 验签；单机带宽有限，只适合内测。

签名 URL 注意事项：

- 签名参数（`OSSAccessKeyId`/`Signature`/`Expires`、CDN `auth_key` 等）**不得写日志**；nginx access_log 对 `/releases/` 关闭或脱敏 query。
- URL 有效期要覆盖"设备下载+重试"窗口；过期后设备重新拉 manifest 取新 URL（客户端必须支持）。
- 撤回版本：把 `manifest.json` 指针回旧版本即可；旧包保留 ≥5 个版本，不 `rm` 历史对象。
- 发布清单由 `scripts/release-manifest.mjs` 生成/验签；**私钥离线/HSM**，CI 无密钥时产物标记 UNVERIFIED。

## 3. nginx 片段（无 CDN 的小规模反向代理；域名/上游为占位符）

> 本片段**未纳入仓库 `nginx/`（当前 compose 只服务 api/mqtt/admin）**；启用时由运维在 `nginx/conf.d/`
> 增加 server，并由 `docker compose` 挂载证书与配置。生产建议直接用 CDN，不经过本机带宽。

```nginx
# firmware.<DOMAIN> / media.<DOMAIN>：只读、强缓存、禁止目录列表
server {
    listen 443 ssl;
    http2 on;
    server_name firmware.<DOMAIN> media.<DOMAIN>;
    ssl_certificate     /etc/nginx/certs/fullchain.pem;
    ssl_certificate_key /etc/nginx/certs/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy no-referrer always;
    add_header X-Frame-Options DENY always;

    # 反代对象存储/CDN 回源（占位）；也可 root 指向只读发布目录
    location /releases/ {
        proxy_pass https://<OBJECT_STORAGE_OR_CDN_ORIGIN>;
        proxy_set_header Host <OBJECT_STORAGE_HOST>;
        proxy_ssl_server_name on;
        proxy_http_version 1.1;
        proxy_intercept_errors on;
        # 发布物按路径不可变：长缓存；manifest 用临时短缓存（见精确匹配）
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        add_header Accept-Ranges bytes always;
        access_log off;   # 不记录签名 query
        limit_except GET { deny all; }
    }
    location ~ ^/releases/(manifest|firmware/[^/]+/[^/]+/manifest)\.json$ {
        proxy_pass https://<OBJECT_STORAGE_OR_CDN_ORIGIN>;
        proxy_set_header Host <OBJECT_STORAGE_HOST>;
        proxy_ssl_server_name on;
        add_header Cache-Control "no-cache, max-age=60" always;
        access_log off;
        limit_except GET { deny all; }
    }
    location = /healthz { return 200 "ok\n"; add_header Content-Type text/plain; }
}
```
- `/releases/` 只允许 GET/HEAD；manifest 60s 缓存，镜像 immutable；`Accept-Ranges` 支持断点/大文件。
- 若用 CDN，请把上述缓存/只读策略配在 CDN 规则里，而不是 nginx。

## 4. APP 下载页与版本接口

- `media.<DOMAIN>` 提供 `app/download.html`（版本号、大小、sha256、签名证书指纹、更新说明、二维码）与 APK 文件；
- 版本查询：`GET /api/app/version?platform=android&channel=&code=`（契约 §6.5，bind-api/后续实现），
  返回 download_url/sha256/version_code/force_update；
- 下载页只引用 manifest/签名文件，不硬编码版本；APK 正式签名**离线 keystore**，CI 只产出 debug/demo
  （release 正式包在受保护签名环境产出，见 release.yml `sign` job 注释）。

## 5. 上线检查（最小集）

1. `firmware./media.` DNS/证书/备案生效，HTTPS 200；manifest 短缓存、镜像长缓存符合预期；
2. `manifest.json` + `.sig` 可下载，`node scripts/verify-image.mjs --manifest manifest.json --pubkey <pub>` 通过；
3. `scripts/release-manifest.mjs verify --manifest manifest.json --pubkey <pub> --require-signature` 通过；
4. 断网/重试/URL 过期路径符合客户端预期；下载量/404/证书到期有监控告警；
5. 发布与回滚演练：切 manifest 指针 → 设备/APP 拉旧版本 → 回滚指针恢复，全程留审计（admin_audit/变更记录）。
