-- 007_parents_nickname.sql — 家长自助注册昵称（T-new，additive，幂等）
-- 执行顺序：… → 006_telemetry_categories.sql → 本文件。
-- parents.nickname 可选：注册时 ≤32 字符；仅展示用，不影响身份（user_id 为主键）。

ALTER TABLE parents ADD COLUMN IF NOT EXISTS nickname text
  CHECK (nickname IS NULL OR char_length(nickname) BETWEEN 1 AND 32);
