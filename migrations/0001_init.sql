-- agy-board Cloudflare D1 初始化 Schema
-- 精简纯净架构：仅保留家庭组透明记账、单调只增小时桶与无主号共享池共识，零防作弊包袱、零远程锁号。

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  color TEXT NOT NULL DEFAULT '#3b82f6',
  token_hash TEXT NOT NULL UNIQUE,
  expected_email_hash TEXT,
  email_hint TEXT,
  quota_pct REAL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  last_coverage_at INTEGER,
  last_client_version TEXT,
  last_account_status TEXT DEFAULT 'unknown'
);

CREATE TABLE IF NOT EXISTS member_devices (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT,
  client_version TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_coverage_at INTEGER,
  PRIMARY KEY (member_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_member_devices_member
  ON member_devices (member_id, last_seen_at DESC);

-- 单调只增小时桶：写入时使用 ON CONFLICT DO UPDATE SET col = MAX(usage_buckets.col, excluded.col)
-- 确保成员清理本地旧会话库时绝不冲掉历史统计。
CREATE TABLE IF NOT EXISTS usage_buckets (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  bucket_hour_ms INTEGER NOT NULL,
  source TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_tokens INTEGER NOT NULL DEFAULT 0,
  steps INTEGER NOT NULL DEFAULT 0,
  est_usd REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, device_id, bucket_hour_ms, source, model)
);

CREATE INDEX IF NOT EXISTS idx_usage_buckets_hour
  ON usage_buckets (bucket_hour_ms);

CREATE INDEX IF NOT EXISTS idx_usage_buckets_member_hour
  ON usage_buckets (member_id, bucket_hour_ms);

-- 各已验证家庭组成员最近一次上报的官方 5h / 周剩余额度快照（无主号依赖）
CREATE TABLE IF NOT EXISTS member_quota_snapshots (
  member_id TEXT PRIMARY KEY,
  plan_tier TEXT,
  account_label TEXT,
  source TEXT,
  gemini_5h_pct REAL,
  gemini_5h_reset_at INTEGER,
  gemini_weekly_pct REAL,
  gemini_weekly_reset_at INTEGER,
  third_party_5h_pct REAL,
  third_party_5h_reset_at INTEGER,
  third_party_weekly_pct REAL,
  third_party_weekly_reset_at INTEGER,
  -- 各池各自的观测时间：某次上报缺少某个池时，该池保留旧值和旧时间
  gemini_5h_observed_at INTEGER,
  gemini_weekly_observed_at INTEGER,
  third_party_5h_observed_at INTEGER,
  third_party_weekly_observed_at INTEGER,
  observed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 共享池周期基线记录：按 reset_at (±10 分钟容差) 追踪同一重置周期内的起始余量与最新单调余量，用于计算周期掉点 drop_pct
CREATE TABLE IF NOT EXISTS quota_pool_cycles (
  pool TEXT PRIMARY KEY,
  reset_at INTEGER,
  start_pct REAL NOT NULL,
  remaining_pct REAL NOT NULL,
  previous_pct REAL,
  started_at INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  -- 基线读数时间（start_pct 即该时刻的余量）：周期的首次读数；早于统计起算时间时，换成起算后的首次读数。
  -- 只有始于起算时间之前的周期按它分摊（起算前的用量没有上报），其余周期从 100% 起算
  baseline_observed_at INTEGER
);

-- Web 账号密码认证表（PBKDF2-HMAC-SHA256 + 随机盐）
CREATE TABLE IF NOT EXISTS web_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  member_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Web 登录防暴力破解限流表
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  updated_at INTEGER NOT NULL
);

-- Web 免密登录一次性票据 (`agy-board open`)
CREATE TABLE IF NOT EXISTS web_tickets (
  ticket_hash TEXT PRIMARY KEY,
  member_id TEXT,
  scope TEXT NOT NULL DEFAULT 'member',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_tickets_expires
  ON web_tickets (expires_at);

-- Web HttpOnly 会话 Cookie
CREATE TABLE IF NOT EXISTS web_sessions (
  session_hash TEXT PRIMARY KEY,
  user_id TEXT,
  member_id TEXT,
  scope TEXT NOT NULL DEFAULT 'member',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_sessions_expires
  ON web_sessions (expires_at);
