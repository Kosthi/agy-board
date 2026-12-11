mod account;
mod cli;
mod config;
mod hook;
mod protobuf;
mod quota;
mod scanner;
mod sync;
mod update;

use crate::account::detect_local_active_account;
use crate::cli::{AutoUpdateToggle, Cli, Commands, HookAction};
use crate::config::{
    CLIENT_VERSION, ClientConfig, account_ledger_path, client_config_path, get_or_create_device_id,
    now_ms, read_json_opt, resolve_home_dir, synced_hashes_path, update_state_path,
    write_json_atomic,
};
use crate::hook::{
    inspect_hooks, install_hooks, run_hook_event, uninstall_hooks, wait_for_trailing_sync,
};
use crate::quota::{AgyProbeOutcome, probe_agy_usage_cli, read_cached_quota_for_sync};
use crate::sync::{
    build_sync_bundle, create_member_invite, execute_sync, fetch_board_summary,
    request_login_ticket, verify_member_token,
};
use agy_board_protocol::{
    CreateMemberRequest, decode_invite_input, hash_email_sha256, mask_email_hint,
    normalize_base_url, normalize_email,
};
use clap::Parser;
use std::env;
use std::fs;
use std::path::Path;
use std::process::{Command, ExitCode};

fn main() -> ExitCode {
    let cli = Cli::parse();
    let home = resolve_home_dir();

    match run(cli, &home) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("❌ {err}");
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli, home: &Path) -> Result<(), String> {
    match cli.command {
        Commands::HookRun { event } => {
            run_hook_event(home, event.as_str());
            Ok(())
        }
        Commands::Join {
            invite_uri,
            admin_key,
            no_hook,
        } => cmd_join(home, &invite_uri, admin_key, no_hook),
        Commands::Status { period, local } => cmd_status(home, &period, local),
        Commands::Sync {
            full,
            refresh_quota,
            dry_run,
            bg,
            trailing_due_ms,
        } => {
            // Trailing sync scheduled by a throttled hook: wait out the window, skip if another sync ran
            if let Some(due_ms) = trailing_due_ms
                && !wait_for_trailing_sync(home, due_ms)
            {
                return Ok(());
            }
            cmd_sync(home, full, refresh_quota, dry_run, bg)
        }
        Commands::Update { check, auto } => cmd_update(home, check, auto),
        Commands::Hook { action } => cmd_hook(home, action),
        Commands::Invite {
            name,
            email,
            role,
            url,
            admin_key,
        } => cmd_invite(home, &name, email.as_deref(), role.as_str(), url, admin_key),
        Commands::Open { print_only } => cmd_open(home, print_only),
    }
}

fn cmd_join(
    home: &Path,
    invite_uri: &str,
    admin_key: Option<String>,
    no_hook: bool,
) -> Result<(), String> {
    let decoded = decode_invite_input(invite_uri)?;
    let me = verify_member_token(&decoded.url, &decoded.token)?;
    let device_id = get_or_create_device_id(home, None);

    let prev_cfg: Option<ClientConfig> = read_json_opt(&client_config_path(home));
    let expected_hash = me
        .expected_email_hash
        .or(decoded.expected_email_hash);

    // Reset delta sync hashes & watermark ledger when switching boards or bound account
    if prev_cfg.as_ref().is_some_and(|p| {
        p.url != decoded.url || p.expected_email_hash != expected_hash || p.member_id != me.member_id
    }) {
        let _ = fs::remove_file(synced_hashes_path(home));
        let _ = fs::remove_file(account_ledger_path(home));
    }

    let (prev_extra_scan, prev_extra_gemini, prev_agy_bin, prev_auto_update) = prev_cfg
        .as_ref()
        .map(|p| {
            (
                p.extra_scan_dirs.clone(),
                p.extra_gemini_dirs.clone(),
                p.agy_bin.clone(),
                p.auto_update,
            )
        })
        .unwrap_or_default();

    let cfg = ClientConfig {
        url: decoded.url.clone(),
        token: decoded.token,
        admin_key: admin_key.or_else(|| prev_cfg.and_then(|p| p.admin_key)),
        member_id: me.member_id,
        member_name: me
            .member_name
            .filter(|s| !s.is_empty())
            .unwrap_or(decoded.member_name),
        role: me.role,
        board_title: me
            .board_title
            .filter(|s| !s.is_empty())
            .unwrap_or(decoded.board_title),
        expected_email_hash: expected_hash,
        device_id: Some(device_id),
        sync_interval_seconds: Some(60),
        extra_scan_dirs: prev_extra_scan,
        extra_gemini_dirs: prev_extra_gemini,
        agy_bin: prev_agy_bin,
        auto_update: prev_auto_update,
    };
    write_json_atomic(&client_config_path(home), &cfg)?;

    println!(
        "✅ 已加入家庭组看板「{}」({}) — 成员：{}",
        if cfg.board_title.is_empty() {
            "Antigravity 家庭组"
        } else {
            &cfg.board_title
        },
        cfg.url,
        if cfg.member_name.is_empty() {
            "已验证成员"
        } else {
            &cfg.member_name
        }
    );

    if !no_hook
        && let Ok(exe) = env::current_exe()
        && let Ok(rep) = install_hooks(home, &exe)
    {
        println!(
            "🔗 已配置零阻塞 Hook ({}{}) 与 CLI statusLine 串联{}",
            rep.hooks_file.display(),
            if rep.secondary_hooks_installed > 0 {
                format!(" + {} 个 T3/隔离实例", rep.secondary_hooks_installed)
            } else {
                String::new()
            },
            rep.chained_statusline
                .as_ref()
                .map(|c| format!("（已保留原命令: {c}）"))
                .unwrap_or_default()
        );
    }

    match execute_sync(home, &cfg, true, true, false) {
        Ok((bundle, Some(resp))) => {
            println!(
                "📊 首次同步完成：扫描 {} 个会话库，上报 {} 个小时桶（服务端确认 {} 桶）",
                bundle.scanned_dbs + bundle.cached_dbs,
                bundle.changed_buckets,
                resp.accepted_buckets
            );
            if let Some(note) = bundle.probe_note {
                println!("ℹ️ 额度采集提示：{note}");
            }
        }
        Ok(_) => {}
        Err(e) => {
            eprintln!("⚠️ 首次同步未完成（配置已保存，稍后可运行 `agy-board sync` 重试）：{e}");
        }
    }
    Ok(())
}

