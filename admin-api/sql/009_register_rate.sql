-- 009_register_rate.sql — 注册限流持久化（N28）：跨实例/重启共享，每 IP 10 分钟最多 20 次。
CREATE TABLE IF NOT EXISTS register_rate_limits (
  id  bigserial PRIMARY KEY,
  ip  text NOT NULL,
  ts  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS register_rate_ip_ts_idx ON register_rate_limits (ip, ts DESC);
