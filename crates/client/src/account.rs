/// Privacy-preserving active account hash detection & Excluded Watermark Ledger.
///
/// COMPLIANCE INVARIANTS:
/// - NEVER touches OS Keychains (`security`, `secret-tool`, `CredReadW`).
/// - NEVER reads or parses any Google OAuth token files or JWTs.
/// - NEVER transmits or persists plaintext email addresses (only `SHA-256(lowercase(email))` + masked hint).
/// - Reads ONLY:
///   1. Antigravity Desktop `app_storage.json` (`agy.onboarding.lastLoginUsername`)
///   2. Antigravity IDE `state.vscdb` (`ItemTable` -> `antigravityAuthStatus`)
///   3. Passive Hook / `statusLine` active-account hash cache (`~/.config/agy-board/active-account.json`)
use crate::config::{active_account_path, read_json_opt, write_json_atomic};
use agy_board_protocol::{
    HourlyBucket, estimate_usage_usd, hash_email_sha256, mask_email_hint, normalize_email,
    normalize_sha256_hex,
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

const ACTIVE_CACHE_TTL_MS: i64 = 24 * 3_600_000;
const LEDGER_RETENTION_MS: i64 = 35 * 24 * 3_600_000;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedAccountEntry {
    pub email_hash: String,
    #[serde(default)]
    pub masked_email: String,
    pub source: String,
    pub observed_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAccountCacheFile {
    #[serde(default)]
    pub any: Option<CachedAccountEntry>,
    #[serde(default)]
    pub desktop: Option<CachedAccountEntry>,
    #[serde(default)]
    pub cli: Option<CachedAccountEntry>,
}

#[derive(Debug, Clone, Default)]
pub struct DetectedAccount {
    pub email_hash: Option<String>,
    pub masked_email: Option<String>,
    pub source: String,
    pub desktop_hash: Option<String>,
    pub cli_hash: Option<String>,
}

pub fn record_active_account_from_email(
    home: &Path,
    raw_email: &str,
    slot: &str,
    source: &str,
    now_ms: i64,
) -> Option<(String, String)> {
    let email_hash = hash_email_sha256(raw_email)?;
    let masked = mask_email_hint(raw_email).unwrap_or_default();
    let path = active_account_path(home);
    let mut cache: ActiveAccountCacheFile = read_json_opt(&path).unwrap_or_default();
    let entry = CachedAccountEntry {
        email_hash: email_hash.clone(),
        masked_email: masked.clone(),
        source: source.to_string(),
        observed_at: now_ms,
    };
    cache.any = Some(entry.clone());
    match slot {
        "desktop" => cache.desktop = Some(entry),
        "cli" => cache.cli = Some(entry),
        _ => {}
    }
    let _ = write_json_atomic(&path, &cache);
    Some((email_hash, masked))
}

pub fn extract_email_from_hook_json(payload: &serde_json::Value) -> Option<String> {
    let candidates = [
        payload.get("email").and_then(|v| v.as_str()),
        payload.get("user_email").and_then(|v| v.as_str()),
        payload.get("userEmail").and_then(|v| v.as_str()),
        payload
            .get("account")
            .and_then(|a| a.get("email"))
            .and_then(|v| v.as_str()),
        payload
            .get("user")
            .and_then(|u| u.get("email"))
            .and_then(|v| v.as_str()),
    ];
    candidates.into_iter().flatten().find_map(normalize_email)
}

fn desktop_app_storage_paths(home: &Path) -> Vec<PathBuf> {
    if cfg!(target_os = "macos") {
        vec![
            home.join("Library")
                .join("Application Support")
                .join("Antigravity")
                .join("app_storage.json"),
        ]
    } else if cfg!(target_os = "windows") {
        let mut out = Vec::new();
        if let Ok(appdata) = env::var("APPDATA") {
            out.push(PathBuf::from(appdata).join("Antigravity").join("app_storage.json"));
        }
        out.push(
            home.join("AppData")
                .join("Roaming")
                .join("Antigravity")
                .join("app_storage.json"),
        );
        out.push(
            home.join("AppData")
                .join("Local")
                .join("Antigravity")
                .join("app_storage.json"),
        );
        out
    } else {
        let xdg = env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        vec![xdg.join("Antigravity").join("app_storage.json")]
    }
}

fn ide_state_db_paths(home: &Path) -> Vec<PathBuf> {
    if cfg!(target_os = "macos") {
        vec![
            home.join("Library")
                .join("Application Support")
                .join("Antigravity")
                .join("User")
                .join("globalStorage")
                .join("state.vscdb"),
        ]
    } else if cfg!(target_os = "windows") {
        let base = env::var("APPDATA")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        vec![
            base.join("Antigravity")
                .join("User")
                .join("globalStorage")
                .join("state.vscdb"),
        ]
    } else {
        let xdg = env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        vec![
            xdg.join("Antigravity")
                .join("User")
                .join("globalStorage")
                .join("state.vscdb"),
        ]
    }
}

fn read_email_from_app_storage(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    let val: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let candidates = [
        val.get("agy.onboarding.lastLoginUsername")
            .and_then(|v| v.as_str()),
        val.get("agy.auth.email").and_then(|v| v.as_str()),
        val.get("email").and_then(|v| v.as_str()),
        val.get("userEmail").and_then(|v| v.as_str()),
        val.get("account")
            .and_then(|a| a.get("email"))
            .and_then(|v| v.as_str()),
    ];
    candidates.into_iter().flatten().find_map(normalize_email)
}

fn read_email_from_state_vscdb(path: &Path) -> Option<String> {
    if !path.exists() {
        return None;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags).ok()?;
    let _ = conn.execute_batch("PRAGMA busy_timeout = 50;");
    let raw: String = conn
        .query_row(
            "SELECT value FROM ItemTable WHERE key = 'antigravityAuthStatus'",
            [],
            |row| row.get(0),
        )
        .ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let candidates = [
        parsed.get("email").and_then(|v| v.as_str()),
        parsed
            .get("account")
            .and_then(|a| a.get("email"))
            .and_then(|v| v.as_str()),
    ];
    candidates.into_iter().flatten().find_map(normalize_email)
}

pub fn detect_local_active_account(
    home: &Path,
    expected_email_hash: Option<&str>,
    now_ms: i64,
) -> DetectedAccount {
    let clean_expected = expected_email_hash.and_then(normalize_sha256_hex);

    // 1. Desktop app_storage.json
    let mut ide_email: Option<(String, &'static str)> = None;
    for p in desktop_app_storage_paths(home) {
        if let Some(email) = read_email_from_app_storage(&p) {
            ide_email = Some((email, "desktop-app-storage"));
            break;
        }
    }

    // 2. Desktop state.vscdb fallback
    if ide_email.is_none() {
        for p in ide_state_db_paths(home) {
            if let Some(email) = read_email_from_state_vscdb(&p) {
                ide_email = Some((email, "ide-state-vscdb"));
                break;
            }
        }
    }

    let ide_pair = ide_email.and_then(|(em, src)| {
        let h = hash_email_sha256(&em)?;
        let m = mask_email_hint(&em).unwrap_or_default();
        Some((h, m, src.to_string()))
    });

    // 3. Hook / statusLine passive cache
    let cache: ActiveAccountCacheFile =
        read_json_opt(&active_account_path(home)).unwrap_or_default();
    let fresh_entry = |opt: Option<CachedAccountEntry>| -> Option<(String, String, String)> {
        let e = opt?;
        let h = normalize_sha256_hex(&e.email_hash)?;
        if now_ms - e.observed_at <= ACTIVE_CACHE_TTL_MS {
            Some((h, e.masked_email, e.source))
        } else {
            None
        }
    };
    let cli_cached = fresh_entry(cache.cli);
    let desktop_cached = fresh_entry(cache.desktop);
    let any_cached = fresh_entry(cache.any);

    let desktop_resolved = ide_pair
        .clone()
        .or_else(|| desktop_cached.clone())
        .or_else(|| cli_cached.clone())
        .or_else(|| any_cached.clone());
    let cli_resolved = cli_cached
        .clone()
        .or_else(|| ide_pair.clone())
        .or_else(|| desktop_cached.clone())
        .or_else(|| any_cached.clone());

    // Choose primary: if one surface matches bound family account, prefer it as primary
    // while keeping per-surface hashes distinct so non-family surface buckets are still excluded!
    let primary = match (&desktop_resolved, &cli_resolved, &clean_expected) {
        (Some(d), Some(c), Some(exp)) if &d.0 == exp && &c.0 != exp => Some(d.clone()),
        (Some(d), Some(c), Some(exp)) if &c.0 == exp && &d.0 != exp => Some(c.clone()),
        (_, Some(c), _) if cli_cached.is_some() => Some(c.clone()),
        (Some(d), _, _) => Some(d.clone()),
        (_, Some(c), _) => Some(c.clone()),
        _ => None,
    };

    DetectedAccount {
        email_hash: primary.as_ref().map(|p| p.0.clone()),
        masked_email: primary
            .as_ref()
            .map(|p| p.1.clone())
            .filter(|s| !s.is_empty()),
        source: primary
            .as_ref()
            .map(|p| p.2.clone())
            .unwrap_or_else(|| "none".to_string()),
        desktop_hash: desktop_resolved.map(|d| d.0),
        cli_hash: cli_resolved.map(|c| c.0),
    }
}

// --- Excluded Watermark Ledger (prevents mid-hour cross-account pollution) ---

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BucketCounters {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub thinking: u64,
    pub steps: u64,
}

impl BucketCounters {
    fn from_bucket(b: &HourlyBucket) -> Self {
        Self {
            input: b.input_tokens,
            output: b.output_tokens,
            cache_read: b.cache_read_tokens,
            thinking: b.thinking_tokens,
            steps: b.steps,
        }
    }

    fn from_fingerprint(fp: &str) -> Self {
        let mut parts = fp.split(':');
        let next_u64 = |it: &mut std::str::Split<'_, char>| -> u64 {
            it.next().and_then(|s| s.parse().ok()).unwrap_or(0)
        };
        Self {
            input: next_u64(&mut parts),
            output: next_u64(&mut parts),
            cache_read: next_u64(&mut parts),
            thinking: next_u64(&mut parts),
            steps: next_u64(&mut parts),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcludedWatermarkLedger {
    pub expected_email_hash: String,
    pub initialized: bool,
    pub last_raw: BTreeMap<String, BucketCounters>,
    pub excluded: BTreeMap<String, BucketCounters>,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct AttributionResult {
    pub buckets: Vec<HourlyBucket>,
    pub account_status: String,
    pub paused_by_mismatch: bool,
    pub has_mismatch_source: bool,
    pub next_ledger: Option<ExcludedWatermarkLedger>,
}

fn prune_ledger_map(
    map: &BTreeMap<String, BucketCounters>,
    min_hour_ms: i64,
) -> BTreeMap<String, BucketCounters> {
    let mut out = BTreeMap::new();
    for (k, v) in map {
        if let Some(h_str) = k.split('|').next()
            && let Ok(hour_ms) = h_str.parse::<i64>()
            && hour_ms >= min_hour_ms
        {
            out.insert(k.clone(), *v);
        }
    }
    out
}

pub fn apply_account_attribution_filter(
    raw_buckets: &[HourlyBucket],
    expected_email_hash: Option<&str>,
    detected: &DetectedAccount,
    synced_hashes: Option<&BTreeMap<String, String>>,
    prev_ledger: Option<&ExcludedWatermarkLedger>,
    now_ms: i64,
) -> AttributionResult {
    let Some(expected) = expected_email_hash.and_then(normalize_sha256_hex) else {
        return AttributionResult {
            buckets: raw_buckets.to_vec(),
            account_status: "unbound".to_string(),
            paused_by_mismatch: false,
            has_mismatch_source: false,
            next_ledger: prev_ledger.cloned(),
        };
    };

    let primary_active = detected
        .email_hash
        .as_deref()
        .and_then(normalize_sha256_hex);
    let min_hour_ms = now_ms - LEDGER_RETENTION_MS;

    let valid_prev = prev_ledger.is_some_and(|l| {
        l.initialized && normalize_sha256_hex(&l.expected_email_hash).as_deref() == Some(&expected)
    });

    let mut next_last_raw = if let Some(l) = prev_ledger
        && valid_prev
    {
        prune_ledger_map(&l.last_raw, min_hour_ms)
    } else {
        BTreeMap::new()
    };
    let mut next_excluded = if let Some(l) = prev_ledger
        && valid_prev
    {
        prune_ledger_map(&l.excluded, min_hour_ms)
    } else {
        BTreeMap::new()
    };

    let mut has_mismatch_source = primary_active.as_ref().is_some_and(|a| a != &expected);
    let mut adjusted = Vec::new();

    for b in raw_buckets {
        let key = b.bucket_key();
        let cur = BucketCounters::from_bucket(b);
        let source_active = match b.source.as_str() {
            "desktop" => detected
                .desktop_hash
                .as_deref()
                .and_then(normalize_sha256_hex)
                .or_else(|| primary_active.clone()),
            "cli" => detected
                .cli_hash
                .as_deref()
                .and_then(normalize_sha256_hex)
                .or_else(|| primary_active.clone()),
            _ => primary_active.clone(),
        };

        if let Some(active) = &source_active
            && active != &expected
        {
            has_mismatch_source = true;
            if !valid_prev {
                let synced_snap = synced_hashes
                    .and_then(|m| m.get(&key))
                    .map(|fp| BucketCounters::from_fingerprint(fp))
                    .unwrap_or_default();
                next_excluded.insert(
                    key.clone(),
                    BucketCounters {
                        input: cur.input.saturating_sub(synced_snap.input),
                        output: cur.output.saturating_sub(synced_snap.output),
                        cache_read: cur.cache_read.saturating_sub(synced_snap.cache_read),
                        thinking: cur.thinking.saturating_sub(synced_snap.thinking),
                        steps: cur.steps.saturating_sub(synced_snap.steps),
                    },
                );
            } else {
                let prev = next_last_raw
                    .get(&key)
                    .copied()
                    .or_else(|| {
                        synced_hashes
                            .and_then(|m| m.get(&key))
                            .map(|fp| BucketCounters::from_fingerprint(fp))
                    })
                    .unwrap_or_default();
                let ex = next_excluded.get(&key).copied().unwrap_or_default();
                next_excluded.insert(
                    key.clone(),
                    BucketCounters {
                        input: ex.input.saturating_add(cur.input.saturating_sub(prev.input)),
                        output: ex
                            .output
                            .saturating_add(cur.output.saturating_sub(prev.output)),
                        cache_read: ex
                            .cache_read
                            .saturating_add(cur.cache_read.saturating_sub(prev.cache_read)),
                        thinking: ex
                            .thinking
                            .saturating_add(cur.thinking.saturating_sub(prev.thinking)),
                        steps: ex.steps.saturating_add(cur.steps.saturating_sub(prev.steps)),
                    },
                );
            }
            next_last_raw.insert(key, cur);
            continue;
        }

        next_last_raw.insert(key.clone(), cur);
        let ex = next_excluded.get(&key).copied().unwrap_or_default();
        let input_tokens = cur.input.saturating_sub(ex.input);
        let output_tokens = cur.output.saturating_sub(ex.output);
        let cache_read_tokens = cur.cache_read.saturating_sub(ex.cache_read);
        let thinking_tokens = cur.thinking.saturating_sub(ex.thinking);
        let steps = cur.steps.saturating_sub(ex.steps);

        if input_tokens + output_tokens + cache_read_tokens == 0 && steps == 0 {
            continue;
        }

        let est_usd =
            estimate_usage_usd(&b.model, input_tokens, output_tokens, cache_read_tokens, 0);
        adjusted.push(HourlyBucket {
            hour_ms: b.hour_ms,
            source: b.source.clone(),
            model: b.model.clone(),
            input_tokens,
            output_tokens,
            cache_read_tokens,
            thinking_tokens,
            steps: steps.max(1),
            est_usd,
        });
    }

    let (account_status, paused_by_mismatch) = match &primary_active {
        Some(a) if a == &expected => ("verified".to_string(), false),
        Some(_) => ("mismatch".to_string(), true),
        None => ("unknown".to_string(), false),
    };

    AttributionResult {
        buckets: adjusted,
        account_status,
        paused_by_mismatch,
        has_mismatch_source,
        next_ledger: Some(ExcludedWatermarkLedger {
            expected_email_hash: expected,
            initialized: true,
            last_raw: next_last_raw,
            excluded: next_excluded,
            updated_at: now_ms,
        }),
    }
}