fn cmd_sync(
    home: &Path,
    full: bool,
    refresh_quota: bool,
    dry_run: bool,
    bg: bool,
) -> Result<(), String> {
    let cfg: ClientConfig = read_json_opt(&client_config_path(home)).unwrap_or_default();

    if dry_run {
        let bundle = build_sync_bundle(home, &cfg, full, refresh_quota);
        let json = serde_json::to_string_pretty(&bundle.request).map_err(|e| e.to_string())?;
        println!("{json}");
        eprintln!(
            "🔎 [Dry-Run] 本地会话库：新扫 {} / 缓存跳过 {} / 索引库忽略 {} (错误 {}) ｜ 总小时桶 {} / 待上报变更 {} ｜ 账号状态：{}{} ",
            bundle.scanned_dbs,
            bundle.cached_dbs,
            bundle.skipped_index_dbs,
            bundle.scan_errors.len(),
            bundle.total_buckets,
            bundle.changed_buckets,
            bundle.request.account.status,
            if bundle.paused_by_mismatch { " (暂停上报)" } else { "" }
        );
        if let Some(note) = bundle.probe_note {
            eprintln!("ℹ️ 额度采集提示：{note}");
        }
        return Ok(());
    }

    let result = execute_sync(home, &cfg, full, refresh_quota, false);
    if bg {
        // Hook-spawned background syncs also look for a new client release (at most once a day)
        update::maybe_auto_update(home, &cfg);
    }
    match result {
        Ok((bundle, Some(resp))) => {
            if !bg {
                if resp.paused_by_account_mismatch {
                    println!(
                        "⏸ 当前活跃账号为非家庭组 Google 账号：本时段增量已记入本地差额账本免计，切回家庭组账号后自动恢复。"
                    );
                } else {
                    println!(
                        "✅ 同步成功（{}）：新扫 {} 库 / 缓存命中 {} 库 ｜ 变更 {} 桶（确认 {} 桶）{}",
                        bundle.request.sync_mode,
                        bundle.scanned_dbs,
                        bundle.cached_dbs,
                        bundle.changed_buckets,
                        resp.accepted_buckets,
                        if resp.quota_updated {
                            " ｜ 已更新官方共享池余量"
                        } else {
                            ""
                        }
                    );
                }
                if let Some(note) = bundle.probe_note {
                    println!("ℹ️ {note}");
                }
            }
            Ok(())
        }
        Ok(_) => Ok(()),
        Err(e) => {
            if bg {
                // Fail silently in background Stop hook mode
                Ok(())
            } else {
                Err(e)
            }
        }
    }
}

fn cmd_update(home: &Path, check: bool, auto: Option<AutoUpdateToggle>) -> Result<(), String> {
    if let Some(toggle) = auto {
        let path = client_config_path(home);
        let mut cfg: ClientConfig = read_json_opt(&path).unwrap_or_default();
        cfg.auto_update = Some(toggle == AutoUpdateToggle::On);
        write_json_atomic(&path, &cfg)?;
        println!(
            "{}",
            if toggle == AutoUpdateToggle::On {
                "✅ 已开启后台自动更新：同步时每天检查一次 GitHub Release"
            } else {
                "⏸ 已关闭后台自动更新；仍可随时运行 `agy-board update` 手动更新"
            }
        );
        return Ok(());
    }

    let install = !check && update::RELEASE_BUILD;
    if !check && !update::RELEASE_BUILD {
        println!("ℹ️ 这是本地编译的客户端，不会替换自身；下面只检查 GitHub 上的最新版本。");
    }
    match update::run_update(home, install, now_ms())? {
        update::UpdateOutcome::UpToDate(latest) => {
            println!("✅ 已是最新版本 {CLIENT_VERSION}（GitHub 最新 v{latest}）")
        }
        update::UpdateOutcome::Available(latest) => println!(
            "⬆️ 有新版本 v{latest}（当前 {CLIENT_VERSION}）{}",
            if update::RELEASE_BUILD {
                "：运行 `agy-board update` 安装"
            } else {
                ""
            }
        ),
        update::UpdateOutcome::Updated(latest) => {
            println!("✅ 已从 {CLIENT_VERSION} 更新到 {latest}（已校验 SHA-256）")
        }
    }
    Ok(())
}

fn describe_update_state(home: &Path, cfg: &ClientConfig, now: i64) -> String {
    if !update::RELEASE_BUILD {
        return "本地编译版本，不自动更新".to_string();
    }
    let state: update::UpdateState = read_json_opt(&update_state_path(home)).unwrap_or_default();
    let mut text = if cfg.auto_update == Some(false) {
        "自动更新：已关闭".to_string()
    } else {
        "自动更新：开".to_string()
    };
    if state.last_checked_at > 0 {
        let hours = (now - state.last_checked_at).max(0) / 3_600_000;
        text.push_str(&format!("（{hours} 小时前检查"));
        if let Some(latest) = &state.latest_version {
            text.push_str(&format!("，最新 v{latest}"));
        }
        text.push('）');
        if let Some(latest) = state
            .latest_version
            .as_deref()
            .filter(|v| update::is_newer(v, CLIENT_VERSION))
        {
            text.push_str(&format!(" ｜ v{latest} 待安装：运行 `agy-board update`"));
        }
    }
    if let Some(err) = &state.last_error {
        text.push_str(&format!(" ｜ 上次检查失败：{err}"));
    }
    text
}

