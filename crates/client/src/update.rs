//! Client self-update from the project's GitHub releases.
//!
//! Only binaries built by the release workflow (`AGY_BOARD_RELEASE_BUILD` set at compile time) replace
//! themselves: a local `cargo build` never does. Background syncs check at most once a day; the new
//! binary must match the release's SHA256SUMS.txt and report the expected version before it is swapped in.

use crate::config::{
    CLIENT_VERSION, ClientConfig, now_ms, read_json_opt, update_state_path, write_json_atomic,
};
use agy_board_protocol::sha256_hex_bytes;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub const RELEASE_REPO: &str = "Kosthi/agy-board";
pub const RELEASE_BUILD: bool = option_env!("AGY_BOARD_RELEASE_BUILD").is_some();
pub const AUTO_CHECK_INTERVAL_MS: i64 = 24 * 3_600_000;

/// The release asset built for this platform, as named in `.github/workflows/release.yml`.
pub fn release_asset_name() -> Option<&'static str> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("agy-board-darwin-arm64")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Some("agy-board-darwin-x64")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("agy-board-linux-x64-musl")
    } else if cfg!(all(target_os = "linux", target_arch = "aarch64")) {
        Some("agy-board-linux-arm64")
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        Some("agy-board-windows-x64.exe")
    } else {
        None
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    #[serde(default)]
    pub last_checked_at: i64,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum UpdateOutcome {
    UpToDate(String),
    Available(String),
    Updated(String),
}

impl UpdateOutcome {
    pub fn latest(&self) -> &str {
        match self {
            Self::UpToDate(v) | Self::Available(v) | Self::Updated(v) => v,
        }
    }
}

/// `1.2.3` or `v1.2.3` (a `-pre`/`+build` suffix is ignored) as a comparable triple.
pub fn parse_version(raw: &str) -> Option<(u64, u64, u64)> {
    let core = raw
        .trim()
        .trim_start_matches('v')
        .split(['-', '+'])
        .next()?;
    let mut parts = core.split('.');
    let version = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(version)
}

pub fn is_newer(candidate: &str, current: &str) -> bool {
    matches!((parse_version(candidate), parse_version(current)), (Some(a), Some(b)) if a > b)
}

/// The SHA-256 that a `shasum -a 256` listing gives for `asset`.
pub fn expected_sha256(sums: &str, asset: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?.trim_start_matches('*');
        (name == asset && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()))
            .then(|| hash.to_ascii_lowercase())
    })
}

struct LatestRelease {
    version: String,
    asset_url: String,
    sums_url: String,
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(60))
        .redirects(5)
        .user_agent(&format!("agy-board/{CLIENT_VERSION}"))
        .build()
}

fn fetch_latest_release(agent: &ureq::Agent, asset: &str) -> Result<LatestRelease, String> {
    #[derive(Deserialize)]
    struct Release {
        tag_name: String,
        #[serde(default)]
        assets: Vec<Asset>,
    }
    #[derive(Deserialize)]
    struct Asset {
        name: String,
        browser_download_url: String,
    }

    let body = agent
        .get(&format!(
            "https://api.github.com/repos/{RELEASE_REPO}/releases/latest"
        ))
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("查询最新版本失败: {e}"))?
        .into_string()
        .map_err(|e| format!("读取最新版本信息失败: {e}"))?;
    let release: Release =
        serde_json::from_str(&body).map_err(|e| format!("解析最新版本信息失败: {e}"))?;
    let url_of = |name: &str| {
        release
            .assets
            .iter()
            .find(|a| a.name == name)
            .map(|a| a.browser_download_url.clone())
            .ok_or_else(|| format!("{} 缺少文件 {name}", release.tag_name))
    };
    Ok(LatestRelease {
        version: release.tag_name.trim_start_matches('v').to_string(),
        asset_url: url_of(asset)?,
        sums_url: url_of("SHA256SUMS.txt")?,
    })
}

fn download(agent: &ureq::Agent, url: &str) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    agent
        .get(url)
        .call()
        .map_err(|e| format!("下载失败: {e}"))?
        .into_reader()
        .read_to_end(&mut bytes)
        .map_err(|e| format!("下载中断: {e}"))?;
    Ok(bytes)
}

fn current_exe_path() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取当前可执行文件路径: {e}"))?;
    // Replace the real file, not a symlink pointing to it
    #[cfg(unix)]
    let exe = fs::canonicalize(&exe).unwrap_or(exe);
    Ok(exe)
}

/// Swaps `bytes` in for the executable at `exe`, once the new binary runs and reports `version`.
/// The swap is a rename, so a process still running the old binary keeps it.
pub fn install_binary(exe: &Path, bytes: &[u8], version: &str) -> Result<(), String> {
    let dir = exe.parent().ok_or("可执行文件路径没有上级目录")?;
    let stem = exe
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "agy-board".to_string());
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let staged = dir.join(format!(".{stem}-update-{}{suffix}", std::process::id()));

    let result = (|| {
        fs::write(&staged, bytes).map_err(|e| format!("无法写入 {}: {e}", staged.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staged, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("无法设置执行权限: {e}"))?;
        }
        let out = Command::new(&staged)
            .arg("--version")
            .output()
            .map_err(|e| format!("新版本无法在本机运行: {e}"))?;
        let reported = String::from_utf8_lossy(&out.stdout);
        if !out.status.success() || !reported.split_whitespace().any(|w| w == version) {
            return Err(format!(
                "新版本自检不符：期望 {version}，实际输出 {}",
                reported.trim()
            ));
        }
        swap_into_place(&staged, exe)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&staged);
    }
    result
}

#[cfg(not(windows))]
fn swap_into_place(staged: &Path, exe: &Path) -> Result<(), String> {
    fs::rename(staged, exe).map_err(|e| format!("无法替换 {}: {e}", exe.display()))
}

