# 31 · 邮箱认证与 SMTP（v1 契约）

## 目标
- 家长用邮箱 + 密码登录；注册必须邮箱验证码；找回密码用邮箱验证码，成功后旧会话全部失效。
- 商家后台可配置 SMTP（host/port/TLS/账号/密码/发件人），并测试发送；发件人名称“小树守护”。
- 邮件用于：注册验证码、找回密码、后台通知。

## 数据（迁移 010）
```sql
ALTER TABLE parents ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE parents ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS parents_email_lower_uidx ON parents (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_codes (
  id bigserial PRIMARY KEY,
  email text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('register','reset')),
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  consumed_at timestamptz,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_codes_lookup ON email_codes (lower(email), purpose, created_at DESC);

CREATE TABLE IF NOT EXISTS system_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by bigint
);
```
- `parents.user_id` 保持内部 ID；新用户生成 `u_` + 12 hex；邮箱唯一、统一小写。
- SMTP 配置存 `system_settings('smtp')`；password AES-256-GCM 加密，key 来自 `SMTP_CONFIG_KEY`（共享 env，base64 32B）；接口只回 `password_set`，不返回明文。
- 老账号（parenttest）无 email 仍可用 user_id 登录；新用户用邮箱。

## APP API（bind-api）
### POST /api/auth/email-code
body `{email, purpose:'register'|'reset'}`
- email 合法、≤254；purpose 枚举。
- 限流：同邮箱 60s 一次、10 次/小时；同 IP 30 次/小时；DB 计数。
- register：邮箱已存在返回 409 `email_exists`；reset：不泄露存在性，始终 202（仅存在时发信）。
- 未配置 SMTP：503 `email_not_configured`。
- 成功 202 `{ok:true,resend_after:60}`；6 位数字码，10 分钟有效；最多试 5 次；一次消费。
- 邮件主题/正文使用“小树守护”。

### POST /api/auth/register
body `{email, code, password, nickname?}`
- email 未注册；验证码校验（register）；密码 `checkPasswordStrength`（≥10 位且含字母数字）。
- 创建 parents：user_id 生成、email、email_verified_at=now、token_version=1；消费验证码。
- 201 `{token, token_expires_at, user_id, email}`；冲突 409。
- 不再接受 `{user_id,password}` 公开注册。

### POST /api/auth/login
body `{email|user_id, password}`
- 按 email（小写）或 user_id 查找；老账号兼容。
- 响应增加 `email`；其余不变；锁定策略沿用。

### POST /api/auth/password/reset
body `{email, code, new_password}`
- 验证码 reset；密码强度；更新 hash、token_version+1、清锁定、消费码。
- 200 `{ok:true}`；旧 token 全部失效。

### 邮件发送
- nodemailer；SMTP 配置从 system_settings 读取缓存 30s；10s 超时；失败返回 502 `email_send_failed`（验证码仍在，可重试）。
- 发件人：`from_name='小树守护'` + from_email。
- 验证码/找回邮件模板；后台通知可复用 sendMail。

## 商家后台 API（admin-api）
### GET /api/admin/settings/email
- superadmin；返回 `{host,port,security:'tls'|'starttls'|'none',username,from_email,from_name,password_set,updated_at}`。
### PUT /api/admin/settings/email
- superadmin + CSRF；校验 host/port/email；password 可选（空=不修改）；加密存储；审计 `settings.email.update`。
### POST /api/admin/settings/email/test
- superadmin + CSRF；body `{to}`；使用当前配置发测试邮件；未配置 503；失败 502。
- 页面：系统 → 邮件发送；字段；保存/测试；密码掩码；权限不足隐藏。

## 测试
- bind-api：email-code 限流/过期/错误码/一次性；register 成功/邮箱重复/弱密码/已用码；login email 与 legacy；reset 后旧 token 401。
- admin-api：GET/PUT/test 权限、CSRF、密码不泄露、审计。
- 邮件：fake transport 捕获（无 SMTP 时不真发）；配置后用测试收件人真发。
- Android：邮箱注册/登录/找回页面、倒计时、错误提示；JVM/contract。
