use agy_board_protocol::sha256_hex_bytes;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientConfig {
    pub url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub admin_key: Option<String>,
    #[serde(default)]
    pub member_id: Option<String>,
    #[serde(default)]
    pub member_name: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub board_title: String,
    #[serde(default)]
    pub expected_email_hash: Option<String>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub sync_interval_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_scan_dirs: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_gemini_dirs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agy_bin: Option<String>,
    /// `false` turns off the daily background update check (`agy-board update --auto off`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_update: Option<bool>,
}

/// Ultra-compact (<1KB) local cache read by `PreInvocation` hook in <2ms (zero DB scan, zero network).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookHintCache {
    pub updated_at: i64,
    pub board_title: String,
    pub board_url: String,
    pub member_name: String,
    pub account_status: String,
    pub plan_tier: String,
    pub gemini_5h_pct: Option<f64>,
    pub gemini_weekly_pct: Option<f64>,
    pub tp_5h_pct: Option<f64>,
    pub tp_weekly_pct: Option<f64>,
    pub today_tokens: u64,
    pub today_usd: f64,
    pub share_pct: Option<f64>,
    #[serde(default)]
    pub last_reminded_at: i64,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn resolve_home_dir() -> PathBuf {
    if let Ok(custom) = env::var("AGY_BOARD_HOME")
        && !custom.trim().is_empty()
    {
        return PathBuf::from(custom);
    }
    #[cfg(windows)]
    {
        if let Ok(p) = env::var("USERPROFILE")
            && !p.trim().is_empty()
        {
            return PathBuf::from(p);
        }
    }
    if let Ok(p) = env::var("HOME")
        && !p.trim().is_empty()
    {
        return PathBuf::from(p);
    }
    #[cfg(not(windows))]
    if let Ok(p) = env::var("USERPROFILE")
        && !p.trim().is_empty()
    {
        return PathBuf::from(p);
    }
    PathBuf::from(".")
}

pub fn config_dir(home: &Path) -> PathBuf {
    home.join(".config").join("agy-board")
}

pub fn client_config_path(home: &Path) -> PathBuf {
    config_dir(home).join("client.json")
}

pub fn scan_cache_path(home: &Path) -> PathBuf {
    config_dir(home).join("scan-cache.json")
}

pub fn synced_hashes_path(home: &Path) -> PathBuf {
    config_dir(home).join("synced-hashes.json")
}

pub fn account_ledger_path(home: &Path) -> PathBuf {
    config_dir(home).join("account-ledger.json")
}

pub fn active_account_path(home: &Path) -> PathBuf {
    config_dir(home).join("active-account.json")
}

pub fn quota_cache_path(home: &Path) -> PathBuf {
    config_dir(home).join("quota-cache.json")
}

pub fn hook_hint_path(home: &Path) -> PathBuf {
    config_dir(home).join("hook-hint.json")
}

pub fn update_state_path(home: &Path) -> PathBuf {
    config_dir(home).join("update-state.json")
}

pub fn sync_throttle_path(home: &Path) -> PathBuf {
    config_dir(home).join("sync-throttle.json")
}

pub fn statusline_chain_path(home: &Path) -> PathBuf {
    config_dir(home).join("statusline-chain.json")
}

pub fn last_payload_path(home: &Path) -> PathBuf {
    config_dir(home).join("last-payload.json")
}

pub fn discovered_roots_path(home: &Path) -> PathBuf {
    config_dir(home).join("discovered-roots.json")
}

pub fn read_json_opt<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    write_bytes_atomic_inner(path, &bytes, true)
}

pub fn write_json_compact_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    write_bytes_atomic_inner(path, &bytes, false)
}

pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    write_bytes_atomic_inner(path, bytes, true)
}

