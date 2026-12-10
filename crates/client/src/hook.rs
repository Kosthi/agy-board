/// Zero-blocking Antigravity Hook & StatusLine runtime:
/// - `PreInvocation`: NEVER scans SQLite DBs, NEVER performs network I/O; reads `<1KB`
///   `~/.config/agy-board/hook-hint.json` in `<2ms` for optional gentle low-quota reminders
///   and 0-token `/family` snapshot commands. Never blocks or locks accounts.
/// - `Stop`: checks local throttle lock (default 60s minimum interval); when due, spawns
///   detached windowless `agy-board sync --bg` and immediately returns `{}`. Inside the window it
///   schedules one trailing `sync --bg` for when the window ends, so the last turn's usage is
///   uploaded within about one interval instead of waiting for the next session.
/// - `StatusLine`: passively ingests `{ email, plan_tier, quota }` from Antigravity CLI,
///   forwards stdin to user's original `statusLine` command if chained, and triggers
///   throttled background sync if due.
use crate::account::{extract_email_from_hook_json, record_active_account_from_email};
use crate::config::{
    ClientConfig, HookHintCache, client_config_path, discovered_roots_path, hook_hint_path, now_ms,
    read_json_opt, statusline_chain_path, sync_throttle_path, write_bytes_atomic,
    write_json_atomic, write_json_compact_atomic,
};
use crate::scanner::{discover_t3_antigravity_profile_dirs, expand_tilde_path};
use crate::quota::{
    ChainedStatusLine, format_compact_statusline, ingest_statusline_payload, inspect_statusline_tap,
    install_statusline_tap, is_managed_statusline_command, uninstall_statusline_tap,
};
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

pub const HOOK_ENTRY_NAME: &str = "agy-board";
const DEFAULT_THROTTLE_MS: i64 = 60_000;
/// Longest configurable throttle interval (`sync_interval_seconds` is clamped to 3600).
const MAX_THROTTLE_MS: i64 = 3_600_000;
const LOW_QUOTA_THRESHOLD_PCT: f64 = 15.0;
const REMINDER_COOLDOWN_MS: i64 = 30 * 60_000;

pub const FAMILY_SKILL_MD: &str = r#"---
name: family
description: 查看和管理 agy-board 家庭组共享额度看板、同步本地 Token 用量、检查官方 5h/周剩余额度或邀请家庭成员。当用户输入 /family 或询问家庭组配额状态时使用。
---
<!-- agy-board: managed skill -->

# /family — Antigravity 家庭组共享额度看板 (`agy-board`)

当 `~/.gemini/config/hooks.json` 中的 `agy-board` Hook 已启用时，以下裸命令由 `PreInvocation` 在本地 `<2ms` 零 Token 直接响应：
- `/family` — 立即展示本地缓存的 4 个官方共享额度池余量与今日用量快照（0 Tokens）
- `/family sync` — 后台无阻塞触发一次增量同步（0 Tokens）
- `/family help` — 显示 `agy-board` 快捷命令说明（0 Tokens）

## 常用终端 CLI 命令
- `agy-board status` — 查看本地扫描统计、官方额度与家庭组实时排行
- `agy-board sync [--full] [--refresh-quota] [--dry-run]` — 手动同步增量小时桶与 `agy usage --json` 余量
- `agy-board open` — 签发一次性免密登录链接并在浏览器打开 Web 看板
- `agy-board invite <成员名> [--email <gmail>] [--role member|admin]` — 创建成员邀请链接
- `agy-board hook [on|off|status]` — 管理无感自动同步 Hook 与 `statusLine` 串联
"#;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ThrottleLock {
    last_spawn_ms: i64,
    /// When the trailing sync scheduled inside the current window will run (None = none pending).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    trailing_due_ms: Option<i64>,
}

/// What a hook event does about background sync, given the throttle lock.
#[derive(Debug, PartialEq, Eq)]
enum BgSyncPlan {
    /// Outside the throttle window: sync now.
    Now,
    /// Inside the window: schedule one trailing sync for when it ends.
    Trailing { due_ms: i64 },
    /// Inside the window, and its trailing sync is already scheduled.
    AlreadyScheduled,
}