fn format_countdown_ms(reset_at_ms: Option<i64>, now: i64) -> String {
    let Some(target) = reset_at_ms.filter(|&t| t > now) else {
        return "未激活/待重置".to_string();
    };
    let mins = ((target - now) + 59_999) / 60_000;
    if mins < 60 {
        format!("{mins}m 后重置")
    } else if mins < 24 * 60 {
        format!("{}h{}m 后重置", mins / 60, mins % 60)
    } else {
        let hours = mins / 60;
        format!("{}d{}h 后重置", hours / 24, hours % 24)
    }
}

fn make_ascii_bar(pct: f64, width: usize) -> String {
    let clamped = pct.clamp(0.0, 100.0);
    let filled = ((clamped / 100.0) * (width as f64)).round() as usize;
    let empty = width.saturating_sub(filled);
    format!("{}{}", "█".repeat(filled), "░".repeat(empty))
}

fn cmd_status(home: &Path, period: &str, local_only: bool) -> Result<(), String> {
    let now = now_ms();
    let cfg: ClientConfig = read_json_opt(&client_config_path(home)).unwrap_or_default();
    let detected = detect_local_active_account(home, cfg.expected_email_hash.as_deref(), now);

    println!("=== agy-board 状态总览 ===");
    println!(
        "客户端版本   : {CLIENT_VERSION} ｜ {}",
        describe_update_state(home, &cfg, now)
    );
    println!(
        "本机活跃账号 : {} (来源: {})",
        detected
            .masked_email
            .as_deref()
            .unwrap_or(if detected.email_hash.is_some() {
                "已检测 SHA-256"
            } else {
                "未检测到登录"
            }),
        detected.source
    );

    // Probe or read cached official CLI quota
    let quota_rep = match probe_agy_usage_cli(home, &detected, now) {
        AgyProbeOutcome::Captured(rep) => Some(rep),
        outcome => {
            let msg = match &outcome {
                AgyProbeOutcome::NeedsUpgrade { message, .. }
                | AgyProbeOutcome::NeedsSignIn { message }
                | AgyProbeOutcome::NotInstalled { message }
                | AgyProbeOutcome::Failed { message } => message.as_str(),
                AgyProbeOutcome::Captured(_) => "",
            };
            if !msg.is_empty() {
                println!("官方额度探测 : {msg}");
            }
            read_cached_quota_for_sync(
                home,
                cfg.expected_email_hash.as_deref(),
                detected.email_hash.as_deref(),
            )
        }
    };

    if let Some(q) = &quota_rep {
        println!(
            "本机额度快照 : 来源 {}{}",
            q.source,
            q.plan_tier
                .as_ref()
                .map(|t| format!(" · {t}"))
                .unwrap_or_default()
        );
        for (id, label) in [
            ("gemini-5h", "Gemini 5h       "),
            ("gemini-weekly", "Gemini Weekly   "),
            ("3p-5h", "Claude & GPT 5h "),
            ("3p-weekly", "Claude & GPT Wk "),
        ] {
            if let Some(w) = q.buckets.get(id) {
                let pct = w.remaining_fraction * 100.0;
                println!(
                    "  {label} [{}] {:>5.1}% 剩余 ({})",
                    make_ascii_bar(pct, 16),
                    pct,
                    format_countdown_ms(w.reset_at_ms, now)
                );
            }
        }
    }

    let bundle = build_sync_bundle(home, &cfg, false, false);
    println!(
        "本地会话统计 : 近 24h {} Tokens (参考 ${:.4}) ｜ 近 31 天共 {} 个小时桶（待同步 {} 桶）",
        bundle.local_today_tokens,
        bundle.local_today_usd,
        bundle.total_buckets,
        bundle.changed_buckets
    );

    if local_only || cfg.url.trim().is_empty() {
        if cfg.url.trim().is_empty() {
            println!("远端家庭看板 : 尚未加入（使用 `agy-board join <invite-uri>` 加入）");
        }
        return Ok(());
    }

    println!("\n--- 远端家庭组看板 ({}) [{}] ---", cfg.url, period);
    let board = fetch_board_summary(&cfg, period)?;
    println!(
        "家庭组名称   : {} ｜ 在线 {}/{} 人 ｜ 周期总计 {} Tokens / 参考 ${:.2}",
        board.board_title,
        board.summary.online_count,
        board.summary.member_count,
        board.summary.total_tokens,
        board.summary.total_usd
    );

    if board.shared_quota.configured {
        println!(
            "共享额度共识 : {}",
            if board.shared_quota.plan_tier.is_empty() {
                "已同步"
            } else {
                &board.shared_quota.plan_tier
            }
        );
        for p in &board.shared_quota.pools {
            if let Some(pct) = p.remaining_pct {
                let used = 100.0 - pct;
                let drop_info = if p.partial_cycle && used > 0.1 {
                    // Began before tracking start: only the drop since the first reading after it is attributed
                    match (p.baseline_observed_at, p.drop_pct.unwrap_or(0.0)) {
                        (None, _) => format!(" · 本周期已用 {used:.1}%，待起算后读数"),
                        (Some(_), d) if d > 0.0 => {
                            format!(" · 本周期已用 {used:.1}%，起算后掉点 -{d:.1}%")
                        }
                        (Some(_), _) => format!(" · 本周期已用 {used:.1}%，起算后未掉点"),
                    }
                } else {
                    p.drop_pct
                        .filter(|&d| d > 0.0)
                        .map(|d| format!(" · 本周期掉点 -{d:.1}%"))
                        .unwrap_or_default()
                };
                println!(
                    "  {:<18} [{}] {:>5.1}% 剩余 ({}){}",
                    p.label,
                    make_ascii_bar(pct, 16),
                    pct,
                    format_countdown_ms(p.reset_at, now),
                    drop_info
                );
            }
        }
    }

    if !board.members.is_empty() {
        println!("\n成员排行 ({period}):");
        for m in &board.members {
            let status_icon = if m.online { "🟢" } else { "⚪" };
            let acct_tag = match m.account_status.as_str() {
                "mismatch" => " [非家庭号免计]",
                "verified" => " [✓家庭号]",
                _ => "",
            };
            println!(
                "  {status_icon} {:<14} {:>5.1}% ｜ {:>10} Tokens ｜ {:>5} 步 ｜ 参考 ${:.2}{acct_tag}",
                m.name, m.share_pct, m.total_tokens, m.steps, m.est_usd
            );
        }
    }
    Ok(())
}

