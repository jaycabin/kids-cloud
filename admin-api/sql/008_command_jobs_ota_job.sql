-- 008_command_jobs_ota_job.sql — OTA 任务归属（N18/N21）：command_jobs 直接关联 ota_jobs。
-- 幂等；不设外键以避免历史行/删除任务阻塞（服务层统一写列）。
ALTER TABLE command_jobs ADD COLUMN IF NOT EXISTS ota_job_id bigint;
CREATE INDEX IF NOT EXISTS command_jobs_ota_job_idx ON command_jobs (ota_job_id) WHERE ota_job_id IS NOT NULL;
