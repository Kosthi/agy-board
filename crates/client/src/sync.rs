use crate::account::{
    ExcludedWatermarkLedger, apply_account_attribution_filter, detect_local_active_account,
};
use crate::config::{
    CLIENT_VERSION, ClientConfig, HookHintCache, account_ledger_path, client_config_path,
    get_or_create_device_id, hook_hint_path, last_payload_path, now_ms, platform_label,
    read_json_opt, synced_hashes_path, write_json_atomic, write_json_compact_atomic,
};
use crate::quota::{AgyProbeOutcome, probe_agy_usage_cli, read_cached_quota_for_sync};
use crate::scanner::{aggregate_hourly_buckets, default_lookback_days, scan_local_conversations};
use agy_board_protocol::{
    AccountMeta, AuthMeResponse, BoardSummaryResponse, ClientMeta, CreateMemberRequest,
    CreateMemberResponse, HourlyBucket, MAX_BUCKETS_PER_SYNC, SharedQuotaOverview,
    SubscriptionQuotaReport, SyncRequest, SyncResponse, TicketRequest, TicketResponse,
    mismatch_sentinel_hash, normalize_base_url, normalize_sha256_hex, to_hour_bucket_ms,
};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct BuiltSyncBundle {
    pub request: SyncRequest,
    pub total_buckets: usize,
    pub changed_buckets: usize,
    pub scanned_dbs: usize,
    pub cached_dbs: usize,
    pub skipped_index_dbs: usize,
    pub scan_errors: Vec<String>,
    pub paused_by_mismatch: bool,
    pub next_synced_hashes: BTreeMap<String, String>,
    pub next_ledger: Option<ExcludedWatermarkLedger>,
    pub probe_note: Option<String>,
    pub local_today_tokens: u64,
    pub local_today_usd: f64,
}

pub fn diff_hourly_buckets(
    buckets: &[HourlyBucket],
    prev_hashes: Option<&BTreeMap<String, String>>,
    full_sync: bool,
) -> (Vec<HourlyBucket>, BTreeMap<String, String>) {
    let mut next_hashes = BTreeMap::new();
    let mut changed = Vec::new();
    for b in buckets {
        let key = b.bucket_key();
        let fp = b.fingerprint();
        let is_changed = full_sync
            || prev_hashes
                .and_then(|m| m.get(&key))
                .is_none_or(|old| old != &fp);
        next_hashes.insert(key, fp);
        if is_changed {
            changed.push(b.clone());
        }
    }
    (changed, next_hashes)
}

