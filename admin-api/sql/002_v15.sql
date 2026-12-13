-- 002_v15.sql — 商家后台 V1.5 扩展表（契约 docs/15 §1）
-- 执行顺序：postgres/init/002_schema.sql → admin-api/sql/001_admin.sql → 本文件。
-- 幂等：CREATE TABLE/INDEX IF NOT EXISTS + ALTER TABLE ADD COLUMN IF NOT EXISTS；可重复执行。
-- 生产迁移：scripts/admin-migrate.sh 需在 001 之后追加执行本文件（infra 负责；见 admin-api/README.md）。

-- 固件（版本 + 机型唯一；不存二进制，只存元信息/下载 URL 与 sha256 校验）
CREATE TABLE IF NOT EXISTS firmware (
  id            bigserial PRIMARY KEY,
  version       text NOT NULL CHECK (version ~ '^[0-9A-Za-z._-]{1,32}$'),
  model         text NOT NULL DEFAULT 'all',
  size_bytes    bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  url           text,
  release_notes text NOT NULL DEFAULT '',
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  created_by    bigint REFERENCES admins(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version, model)
);
CREATE INDEX IF NOT EXISTS firmware_status_idx ON firmware (status, created_at DESC);
CREATE INDEX IF NOT EXISTS firmware_model_idx ON firmware (model, version);

-- OTA 任务（V1.5 只登记任务，不真正下发；路由器 OTA 未实现，结果由后续接入更新）
CREATE TABLE IF NOT EXISTS ota_jobs (
  id              bigserial PRIMARY KEY,
  firmware_id     bigint NOT NULL REFERENCES firmware(id),
  target_json     jsonb NOT NULL,
  rollout_percent integer NOT NULL DEFAULT 100 CHECK (rollout_percent BETWEEN 1 AND 100),
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','cancelled')),
  stats_json      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by      bigint REFERENCES admins(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ota_jobs_status_idx ON ota_jobs (status, created_at DESC);
CREATE INDEX IF NOT EXISTS ota_jobs_firmware_idx ON ota_jobs (firmware_id);

-- 内容中心（题库 / 应用库 / 模板；payload 为整包 JSON，列表不返回 payload）
CREATE TABLE IF NOT EXISTS content_banks (
  id           bigserial PRIMARY KEY,
  type         text NOT NULL CHECK (type IN ('quiz','app_catalog','template')),
  version      text NOT NULL CHECK (version ~ '^[0-9A-Za-z._-]{1,32}$'),
  payload      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  created_by   bigint REFERENCES admins(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  UNIQUE (type, version)
);
CREATE INDEX IF NOT EXISTS content_banks_status_idx ON content_banks (type, status);
CREATE INDEX IF NOT EXISTS content_banks_created_idx ON content_banks (created_at DESC);

-- 工单（家庭/设备/订单为弱引用，不设 FK：删除实体后工单仍保留）
CREATE TABLE IF NOT EXISTS tickets (
  id          bigserial PRIMARY KEY,
  ticket_no   text UNIQUE NOT NULL,
  family_id   text,
  device_id   text,
  order_id    bigint,
  source      text NOT NULL DEFAULT 'wechat' CHECK (source IN ('xianyu','wechat','phone','other')),
  subject     text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','processing','waiting','resolved','closed')),
  assignee    text,
  created_by  bigint REFERENCES admins(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tickets_status_idx ON tickets (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS tickets_family_idx ON tickets (family_id);
CREATE INDEX IF NOT EXISTS tickets_device_idx ON tickets (device_id);

-- 工单回复（创建工单时第一条 content 也落这里；详情按时间倒序）
CREATE TABLE IF NOT EXISTS ticket_replies (
  id          bigserial PRIMARY KEY,
  ticket_id   bigint NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  operator_id bigint REFERENCES admins(id),
  content     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ticket_replies_ticket_idx ON ticket_replies (ticket_id, created_at DESC, id DESC);

-- 2FA：001 已有 totp_secret（待启用/已启用 secret），V1.5 增加启用标记
ALTER TABLE admins ADD COLUMN IF NOT EXISTS totp_enabled boolean NOT NULL DEFAULT false;
-- 兼容旧数据：V1.0 手工配置了 totp_secret 的账号视为已启用（幂等）
UPDATE admins SET totp_enabled = true WHERE totp_secret IS NOT NULL AND totp_enabled = false;
