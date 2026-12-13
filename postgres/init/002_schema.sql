CREATE TABLE parents (
  user_id        text PRIMARY KEY CHECK (user_id ~ '^[A-Za-z0-9_-]{3,64}$'),
  password_hash  text NOT NULL,
  token_version  integer NOT NULL DEFAULT 0,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE devices (
  device_id         text PRIMARY KEY CHECK (device_id ~ '^[A-Za-z0-9_-]{3,64}$'),
  secret_hash       text NOT NULL,
  bind_code_hash    text NOT NULL,
  bind_code_version integer NOT NULL DEFAULT 1,
  owner_user        text REFERENCES parents(user_id) ON DELETE SET NULL,
  display_name      text CHECK (display_name IS NULL OR char_length(display_name) <= 64),
  model             text,
  fw_version        text,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  bound_at          timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX devices_owner_idx ON devices (owner_user);

-- MVP 不启用家庭共享；预留给"一台设备多家长"的迁移路径
CREATE TABLE device_members (
  user_id    text NOT NULL REFERENCES parents(user_id) ON DELETE CASCADE,
  device_id  text NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
  role       text NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_id)
);
CREATE UNIQUE INDEX device_members_one_owner ON device_members (device_id) WHERE role = 'owner';

CREATE TABLE auth_failures (
  scope           text NOT NULL CHECK (scope IN ('login','bind','mqtt')),
  subject         text NOT NULL,
  fail_count      integer NOT NULL DEFAULT 0,
  first_failed_at timestamptz NOT NULL DEFAULT now(),
  locked_until    timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, subject)
);
CREATE INDEX auth_failures_locked_idx ON auth_failures (locked_until) WHERE locked_until IS NOT NULL;

CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  ts         timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('parent','device','admin','system')),
  actor_id   text,
  action     text NOT NULL,
  device_id  text,
  result     text NOT NULL,
  ip         inet,
  detail     jsonb
);
CREATE INDEX audit_log_ts_idx ON audit_log (ts DESC);
CREATE INDEX audit_log_actor_idx ON audit_log (actor_type, actor_id, ts DESC);