fn plan_bg_sync(prev: Option<&ThrottleLock>, now_ms: i64, interval_ms: i64) -> BgSyncPlan {
    let Some(prev) = prev else {
        return BgSyncPlan::Now;
    };
    // A clock set back below the last spawn must not push the window (and its trailing sync) out
    if now_ms < prev.last_spawn_ms || now_ms - prev.last_spawn_ms >= interval_ms {
        return BgSyncPlan::Now;
    }
    let due_ms = prev.last_spawn_ms + interval_ms;
    match prev.trailing_due_ms {
        Some(d) if d >= due_ms => BgSyncPlan::AlreadyScheduled,
        _ => BgSyncPlan::Trailing { due_ms },
    }
}

/// A trailing sync is redundant once any sync started at or after its due time: that one already
/// scanned everything the trailing sync would have sent.
fn trailing_sync_still_needed(lock: Option<&ThrottleLock>, due_ms: i64) -> bool {
    lock.is_none_or(|l| l.last_spawn_ms < due_ms)
}

#[derive(Debug, Clone)]
pub struct HookStatusReport {
    pub hooks_file: PathBuf,
    pub secondary_hooks_files: Vec<PathBuf>,
    pub secondary_hooks_installed: usize,
    pub skill_file: PathBuf,
    pub settings_file: PathBuf,
    pub hook_installed: bool,
    pub skill_installed: bool,
    pub statusline_installed: bool,
    pub chained_statusline: Option<String>,
}

pub fn agy_hooks_path(home: &Path) -> PathBuf {
    home.join(".gemini").join("config").join("hooks.json")
}

pub fn agy_skill_path(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("skills")
        .join("family")
        .join("SKILL.md")
}

pub fn agy_config_skill_path(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("config")
        .join("skills")
        .join("family")
        .join("SKILL.md")
}

pub fn secondary_gemini_hooks_paths(home: &Path) -> Vec<PathBuf> {
    let mut dirs = discover_t3_antigravity_profile_dirs(home);
    if let Some(cfg) = read_json_opt::<ClientConfig>(&client_config_path(home)) {
        for raw in &cfg.extra_gemini_dirs {
            if !raw.trim().is_empty() {
                let expanded = expand_tilde_path(home, raw);
                if expanded.is_dir() && !dirs.contains(&expanded) {
                    dirs.push(expanded);
                }
            }
        }
    }
    dirs.into_iter()
        .map(|d| d.join("config").join("hooks.json"))
        .collect()
}

fn quote_exe(exe: &Path) -> String {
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

fn is_hook_entry_present(hooks_file: &Path) -> bool {
    fs::read(hooks_file)
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| v.get(HOOK_ENTRY_NAME).cloned())
        .is_some_and(|v| v.is_object())
}

fn upsert_hook_entry_in_file(hooks_file: &Path, exe_path: &Path) -> Result<(), String> {
    let mut root: serde_json::Map<String, serde_json::Value> = if hooks_file.exists() {
        let bytes = fs::read(hooks_file).map_err(|e| e.to_string())?;
        serde_json::from_slice(&bytes)
            .map_err(|e| format!("无法解析 {}: {e}", hooks_file.display()))?
    } else {
        serde_json::Map::new()
    };

    let quoted = quote_exe(exe_path);
    root.insert(
        HOOK_ENTRY_NAME.to_string(),
        serde_json::json!({
            "PreInvocation": [
                {
                    "type": "command",
                    "command": format!("{quoted} hook-run pre-invocation"),
                    "timeout": 5
                }
            ],
            "Stop": [
                {
                    "type": "command",
                    "command": format!("{quoted} hook-run stop"),
                    "timeout": 5
                }
            ]
        }),
    );
    write_json_atomic(hooks_file, &root)
}

fn remove_hook_entry_in_file(hooks_file: &Path) -> Result<(), String> {
    if hooks_file.exists()
        && let Ok(bytes) = fs::read(hooks_file)
        && let Ok(mut root) =
            serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&bytes)
        && root.remove(HOOK_ENTRY_NAME).is_some()
    {
        write_json_atomic(hooks_file, &root)?;
    }
    Ok(())
}

/// Automatically syncs `hooks.json` into any newly created isolated Antigravity profiles
/// (e.g. T3 Code `~/.t3/userdata/providers/antigravity/<hash>/config/hooks.json`) whenever
/// global hooks are active.
pub fn ensure_secondary_profile_hooks(home: &Path, exe_path: &Path) {
    if !is_hook_entry_present(&agy_hooks_path(home)) {
        return;
    }
    for sec_hooks in secondary_gemini_hooks_paths(home) {
        if !is_hook_entry_present(&sec_hooks) {
            let _ = upsert_hook_entry_in_file(&sec_hooks, exe_path);
        }
    }
}

