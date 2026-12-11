export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  ADMIN_KEY?: string;
  BOARD_TITLE?: string;
}

export interface MemberRow {
  id: string;
  name: string;
  role: string;
  color: string;
  token_hash: string;
  expected_email_hash: string | null;
  email_hint: string | null;
  quota_pct: number | null;
  active: number;
  created_at: number;
  last_seen_at: number | null;
  last_coverage_at: number | null;
  last_client_version: string | null;
  last_account_status: string | null;
}

export interface MemberDeviceRow {
  member_id: string;
  device_id: string;
  platform: string | null;
  client_version: string | null;
  first_seen_at: number;
  last_seen_at: number;
  /**
   * When the device last finished a sync that proves its usage is all on the board (the last batch,
   * account not mismatched). 0 = never; NULL only on rows from before the column existed, which fall
   * back to last_seen_at.
   */
  last_coverage_at: number | null;
}

export interface UsageBucketRow {
  member_id: string;
  device_id: string;
  bucket_hour_ms: number;
  source: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  thinking_tokens: number;
  steps: number;
  est_usd: number;
  updated_at: number;
}

export interface MemberQuotaSnapshotRow {
  member_id: string;
  plan_tier: string | null;
  account_label: string | null;
  source: string | null;
  gemini_5h_pct: number | null;
  gemini_5h_reset_at: number | null;
  gemini_weekly_pct: number | null;
  gemini_weekly_reset_at: number | null;
  third_party_5h_pct: number | null;
  third_party_5h_reset_at: number | null;
  third_party_weekly_pct: number | null;
  third_party_weekly_reset_at: number | null;
  // Per-pool observation time: a report that omits a pool keeps that pool's older value AND its older time.
  // NULL on rows written before these columns existed -> fall back to the row-level observed_at.
  gemini_5h_observed_at: number | null;
  gemini_weekly_observed_at: number | null;
  third_party_5h_observed_at: number | null;
  third_party_weekly_observed_at: number | null;
  observed_at: number;
  updated_at: number;
}

export interface QuotaPoolCycleRow {
  pool: string;
  reset_at: number | null;
  /** Remaining % at `baseline_observed_at` (the cycle's baseline reading). */
  start_pct: number;
  remaining_pct: number;
  previous_pct: number | null;
  started_at: number;
  observed_at: number;
  /**
   * Time of the baseline reading: the cycle's first reading, replaced by the first one at/after
   * trackingStartAt when it predates it. Only cycles that began before trackingStartAt use it
   * (their earlier usage was never received); other cycles start from 100%.
   * NULL on rows written before this column existed.
   */
  baseline_observed_at: number | null;
}

export interface WebUserRow {
  id: string;
  username: string;
  password_hash: string;
  role: string;
  member_id: string | null;
  created_at: number;
  updated_at: number;
}

const BOOTSTRAPPED = new WeakSet<D1Database>();

export const INIT_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS members (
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
  )`,
  `CREATE TABLE IF NOT EXISTS member_devices (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    platform TEXT,
    client_version TEXT,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    last_coverage_at INTEGER,
    PRIMARY KEY (member_id, device_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_member_devices_member
    ON member_devices (member_id, last_seen_at DESC)`,
  `CREATE TABLE IF NOT EXISTS usage_buckets (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_buckets_hour ON usage_buckets (bucket_hour_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_buckets_member_hour ON usage_buckets (member_id, bucket_hour_ms)`,
  `CREATE TABLE IF NOT EXISTS member_quota_snapshots (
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
    gemini_5h_observed_at INTEGER,
    gemini_weekly_observed_at INTEGER,
    third_party_5h_observed_at INTEGER,
    third_party_weekly_observed_at INTEGER,
    observed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS quota_pool_cycles (
    pool TEXT PRIMARY KEY,
    reset_at INTEGER,
    start_pct REAL NOT NULL,
    remaining_pct REAL NOT NULL,
    previous_pct REAL,
    started_at INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    baseline_observed_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS web_users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    member_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_rate_limits (
    bucket_key TEXT PRIMARY KEY,
    failures INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS web_tickets (
    ticket_hash TEXT PRIMARY KEY,
    member_id TEXT,
    scope TEXT NOT NULL DEFAULT 'member',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_tickets_expires ON web_tickets (expires_at)`,
  `CREATE TABLE IF NOT EXISTS web_sessions (
    session_hash TEXT PRIMARY KEY,
    user_id TEXT,
    member_id TEXT,
    scope TEXT NOT NULL DEFAULT 'member',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON web_sessions (expires_at)`,
];

export async function ensureSchema(db: D1Database): Promise<void> {
  if (BOOTSTRAPPED.has(db)) return;
  await db.batch(INIT_STATEMENTS.map((sql) => db.prepare(sql)));
  // Idempotent column migrations for existing D1 deployments
  for (const alterSql of [
    "ALTER TABLE web_sessions ADD COLUMN user_id TEXT",
    "ALTER TABLE members ADD COLUMN quota_pct REAL",
    "ALTER TABLE members ADD COLUMN last_coverage_at INTEGER",
    "ALTER TABLE member_quota_snapshots ADD COLUMN gemini_5h_observed_at INTEGER",
    "ALTER TABLE member_quota_snapshots ADD COLUMN gemini_weekly_observed_at INTEGER",
    "ALTER TABLE member_quota_snapshots ADD COLUMN third_party_5h_observed_at INTEGER",
    "ALTER TABLE member_quota_snapshots ADD COLUMN third_party_weekly_observed_at INTEGER",
    "ALTER TABLE quota_pool_cycles ADD COLUMN baseline_observed_at INTEGER",
    "ALTER TABLE member_devices ADD COLUMN last_coverage_at INTEGER",
  ]) {
    try {
      await db.prepare(alterSql).run();
    } catch {
      // Column already exists
    }
  }
  BOOTSTRAPPED.add(db);
}

export async function getBoardTitle(db: D1Database, env: Env): Promise<string> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'boardTitle'")
    .first<{ value: string }>();
  return row?.value?.trim() || env.BOARD_TITLE?.trim() || "Antigravity 家庭组共享看板";
}

/**
 * The effective tracking start: the stored time rounded up to a full hour. Usage arrives in hourly
 * buckets and a bucket is only accepted when its hour starts at/after the cutoff, so a start such as
 * 10:30 really begins at 11:00. Cycle and baseline checks must use that same hour, or a cycle starting
 * at 10:40 would count its drop while its 10:00 bucket is rejected.
 */
export async function getTrackingStartAt(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'trackingStartAt'")
    .first<{ value: string }>();
  if (!row?.value) return null;
  const parsed = Number(row.value);
  const hourMs = 3_600_000;
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed / hourMs) * hourMs : null;
}

export async function deleteSetting(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

export async function setSetting(
  db: D1Database,
  key: string,
  value: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(key, value, now)
    .run();
}

export const MEMBER_PALETTE = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
];