fn cmd_hook(home: &Path, action: HookAction) -> Result<(), String> {
    match action {
        HookAction::On => {
            let exe = env::current_exe().map_err(|e| format!("无法获取当前可执行文件路径: {e}"))?;
            let rep = install_hooks(home, &exe)?;
            println!("✅ 已启用 agy-board 零阻塞 Hook 与 CLI statusLine 串联");
            print_hook_report(&rep);
        }
        HookAction::Off => {
            let rep = uninstall_hooks(home)?;
            println!("✅ 已移除 agy-board Hook 并恢复原有 statusLine 配置");
            print_hook_report(&rep);
        }
        HookAction::Status => {
            let rep = inspect_hooks(home);
            print_hook_report(&rep);
        }
    }
    Ok(())
}

fn print_hook_report(rep: &hook::HookStatusReport) {
    println!(
        "  PreInvocation / Stop : {} ({})",
        if rep.hook_installed { "已安装" } else { "未安装" },
        rep.hooks_file.display()
    );
    if !rep.secondary_hooks_files.is_empty() {
        println!(
            "  T3 / 隔离实例 Hook   : 已同步 {}/{} 个隔离配置目录",
            rep.secondary_hooks_installed,
            rep.secondary_hooks_files.len()
        );
    }
    println!(
        "  /family Skill        : {} ({})",
        if rep.skill_installed { "已安装" } else { "未安装" },
        rep.skill_file.display()
    );
    println!(
        "  CLI statusLine 串联  : {}{} ({})",
        if rep.statusline_installed {
            "已启用"
        } else {
            "未启用"
        },
        rep.chained_statusline
            .as_ref()
            .map(|c| format!(" [链式保留: {c}]"))
            .unwrap_or_default(),
        rep.settings_file.display()
    );
}

fn cmd_invite(
    home: &Path,
    name: &str,
    email: Option<&str>,
    role: &str,
    url_override: Option<String>,
    admin_key_override: Option<String>,
) -> Result<(), String> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err("成员名称不能为空".to_string());
    }

    let mut cfg: ClientConfig = read_json_opt(&client_config_path(home)).unwrap_or_default();
    let target_url = match url_override {
        Some(u) if !u.trim().is_empty() => normalize_base_url(&u)?,
        _ if !cfg.url.trim().is_empty() => normalize_base_url(&cfg.url)?,
        _ => {
            return Err(
                "请先运行 `agy-board join <invite-uri>`，或通过 `--url <看板地址> --admin-key <密钥>` 指定目标看板"
                    .to_string(),
            );
        }
    };

    let admin_key = admin_key_override
        .filter(|s| !s.trim().is_empty())
        .or_else(|| cfg.admin_key.clone());

    if admin_key.is_none() && cfg.token.trim().is_empty() {
        return Err("缺少管理员凭据：请提供 `--admin-key`（或环境变量 AGY_BOARD_ADMIN_KEY），或使用 admin 角色成员加入看板".to_string());
    }

    let (expected_email_hash, email_hint) = if let Some(raw_em) = email {
        let clean = normalize_email(raw_em)
            .ok_or_else(|| format!("邮箱格式无效: {raw_em}"))?;
        (hash_email_sha256(&clean), mask_email_hint(&clean))
    } else {
        (None, None)
    };

    let req = CreateMemberRequest {
        name: trimmed_name.to_string(),
        role: role.to_string(),
        expected_email_hash,
        email_hint,
    };

    let resp = create_member_invite(
        &target_url,
        if cfg.url == target_url && !cfg.token.is_empty() {
            Some(cfg.token.as_str())
        } else {
            None
        },
        admin_key.as_deref(),
        &req,
    )?;

    // Persist URL & admin_key if running before joining
    if cfg.url.is_empty() && admin_key.is_some() {
        cfg.url = target_url;
        cfg.admin_key = admin_key;
        if let Some(t) = &resp.board_title {
            cfg.board_title = t.clone();
        }
        let _ = write_json_atomic(&client_config_path(home), &cfg);
    }

    println!("✅ 已创建家庭组成员：{} (角色: {})", resp.member.name, resp.member.role);
    if let Some(hint) = &resp.member.email_hint {
        println!("🔒 绑定邮箱哈希：{} (明文未上传，仅校验 SHA-256)", hint);
    }
    println!("\n邀请链接：");
    println!("  {}", resp.invite_uri);
    println!("\n发送给成员的一键入组命令：");
    println!("  agy-board join \"{}\"", resp.invite_uri);
    Ok(())
}

fn cmd_open(home: &Path, print_only: bool) -> Result<(), String> {
    let cfg: ClientConfig = read_json_opt(&client_config_path(home)).unwrap_or_default();
    if cfg.url.trim().is_empty() {
        return Err("尚未关联任何家庭组看板，请先执行 `agy-board join <invite-uri>`".to_string());
    }

    let target_url = if !cfg.token.trim().is_empty() || cfg.admin_key.is_some() {
        match request_login_ticket(&cfg, 120) {
            Ok(t) => {
                println!(
                    "🔑 已签发一次性免密登录链接（{} · {} 秒内单次有效）：",
                    t.scope, t.expires_in_sec
                );
                t.enter_url
            }
            Err(_) => normalize_base_url(&cfg.url)?,
        }
    } else {
        normalize_base_url(&cfg.url)?
    };

    println!("  {target_url}");
    if !print_only {
        open_in_system_browser(&target_url);
    }
    Ok(())
}

