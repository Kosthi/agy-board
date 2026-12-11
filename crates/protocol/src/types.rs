use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const HOUR_MS: i64 = 3_600_000;
pub const DEFAULT_LOOKBACK_DAYS: u32 = 31;
pub const MAX_BUCKETS_PER_SYNC: usize = 1000;
/// Sentinel threshold (1970-01-02T00:00:00Z): reset timestamps <= this value mean an untouched quota window.
pub const QUOTA_EPOCH_SENTINEL_MS: i64 = 86_400_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HourlyBucket {
    pub hour_ms: i64,
    pub source: String,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub thinking_tokens: u64,
    pub steps: u64,
    pub est_usd: f64,
}

impl HourlyBucket {
    pub fn bucket_key(&self) -> String {
        format!("{}|{}|{}", self.hour_ms, self.source, self.model)
    }

    pub fn fingerprint(&self) -> String {
        format!(
            "{}:{}:{}:{}:{}:{:.4}",
            self.input_tokens,
            self.output_tokens,
            self.cache_read_tokens,
            self.thinking_tokens,
            self.steps,
            self.est_usd
        )
    }

    pub fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_tokens)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindowEntry {
    pub remaining_fraction: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_time: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionQuotaReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_tier: Option<String>,
    pub source: String,
    pub observed_at: i64,
    pub buckets: BTreeMap<String, QuotaWindowEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientMeta {
    pub kind: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountMeta {
    pub email_hash: Option<String>,
    pub source: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRequest {
    pub schema_version: u32,
    pub sync_mode: String,
    pub device_id: String,
    pub client: ClientMeta,
    pub account: AccountMeta,
    pub synced_at: i64,
    pub lookback_days: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription_quota: Option<SubscriptionQuotaReport>,
    pub buckets: Vec<HourlyBucket>,
    /// More requests of this sync follow; the board counts the device as synced only after the last one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub more_batches: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncMemberSummary {
    pub id: String,
    pub name: String,
    pub role: String,
    #[serde(default)]
    pub expected_email_hash: Option<String>,
    #[serde(default)]
    pub account_status: String,
    #[serde(default)]
    pub share_pct: Option<f64>,
    #[serde(default)]
    pub today_tokens: Option<u64>,
    #[serde(default)]
    pub today_usd: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedPoolMemberShare {
    pub member_id: String,
    pub member_name: String,
    pub color: String,
    pub tokens: u64,
    pub est_usd: f64,
    pub usage_share_pct: f64,
    pub attributed_drop_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedPoolStatus {
    pub pool: String,
    pub label: String,
    pub family: String,
    pub window: String,
    pub remaining_pct: Option<f64>,
    pub previous_pct: Option<f64>,
    /// The attributable drop: everything used this cycle, except in a partial cycle (see `partial_cycle`).
    pub drop_pct: Option<f64>,
    /// The cycle began before the board's tracking start: `drop_pct` covers only the drop since
    /// `baseline_observed_at`, the first reading after the start (None until it arrives).
    #[serde(default)]
    pub partial_cycle: bool,
    pub baseline_observed_at: Option<i64>,
    pub reset_at: Option<i64>,
    pub observed_at: Option<i64>,
    #[serde(default)]
    pub member_shares: Vec<SharedPoolMemberShare>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedQuotaOverview {
    pub configured: bool,
    #[serde(default)]
    pub plan_tier: String,
    pub observed_at: Option<i64>,
    #[serde(default)]
    pub pools: Vec<SharedPoolStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResponse {
    pub ok: bool,
    pub accepted_buckets: usize,
    #[serde(default)]
    pub paused_by_account_mismatch: bool,
    #[serde(default)]
    pub quota_updated: bool,
    pub synced_at: i64,
    #[serde(default)]
    pub sync_interval_seconds: Option<u64>,
    #[serde(default)]
    pub board_title: Option<String>,
    #[serde(default)]
    pub member: Option<SyncMemberSummary>,
    #[serde(default)]
    pub shared_quota: Option<SharedQuotaOverview>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthMeResponse {
    pub authenticated: bool,
    pub scope: String,
    #[serde(default)]
    pub member_id: Option<String>,
    #[serde(default)]
    pub member_name: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub expected_email_hash: Option<String>,
    #[serde(default)]
    pub board_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemberRequest {
    pub name: String,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_email_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedMemberInfo {
    pub id: String,
    pub name: String,
    pub role: String,
    pub color: String,
    #[serde(default)]
    pub expected_email_hash: Option<String>,
    #[serde(default)]
    pub email_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemberResponse {
    pub ok: bool,
    pub member: CreatedMemberInfo,
    pub token: String,
    pub invite_uri: String,
    #[serde(default)]
    pub board_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketRequest {
    pub ttl_sec: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketResponse {
    pub ok: bool,
    pub ticket: String,
    pub scope: String,
    pub expires_in_sec: u64,
    pub enter_url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardMemberRow {
    pub id: String,
    pub name: String,
    pub role: String,
    pub color: String,
    #[serde(default)]
    pub email_hint: Option<String>,
    #[serde(default)]
    pub account_status: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub last_seen_at: Option<i64>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub thinking_tokens: u64,
    pub total_tokens: u64,
    pub steps: u64,
    pub est_usd: f64,
    pub share_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardSummaryStats {
    pub member_count: usize,
    pub online_count: usize,
    pub total_tokens: u64,
    pub total_steps: u64,
    pub total_usd: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardSummaryResponse {
    pub ok: bool,
    pub board_title: String,
    pub period: String,
    pub generated_at: i64,
    pub summary: BoardSummaryStats,
    pub shared_quota: SharedQuotaOverview,
    pub members: Vec<BoardMemberRow>,
}

pub fn to_hour_bucket_ms(ts_ms: i64) -> i64 {
    ts_ms.div_euclid(HOUR_MS) * HOUR_MS
}

pub fn normalize_email(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let (local, domain) = trimmed.split_once('@')?;
    if local.is_empty() || domain.is_empty() || domain.contains('@') || !domain.contains('.') {
        return None;
    }
    if domain.starts_with('.') || domain.ends_with('.') {
        return None;
    }
    Some(trimmed)
}

pub fn is_sha256_hex(val: &str) -> bool {
    let s = val.trim();
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn normalize_sha256_hex(val: &str) -> Option<String> {
    let s = val.trim().to_ascii_lowercase();
    if is_sha256_hex(&s) { Some(s) } else { None }
}

pub fn sha256_hex_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn hash_email_sha256(raw_email: &str) -> Option<String> {
    let clean = normalize_email(raw_email)?;
    Some(sha256_hex_bytes(clean.as_bytes()))
}

pub fn mask_email_hint(raw_email: &str) -> Option<String> {
    let clean = normalize_email(raw_email)?;
    let (local, domain) = clean.split_once('@')?;
    let chars: Vec<char> = local.chars().collect();
    let masked = match chars.len() {
        0 | 1 => format!("***@{domain}"),
        2 => format!("{}***@{domain}", chars[0]),
        _ => format!("{}{}***@{domain}", chars[0], chars[1]),
    };
    Some(masked)
}

/// Non-reversible sentinel hash reported when a member switches to an unrelated personal account,
/// allowing the server to display `mismatch` without exposing the personal account's email hash.
pub fn mismatch_sentinel_hash(expected_email_hash: &str) -> Option<String> {
    let clean = normalize_sha256_hex(expected_email_hash)?;
    Some(sha256_hex_bytes(
        format!("agy-board-mismatch:{clean}").as_bytes(),
    ))
}
