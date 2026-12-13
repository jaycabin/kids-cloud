-- 006_telemetry_categories.sql — T58（additive）：telemetry_daily.top_categories + 家长事件已读表
-- 执行顺序：… → 005_ota_appver.sql → 本文件（幂等，只加不删）。

-- 应用分类 Top10 聚合（apps 继续用 004 的 top_apps）
ALTER TABLE telemetry_daily ADD COLUMN IF NOT EXISTS top_categories jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 家长端事件已读（按 event_id 幂等；云端/管理端已读仍用 telemetry_raw.acked_at）
CREATE TABLE IF NOT EXISTS event_acks (
  event_id   text NOT NULL,
  device_id  text NOT NULL,
  user_id    text NOT NULL,
  acked_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS event_acks_user_idx ON event_acks (user_id, acked_at DESC);
