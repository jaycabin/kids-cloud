-- 003_exam.sql — 云端试卷/题库（docs/02 v1.8 §7.4、docs/16 §5.2；只加不删、幂等）
-- 执行顺序：postgres/init/002_schema.sql → admin-api/sql/001_admin.sql → 002_v15.sql → 本文件。
-- 生产迁移：scripts/admin-migrate.sh 已在 002_v15 之后执行本文件（见脚本 2c 步）。
-- 安全：question_bank.answer 与 exam_papers.answers_cipher 仅服务端/管理端；任何下发/导出必须剔除明文答案。

-- 题库：答案仅服务端（管理端 CRUD 可见，设备下发绝不含）
CREATE TABLE IF NOT EXISTS question_bank (
  id               bigserial PRIMARY KEY,
  grade            text NOT NULL CHECK (grade ~ '^[A-Za-z0-9_-]{1,16}$'),
  subject          text NOT NULL CHECK (subject ~ '^[A-Za-z0-9_-]{1,32}$'),
  difficulty       integer NOT NULL DEFAULT 2 CHECK (difficulty BETWEEN 1 AND 5),
  knowledge_points jsonb NOT NULL DEFAULT '[]'::jsonb,
  type             text NOT NULL CHECK (type IN ('single','multi','judge')),
  stem             text NOT NULL CHECK (char_length(stem) BETWEEN 1 AND 2000),
  options          jsonb,
  answer           jsonb NOT NULL,
  explain          text,
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  content_hash     text NOT NULL,
  created_by       bigint REFERENCES admins(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS question_bank_pick_idx ON question_bank (grade, subject, status, difficulty);
CREATE INDEX IF NOT EXISTS question_bank_created_idx ON question_bank (created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS question_bank_content_uniq ON question_bank (grade, subject, content_hash);

-- 试卷模板：总分必须 100、通过线默认 60、时长/冷却/限次；发布/灰度/归档
CREATE TABLE IF NOT EXISTS exam_templates (
  id            bigserial PRIMARY KEY,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  grade         text NOT NULL CHECK (grade ~ '^[A-Za-z0-9_-]{1,16}$'),
  subject       text NOT NULL CHECK (subject ~ '^[A-Za-z0-9_-]{1,32}$'),
  config        jsonb NOT NULL,
  version       integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  gray_percent  integer NOT NULL DEFAULT 100 CHECK (gray_percent BETWEEN 0 AND 100),
  published_at  timestamptz,
  created_by    bigint REFERENCES admins(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS exam_templates_name_version_uniq ON exam_templates (name, version);
CREATE INDEX IF NOT EXISTS exam_templates_pick_idx ON exam_templates (grade, subject, status, published_at DESC);

-- 试卷：下发内容（questions_json 无答案/无解析）+ AES-GCM answers_cipher（随卷下发的加密答案包）
CREATE TABLE IF NOT EXISTS exam_papers (
  id                    bigserial PRIMARY KEY,
  paper_uid             text UNIQUE NOT NULL CHECK (paper_uid ~ '^p_[a-f0-9]{24}$'),
  template_id           bigint NOT NULL REFERENCES exam_templates(id),
  template_version      integer NOT NULL,
  device_id             text NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  family_id             text,
  grade                 text NOT NULL,
  subject               text NOT NULL,
  difficulty            integer,
  seed                  text NOT NULL,
  questions_json        jsonb NOT NULL,
  answers_cipher        jsonb NOT NULL CHECK (answers_cipher ? 'alg' AND answers_cipher ? 'iv' AND answers_cipher ? 'data'),
  answers_key           text NOT NULL, -- 每卷随机 AES-256-GCM key（base64）；仅设备 JWT HTTPS 响应下发，绝不入浏览器/日志/遥测
  total_score           integer NOT NULL DEFAULT 100 CHECK (total_score > 0),
  pass_score            integer NOT NULL DEFAULT 60 CHECK (pass_score BETWEEN 0 AND 100),
  duration_sec          integer NOT NULL DEFAULT 1800 CHECK (duration_sec BETWEEN 60 AND 7200),
  cooldown_minutes      integer NOT NULL DEFAULT 10 CHECK (cooldown_minutes BETWEEN 0 AND 60),
  max_attempts_per_day  integer NOT NULL DEFAULT 3 CHECK (max_attempts_per_day BETWEEN 1 AND 20),
  status                text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued','submitted','expired','void')),
  paper_token_hash      text NOT NULL,
  nonce                 text NOT NULL,
  issued_at             timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,
  submitted_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exam_papers_device_idx ON exam_papers (device_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS exam_papers_status_idx ON exam_papers (status, expires_at);
CREATE INDEX IF NOT EXISTS exam_papers_family_idx ON exam_papers (family_id, issued_at DESC);

-- 兼容修订：已建表的环境补列（幂等）
ALTER TABLE exam_papers ADD COLUMN IF NOT EXISTS answers_key text;
-- 考试记录（路由器本地重算后上报；云端只记录/统计，不重判）
CREATE TABLE IF NOT EXISTS exam_attempts (
  id           bigserial PRIMARY KEY,
  paper_id     bigint NOT NULL UNIQUE REFERENCES exam_papers(id) ON DELETE CASCADE,
  attempt_uid  text UNIQUE,
  device_id    text NOT NULL,
  family_id    text,
  score        integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  passed       boolean NOT NULL,
  answers_hash text,
  duration_ms  integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  source       text NOT NULL DEFAULT 'browser' CHECK (source IN ('browser','router')),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exam_attempts_device_idx ON exam_attempts (device_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS exam_attempts_result_idx ON exam_attempts (passed, submitted_at DESC);
CREATE INDEX IF NOT EXISTS exam_attempts_family_idx ON exam_attempts (family_id, submitted_at DESC);

-- 考试事件（issued/submitted/passed/failed/expired/cooldown_blocked/template_fallback，审计与遥测共用）
CREATE TABLE IF NOT EXISTS exam_events (
  id         bigserial PRIMARY KEY,
  type       text NOT NULL CHECK (type IN ('issued','submitted','passed','failed','expired','cooldown_blocked','max_attempts_blocked','template_fallback')),
  device_id  text NOT NULL,
  paper_id   bigint,
  attempt_id bigint,
  detail     jsonb,
  ts         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exam_events_device_idx ON exam_events (device_id, ts DESC);
CREATE INDEX IF NOT EXISTS exam_events_type_idx ON exam_events (type, ts DESC);