/// Windows can rename a running executable but not overwrite it: move it aside first. The old copy
/// is deleted on the next update.
#[cfg(windows)]
fn swap_into_place(staged: &Path, exe: &Path) -> Result<(), String> {
    let old = exe.with_extension("exe.old");
    let _ = fs::remove_file(&old);
    fs::rename(exe, &old).map_err(|e| format!("无法移开旧版本 {}: {e}", exe.display()))?;
    fs::rename(staged, exe).map_err(|e| {
        let _ = fs::rename(&old, exe);
        format!("无法替换 {}: {e}", exe.display())
    })
}

fn check_and_install(install: bool) -> Result<UpdateOutcome, String> {
    let asset = release_asset_name().ok_or("此平台没有预编译的客户端版本")?;
    let agent = http_agent();
    let latest = fetch_latest_release(&agent, asset)?;
    if !is_newer(&latest.version, CLIENT_VERSION) {
        return Ok(UpdateOutcome::UpToDate(latest.version));
    }
    if !install {
        return Ok(UpdateOutcome::Available(latest.version));
    }
    let sums = String::from_utf8(download(&agent, &latest.sums_url)?)
        .map_err(|_| "SHA256SUMS.txt 不是文本".to_string())?;
    let expected =
        expected_sha256(&sums, asset).ok_or_else(|| format!("SHA256SUMS.txt 中没有 {asset}"))?;
    let bytes = download(&agent, &latest.asset_url)?;
    if sha256_hex_bytes(&bytes) != expected {
        return Err(format!("{asset} 的 SHA-256 与发布的校验和不符，已放弃更新"));
    }
    install_binary(&current_exe_path()?, &bytes, &latest.version)?;
    Ok(UpdateOutcome::Updated(latest.version))
}

/// Checks GitHub for the latest release, installs it when `install` and it is newer, and records the result.
pub fn run_update(home: &Path, install: bool, now: i64) -> Result<UpdateOutcome, String> {
    #[cfg(windows)]
    if let Ok(exe) = current_exe_path() {
        let _ = fs::remove_file(exe.with_extension("exe.old"));
    }
    let result = check_and_install(install);
    let path = update_state_path(home);
    let mut state: UpdateState = read_json_opt(&path).unwrap_or_default();
    state.last_checked_at = now;
    match &result {
        Ok(outcome) => {
            state.latest_version = Some(outcome.latest().to_string());
            state.last_error = None;
        }
        Err(e) => state.last_error = Some(e.clone()),
    }
    let _ = write_json_atomic(&path, &state);
    result
}

/// Called after a background sync: release builds check once a day unless auto-update is turned off.
pub fn maybe_auto_update(home: &Path, cfg: &ClientConfig) {
    if !RELEASE_BUILD || cfg.auto_update == Some(false) {
        return;
    }
    let now = now_ms();
    let path = update_state_path(home);
    let mut state: UpdateState = read_json_opt(&path).unwrap_or_default();
    if now - state.last_checked_at < AUTO_CHECK_INTERVAL_MS {
        return;
    }
    // Claim today's check before the network round trip, so concurrent background syncs don't all download
    state.last_checked_at = now;
    let _ = write_json_atomic(&path, &state);
    let _ = run_update(home, true, now);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_numerically() {
        assert_eq!(parse_version("v0.1.10"), Some((0, 1, 10)));
        assert_eq!(parse_version("0.2.0-rc.1"), Some((0, 2, 0)));
        assert_eq!(parse_version("0.1"), None);
        assert_eq!(parse_version("v0.1.2.3"), None);
        assert!(is_newer("v0.1.10", "0.1.9"));
        assert!(!is_newer("v0.1.4", "0.1.4"));
        assert!(!is_newer("v0.1.3", "0.1.4"));
        assert!(!is_newer("nightly", "0.1.4"));
    }

    #[test]
    fn checksum_listing_gives_the_hash_of_the_named_asset() {
        let a = "a".repeat(64);
        let b = "B".repeat(64);
        let sums = format!("{a}  agy-board-darwin-arm64\n{b} *agy-board-linux-arm64\n");
        assert_eq!(expected_sha256(&sums, "agy-board-darwin-arm64"), Some(a));
        assert_eq!(
            expected_sha256(&sums, "agy-board-linux-arm64"),
            Some("b".repeat(64))
        );
        assert_eq!(expected_sha256(&sums, "agy-board-darwin-x64"), None);
    }

    #[test]
    fn this_platforms_asset_is_one_the_release_workflow_builds() {
        let workflow = include_str!("../../../.github/workflows/release.yml");
        let asset = release_asset_name().expect("CI platforms all have a release asset");
        assert!(workflow.contains(&format!("artifact: {asset}\n")));
    }

    #[cfg(unix)]
    #[test]
    fn install_swaps_in_a_binary_only_when_it_reports_the_expected_version() {
        let tmp = tempfile::TempDir::new().unwrap();
        let exe = tmp.path().join("agy-board");
        fs::write(&exe, "old").unwrap();
        let fake = |v: &str| format!("#!/bin/sh\necho \"agy-board {v}\"\n").into_bytes();

        let err = install_binary(&exe, &fake("1.0.0"), "9.9.9").unwrap_err();
        assert!(err.contains("9.9.9"), "{err}");
        assert_eq!(fs::read_to_string(&exe).unwrap(), "old");

        install_binary(&exe, &fake("9.9.9"), "9.9.9").unwrap();
        let out = Command::new(&exe).arg("--version").output().unwrap();
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            "agy-board 9.9.9"
        );

        // No staged copies are left behind either way
        let names: Vec<_> = fs::read_dir(tmp.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, ["agy-board"]);
    }
}