pub fn build_sync_bundle(
    home: &Path,
    cfg: &ClientConfig,
    full_sync: bool,
    refresh_quota: bool,
) -> BuiltSyncBundle {
    let now = now_ms();
    let device_id = get_or_create_device_id(home, cfg.device_id.as_deref());
    let detected = detect_local_active_account(home, cfg.expected_email_hash.as_deref(), now);

    // Refresh official quota via `agy usage --json` when requested or when cache is older than 5 min
    let mut probe_note = None;
    let cached_before = read_cached_quota_for_sync(
        home,
        cfg.expected_email_hash.as_deref(),
        detected.email_hash.as_deref(),
    );
    let should_probe = refresh_quota
        || cached_before
            .as_ref()
            .is_none_or(|q| now - q.observed_at >= 5 * 60_000);

    if should_probe {
        match probe_agy_usage_cli(home, &detected, now) {
            AgyProbeOutcome::Captured(_) => {}
            AgyProbeOutcome::NeedsUpgrade { message, .. }
            | AgyProbeOutcome::NeedsSignIn { message }
            | AgyProbeOutcome::NotInstalled { message }
            | AgyProbeOutcome::Failed { message } => {
                probe_note = Some(message);
            }
        }
    }

    let scan = scan_local_conversations(home, !full_sync);
    let lookback_days = default_lookback_days();
    let raw_buckets = aggregate_hourly_buckets(&scan.records, lookback_days, now);

    let prev_hashes: Option<BTreeMap<String, String>> = read_json_opt(&synced_hashes_path(home));
    let prev_ledger: Option<ExcludedWatermarkLedger> = read_json_opt(&account_ledger_path(home));

    let attr = apply_account_attribution_filter(
        &raw_buckets,
        cfg.expected_email_hash.as_deref(),
        &detected,
        prev_hashes.as_ref(),
        prev_ledger.as_ref(),
        now,
    );

    let today_start = to_hour_bucket_ms(now - 24 * 3_600_000);
    let mut local_today_tokens = 0u64;
    let mut local_today_usd = 0.0f64;
    for b in &attr.buckets {
        if b.hour_ms >= today_start {
            local_today_tokens = local_today_tokens.saturating_add(b.total_tokens());
            local_today_usd += b.est_usd;
        }
    }

    let use_delta = !full_sync && prev_hashes.is_some();
    let (changed, mut next_synced_hashes) =
        diff_hourly_buckets(&attr.buckets, prev_hashes.as_ref(), !use_delta);
    if attr.has_mismatch_source
        && let Some(prev) = &prev_hashes
    {
        let mut merged = prev.clone();
        merged.extend(next_synced_hashes);
        next_synced_hashes = merged;
    }

    let clean_expected = cfg
        .expected_email_hash
        .as_deref()
        .and_then(normalize_sha256_hex);
    let effective_status =
        if !changed.is_empty() && clean_expected.is_some() && attr.account_status == "mismatch" {
            "verified".to_string()
        } else {
            attr.account_status.clone()
        };

    let reported_hash =
        if !changed.is_empty() && clean_expected.is_some() && attr.account_status == "mismatch" {
            clean_expected.clone()
        } else if effective_status == "mismatch" {
            clean_expected
                .as_deref()
                .and_then(mismatch_sentinel_hash)
        } else {
            detected.email_hash.clone()
        };

    // Attach official 5h/weekly quota report ONLY if account is verified or unbound
    let subscription_quota = if effective_status != "mismatch" {
        read_cached_quota_for_sync(
            home,
            cfg.expected_email_hash.as_deref(),
            detected.email_hash.as_deref(),
        )
    } else {
        None
    };

    let request = SyncRequest {
        schema_version: 1,
        sync_mode: if use_delta { "delta" } else { "full" }.to_string(),
        device_id,
        client: ClientMeta {
            kind: "cli".to_string(),
            version: CLIENT_VERSION.to_string(),
            platform: Some(platform_label().to_string()),
        },
        account: AccountMeta {
            email_hash: reported_hash,
            source: detected.source,
            status: effective_status,
        },
        synced_at: now,
        lookback_days,
        subscription_quota,
        buckets: changed.clone(),
        more_batches: false,
    };

    BuiltSyncBundle {
        request,
        total_buckets: attr.buckets.len(),
        changed_buckets: changed.len(),
        scanned_dbs: scan.scanned_dbs,
        cached_dbs: scan.cached_dbs,
        skipped_index_dbs: scan.skipped_index_dbs,
        scan_errors: scan.errors,
        paused_by_mismatch: attr.paused_by_mismatch,
        next_synced_hashes,
        next_ledger: attr.next_ledger,
        probe_note,
        local_today_tokens,
        local_today_usd,
    }
}

fn make_http_agent(timeout_secs: u64) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(timeout_secs))
        .timeout_write(Duration::from_secs(timeout_secs))
        .redirects(0)
        .build()
}

fn format_ureq_err(err: ureq::Error) -> String {
    match err {
        ureq::Error::Status(code, resp) => {
            let body = resp.into_string().unwrap_or_default();
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&body)
                && let Some(msg) = val.get("error").and_then(|v| v.as_str())
            {
                return format!("HTTP {code}: {msg}");
            }
            let snippet: String = body.chars().take(180).collect();
            format!("HTTP {code}: {snippet}")
        }
        ureq::Error::Transport(t) => format!("网络请求失败: {t}"),
    }
}

