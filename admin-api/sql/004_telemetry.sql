-- 004_telemetry.sql — 遥测/事件/规则（docs/02 v1.8 §7.4、docs/16 §4.3/§4.4；幂等，只加不删）
-- 执行顺序：002_schema.sql → 001_admin.sql → 002_v15.sql → 003_exam.sql → 本文件。
-- 说明：raw 保留 7d / hourly 30d / daily 400d（清理由 ingest-worker/cleanup-retention 执行）；
--       P0 用普通表+ts 索引（分区留 P1：pg_partman/定时分区，接口不变）。

CREATE TABLE IF NOT EXISTS telemetry_raw (
  id          bigserial PRIMARY KEY,
  device_id   text NOT NULL,
  family_id   text,
  kind        text NOT NULL DEFAULT 'telemetry' CHECK (kind IN ('telemetry','event')),
  seq         bigint,
  event_id    text,
  ts          timestamptz NOT NULL,
  event_type  text,
  payload     jsonb NOT NULL,
  acked_at    timestamptz,
  acked_by    bigint,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS telemetry_raw_telemetry_uniq ON telemetry_raw (device_id, seq) WHERE kind = 'telemetry';
CREATE UNIQUE INDEX IF NOT EXISTS telemetry_raw_event_uniq ON telemetry_raw (device_id, event_id) WHERE kind = 'event';
CREATE INDEX IF NOT EXISTS telemetry_raw_device_ts_idx ON telemetry_raw (device_id, ts DESC);
CREATE INDEX IF NOT EXISTS telemetry_raw_event_idx ON telemetry_raw (kind, event_type, ts DESC);
CREATE INDEX IF NOT EXISTS telemetry_raw_ts_idx ON telemetry_raw (ts);

CREATE TABLE IF NOT EXISTS telemetry_hourly (
  device_id        text NOT NULL,
  family_id        text,
  hour_start       timestamptz NOT NULL,
  traffic_rx_bytes bigint NOT NULL DEFAULT 0 CHECK (traffic_rx_bytes >= 0),
  traffic_tx_bytes bigint NOT NULL DEFAULT 0 CHECK (traffic_tx_bytes >= 0),
  online_clients   integer NOT NULL DEFAULT 0,
  event_count      integer NOT NULL DEFAULT 0,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, hour_start)
);
CREATE INDEX IF NOT EXISTS telemetry_hourly_hour_idx ON telemetry_hourly (hour_start DESC);
CREATE INDEX IF NOT EXISTS telemetry_hourly_family_idx ON telemetry_hourly (family_id, hour_start DESC);

CREATE TABLE IF NOT EXISTS telemetry_daily (
  device_id        text NOT NULL,
  family_id        text,
  day              date NOT NULL,
  traffic_rx_bytes bigint NOT NULL DEFAULT 0 CHECK (traffic_rx_bytes >= 0),
  traffic_tx_bytes bigint NOT NULL DEFAULT 0 CHECK (traffic_tx_bytes >= 0),
  online_minutes   integer NOT NULL DEFAULT 0,
  event_count      integer NOT NULL DEFAULT 0,
  top_apps         jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (device_id, day)
);
CREATE INDEX IF NOT EXISTS telemetry_daily_day_idx ON telemetry_daily (day DESC);
CREATE INDEX IF NOT EXISTS telemetry_daily_family_idx ON telemetry_daily (family_id, day DESC);

CREATE TABLE IF NOT EXISTS telemetry_dlq (
  id         bigserial PRIMARY KEY,
  device_id  text,
  topic      text,
  payload    jsonb,
  error      text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telemetry_dlq_created_idx ON telemetry_dlq (created_at DESC);

-- 事件规则（P0 硬编码默认规则；enabled/dedupe 可后台调整，P1 加条件 JSON）
CREATE TABLE IF NOT EXISTS event_rules (
  id                    bigserial PRIMARY KEY,
  type                  text NOT NULL UNIQUE,
  enabled               boolean NOT NULL DEFAULT true,
  level                 text NOT NULL DEFAULT 'info' CHECK (level IN ('info','warning','critical')),
  dedupe_window_seconds integer NOT NULL DEFAULT 300 CHECK (dedupe_window_seconds >= 0),
  notify_mqtt           boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
INSERT INTO event_rules (type, level, dedupe_window_seconds, notify_mqtt) VALUES
  ('night.connect', 'warning', 3600, true),
  ('portal.enter', 'info', 3600, true),
  ('quiz.pass', 'info', 60, true),
  ('quiz.fail', 'warning', 300, true),
  ('device.offline', 'warning', 300, true),
  ('device.online', 'info', 60, false),
  ('fw.update_failed', 'critical', 3600, true)
ON CONFLICT (type) DO NOTHING;