fn open_in_system_browser(url: &str) {
    let _ = if cfg!(target_os = "macos") {
        Command::new("open").arg(url).status()
    } else if cfg!(target_os = "windows") {
        Command::new("cmd").args(["/C", "start", "", url]).status()
    } else {
        Command::new("xdg-open").arg(url).status()
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::{
        DetectedAccount, apply_account_attribution_filter, detect_local_active_account,
    };
    use crate::config::{HookHintCache, hook_hint_path, parse_rfc3339_ms, write_json_compact_atomic};
    use crate::hook::{handle_pre_invocation_payload, install_hooks, uninstall_hooks};
    use crate::quota::{
        AgyProbeOutcome, ingest_statusline_payload, parse_agy_usage_json_output,
        probe_agy_usage_with_binary,
    };
    use crate::scanner::{aggregate_hourly_buckets, scan_conversation_roots};
    use rusqlite::Connection;
    use std::time::Instant;
    use tempfile::TempDir;

    fn pb_varint(mut n: u64) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let mut b = (n & 0x7f) as u8;
            n >>= 7;
            if n > 0 {
                b |= 0x80;
            }
            out.push(b);
            if n == 0 {
                break;
            }
        }
        out
    }

    fn pb_num(field: u32, val: u64) -> Vec<u8> {
        let mut v = pb_varint((field as u64) << 3);
        v.extend(pb_varint(val));
        v
    }

    fn pb_bytes(field: u32, bytes: &[u8]) -> Vec<u8> {
        let mut v = pb_varint(((field as u64) << 3) | 2);
        v.extend(pb_varint(bytes.len() as u64));
        v.extend_from_slice(bytes);
        v
    }

    fn pb_str(field: u32, s: &str) -> Vec<u8> {
        pb_bytes(field, s.as_bytes())
    }

    #[test]
    fn rfc3339_parser_handles_utc_and_offsets_and_epoch_sentinel() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_ms("2026-12-08T06:54:52Z"),
            Some(1_796_712_892_000)
        );
        assert_eq!(
            parse_rfc3339_ms("2026-12-08T14:54:52+08:00"),
            Some(1_796_712_892_000)
        );
    }

    #[test]
    fn agy_usage_json_parses_4_buckets_and_ignores_1970_sentinel() {
        let sample = r#"{
          "conversation_id": "",
          "status": "SUCCESS",
          "response": "",
          "command": {
            "name": "usage",
            "data": {
              "groups": [
                {
                  "name": "Gemini Models",
                  "buckets": [
                    {
                      "id": "gemini-weekly",
                      "window": "weekly",
                      "remaining_fraction": 0.4328,
                      "reset_time": "2026-12-08T06:54:52Z"
                    },
                    {
                      "id": "gemini-5h",
                      "window": "5h",
                      "remaining_fraction": 0.85,
                      "reset_time": "2026-12-08T03:00:00Z"
                    }
                  ]
                },
                {
                  "name": "Claude and GPT models",
                  "buckets": [
                    {
                      "id": "3p-5h",
                      "window": "5h",
                      "remaining_fraction": 1.0,
                      "reset_time": "1970-01-01T00:00:00Z"
                    },
                    {
                      "id": "3p-weekly",
                      "window": "weekly",
                      "remaining_fraction": 0.72,
                      "reset_time": "2026-12-10T00:00:00Z"
                    }
                  ]
                }
              ]
            }
          }
        }"#;

        let fam_hash = hash_email_sha256("alice@gmail.com");
        let detected = DetectedAccount {
            email_hash: fam_hash.clone(),
            masked_email: Some("al***@gmail.com".to_string()),
            source: "desktop-app-storage".to_string(),
            desktop_hash: fam_hash.clone(),
            cli_hash: fam_hash.clone(),
        };

        let rep = parse_agy_usage_json_output(sample, &detected, 1_796_700_000_000).unwrap();
        assert_eq!(rep.email_hash, fam_hash);
        assert_eq!(rep.buckets.len(), 4);
        assert_eq!(
            rep.buckets["gemini-weekly"].reset_at_ms,
            Some(1_796_712_892_000)
        );
        // 1970-01-01T00:00:00Z sentinel MUST be ignored (None)
        assert_eq!(rep.buckets["3p-5h"].reset_time, None);
        assert_eq!(rep.buckets["3p-5h"].reset_at_ms, None);
        assert!((rep.buckets["3p-5h"].remaining_fraction - 1.0).abs() < 1e-6);
    }

    #[test]
    fn a_pool_agy_cannot_read_is_left_out_instead_of_resent_with_its_old_value() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        fs::create_dir_all(crate::config::config_dir(home)).unwrap();
        let hash = hash_email_sha256("alice@gmail.com");
        let detected = DetectedAccount {
            email_hash: hash.clone(),
            masked_email: None,
            source: "desktop-app-storage".to_string(),
            desktop_hash: hash.clone(),
            cli_hash: hash.clone(),
        };
        let usage = |weekly: serde_json::Value| {
            serde_json::json!({
                "status": "SUCCESS",
                "command": { "name": "usage", "data": { "groups": [{ "buckets": [
                    weekly,
                    { "id": "gemini-5h", "remaining_fraction": 0.8, "reset_time": "2026-12-08T03:00:00Z" }
                ]}]}}
            })
            .to_string()
        };
        let first = parse_agy_usage_json_output(
            &usage(serde_json::json!({ "id": "gemini-weekly", "remaining_fraction": 0.4, "reset_time": "2026-12-08T06:54:52Z" })),
            &detected,
            1_000,
        )
        .unwrap();
        crate::quota::save_quota_report_to_cache(home, &first, 1_000);

        // agy omits remaining_fraction when it cannot read a pool's remaining count ("quota info unavailable")
        let second = parse_agy_usage_json_output(
            &usage(serde_json::json!({ "id": "gemini-weekly" })),
            &detected,
            2_000,
        )
        .unwrap();
        crate::quota::save_quota_report_to_cache(home, &second, 2_000);

        // The next upload carries only what was read at 2_000, not the weekly 40% from 1_000 under that time
        let upload = read_cached_quota_for_sync(home, hash.as_deref(), hash.as_deref()).unwrap();
        assert_eq!(upload.observed_at, 2_000);
        assert_eq!(upload.buckets.keys().collect::<Vec<_>>(), ["gemini-5h"]);
    }

    #[cfg(unix)]
    #[test]
    fn agy_probe_handles_old_cli_and_signed_out_gracefully() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = TempDir::new().unwrap();
        let fake_agy = tmp.path().join("agy");

        fs::write(&fake_agy, "#!/bin/sh\necho 'agy 1.5.21'\n").unwrap();
        fs::set_permissions(&fake_agy, fs::Permissions::from_mode(0o755)).unwrap();
        let out = probe_agy_usage_with_binary(
            &fake_agy,
            tmp.path(),
            &DetectedAccount::default(),
            1_796_700_000_000,
        );
        assert!(matches!(out, AgyProbeOutcome::NeedsUpgrade { .. }));

        fs::write(
            &fake_agy,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'agy 1.5.22'; exit 0; fi\necho 'Error: Please sign in to view account usage.' >&2\nexit 1\n",
        )
        .unwrap();
        let out2 = probe_agy_usage_with_binary(
            &fake_agy,
            tmp.path(),
            &DetectedAccount::default(),
            1_796_700_000_000,
        );
        assert!(matches!(out2, AgyProbeOutcome::NeedsSignIn { .. }));
    }

    #[test]
    fn sqlite_scanner_handles_wal_steps_status5_retries_and_skips_index_db() {
        let tmp = TempDir::new().unwrap();
        let conv_dir = tmp.path().join("conversations");
        fs::create_dir_all(&conv_dir).unwrap();

        // 1. Index DB without gen_metadata / steps (e.g. conversation_summaries.db) -> skipped
        {
            let idx_db = conv_dir.join("conversation_summaries.db");
            let conn = Connection::open(&idx_db).unwrap();
            conn.execute_batch("CREATE TABLE summaries (id TEXT PRIMARY KEY, title TEXT);")
                .unwrap();
        }

        // 2. Real WAL-mode conversation DB kept open while scanning read-only!
        let session_db = conv_dir.join("session-wal.db");
        let writer = Connection::open(&session_db).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
                 CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, metadata BLOB);",
            )
            .unwrap();

        let ts_sec = 1_796_700_100u64;
        let stamp = pb_num(1, ts_sec);

        // Primary usage + retry usage on a status=5 (context-compacted) turn!
        let mut usage = Vec::new();
        usage.extend(pb_num(2, 1000)); // uncached input
        usage.extend(pb_num(3, 400)); // output
        usage.extend(pb_num(5, 2000)); // cache read
        usage.extend(pb_num(9, 120)); // thinking
        usage.extend(pb_str(11, "resp-turn-1"));

        let mut retry_usage = Vec::new();
        retry_usage.extend(pb_num(1, 1026)); // claude-opus-4-6 enum fallback
        retry_usage.extend(pb_num(2, 300));
        retry_usage.extend(pb_num(3, 50));
        retry_usage.extend(pb_str(11, "resp-retry-1"));

        let mut gen_inner = Vec::new();
        gen_inner.extend(pb_bytes(4, &usage));
        gen_inner.extend(pb_str(19, "Gemini 4 Carbon (Medium)"));
        gen_inner.extend(pb_bytes(9, &pb_bytes(4, &stamp)));
        let gen_blob = pb_bytes(1, &gen_inner);

        let mut step_blob = Vec::new();
        step_blob.extend(pb_bytes(9, &usage));
        step_blob.extend(pb_bytes(8, &stamp));
        step_blob.extend(pb_bytes(28, &pb_bytes(2, &retry_usage)));

        writer
            .execute("INSERT INTO gen_metadata VALUES (?1, ?2)", (0i64, &gen_blob))
            .unwrap();
        // status = 5 (context-compacted historical turn) MUST be included!
        writer
            .execute(
                "INSERT INTO steps VALUES (?1, 15, 5, ?2)",
                (0i64, &step_blob),
            )
            .unwrap();

        let cache_file = tmp.path().join("scan-cache.json");
        let roots = vec![("desktop", conv_dir.clone())];

        // First scan: reads WAL live while `writer` holds connection open
        let res1 = scan_conversation_roots(&roots, Some(&cache_file), true);
        assert_eq!(res1.errors, Vec::<String>::new());
        assert_eq!(res1.skipped_index_dbs, 1);
        assert_eq!(res1.scanned_dbs, 1);
        assert_eq!(res1.cached_dbs, 0);
        // Deduplicated primary turn (gemini-4-carbon) + distinct retry (claude-opus-4-6) = 2 records
        assert_eq!(res1.records.len(), 2);

        let main_rec = res1
            .records
            .iter()
            .find(|r| r.model == "gemini-4-carbon")
            .unwrap();
        assert_eq!(main_rec.uncached_input, 1000);
        assert_eq!(main_rec.output, 400);
        assert_eq!(main_rec.cache_read, 2000);
        assert_eq!(main_rec.thinking, 120);

        let retry_rec = res1
            .records
            .iter()
            .find(|r| r.model == "claude-opus-4-6")
            .unwrap();
        assert_eq!(retry_rec.uncached_input, 300);
        assert_eq!(retry_rec.output, 50);

        // Second scan without DB/WAL change -> hits `(mtime_ns, db_size, wal_size)` cache!
        let res2 = scan_conversation_roots(&roots, Some(&cache_file), true);
        assert_eq!(res2.scanned_dbs, 0);
        assert_eq!(res2.cached_dbs, 1);
        assert_eq!(res2.skipped_index_dbs, 1);
        assert_eq!(res2.records.len(), 2);

        let buckets = aggregate_hourly_buckets(&res2.records, 31, (ts_sec as i64) * 1000 + 5000);
        assert_eq!(buckets.len(), 2);
        drop(writer);
    }

    #[test]
    fn excluded_watermark_ledger_prevents_mid_hour_account_switch_leakage() {
        let fam_hash = hash_email_sha256("family@gmail.com").unwrap();
        let work_hash = hash_email_sha256("work@company.com").unwrap();
        let hour = 1_796_700_000_000i64;

        let make_bucket = |inp: u64, out: u64, steps: u64| agy_board_protocol::HourlyBucket {
            hour_ms: hour,
            source: "cli".to_string(),
            model: "gemini-4-carbon".to_string(),
            input_tokens: inp,
            output_tokens: out,
            cache_read_tokens: 0,
            thinking_tokens: 0,
            steps,
            est_usd: 0.01,
        };

        let det_fam = DetectedAccount {
            email_hash: Some(fam_hash.clone()),
            masked_email: None,
            source: "statusline".to_string(),
            desktop_hash: Some(fam_hash.clone()),
            cli_hash: Some(fam_hash.clone()),
        };
        let det_work = DetectedAccount {
            email_hash: Some(work_hash.clone()),
            masked_email: None,
            source: "statusline".to_string(),
            desktop_hash: Some(work_hash.clone()),
            cli_hash: Some(work_hash),
        };

        // Step 1: On family account -> 1000 in / 200 out / 2 steps
        let r1 = apply_account_attribution_filter(
            &[make_bucket(1000, 200, 2)],
            Some(&fam_hash),
            &det_fam,
            None,
            None,
            hour + 1000,
        );
        assert_eq!(r1.account_status, "verified");
        assert_eq!(r1.buckets[0].input_tokens, 1000);

        // Step 2: Switch mid-hour to non-family work account -> local DB grows to 4000 in / 900 out / 5 steps
        let r2 = apply_account_attribution_filter(
            &[make_bucket(4000, 900, 5)],
            Some(&fam_hash),
            &det_work,
            None,
            r1.next_ledger.as_ref(),
            hour + 2000,
        );
        assert_eq!(r2.account_status, "mismatch");
        assert!(r2.paused_by_mismatch);
        assert!(r2.buckets.is_empty()); // Zero non-family tokens uploaded!

        // Step 3: Switch back to family account in the SAME hour and use +500 in / +100 out / +1 step (total raw 4500/1000/6)
        let r3 = apply_account_attribution_filter(
            &[make_bucket(4500, 1000, 6)],
            Some(&fam_hash),
            &det_fam,
            None,
            r2.next_ledger.as_ref(),
            hour + 3000,
        );
        assert_eq!(r3.account_status, "verified");
        // 4500 - 3000 excluded = 1500 family tokens!
        assert_eq!(r3.buckets[0].input_tokens, 1500);
        assert_eq!(r3.buckets[0].output_tokens, 300);
        assert_eq!(r3.buckets[0].steps, 3);
    }

    #[test]
    fn desktop_account_detection_and_statusline_chaining_and_fast_pre_invocation() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();

        // Passive statusLine ingestion + chaining preservation
        let settings_path = crate::quota::agy_cli_settings_path(home);
        fs::create_dir_all(settings_path.parent().unwrap()).unwrap();
        fs::write(
            &settings_path,
            r#"{"statusLine":{"type":"command","command":"echo custom-bar","enabled":true}}"#,
        )
        .unwrap();

        let fake_exe = home.join("agy-board");
        let rep_on = install_hooks(home, &fake_exe).unwrap();
        assert!(rep_on.hook_installed);
        assert!(rep_on.skill_installed);
        assert!(rep_on.statusline_installed);
        assert_eq!(rep_on.chained_statusline.as_deref(), Some("echo custom-bar"));

        let sl_payload = serde_json::json!({
            "email": "Member@Gmail.com",
            "plan_tier": "ULTRA",
            "quota": {
                "gemini-5h": { "remaining_fraction": 0.9, "reset_time": "2026-12-08T06:00:00Z" },
                "3p-weekly": { "remaining_fraction": 0.5, "reset_time": "1970-01-01T00:00:00Z" }
            }
        });
        let ingested = ingest_statusline_payload(home, &sl_payload, 1_796_700_000_000).unwrap();
        assert_eq!(ingested.plan_tier.as_deref(), Some("Google AI Ultra"));
        assert_eq!(ingested.buckets["3p-weekly"].reset_at_ms, None);

        let detected = detect_local_active_account(home, None, 1_796_700_005_000);
        assert_eq!(detected.email_hash, hash_email_sha256("member@gmail.com"));

        // PreInvocation <1KB cache & <2ms execution check
        let hint = HookHintCache {
            updated_at: 1_796_700_005_000,
            board_title: "家庭共享看板".to_string(),
            board_url: "https://agy.example.com".to_string(),
            member_name: "小林".to_string(),
            account_status: "verified".to_string(),
            plan_tier: "Google AI Ultra".to_string(),
            gemini_5h_pct: Some(12.0), // <= 15% triggers gentle non-blocking reminder
            gemini_weekly_pct: Some(80.0),
            tp_5h_pct: Some(95.0),
            tp_weekly_pct: Some(70.0),
            today_tokens: 42_000,
            today_usd: 0.42,
            share_pct: Some(33.3),
            last_reminded_at: 0,
        };
        write_json_compact_atomic(&hook_hint_path(home), &hint).unwrap();
        let hint_size = fs::metadata(hook_hint_path(home)).unwrap().len();
        assert!(hint_size < 1024, "hook-hint.json must be < 1KB, got {hint_size}");

        let start = Instant::now();
        let resp = handle_pre_invocation_payload(
            home,
            None,
            &serde_json::json!({ "lastUserInput": "帮我重构这段代码" }),
            1_796_700_010_000,
        );
        let elapsed = start.elapsed();
        assert!(
            elapsed.as_millis() < 250,
            "PreInvocation reminder writeback took {:?}",
            elapsed
        );
        assert_eq!(resp["terminationBehavior"], "");
        assert!(
            resp["injectSteps"][0]["systemMessage"]["metadata"]["user_markdown"]
                .as_str()
                .unwrap()
                .contains("Gemini 5h")
        );

        // Subsequent normal turn within cooldown is purely read-only (<1KB read, zero disk write)
        let fast_start = Instant::now();
        let fast_resp = handle_pre_invocation_payload(
            home,
            None,
            &serde_json::json!({ "lastUserInput": "继续" }),
            1_796_700_020_000,
        );
        assert_eq!(fast_resp, serde_json::json!({}));
        assert!(
            fast_start.elapsed().as_millis() < 50,
            "Read-only PreInvocation took {:?}",
            fast_start.elapsed()
        );

        // Uninstall restores user's original statusLine command!
        let rep_off = uninstall_hooks(home).unwrap();
        assert!(!rep_off.hook_installed);
        assert!(!rep_off.statusline_installed);
        let restored: serde_json::Value =
            serde_json::from_slice(&fs::read(&settings_path).unwrap()).unwrap();
        assert_eq!(restored["statusLine"]["command"], "echo custom-bar");
    }

    #[test]
    fn t3_code_isolated_profiles_are_scanned_and_hooked_automatically() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();

        // Simulate a T3 Code isolated Antigravity ACP profile:
        // ~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/conversations/t3-session.db
        let t3_profile = home
            .join(".t3")
            .join("userdata")
            .join("providers")
            .join("antigravity")
            .join("ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32");
        let t3_conv = t3_profile.join("antigravity-acp").join("conversations");
        fs::create_dir_all(&t3_conv).unwrap();

        let db_path = t3_conv.join("t3-session.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, metadata BLOB);")
            .unwrap();
        let stamp = pb_num(1, 1_796_700_500u64);
        let mut usage = Vec::new();
        usage.extend(pb_num(1, 1026)); // claude-opus-4-6
        usage.extend(pb_num(2, 2500));
        usage.extend(pb_num(3, 600));
        usage.extend(pb_str(11, "t3-resp-1"));
        let mut step_blob = Vec::new();
        step_blob.extend(pb_bytes(9, &usage));
        step_blob.extend(pb_bytes(8, &stamp));
        conn.execute("INSERT INTO steps VALUES (0, 15, 3, ?1)", (&step_blob,))
            .unwrap();
        drop(conn);

        // 1. Default conversation scanner must automatically discover & read T3 Code's isolated DB
        let scan = crate::scanner::scan_local_conversations(home, true);
        assert_eq!(scan.scanned_dbs, 1);
        assert_eq!(scan.records.len(), 1);
        assert_eq!(scan.records[0].source, "cli");
        assert_eq!(scan.records[0].model, "claude-opus-4-6");
        assert_eq!(scan.records[0].uncached_input, 2500);
        assert_eq!(scan.records[0].output, 600);

        // 2. `install_hooks` must also write `<t3_profile>/config/hooks.json`
        let fake_exe = home.join("agy-board");
        let rep = install_hooks(home, &fake_exe).unwrap();
        assert!(rep.hook_installed);
        assert_eq!(rep.secondary_hooks_installed, 1);
        let t3_hooks_file = t3_profile.join("config").join("hooks.json");
        assert!(t3_hooks_file.is_file());

        // 3. Mid-turn `PreInvocation` (`invocationNum > 0`) returns `{}` immediately
        let mid_turn = handle_pre_invocation_payload(
            home,
            None,
            &serde_json::json!({ "invocationNum": 2, "lastUserInput": "/family" }),
            1_796_700_600_000,
        );
        assert_eq!(mid_turn, serde_json::json!({}));

        // 4. `uninstall_hooks` cleans up both `~/.gemini/config/hooks.json` and T3 profile's `hooks.json`
        let rep_off = uninstall_hooks(home).unwrap();
        assert!(!rep_off.hook_installed);
        assert_eq!(rep_off.secondary_hooks_installed, 0);
    }

    #[test]
    fn locates_t3_managed_and_client_config_agy_binary() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();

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

        let managed = home
            .join(".t3")
            .join("tools")
            .join("antigravity-acp")
            .join(format!("{plat}-{arch}"));
        let rel_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let ver_dir = managed.join("versions").join(rel_id);
        fs::create_dir_all(&ver_dir).unwrap();
        let bin_name = if cfg!(windows) { "agy.exe" } else { "antigravity" };
        let managed_bin = ver_dir.join(bin_name);
        fs::write(&managed_bin, "stub").unwrap();
        fs::write(
            managed.join("active.json"),
            format!(r#"{{"releaseId":"{rel_id}"}}"#),
        )
        .unwrap();

        let found_t3 = crate::quota::locate_t3_managed_agy_binary(home);
        assert_eq!(found_t3.as_deref(), Some(managed_bin.as_path()));

        // Custom `agyBin` in `client.json` takes precedence over PATH and managed paths
        let custom_bin = home.join("custom-agy-cli");
        fs::write(&custom_bin, "stub").unwrap();
        let cfg = ClientConfig {
            agy_bin: Some(custom_bin.to_string_lossy().into_owned()),
            ..Default::default()
        };
        write_json_atomic(&client_config_path(home), &cfg).unwrap();
        let located = crate::quota::locate_agy_binary(home);
        assert_eq!(located.as_deref(), Some(custom_bin.as_path()));
    }
}