pub fn install_hooks(home: &Path, exe_path: &Path) -> Result<HookStatusReport, String> {
    let now = now_ms();
    let skill_file = agy_skill_path(home);
    write_bytes_atomic(&skill_file, FAMILY_SKILL_MD.as_bytes())?;
    // Also write into `~/.gemini/config/skills/family/SKILL.md` (which T3 Code symlinks into private GEMINI_HOME)
    let config_skill_file = agy_config_skill_path(home);
    let _ = write_bytes_atomic(&config_skill_file, FAMILY_SKILL_MD.as_bytes());

    let hooks_file = agy_hooks_path(home);
    upsert_hook_entry_in_file(&hooks_file, exe_path)?;

    for sec_hooks in secondary_gemini_hooks_paths(home) {
        let _ = upsert_hook_entry_in_file(&sec_hooks, exe_path);
    }

    let _ = install_statusline_tap(home, exe_path, now)?;

    Ok(inspect_hooks(home))
}

pub fn uninstall_hooks(home: &Path) -> Result<HookStatusReport, String> {
    let hooks_file = agy_hooks_path(home);
    remove_hook_entry_in_file(&hooks_file)?;

    for sec_hooks in secondary_gemini_hooks_paths(home) {
        let _ = remove_hook_entry_in_file(&sec_hooks);
    }

    for sf in [agy_skill_path(home), agy_config_skill_path(home)] {
        if let Some(skill_dir) = sf.parent()
            && skill_dir.exists()
        {
            let _ = fs::remove_dir_all(skill_dir);
        }
    }

    let _ = uninstall_statusline_tap(home)?;
    Ok(inspect_hooks(home))
}

pub fn inspect_hooks(home: &Path) -> HookStatusReport {
    let hooks_file = agy_hooks_path(home);
    let secondary_hooks_files = secondary_gemini_hooks_paths(home);
    let secondary_hooks_installed = secondary_hooks_files
        .iter()
        .filter(|p| is_hook_entry_present(p))
        .count();
    let skill_file = agy_skill_path(home);
    let settings_file = crate::quota::agy_cli_settings_path(home);

    let hook_installed = is_hook_entry_present(&hooks_file);
    let skill_installed = skill_file.is_file();
    let (statusline_installed, chained_statusline) = inspect_statusline_tap(home);

    HookStatusReport {
        hooks_file,
        secondary_hooks_files,
        secondary_hooks_installed,
        skill_file,
        settings_file,
        hook_installed,
        skill_installed,
        statusline_installed,
        chained_statusline,
    }
}

pub fn spawn_detached_bg_sync(exe_path: &Path, home: &Path) -> bool {
    spawn_detached_sync(exe_path, home, None)
}

fn spawn_detached_sync(exe_path: &Path, home: &Path, trailing_due_ms: Option<i64>) -> bool {
    let mut cmd = Command::new(exe_path);
    cmd.args(["sync", "--bg"]);
    if let Some(due_ms) = trailing_due_ms {
        cmd.arg("--trailing-due-ms").arg(due_ms.to_string());
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env("AGY_BOARD_HOME", home);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // DETACHED_PROCESS (0x00000008) | CREATE_NO_WINDOW (0x08000000)
        cmd.creation_flags(0x0800_0008);
    }

    cmd.spawn().is_ok()
}

pub fn maybe_trigger_throttled_bg_sync(home: &Path, exe_path: &Path, now_ms: i64) -> bool {
    let Some(cfg) = read_json_opt::<ClientConfig>(&client_config_path(home)) else {
        return false;
    };
    if cfg.url.trim().is_empty() || cfg.token.trim().is_empty() {
        return false;
    }
    let min_interval_ms = cfg
        .sync_interval_seconds
        .map(|s| (s.clamp(15, 3600) as i64) * 1000)
        .unwrap_or(DEFAULT_THROTTLE_MS);

    let lock_path = sync_throttle_path(home);
    let prev = read_json_opt::<ThrottleLock>(&lock_path);
    match plan_bg_sync(prev.as_ref(), now_ms, min_interval_ms) {
        BgSyncPlan::Now => {
            let _ = write_json_compact_atomic(
                &lock_path,
                &ThrottleLock {
                    last_spawn_ms: now_ms,
                    trailing_due_ms: None,
                },
            );
            spawn_detached_bg_sync(exe_path, home)
        }
        BgSyncPlan::Trailing { due_ms } => {
            let _ = write_json_compact_atomic(
                &lock_path,
                &ThrottleLock {
                    last_spawn_ms: prev.map_or(now_ms, |p| p.last_spawn_ms),
                    trailing_due_ms: Some(due_ms),
                },
            );
            spawn_detached_sync(exe_path, home, Some(due_ms))
        }
        BgSyncPlan::AlreadyScheduled => false,
    }
}

