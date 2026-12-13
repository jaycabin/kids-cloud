-- 001_admin.sql — 商家后台（admin-api）新增表（契约 docs/14 §4）
-- 执行顺序：postgres/init/002_schema.sql（现有 parents/devices 等）→ 本文件。
-- 幂等：全部 CREATE TABLE/INDEX IF NOT EXISTS，可重复执行（生产迁移与测试共用）。
-- 注意：家庭 = parents.user_id；设备 = devices.device_id（同库复用，不复制）。

-- 操作员
CREATE TABLE IF NOT EXISTS admins (
  id              bigserial PRIMARY KEY,
  username        text UNIQUE NOT NULL CHECK (username ~ '^[A-Za-z0-9_.-]{3,32}$'),
  password_hash   text NOT NULL,
  display_name    text NOT NULL DEFAULT '',
  role            text NOT NULL CHECK (role IN ('superadmin','operator','support','tech','viewer')),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  token_version   integer NOT NULL DEFAULT 0,
  totp_secret     text,
  last_login_at   timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- 订单（硬件整机 / 服务费；闲鱼等渠道手工登记）
CREATE TABLE IF NOT EXISTS orders (
  id              bigserial PRIMARY KEY,
  order_no        text UNIQUE NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('hardware','service_fee')),
  buyer_nick      text NOT NULL,
  phone_tail      text CHECK (phone_tail ~ '^[0-9]{4}$'),
  model           text,
  amount_cents    integer NOT NULL CHECK (amount_cents >= 0),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','shipped','activated','paid','cancelled')),
  channel         text NOT NULL DEFAULT 'xianyu',
  family_id       text REFERENCES parents(user_id) ON DELETE SET NULL,
  note            text,
  created_by      bigint REFERENCES admins(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_family_idx ON orders (family_id);
CREATE INDEX IF NOT EXISTS orders_kind_status_idx ON orders (kind, status);
CREATE INDEX IF NOT EXISTS orders_created_idx ON orders (created_at DESC);

-- 激活码（整机出厂或通用；16 位，排除易混字符）
CREATE TABLE IF NOT EXISTS activation_codes (
  code              text PRIMARY KEY CHECK (code ~ '^[A-Z2-9]{16}$'),
  device_id         text REFERENCES devices(device_id) ON DELETE SET NULL,
  batch             text NOT NULL,
  model             text,
  status            text NOT NULL DEFAULT 'unused' CHECK (status IN ('unused','bound','revoked')),
  bound_family_id   text REFERENCES parents(user_id) ON DELETE SET NULL,
  bound_at          timestamptz,
  expires_at        timestamptz,
  created_by        bigint REFERENCES admins(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activation_codes_batch_idx ON activation_codes (batch, status);
CREATE INDEX IF NOT EXISTS activation_codes_device_idx ON activation_codes (device_id);

-- 家庭服务期（家庭 = parents.user_id；不续费仅停云，不删除设备）
CREATE TABLE IF NOT EXISTS families_service (
  family_id          text PRIMARY KEY REFERENCES parents(user_id) ON DELETE CASCADE,
  service_start_at   timestamptz NOT NULL,
  service_expires_at timestamptz NOT NULL,
  last_renewed_at    timestamptz,
  renewal_count      integer NOT NULL DEFAULT 0 CHECK (renewal_count >= 0),
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','grace','expired')),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS families_service_expires_idx ON families_service (service_expires_at);
CREATE INDEX IF NOT EXISTS families_service_status_idx ON families_service (status);

-- 续费记录（人工/闲鱼订单登记）
CREATE TABLE IF NOT EXISTS renewals (
  id            bigserial PRIMARY KEY,
  family_id     text NOT NULL REFERENCES families_service(family_id) ON DELETE CASCADE,
  order_id      bigint REFERENCES orders(id) ON DELETE SET NULL,
  amount_cents  integer NOT NULL DEFAULT 2000 CHECK (amount_cents >= 0),
  period_start  timestamptz NOT NULL,
  period_end    timestamptz NOT NULL,
  paid_at       timestamptz NOT NULL DEFAULT now(),
  operator_id   bigint REFERENCES admins(id) ON DELETE SET NULL,
  note          text
);
CREATE UNIQUE INDEX IF NOT EXISTS renewals_order_unique ON renewals (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS renewals_family_idx ON renewals (family_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS renewals_paid_idx ON renewals (paid_at DESC);

-- 设备管理元信息（在线/心跳/指纹；心跳接口 V1.5 接入，V1 种子/内部接口更新）
CREATE TABLE IF NOT EXISTS devices_admin_meta (
  device_id      text PRIMARY KEY REFERENCES devices(device_id) ON DELETE CASCADE,
  fingerprint    text,
  first_seen_at  timestamptz,
  last_seen_at   timestamptz,
  online         boolean NOT NULL DEFAULT false,
  activated_at   timestamptz,
  notes          text
);
CREATE INDEX IF NOT EXISTS devices_admin_meta_online_idx ON devices_admin_meta (online, last_seen_at DESC);

-- 告警
CREATE TABLE IF NOT EXISTS alerts (
  id          bigserial PRIMARY KEY,
  type        text NOT NULL CHECK (type IN ('offline','unactivated','service_expiring','service_expired','auth_fail')),
  level       text NOT NULL DEFAULT 'info' CHECK (level IN ('info','warning','critical')),
  device_id   text,
  family_id   text,
  payload     jsonb,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acked','closed')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  acked_by    bigint REFERENCES admins(id) ON DELETE SET NULL,
  acked_at    timestamptz
);
CREATE INDEX IF NOT EXISTS alerts_status_idx ON alerts (status, created_at DESC);
CREATE INDEX IF NOT EXISTS alerts_device_idx ON alerts (device_id, created_at DESC);

-- 审计（只读；所有写操作落一条）
CREATE TABLE IF NOT EXISTS admin_audit (
  id            bigserial PRIMARY KEY,
  ts            timestamptz NOT NULL DEFAULT now(),
  operator_id   bigint,
  operator_name text,
  action        text NOT NULL,
  target_type   text,
  target_id     text,
  detail        jsonb,
  ip            inet,
  result        text NOT NULL DEFAULT 'ok'
);
CREATE INDEX IF NOT EXISTS admin_audit_ts_idx ON admin_audit (ts DESC);
CREATE INDEX IF NOT EXISTS admin_audit_action_idx ON admin_audit (action, ts DESC);
CREATE INDEX IF NOT EXISTS admin_audit_operator_idx ON admin_audit (operator_name, ts DESC);
CREATE INDEX IF NOT EXISTS admin_audit_target_idx ON admin_audit (target_type, target_id, ts DESC);
