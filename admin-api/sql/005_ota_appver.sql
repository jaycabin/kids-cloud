-- 005_ota_appver.sql — 命令队列 / OTA 执行 / APP 版本 / 设备 secret_version / 告警类型扩展
-- 执行顺序：… → 003_exam.sql → 004_telemetry.sql → 本文件（幂等，只加不删；生产先备份）。

-- 设备 secret_version（设备 JWT sec_ver 来源；rotate-secret 时递增使旧 token 失效）
ALTER TABLE devices ADD COLUMN IF NOT EXISTS secret_version integer NOT NULL DEFAULT 1;

-- 命令队列（云端→设备；MQTT clean_session=true 不堆积，离线补发靠本表重试）
CREATE TABLE IF NOT EXISTS command_jobs (
  id            text PRIMARY KEY CHECK (id ~ '^[a-f0-9]{8,64}$'),
  caller_type   text NOT NULL CHECK (caller_type IN ('parent','admin','system','service')),
  caller_id     text,
  device_id     text NOT NULL,
  action        text NOT NULL CHECK (action ~ '^[a-z][a-z0-9._-]{0,31}$'),
  params        jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','done','failed','expired','cancelled','offline')),
  mqtt_msg_id   text,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts  integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  next_retry_at timestamptz,
  expires_at    timestamptz NOT NULL,
  result        jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  sent_at       timestamptz,
  result_at     timestamptz
);
CREATE INDEX IF NOT EXISTS command_jobs_pending_idx ON command_jobs (status, next_retry_at) WHERE status IN ('pending','offline');
CREATE INDEX IF NOT EXISTS command_jobs_device_idx ON command_jobs (device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS command_jobs_expiry_idx ON command_jobs (expires_at) WHERE status IN ('pending','sent','offline');

-- OTA 设备级进度（ota_jobs 为批次；本表为 job×device 明细）
CREATE TABLE IF NOT EXISTS ota_devices (
  job_id     bigint NOT NULL REFERENCES ota_jobs(id) ON DELETE CASCADE,
  device_id  text NOT NULL,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','downloading','verifying','installing','reboot','installed','failed','rollback','skipped')),
  progress   integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  error      text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, device_id)
);
CREATE INDEX IF NOT EXISTS ota_devices_status_idx ON ota_devices (job_id, status);

-- OTA 执行器状态 + 固件签名/通道/最低版本
ALTER TABLE ota_jobs ADD COLUMN IF NOT EXISTS executor_state text NOT NULL DEFAULT 'idle';
ALTER TABLE ota_jobs ADD COLUMN IF NOT EXISTS started_at timestamptz;
ALTER TABLE ota_jobs ADD COLUMN IF NOT EXISTS finished_at timestamptz;
ALTER TABLE firmware ADD COLUMN IF NOT EXISTS signature text;
ALTER TABLE firmware ADD COLUMN IF NOT EXISTS min_version text;
ALTER TABLE firmware ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'release';

-- APP 版本（Android APK 托管；公开 API 由 bind-api 提供）
CREATE TABLE IF NOT EXISTS app_versions (
  id               bigserial PRIMARY KEY,
  platform         text NOT NULL DEFAULT 'android' CHECK (platform IN ('android')),
  channel          text NOT NULL DEFAULT 'release' CHECK (channel IN ('release','internal','staging')),
  version_code     integer NOT NULL CHECK (version_code > 0),
  version_name     text NOT NULL CHECK (char_length(version_name) BETWEEN 1 AND 32),
  min_version_code integer NOT NULL DEFAULT 0 CHECK (min_version_code >= 0),
  url              text NOT NULL,
  sha256           text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes       bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  changelog        text NOT NULL DEFAULT '',
  status           text NOT NULL DEFAULT 'gray' CHECK (status IN ('gray','published','archived')),
  gray_percent     integer NOT NULL DEFAULT 100 CHECK (gray_percent BETWEEN 0 AND 100),
  force            boolean NOT NULL DEFAULT false,
  published_at     timestamptz,
  created_by       bigint REFERENCES admins(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, channel, version_code)
);
CREATE INDEX IF NOT EXISTS app_versions_pick_idx ON app_versions (platform, channel, status, version_code DESC);

-- 告警类型扩展 + 去重键/推送标记
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS dedupe_key text;
CREATE INDEX IF NOT EXISTS alerts_dedupe_idx ON alerts (type, dedupe_key) WHERE status = 'open';
ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_type_check;
ALTER TABLE alerts ADD CONSTRAINT alerts_type_check CHECK (type IN (
  'offline','unactivated','service_expiring','service_expired','auth_fail',
  'night_connect','quiz_fail','quiz_pass','fw_failed','device_online'
));
