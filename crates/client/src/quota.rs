/// 100% ToS-compliant 5h / Weekly official remaining quota collector:
/// 1. Primary channel: child process `agy usage --json` (requires `agy >= 1.5.22`),
///    parsing `command.data.groups[].buckets[]` (`gemini-5h`, `gemini-weekly`, `3p-5h`, `3p-weekly`),
///    ignoring `"1970-01-01T00:00:00Z"` (`<= 86_400_000` ms) sentinel values, and binding to locally
///    detected active `email_hash`.
/// 2. Passive supplementary channel: `~/.gemini/antigravity-cli/settings.json` `statusLine` chaining
///    (preserving and forwarding to the user's original `statusLine` command), receiving `{ email, plan_tier, quota }`.
use crate::account::{DetectedAccount, record_active_account_from_email};
use crate::config::{
    ClientConfig, client_config_path, parse_rfc3339_ms, quota_cache_path, read_json_opt,
    statusline_chain_path, write_json_atomic,
};
use agy_board_protocol::{
    QUOTA_EPOCH_SENTINEL_MS, QuotaWindowEntry, SubscriptionQuotaReport, normalize_sha256_hex,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const MIN_AGY_USAGE_VERSION: (u32, u32, u32) = (1, 5, 22);
const KNOWN_BUCKET_IDS: &[&str] = &["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];

#[derive(Debug, Clone, PartialEq)]
pub enum AgyProbeOutcome {
    Captured(SubscriptionQuotaReport),
    NeedsUpgrade { found_version: Option<String>, message: String },
    NeedsSignIn { message: String },
    NotInstalled { message: String },
    Failed { message: String },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaCacheSlot {
    #[serde(default)]
    pub email_hash: Option<String>,
    #[serde(default)]
    pub account_label: Option<String>,
    #[serde(default)]
    pub plan_tier: Option<String>,
    pub source: String,
    pub observed_at: i64,
    pub buckets: BTreeMap<String, QuotaWindowEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalQuotaCacheFile {
    pub version: u32,
    #[serde(default)]
    pub last_account_key: String,
    pub updated_at: i64,
    pub accounts: BTreeMap<String, QuotaCacheSlot>,
}

#[derive(Debug, Deserialize)]
struct AgyUsageJsonRoot {
    status: String,
    command: Option<AgyUsageCommand>,
}

#[derive(Debug, Deserialize)]
struct AgyUsageCommand {
    name: String,
    data: Option<AgyUsageData>,
}

#[derive(Debug, Deserialize)]
struct AgyUsageData {
    #[serde(default)]
    groups: Vec<AgyUsageGroup>,
}

#[derive(Debug, Deserialize)]
struct AgyUsageGroup {
    #[serde(default)]
    buckets: Vec<AgyUsageBucketRaw>,
}

#[derive(Debug, Deserialize)]
struct AgyUsageBucketRaw {
    id: String,
    remaining_fraction: Option<f64>,
    reset_time: Option<String>,
}

pub fn normalize_plan_tier(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty() {
        return None;
    }
    let up = t.to_ascii_uppercase();
    if up.contains("ULTRA") {
        Some("Google AI Ultra".to_string())
    } else if up.contains("PRO") {
        Some("Google AI Pro".to_string())
    } else if up == "FREE" {
        Some("Free".to_string())
    } else {
        Some(t.chars().take(40).collect())
    }
}

pub fn parse_semver_triplet(text: &str) -> Option<(u32, u32, u32)> {
    for token in text.split(|c: char| !c.is_ascii_digit() && c != '.') {
        let trimmed = token.trim_matches('.');
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.split('.').collect();
        if parts.len() >= 3
            && let (Ok(maj), Ok(min), Ok(pat)) = (
                parts[0].parse::<u32>(),
                parts[1].parse::<u32>(),
                parts[2].parse::<u32>(),
            )
        {
            return Some((maj, min, pat));
        }
    }
    None
}

fn normalize_reset_time(raw_reset: Option<&str>) -> (Option<String>, Option<i64>) {
    let Some(s) = raw_reset.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, None);
    };
    if s == "1970-01-01T00:00:00Z" {
        return (None, None);
    }
    if let Some(ms) = parse_rfc3339_ms(s) {
        if ms <= QUOTA_EPOCH_SENTINEL_MS {
            return (None, None);
        }
        return (Some(s.to_string()), Some(ms));
    }
    // Numeric millisecond string fallback
    if let Ok(ms) = s.parse::<i64>()
        && ms > QUOTA_EPOCH_SENTINEL_MS
    {
        return (None, Some(ms));
    }
    (None, None)
}

/// Parses `agy usage --json` stdout into a `SubscriptionQuotaReport`, associating it with the
/// locally detected active `email_hash` (since `agy usage --json` omits `email`).
pub fn parse_agy_usage_json_output(
    stdout: &str,
    detected_account: &DetectedAccount,
    now_ms: i64,
) -> Result<SubscriptionQuotaReport, String> {
    let parsed: AgyUsageJsonRoot = serde_json::from_str(stdout.trim())
        .map_err(|e| format!("无法解析 agy usage --json 输出: {e}"))?;
    if parsed.status != "SUCCESS" {
        return Err(format!("agy usage 返回状态非 SUCCESS: {}", parsed.status));
    }
    let Some(cmd) = parsed.command else {
        return Err("agy usage 输出缺少 command 字段".to_string());
    };
    if cmd.name != "usage" {
        return Err(format!("非预期的 command.name: {}", cmd.name));
    }
    let Some(data) = cmd.data else {
        return Err("agy usage 输出缺少 command.data".to_string());
    };

    let mut buckets = BTreeMap::new();
    for group in data.groups {
        for b in group.buckets {
            if !KNOWN_BUCKET_IDS.contains(&b.id.as_str()) {
                continue;
            }
            let Some(frac) = b.remaining_fraction.filter(|f| f.is_finite()) else {
                continue;
            };
            let clamped = frac.clamp(0.0, 1.0);
            let (reset_time, reset_at_ms) = normalize_reset_time(b.reset_time.as_deref());
            buckets.insert(
                b.id,
                QuotaWindowEntry {
                    remaining_fraction: clamped,
                    reset_time,
                    reset_at_ms,
                },
            );
        }
    }

    if buckets.is_empty() {
        return Err("agy usage 未返回可用的配额窗口信息".to_string());
    }

    Ok(SubscriptionQuotaReport {
        email_hash: detected_account
            .email_hash
            .as_deref()
            .and_then(normalize_sha256_hex),
        account_label: detected_account.masked_email.clone(),
        plan_tier: None,
        source: "agy-usage-cli".to_string(),
        observed_at: now_ms,
        buckets,
    })
}

fn current_t3_platform_arch() -> (&'static str, &'static str) {
    let plat = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        std::env::consts::ARCH
    };
    (plat, arch)
}

/// Discovers T3 Code's managed Antigravity CLI binary under
/// `<T3CODE_HOME or ~/.t3>/tools/antigravity-acp/<platform>-<arch>/versions/<releaseId>/`.
pub fn locate_t3_managed_agy_binary(home: &Path) -> Option<PathBuf> {
    let (plat, arch) = current_t3_platform_arch();
    let target_dir_name = format!("{plat}-{arch}");
    let managed_exe_names: &[&str] = if cfg!(windows) {
        &["agy.exe", "agy.cmd", "antigravity.exe", "agy"]
    } else {
        &["agy", "antigravity"]
    };

    let mut base_dirs = Vec::new();
    if let Ok(t3_home) = env::var("T3CODE_HOME")
        && !t3_home.trim().is_empty()
    {
        let p = PathBuf::from(t3_home.trim());
        base_dirs.push(p.clone());
        base_dirs.push(p.join("userdata"));
    }
    let default_t3 = home.join(".t3");
    base_dirs.push(default_t3.clone());
    base_dirs.push(default_t3.join("userdata"));
    base_dirs.push(default_t3.join("dev"));

    for base in base_dirs {
        let managed = base
            .join("tools")
            .join("antigravity-acp")
            .join(&target_dir_name);
        if !managed.is_dir() {
            continue;
        }
        // 1. Prefer the exact release named in `active.json`
        let active_path = managed.join("active.json");
        if let Some(active) = read_json_opt::<serde_json::Value>(&active_path)
            && let Some(rel_id) = active.get("releaseId").and_then(|v| v.as_str())
        {
            let ver_dir = managed.join("versions").join(rel_id.trim());
            for name in managed_exe_names {
                let cand = ver_dir.join(name);
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
        // 2. Fallback: newest version directory under `versions/`
        let versions_dir = managed.join("versions");
        if let Ok(entries) = fs::read_dir(&versions_dir) {
            let mut dirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            dirs.sort();
            dirs.reverse();
            for ver_dir in dirs {
                for name in managed_exe_names {
                    let cand = ver_dir.join(name);
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
            }
        }
    }
    None
}

pub fn locate_agy_binary(home: &Path) -> Option<PathBuf> {
    // 1. Explicit override via `AGY_BIN` env var or `client.json` (`agyBin`)
    if let Ok(explicit) = env::var("AGY_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = crate::scanner::expand_tilde_path(home, trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(cfg) = read_json_opt::<ClientConfig>(&client_config_path(home))
        && let Some(explicit) = cfg.agy_bin
        && !explicit.trim().is_empty()
    {
        let p = crate::scanner::expand_tilde_path(home, &explicit);
        if p.is_file() {
            return Some(p);
        }
    }

    let exe_names: &[&str] = if cfg!(windows) {
        &["agy.exe", "agy.cmd", "agy.bat", "agy"]
    } else {
        &["agy"]
    };

    // 2. Search system PATH
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            for name in exe_names {
                let cand = dir.join(name);
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }

    // 3. Well-known standalone & desktop install directories across Windows / macOS / Linux
    let mut extra_dirs = vec![
        home.join(".local").join("bin"),
        home.join(".antigravity").join("bin"),
        home.join(".antigravity").join("antigravity").join("bin"),
    ];

    if cfg!(windows) {
        if let Ok(local_app_data) = env::var("LOCALAPPDATA")
            && !local_app_data.trim().is_empty()
        {
            let lad = PathBuf::from(local_app_data.trim());
            // Official Windows standalone `agy` installer: `%LOCALAPPDATA%\agy\bin\agy.exe`
            extra_dirs.push(lad.join("agy").join("bin"));
            extra_dirs.push(lad.join("Programs").join("agy").join("bin"));
            extra_dirs.push(lad.join("Programs").join("Antigravity").join("bin"));
            extra_dirs.push(
                lad.join("Programs")
                    .join("Antigravity")
                    .join("resources")
                    .join("app")
                    .join("bin"),
            );
            extra_dirs.push(lad.join("Antigravity").join("bin"));
        }
        let fallback_lad = home.join("AppData").join("Local");
        extra_dirs.push(fallback_lad.join("agy").join("bin"));
        extra_dirs.push(fallback_lad.join("Programs").join("Antigravity").join("bin"));
        extra_dirs.push(
            fallback_lad
                .join("Programs")
                .join("Antigravity")
                .join("resources")
                .join("app")
                .join("bin"),
        );
        if let Ok(appdata) = env::var("APPDATA")
            && !appdata.trim().is_empty()
        {
            extra_dirs.push(PathBuf::from(appdata.trim()).join("npm"));
        }
        if let Ok(pf) = env::var("ProgramFiles")
            && !pf.trim().is_empty()
        {
            let pf_path = PathBuf::from(pf.trim());
            extra_dirs.push(pf_path.join("agy").join("bin"));
            extra_dirs.push(pf_path.join("Antigravity").join("bin"));
            extra_dirs.push(
                pf_path
                    .join("Antigravity")
                    .join("resources")
                    .join("app")
                    .join("bin"),
            );
        }
    } else {
        extra_dirs.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/bin"),
            home.join(".nix-profile").join("bin"),
            PathBuf::from("/Applications/Antigravity.app/Contents/Resources/app/bin"),
            home.join("Applications")
                .join("Antigravity.app")
                .join("Contents")
                .join("Resources")
                .join("app")
                .join("bin"),
            PathBuf::from("/usr/share/antigravity/bin"),
            PathBuf::from("/opt/antigravity/bin"),
        ]);
    }

    for dir in extra_dirs {
        for name in exe_names {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }

    // 4. Fallback: T3 Code managed Antigravity CLI (`~/.t3/tools/antigravity-acp/...`)
    locate_t3_managed_agy_binary(home)
}

pub fn probe_agy_usage_cli(
    home: &Path,
    detected_account: &DetectedAccount,
    now_ms: i64,
) -> AgyProbeOutcome {
    let Some(agy_bin) = locate_agy_binary(home) else {
        return AgyProbeOutcome::NotInstalled {
            message: "Token 用量已正常统计；本机未检测到 `agy` CLI（不影响个人用量上报，家庭组只要任意成员装有 agy >= 1.5.22 即可显示 5h/周共享余量；如本机已安装可设置环境变量 `AGY_BIN` 或在 client.json 中配置 `agyBin`）".to_string(),
        };
    };

    probe_agy_usage_with_binary(&agy_bin, home, detected_account, now_ms)
}

fn build_agy_command(agy_bin: &Path) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(agy_bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW (0x08000000) so background sync never flashes a console window
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

pub fn probe_agy_usage_with_binary(
    agy_bin: &Path,
    home: &Path,
    detected_account: &DetectedAccount,
    now_ms: i64,
) -> AgyProbeOutcome {
    // Check `agy --version` when available
    if let Ok(ver_out) = build_agy_command(agy_bin).arg("--version").output()
        && ver_out.status.success()
    {
        let combined = format!(
            "{} {}",
            String::from_utf8_lossy(&ver_out.stdout),
            String::from_utf8_lossy(&ver_out.stderr)
        );
        if let Some(ver) = parse_semver_triplet(&combined)
            && ver < MIN_AGY_USAGE_VERSION
        {
            let found = format!("{}.{}.{}", ver.0, ver.1, ver.2);
            return AgyProbeOutcome::NeedsUpgrade {
                found_version: Some(found.clone()),
                message: format!(
                    "当前 `agy` CLI 版本为 {found}，请升级至 1.5.22 或更高版本以支持 `agy usage --json`"
                ),
            };
        }
    }

    let output = match build_agy_command(agy_bin).args(["usage", "--json"]).output() {
        Ok(o) => o,
        Err(e) => {
            return AgyProbeOutcome::Failed {
                message: format!("调用 `agy usage --json` 失败: {e}"),
            };
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stderr_low = stderr.to_ascii_lowercase();

    if !output.status.success() {
        if stderr_low.contains("please sign in")
            || stderr_low.contains("not signed in")
            || stderr_low.contains("not logged in")
            || stderr_low.contains("sign in")
        {
            return AgyProbeOutcome::NeedsSignIn {
                message: "Antigravity CLI 当前未登录 Google 账号，请先运行 `agy` 完成登录以读取官方剩余额度".to_string(),
            };
        }
        if stderr_low.contains("unexpected argument \"usage\"")
            || stderr_low.contains("unknown command \"usage\"")
            || stderr_low.contains("unrecognized subcommand")
        {
            return AgyProbeOutcome::NeedsUpgrade {
                found_version: None,
                message: "当前 `agy` CLI 不支持 `usage` 子命令，请升级 Antigravity 至 1.5.22 或更高版本".to_string(),
            };
        }
        return AgyProbeOutcome::Failed {
            message: format!(
                "`agy usage --json` 退出码 {:?}: {}",
                output.status.code(),
                stderr.trim()
            ),
        };
    }

    match parse_agy_usage_json_output(&stdout, detected_account, now_ms) {
        Ok(report) => {
            let saved = save_quota_report_to_cache(home, &report, now_ms);
            AgyProbeOutcome::Captured(saved)
        }
        Err(err) => AgyProbeOutcome::Failed { message: err },
    }
}

pub fn save_quota_report_to_cache(
    home: &Path,
    report: &SubscriptionQuotaReport,
    now_ms: i64,
) -> SubscriptionQuotaReport {
    let path = quota_cache_path(home);
    let mut cache: LocalQuotaCacheFile = read_json_opt(&path).unwrap_or(LocalQuotaCacheFile {
        version: 1,
        ..Default::default()
    });
    let account_key = report
        .email_hash
        .as_deref()
        .and_then(normalize_sha256_hex)
        .unwrap_or_else(|| "default".to_string());

    let prev = cache.accounts.get(&account_key);
    let merged_plan_tier = report
        .plan_tier
        .clone()
        .or_else(|| prev.and_then(|p| p.plan_tier.clone()));
    let merged_label = report
        .account_label
        .clone()
        .or_else(|| prev.and_then(|p| p.account_label.clone()));

    // Buckets are never merged with the previous report: the slot carries one observed_at, and a pool
    // missing from this report (agy omits `remaining_fraction` when a pool's remaining count is
    // unavailable) would otherwise be uploaded again with its old value under the new time.
    let next_slot = QuotaCacheSlot {
        email_hash: report.email_hash.clone(),
        account_label: merged_label.clone(),
        plan_tier: merged_plan_tier.clone(),
        source: report.source.clone(),
        observed_at: report.observed_at,
        buckets: report.buckets.clone(),
    };
    cache.version = 1;
    cache.last_account_key = account_key.clone();
    cache.updated_at = now_ms;
    cache.accounts.insert(account_key, next_slot);
    let _ = write_json_atomic(&path, &cache);

    SubscriptionQuotaReport {
        email_hash: report.email_hash.clone(),
        account_label: merged_label,
        plan_tier: merged_plan_tier,
        source: report.source.clone(),
        observed_at: report.observed_at,
        buckets: report.buckets.clone(),
    }
}

pub fn read_cached_quota_for_sync(
    home: &Path,
    expected_email_hash: Option<&str>,
    active_email_hash: Option<&str>,
) -> Option<SubscriptionQuotaReport> {
    let cache: LocalQuotaCacheFile = read_json_opt(&quota_cache_path(home))?;
    let clean_expected = expected_email_hash.and_then(normalize_sha256_hex);
    let clean_active = active_email_hash.and_then(normalize_sha256_hex);

    // Never upload a non-family personal account's quota when expected_email_hash is bound!
    let slot = if let Some(exp) = &clean_expected {
        cache.accounts.get(exp).or_else(|| {
            // If `agy usage --json` ran before an active email was detected (`default`) AND currently verified
            if clean_active.as_deref() == Some(exp.as_str()) {
                cache.accounts.get("default")
            } else {
                None
            }
        })?
    } else if let Some(act) = &clean_active {
        cache
            .accounts
            .get(act)
            .or_else(|| cache.accounts.get(&cache.last_account_key))
            .or_else(|| cache.accounts.get("default"))?
    } else {
        cache
            .accounts
            .get(&cache.last_account_key)
            .or_else(|| cache.accounts.get("default"))?
    };

    if slot.buckets.is_empty() {
        return None;
    }

    Some(SubscriptionQuotaReport {
        email_hash: slot.email_hash.clone().or(clean_expected),
        account_label: slot.account_label.clone(),
        plan_tier: slot.plan_tier.clone(),
        source: slot.source.clone(),
        observed_at: slot.observed_at,
        buckets: slot.buckets.clone(),
    })
}

/// Passively ingests Antigravity CLI's `statusLine` JSON `{ email, plan_tier, quota }`
/// into `active-account.json` and `quota-cache.json` with zero network/subprocess cost.
pub fn ingest_statusline_payload(
    home: &Path,
    payload: &serde_json::Value,
    now_ms: i64,
) -> Option<SubscriptionQuotaReport> {
    let mut email_hash = None;
    let mut masked_email = None;
    if let Some(raw_email) = payload
        .get("email")
        .and_then(|v| v.as_str())
        .or_else(|| {
            payload
                .get("account")
                .and_then(|a| a.get("email"))
                .and_then(|v| v.as_str())
        })
        && let Some((h, m)) =
            record_active_account_from_email(home, raw_email, "cli", "statusline", now_ms)
    {
        email_hash = Some(h);
        if !m.is_empty() {
            masked_email = Some(m);
        }
    }

    let quota_obj = payload.get("quota")?.as_object()?;
    let plan_tier = payload
        .get("plan_tier")
        .or_else(|| payload.get("planTier"))
        .and_then(|v| v.as_str())
        .and_then(normalize_plan_tier);

    let mut buckets = BTreeMap::new();
    for &id in KNOWN_BUCKET_IDS {
        let Some(entry) = quota_obj.get(id) else {
            continue;
        };
        let frac = entry
            .get("remaining_fraction")
            .or_else(|| entry.get("remainingFraction"))
            .or_else(|| entry.get("remaining"))
            .and_then(|v| v.as_f64())
            .or_else(|| entry.as_f64());
        let Some(f) = frac.filter(|n| n.is_finite()) else {
            continue;
        };
        let normalized_frac = if f > 1.0 && f <= 100.0 {
            (f / 100.0).clamp(0.0, 1.0)
        } else {
            f.clamp(0.0, 1.0)
        };
        let raw_reset = entry
            .get("reset_time")
            .or_else(|| entry.get("resetTime"))
            .and_then(|v| v.as_str());
        let (reset_time, reset_at_ms) = normalize_reset_time(raw_reset);
        buckets.insert(
            id.to_string(),
            QuotaWindowEntry {
                remaining_fraction: normalized_frac,
                reset_time,
                reset_at_ms,
            },
        );
    }

    if buckets.is_empty() {
        return None;
    }

    let report = SubscriptionQuotaReport {
        email_hash,
        account_label: masked_email,
        plan_tier,
        source: "statusline".to_string(),
        observed_at: now_ms,
        buckets,
    };
    Some(save_quota_report_to_cache(home, &report, now_ms))
}

// --- `~/.gemini/antigravity-cli/settings.json` statusLine chaining ---

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainedStatusLine {
    pub command: String,
    pub r#type: String,
    pub enabled: bool,
    pub saved_at: i64,
}

pub fn agy_cli_settings_path(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("antigravity-cli")
        .join("settings.json")
}

pub fn is_managed_statusline_command(cmd: &str) -> bool {
    cmd.contains("agy-board") && cmd.contains("statusline")
}

fn shell_quote_exe(exe: &Path) -> String {
    let s = exe.to_string_lossy();
    if cfg!(windows) {
        if s.contains(' ') {
            format!("\"{s}\"")
        } else {
            s.into_owned()
        }
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

pub fn install_statusline_tap(home: &Path, exe_path: &Path, now_ms: i64) -> Result<bool, String> {
    let settings_file = agy_cli_settings_path(home);
    let chain_file = statusline_chain_path(home);

    let mut root: serde_json::Map<String, serde_json::Value> = if settings_file.exists() {
        let bytes = fs::read(&settings_file).map_err(|e| e.to_string())?;
        serde_json::from_slice(&bytes).unwrap_or_default()
    } else {
        serde_json::Map::new()
    };

    let mut chained = false;
    if let Some(existing_sl) = root.get("statusLine").and_then(|v| v.as_object())
        && let Some(cmd) = existing_sl.get("command").and_then(|v| v.as_str())
    {
        let trimmed = cmd.trim();
        if !trimmed.is_empty() && !is_managed_statusline_command(trimmed) {
            let chain = ChainedStatusLine {
                command: trimmed.to_string(),
                r#type: existing_sl
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("command")
                    .to_string(),
                enabled: existing_sl
                    .get("enabled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true),
                saved_at: now_ms,
            };
            write_json_atomic(&chain_file, &chain)?;
            chained = true;
        }
    }
    if !chained && read_json_opt::<ChainedStatusLine>(&chain_file).is_some() {
        chained = true;
    }

    let tap_cmd = format!("{} hook-run statusline", shell_quote_exe(exe_path));
    root.insert(
        "statusLine".to_string(),
        serde_json::json!({
            "type": "command",
            "command": tap_cmd,
            "enabled": true,
        }),
    );
    write_json_atomic(&settings_file, &root)?;
    Ok(chained)
}

pub fn uninstall_statusline_tap(home: &Path) -> Result<bool, String> {
    let settings_file = agy_cli_settings_path(home);
    let chain_file = statusline_chain_path(home);
    let chain: Option<ChainedStatusLine> = read_json_opt(&chain_file);
    let mut restored = false;

    if settings_file.exists()
        && let Ok(bytes) = fs::read(&settings_file)
        && let Ok(mut root) =
            serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&bytes)
    {
        let is_ours = root
            .get("statusLine")
            .and_then(|v| v.get("command"))
            .and_then(|v| v.as_str())
            .is_some_and(is_managed_statusline_command);
        if is_ours {
            if let Some(c) = &chain {
                root.insert(
                    "statusLine".to_string(),
                    serde_json::json!({
                        "type": c.r#type,
                        "command": c.command,
                        "enabled": c.enabled,
                    }),
                );
            } else {
                root.remove("statusLine");
            }
            write_json_atomic(&settings_file, &root)?;
            restored = true;
        }
    }
    let _ = fs::remove_file(&chain_file);
    Ok(restored)
}

pub fn inspect_statusline_tap(home: &Path) -> (bool, Option<String>) {
    let settings_file = agy_cli_settings_path(home);
    let installed = fs::read(&settings_file)
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| {
            v.get("statusLine")?
                .get("command")?
                .as_str()
                .map(is_managed_statusline_command)
        })
        .unwrap_or(false);
    let chained = read_json_opt::<ChainedStatusLine>(&statusline_chain_path(home)).map(|c| c.command);
    (installed, chained)
}

pub fn format_compact_statusline(report: &SubscriptionQuotaReport) -> String {
    let tier = report
        .plan_tier
        .as_deref()
        .map(|s| s.trim_start_matches("Google AI ").trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("AGY");
    let mut parts = vec![tier.to_string()];
    if let Some(g5) = report.buckets.get("gemini-5h") {
        parts.push(format!("G5h {:.0}%", g5.remaining_fraction * 100.0));
    }
    if let Some(gw) = report.buckets.get("gemini-weekly") {
        parts.push(format!("Wk {:.0}%", gw.remaining_fraction * 100.0));
    }
    parts.join(" · ")
}