pub fn execute_sync(
    home: &Path,
    cfg: &ClientConfig,
    full_sync: bool,
    refresh_quota: bool,
    dry_run: bool,
) -> Result<(BuiltSyncBundle, Option<SyncResponse>), String> {
    if !dry_run
        && let Ok(exe) = std::env::current_exe()
    {
        crate::hook::ensure_secondary_profile_hooks(home, &exe);
    }
    let bundle = build_sync_bundle(home, cfg, full_sync, refresh_quota);

    if dry_run {
        return Ok((bundle, None));
    }

    if cfg.url.trim().is_empty() || cfg.token.trim().is_empty() {
        return Err("尚未加入家庭组看板，请先运行 `agy-board join <invite-uri>`".to_string());
    }

    if let Some(ledger) = &bundle.next_ledger {
        let _ = write_json_compact_atomic(&account_ledger_path(home), ledger);
    }
    let _ = write_json_atomic(&last_payload_path(home), &bundle.request);

    let base_url = normalize_base_url(&cfg.url)?;
    let endpoint = format!("{base_url}/api/sync");
    let agent = make_http_agent(15);

    let all_buckets = &bundle.request.buckets;
    let mut total_accepted = 0usize;
    let mut offset = 0usize;
    let mut final_resp = loop {
        let end = (offset + MAX_BUCKETS_PER_SYNC).min(all_buckets.len());
        let batch = all_buckets[offset..end].to_vec();
        let is_last = end == all_buckets.len();

        let batch_req = SyncRequest {
            schema_version: bundle.request.schema_version,
            sync_mode: bundle.request.sync_mode.clone(),
            device_id: bundle.request.device_id.clone(),
            client: bundle.request.client.clone(),
            account: bundle.request.account.clone(),
            synced_at: bundle.request.synced_at,
            lookback_days: bundle.request.lookback_days,
            subscription_quota: if is_last {
                bundle.request.subscription_quota.clone()
            } else {
                None
            },
            buckets: batch,
            more_batches: !is_last,
        };

        let body_str = serde_json::to_string(&batch_req).map_err(|e| e.to_string())?;
        let resp = agent
            .post(&endpoint)
            .set("Content-Type", "application/json")
            .set("Authorization", &format!("Bearer {}", cfg.token.trim()))
            .send_string(&body_str)
            .map_err(format_ureq_err)?;

        let parsed: SyncResponse =
            serde_json::from_reader(resp.into_reader()).map_err(|e| format!("响应解析失败: {e}"))?;
        total_accepted += parsed.accepted_buckets;
        let paused = parsed.paused_by_account_mismatch;

        if is_last || paused {
            break parsed;
        }
        offset = end;
    };
    final_resp.accepted_buckets = total_accepted;

    if !final_resp.paused_by_account_mismatch {
        let _ = write_json_compact_atomic(&synced_hashes_path(home), &bundle.next_synced_hashes);
    }

    // Update client config metadata & ultra-fast (<1KB) hook-hint.json cache
    let mut next_cfg = cfg.clone();
    let mut cfg_changed = false;
    if let Some(title) = &final_resp.board_title
        && !title.is_empty()
        && &next_cfg.board_title != title
    {
        next_cfg.board_title = title.clone();
        cfg_changed = true;
    }
    if let Some(interval) = final_resp.sync_interval_seconds
        && next_cfg.sync_interval_seconds != Some(interval)
    {
        next_cfg.sync_interval_seconds = Some(interval);
        cfg_changed = true;
    }
    if let Some(m) = &final_resp.member {
        if next_cfg.member_id.as_deref() != Some(&m.id) {
            next_cfg.member_id = Some(m.id.clone());
            cfg_changed = true;
        }
        if !m.name.is_empty() && next_cfg.member_name != m.name {
            next_cfg.member_name = m.name.clone();
            cfg_changed = true;
        }
        if !m.role.is_empty() && next_cfg.role.as_deref() != Some(&m.role) {
            next_cfg.role = Some(m.role.clone());
            cfg_changed = true;
        }
        if let Some(server_hash) = m.expected_email_hash.as_deref().and_then(normalize_sha256_hex)
            && next_cfg.expected_email_hash.as_deref() != Some(&server_hash)
        {
            next_cfg.expected_email_hash = Some(server_hash);
            cfg_changed = true;
        }
    }
    if cfg_changed {
        let _ = write_json_atomic(&client_config_path(home), &next_cfg);
    }

    update_hook_hint_cache(
        home,
        &next_cfg,
        bundle.request.subscription_quota.as_ref(),
        final_resp.shared_quota.as_ref(),
        final_resp.member.as_ref(),
        &bundle.request.account.status,
        bundle.local_today_tokens,
        bundle.local_today_usd,
    );

    Ok((bundle, Some(final_resp)))
}

#[allow(clippy::too_many_arguments)]
pub fn update_hook_hint_cache(
    home: &Path,
    cfg: &ClientConfig,
    local_quota: Option<&SubscriptionQuotaReport>,
    shared_quota: Option<&SharedQuotaOverview>,
    member: Option<&agy_board_protocol::SyncMemberSummary>,
    account_status: &str,
    local_today_tokens: u64,
    local_today_usd: f64,
) {
    let prev: HookHintCache = read_json_opt(&hook_hint_path(home)).unwrap_or_default();

    let pool_pct = |pool_id: &str| -> Option<f64> {
        if let Some(sq) = shared_quota
            && let Some(p) = sq.pools.iter().find(|p| p.pool == pool_id)
            && p.remaining_pct.is_some()
        {
            return p.remaining_pct;
        }
        local_quota
            .and_then(|lq| lq.buckets.get(pool_id))
            .map(|b| (b.remaining_fraction * 1000.0).round() / 10.0)
    };

    let plan_tier = shared_quota
        .map(|s| s.plan_tier.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| local_quota.and_then(|l| l.plan_tier.clone()))
        .unwrap_or(prev.plan_tier);

    let hint = HookHintCache {
        updated_at: now_ms(),
        board_title: if cfg.board_title.is_empty() {
            "Antigravity 家庭组".to_string()
        } else {
            cfg.board_title.chars().take(48).collect()
        },
        board_url: cfg.url.chars().take(120).collect(),
        member_name: cfg.member_name.chars().take(32).collect(),
        account_status: account_status.to_string(),
        plan_tier: plan_tier.chars().take(32).collect(),
        gemini_5h_pct: pool_pct("gemini-5h"),
        gemini_weekly_pct: pool_pct("gemini-weekly"),
        tp_5h_pct: pool_pct("3p-5h"),
        tp_weekly_pct: pool_pct("3p-weekly"),
        today_tokens: member.and_then(|m| m.today_tokens).unwrap_or(local_today_tokens),
        today_usd: ((member.and_then(|m| m.today_usd).unwrap_or(local_today_usd)) * 10000.0).round()
            / 10000.0,
        share_pct: member.and_then(|m| m.share_pct),
        last_reminded_at: prev.last_reminded_at,
    };
    let _ = write_json_compact_atomic(&hook_hint_path(home), &hint);
}