fn write_bytes_atomic_inner(path: &Path, bytes: &[u8], fsync: bool) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建目录 {}: {e}", parent.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let tmp_path = path.with_extension(format!("tmp.{}", std::process::id()));
    {
        let mut file = fs::File::create(&tmp_path)
            .map_err(|e| format!("无法写入临时文件 {}: {e}", tmp_path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
        file.write_all(bytes)
            .map_err(|e| format!("写入失败 {}: {e}", tmp_path.display()))?;
        if fsync {
            let _ = file.sync_all();
        }
    }
    fs::rename(&tmp_path, path).or_else(|_| {
        let res = fs::write(path, bytes).map_err(|e| format!("无法写入 {}: {e}", path.display()));
        let _ = fs::remove_file(&tmp_path);
        res
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn get_or_create_device_id(home: &Path, fallback: Option<&str>) -> String {
    let path = config_dir(home).join("device-id");
    if let Ok(raw) = fs::read_to_string(&path) {
        let trimmed = raw.trim();
        if trimmed.len() >= 8
            && trimmed.len() <= 32
            && trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return trimmed.to_string();
        }
    }
    if let Some(fb) = fallback {
        let trimmed = fb.trim();
        if trimmed.len() >= 8
            && trimmed.len() <= 32
            && trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            let _ = write_bytes_atomic(&path, format!("{trimmed}\n").as_bytes());
            return trimmed.to_string();
        }
    }
    let seed = format!(
        "agy-board-device:{}:{}:{}",
        now_ms(),
        std::process::id(),
        home.display()
    );
    let id = sha256_hex_bytes(seed.as_bytes())[..16].to_string();
    let _ = write_bytes_atomic(&path, format!("{id}\n").as_bytes());
    id
}

/// Parses an ISO-8601 / RFC-3339 timestamp string (e.g. `"2026-12-08T06:54:52Z"`,
/// `"2026-12-08T06:54:52.123Z"`, `"2026-12-08T14:54:52+08:00"`) into Unix epoch milliseconds.
pub fn parse_rfc3339_ms(input: &str) -> Option<i64> {
    let s = input.trim();
    if s.len() < 19 {
        return None;
    }
    let year: i32 = s.get(0..4)?.parse().ok()?;
    if s.as_bytes().get(4)? != &b'-' {
        return None;
    }
    let month: u32 = s.get(5..7)?.parse().ok()?;
    if s.as_bytes().get(7)? != &b'-' {
        return None;
    }
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let sep = *s.as_bytes().get(10)?;
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    let hour: u32 = s.get(11..13)?.parse().ok()?;
    if s.as_bytes().get(13)? != &b':' {
        return None;
    }
    let minute: u32 = s.get(14..16)?.parse().ok()?;
    if s.as_bytes().get(16)? != &b':' {
        return None;
    }
    let second: u32 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }

    let mut rest = &s[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digit_len = after_dot
            .bytes()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if digit_len == 0 {
            return None;
        }
        let frac = &after_dot[..digit_len];
        let mut ms_val: i64 = 0;
        for i in 0..3 {
            ms_val *= 10;
            if let Some(&b) = frac.as_bytes().get(i) {
                ms_val += (b - b'0') as i64;
            }
        }
        millis = ms_val;
        rest = &after_dot[digit_len..];
    }

    let tz_offset_sec: i64 = if rest == "Z" || rest == "z" || rest.is_empty() {
        0
    } else if rest.starts_with('+') || rest.starts_with('-') {
        let sign = if rest.starts_with('-') { -1 } else { 1 };
        let tz = &rest[1..];
        let (th, tm) = if let Some((h, m)) = tz.split_once(':') {
            (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?)
        } else if tz.len() == 4 {
            (tz[0..2].parse::<i64>().ok()?, tz[2..4].parse::<i64>().ok()?)
        } else {
            return None;
        };
        sign * (th * 3600 + tm * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day)?;
    let epoch_sec = days * 86_400
        + (hour as i64) * 3600
        + (minute as i64) * 60
        + (second.min(59) as i64)
        - tz_offset_sec;
    Some(epoch_sec * 1000 + millis)
}

/// Howard Hinnant's `days_from_civil` algorithm (1970-01-01 -> 0).
fn days_from_civil(year: i32, month: u32, day: u32) -> Option<i64> {
    let y = (year as i64) - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + (doe as i64) - 719_468)
}

pub fn platform_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(target_os = "windows") {
        "Windows"
    } else if cfg!(target_os = "linux") {
        "Linux"
    } else {
        "Other"
    }
}