/// Runs in the detached trailing `sync --bg` process: sleeps until the throttle window ends, then
/// claims the sync (recording it in the lock) unless another sync already started at or after
/// `due_ms`. Returns whether this process should go on and sync.
pub fn wait_for_trailing_sync(home: &Path, due_ms: i64) -> bool {
    let wait_ms = (due_ms - now_ms()).clamp(0, MAX_THROTTLE_MS);
    if wait_ms > 0 {
        std::thread::sleep(Duration::from_millis(wait_ms as u64));
    }
    let lock_path = sync_throttle_path(home);
    if !trailing_sync_still_needed(read_json_opt::<ThrottleLock>(&lock_path).as_ref(), due_ms) {
        return false;
    }
    let _ = write_json_compact_atomic(
        &lock_path,
        &ThrottleLock {
            // Never record a claim before `due_ms` (clock set back during the sleep), or a second
            // waiter for the same window would still see it as pending and sync again
            last_spawn_ms: now_ms().max(due_ms),
            trailing_due_ms: None,
        },
    );
    true
}

fn zero_token_markdown_response(markdown: &str) -> serde_json::Value {
    serde_json::json!({
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "Displayed agy-board status to user.",
                    "metadata": {
                        "user_markdown": markdown
                    }
                }
            }
        ],
        "terminationBehavior": "terminate"
    })
}

fn gentle_reminder_response(markdown: &str) -> serde_json::Value {
    serde_json::json!({
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "",
                    "metadata": {
                        "user_markdown": markdown
                    }
                }
            }
        ],
        "terminationBehavior": ""
    })
}