pub fn verify_member_token(base_url: &str, token: &str) -> Result<AuthMeResponse, String> {
    let clean_url = normalize_base_url(base_url)?;
    let agent = make_http_agent(10);
    let resp = agent
        .get(&format!("{clean_url}/api/auth/me"))
        .set("Authorization", &format!("Bearer {}", token.trim()))
        .call()
        .map_err(format_ureq_err)?;
    let parsed: AuthMeResponse =
        serde_json::from_reader(resp.into_reader()).map_err(|e| e.to_string())?;
    if !parsed.authenticated {
        return Err("邀请 Token 无效或已被撤销".to_string());
    }
    Ok(parsed)
}

pub fn fetch_board_summary(
    cfg: &ClientConfig,
    period: &str,
) -> Result<BoardSummaryResponse, String> {
    let clean_url = normalize_base_url(&cfg.url)?;
    let agent = make_http_agent(10);
    let mut req = agent.get(&format!("{clean_url}/api/board?period={period}"));
    if !cfg.token.trim().is_empty() {
        req = req.set("Authorization", &format!("Bearer {}", cfg.token.trim()));
    }
    if let Some(ak) = &cfg.admin_key
        && !ak.trim().is_empty()
    {
        req = req.set("X-Admin-Key", ak.trim());
    }
    let resp = req.call().map_err(format_ureq_err)?;
    serde_json::from_reader(resp.into_reader()).map_err(|e| format!("看板响应解析失败: {e}"))
}

pub fn create_member_invite(
    base_url: &str,
    token: Option<&str>,
    admin_key: Option<&str>,
    body: &CreateMemberRequest,
) -> Result<CreateMemberResponse, String> {
    let clean_url = normalize_base_url(base_url)?;
    let agent = make_http_agent(10);
    let mut req = agent
        .post(&format!("{clean_url}/api/admin/members"))
        .set("Content-Type", "application/json");
    if let Some(ak) = admin_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.set("X-Admin-Key", ak);
    }
    if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.set("Authorization", &format!("Bearer {tok}"));
    }
    let json = serde_json::to_string(body).map_err(|e| e.to_string())?;
    let resp = req.send_string(&json).map_err(format_ureq_err)?;
    serde_json::from_reader(resp.into_reader()).map_err(|e| format!("创建成员响应解析失败: {e}"))
}

pub fn request_login_ticket(cfg: &ClientConfig, ttl_sec: u64) -> Result<TicketResponse, String> {
    let clean_url = normalize_base_url(&cfg.url)?;
    let agent = make_http_agent(10);
    let mut req = agent
        .post(&format!("{clean_url}/api/auth/ticket"))
        .set("Content-Type", "application/json");
    if let Some(ak) = cfg.admin_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        req = req.set("X-Admin-Key", ak);
    }
    if !cfg.token.trim().is_empty() {
        req = req.set("Authorization", &format!("Bearer {}", cfg.token.trim()));
    }
    let json = serde_json::to_string(&TicketRequest { ttl_sec }).map_err(|e| e.to_string())?;
    let resp = req.send_string(&json).map_err(format_ureq_err)?;
    let parsed: TicketResponse =
        serde_json::from_reader(resp.into_reader()).map_err(|e| format!("票据解析失败: {e}"))?;
    if !parsed.ticket.starts_with("agt_") {
        return Err("服务端返回了无效的一次性登录票据".to_string());
    }
    Ok(TicketResponse {
        enter_url: format!("{clean_url}/auth/enter?t={}", parsed.ticket),
        ..parsed
    })
}
