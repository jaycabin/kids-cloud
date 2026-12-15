-- 010_email_auth.sql — 邮箱认证 + SMTP 配置（docs/31，幂等）
-- 执行顺序：… → 009_register_rate.sql → 本文件。
-- parents.email/email_verified_at；lower(email) 唯一（仅非空）；邮箱验证码；system_settings（SMTP 配置）。

ALTER TABLE parents ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE parents ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS parents_email_lower_uidx ON parents (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_codes (
  id          bigserial PRIMARY KEY,
  email       text NOT NULL,
  purpose     text NOT NULL CHECK (purpose IN ('register','reset')),
  code_hash   text NOT NULL,
  expires_at  timestamptz NOT NULL,
  attempts    int NOT NULL DEFAULT 0,
  consumed_at timestamptz,
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_codes_lookup ON email_codes (lower(email), purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS email_codes_ip_created ON email_codes (ip, created_at DESC);

CREATE TABLE IF NOT EXISTS system_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by bigint
);