/// Pure local `<2ms` `PreInvocation` handler: reads ONLY `<1KB` `hook-hint.json`.
/// Never touches SQLite databases, never makes network requests, never blocks turns.
pub fn handle_pre_invocation_payload(
    home: &Path,
    exe_path: Option<&Path>,
    payload: &serde_json::Value,
    now_ms: i64,
) -> serde_json::Value {
    // Only evaluate on the initial turn invocation (`invocationNum == 0`); skip mid-turn tool-call rounds.
    if payload
        .get("invocationNum")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        > 0
    {
        return serde_json::json!({});
    }
    let raw_input = payload
        .get("lastUserInput")
        .or_else(|| payload.get("prompt"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let hint_path = hook_hint_path(home);
    let hint: Option<HookHintCache> = read_json_opt(&hint_path);

    // Zero-token `/family` or `/agy-board` quick commands (served strictly from <1KB local cache)
    if let Some(sub) = parse_slash_command(raw_input) {
        match sub {
            "help" => {
                return zero_token_markdown_response(
                    "### `agy-board` 快捷指令 *(0 Tokens · 本地瞬时)*\n\n\
                     - `/family` — 查看本地缓存的 4 池剩余额度与今日用量快照\n\
                     - `/family sync` — 后台无阻塞派生 `agy-board sync --bg`\n\
                     - 终端运行 `agy-board status` 查看完整排行榜，或 `agy-board open` 打开网页看板",
                );
            }
            "sync" => {
                let spawned = exe_path.is_some_and(|exe| spawn_detached_bg_sync(exe, home));
                let msg = if spawned {
                    "⚡ 已在后台启动 `agy-board sync --bg` 增量同步（零阻塞 · 0 Tokens）。稍后输入 `/family` 可查看最新缓存。"
                } else {
                    "⚠️ 未能派生后台同步进程，请在终端运行 `agy-board sync`。"
                };
                return zero_token_markdown_response(msg);
            }
            _ => {
                let Some(h) = hint else {
                    return zero_token_markdown_response(
                        "尚未生成本地看板缓存。请在终端运行 `agy-board join <invite-uri>` 或 `agy-board sync`。",
                    );
                };
                return zero_token_markdown_response(&render_cached_hint_markdown(&h));
            }
        }
    }

    // Optional gentle low-quota reminder (never blocks!)
    let Some(mut h) = hint else {
        return serde_json::json!({});
    };
    if h.account_status == "mismatch" || now_ms - h.last_reminded_at < REMINDER_COOLDOWN_MS {
        return serde_json::json!({});
    }

    let mut low_items = Vec::new();
    for (label, pct_opt) in [
        ("Gemini 5h", h.gemini_5h_pct),
        ("Gemini 周", h.gemini_weekly_pct),
        ("Claude/GPT 5h", h.tp_5h_pct),
        ("Claude/GPT 周", h.tp_weekly_pct),
    ] {
        if let Some(pct) = pct_opt
            && pct <= LOW_QUOTA_THRESHOLD_PCT
        {
            low_items.push(format!("{label} 仅剩 `{pct:.1}%`"));
        }
    }

    if low_items.is_empty() {
        return serde_json::json!({});
    }

    h.last_reminded_at = now_ms;
    let _ = write_json_compact_atomic(&hint_path, &h);
    let url_part = if h.board_url.is_empty() {
        String::new()
    } else {
        format!(" · [打开看板]({})", h.board_url)
    };
    gentle_reminder_response(&format!(
        "> **agy-board 温和提醒**：家庭组共享额度偏低（{}），建议酌情错峰或切换轻量化模型{url_part}。",
        low_items.join("，")
    ))
}

fn parse_slash_command(input: &str) -> Option<&'static str> {
    let mut parts = input.split_whitespace();
    let head = parts.next()?;
    if !head.eq_ignore_ascii_case("/family") && !head.eq_ignore_ascii_case("/agy-board") {
        return None;
    }
    match parts.next() {
        None => Some("status"),
        Some(arg) if arg.eq_ignore_ascii_case("status") && parts.next().is_none() => Some("status"),
        Some(arg) if arg.eq_ignore_ascii_case("sync") && parts.next().is_none() => Some("sync"),
        Some(arg)
            if (arg.eq_ignore_ascii_case("help") || arg == "-h" || arg == "--help")
                && parts.next().is_none() =>
        {
            Some("help")
        }
        _ => None,
    }
}

fn render_cached_hint_markdown(h: &HookHintCache) -> String {
    let fmt_pct = |opt: Option<f64>| match opt {
        Some(v) => format!("`{v:.1}%`"),
        None => "`—`".to_string(),
    };
    let tier = if h.plan_tier.is_empty() {
        String::new()
    } else {
        format!(" ({})", h.plan_tier)
    };
    let share = h
        .share_pct
        .map(|s| format!(" · 组内占比 `{s:.1}%`"))
        .unwrap_or_default();
    let acct = match h.account_status.as_str() {
        "verified" => "✓ 家庭组账号",
        "mismatch" => "⏸ 非家庭组账号（增量自动免计）",
        "unbound" => "未绑定邮箱限制",
        _ => "待检测",
    };
    let link = if h.board_url.is_empty() {
        String::new()
    } else {
        format!("\n\n看板地址：{}", h.board_url)
    };
    format!(
        "### {} · 本地瞬时快照 *(0 Tokens)*\n\n\
         - **共享额度余量{tier}**：Gemini 5h {} · 周 {} ｜ Claude & GPT 5h {} · 周 {}\n\
         - **当前成员**：**{}**（{acct}） · 近 24h `{}` Tokens / 参考 `${:.2}`{share}{link}",
        if h.board_title.is_empty() {
            "Antigravity 家庭组"
        } else {
            &h.board_title
        },
        fmt_pct(h.gemini_5h_pct),
        fmt_pct(h.gemini_weekly_pct),
        fmt_pct(h.tp_5h_pct),
        fmt_pct(h.tp_weekly_pct),
        if h.member_name.is_empty() {
            "本机成员"
        } else {
            &h.member_name
        },
        h.today_tokens,
        h.today_usd
    )
}

fn record_discovered_conversation_root_from_hook(home: &Path, payload: &serde_json::Value) {
    let Some(artifact_dir) = payload.get("artifactDirectoryPath").and_then(|v| v.as_str()) else {
        return;
    };
    let artifact_path = Path::new(artifact_dir.trim());
    let Some(brain_dir) = artifact_path.parent() else {
        return;
    };
    if brain_dir.file_name().and_then(|s| s.to_str()) != Some("brain") {
        return;
    }
    let Some(app_data_dir) = brain_dir.parent() else {
        return;
    };
    let conv_dir = app_data_dir.join("conversations");
    if !conv_dir.is_dir() {
        return;
    }
    let conv_str = conv_dir.to_string_lossy().into_owned();
    let disc_path = discovered_roots_path(home);
    let mut existing: Vec<String> = read_json_opt(&disc_path).unwrap_or_default();
    if !existing.contains(&conv_str) && existing.len() < 32 {
        existing.push(conv_str);
        let _ = write_json_compact_atomic(&disc_path, &existing);
    }
}

pub fn run_hook_event(home: &Path, event: &str) {
    let mut raw = String::new();
    let _ = std::io::stdin().read_to_string(&mut raw);
    let payload: serde_json::Value = serde_json::from_str(raw.trim()).unwrap_or_else(|_| serde_json::json!({}));
    let now = now_ms();
    let exe_opt = env::current_exe().ok();

    match event {
        "pre-invocation" => {
            let out = handle_pre_invocation_payload(home, exe_opt.as_deref(), &payload, now);
            println!("{}", serde_json::to_string(&out).unwrap_or_else(|_| "{}".to_string()));
        }
        "stop" => {
            record_discovered_conversation_root_from_hook(home, &payload);
            if let Some(email) = extract_email_from_hook_json(&payload) {
                let _ = record_active_account_from_email(home, &email, "cli", "stop-hook", now);
            }
            let rep = inspect_hooks(home);
            if let Some(exe) = &exe_opt
                && (rep.hook_installed || rep.secondary_hooks_installed > 0)
            {
                let _ = maybe_trigger_throttled_bg_sync(home, exe, now);
            }
            println!("{{}}");
        }
        "statusline" => {
            let depth: u32 = env::var("AGY_BOARD_STATUSLINE_DEPTH")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            if depth >= 2 {
                return;
            }
            let captured = ingest_statusline_payload(home, &payload, now);
            if let Some(rep) = &captured {
                // Keep <1KB hook-hint.json fresh with latest passive quota percentages
                let cfg: ClientConfig =
                    read_json_opt(&client_config_path(home)).unwrap_or_default();
                let prev_hint: HookHintCache =
                    read_json_opt(&hook_hint_path(home)).unwrap_or_default();
                crate::sync::update_hook_hint_cache(
                    home,
                    &cfg,
                    Some(rep),
                    None,
                    None,
                    &prev_hint.account_status,
                    prev_hint.today_tokens,
                    prev_hint.today_usd,
                );
                if let Some(exe) = &exe_opt {
                    let _ = maybe_trigger_throttled_bg_sync(home, exe, now);
                }
            }

            // Forward raw stdin to user's original statusLine command if chained
            if let Some(chain) = read_json_opt::<ChainedStatusLine>(&statusline_chain_path(home))
                && chain.enabled
                && !chain.command.trim().is_empty()
                && !is_managed_statusline_command(&chain.command)
            {
                if let Some(forwarded) = run_chained_shell_statusline(&chain.command, &raw, depth + 1)
                {
                    print!("{forwarded}");
                    let _ = std::io::stdout().flush();
                }
                return;
            }

            if let Some(rep) = &captured {
                let compact = format_compact_statusline(rep);
                if !compact.is_empty() {
                    print!("{compact}");
                    let _ = std::io::stdout().flush();
                }
            }
        }
        _ => {
            println!("{{}}");
        }
    }
}

fn run_chained_shell_statusline(command_line: &str, stdin_raw: &str, next_depth: u32) -> Option<String> {
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/C", command_line]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", command_line]);
        c
    };
    cmd.env("AGY_BOARD_STATUSLINE_DEPTH", next_depth.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = cmd.spawn().ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_raw.as_bytes());
    }
    let output = child.wait_with_output().ok()?;
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::config_dir;
    use tempfile::TempDir;

    const INTERVAL: i64 = 60_000;

    fn lock(last_spawn_ms: i64, trailing_due_ms: Option<i64>) -> ThrottleLock {
        ThrottleLock {
            last_spawn_ms,
            trailing_due_ms,
        }
    }

    #[test]
    fn plans_a_trailing_sync_once_per_throttle_window() {
        assert_eq!(plan_bg_sync(None, 1_000, INTERVAL), BgSyncPlan::Now);
        assert_eq!(
            plan_bg_sync(Some(&lock(0, None)), INTERVAL, INTERVAL),
            BgSyncPlan::Now
        );
        // Clock set back below the last spawn: sync now instead of scheduling into the future
        assert_eq!(
            plan_bg_sync(Some(&lock(100_000, None)), 50_000, INTERVAL),
            BgSyncPlan::Now
        );
        assert_eq!(
            plan_bg_sync(Some(&lock(0, None)), 10_000, INTERVAL),
            BgSyncPlan::Trailing { due_ms: INTERVAL }
        );
        assert_eq!(
            plan_bg_sync(Some(&lock(0, Some(INTERVAL))), 20_000, INTERVAL),
            BgSyncPlan::AlreadyScheduled
        );
        // A due time left over from an earlier window does not count for this one
        assert_eq!(
            plan_bg_sync(Some(&lock(100_000, Some(INTERVAL))), 110_000, INTERVAL),
            BgSyncPlan::Trailing {
                due_ms: 100_000 + INTERVAL
            }
        );
    }

    #[test]
    fn trailing_sync_is_skipped_once_a_later_sync_started() {
        let needed = |l: ThrottleLock| trailing_sync_still_needed(Some(&l), INTERVAL);
        assert!(trailing_sync_still_needed(None, INTERVAL));
        assert!(needed(lock(0, Some(INTERVAL))));
        assert!(!needed(lock(INTERVAL, None)));
        assert!(!needed(lock(INTERVAL + 5_000, None)));
    }

    fn throttle_lock(home: &Path) -> ThrottleLock {
        read_json_opt(&sync_throttle_path(home)).expect("throttle lock written")
    }

    fn lock_state(home: &Path) -> (i64, Option<i64>) {
        let l = throttle_lock(home);
        (l.last_spawn_ms, l.trailing_due_ms)
    }

    #[test]
    fn hook_events_inside_the_window_leave_one_trailing_sync_that_runs_unless_superseded() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        fs::create_dir_all(config_dir(home)).unwrap();
        let cfg = ClientConfig {
            url: "https://board.example".into(),
            token: "agm_test".into(),
            ..Default::default()
        };
        write_json_atomic(&client_config_path(home), &cfg).unwrap();
        // Nothing is actually spawned: only the lock bookkeeping is under test
        let exe = home.join("no-such-agy-board");
        let t0 = now_ms() - 2 * INTERVAL;

        maybe_trigger_throttled_bg_sync(home, &exe, t0);
        assert_eq!(throttle_lock(home).trailing_due_ms, None);
        // Second turn 10s later: throttled, so one trailing sync is scheduled for the window's end
        maybe_trigger_throttled_bg_sync(home, &exe, t0 + 10_000);
        assert_eq!(lock_state(home), (t0, Some(t0 + INTERVAL)));
        // Third turn: already scheduled, nothing changes
        maybe_trigger_throttled_bg_sync(home, &exe, t0 + 20_000);
        assert_eq!(lock_state(home), (t0, Some(t0 + INTERVAL)));

        // The trailing process wakes after the due time (already past here) and claims the sync
        assert!(wait_for_trailing_sync(home, t0 + INTERVAL));
        let l = throttle_lock(home);
        assert!(l.last_spawn_ms >= t0 + INTERVAL);
        assert_eq!(l.trailing_due_ms, None);
        // A second process for the same due time finds it already done
        assert!(!wait_for_trailing_sync(home, t0 + INTERVAL));
    }

    #[test]
    fn trailing_sync_steps_aside_when_a_regular_sync_ran_after_the_window() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        fs::create_dir_all(config_dir(home)).unwrap();
        let cfg = ClientConfig {
            url: "https://board.example".into(),
            token: "agm_test".into(),
            ..Default::default()
        };
        write_json_atomic(&client_config_path(home), &cfg).unwrap();
        let exe = home.join("no-such-agy-board");
        let t0 = now_ms() - 3 * INTERVAL;

        maybe_trigger_throttled_bg_sync(home, &exe, t0);
        maybe_trigger_throttled_bg_sync(home, &exe, t0 + 10_000);
        // Another turn ends after the window, before the trailing process wakes: it syncs normally
        maybe_trigger_throttled_bg_sync(home, &exe, t0 + INTERVAL + 1_000);
        assert_eq!(throttle_lock(home).trailing_due_ms, None);
        assert!(!wait_for_trailing_sync(home, t0 + INTERVAL));
    }
}
