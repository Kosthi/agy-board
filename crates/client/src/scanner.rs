use crate::config::{
    ClientConfig, client_config_path, discovered_roots_path, read_json_opt, scan_cache_path,
    write_json_compact_atomic,
};
use crate::protobuf::{DecodedTurnMeta, decode_trajectory_timestamp_ms, decode_turn_metadata};
use agy_board_protocol::{
    DEFAULT_LOOKBACK_DAYS, HourlyBucket, estimate_usage_usd, is_concrete_model, lookup_model_enum,
    rate_model, to_hour_bucket_ms,
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const SCAN_CACHE_VERSION: u32 = 2;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TurnUsageRecord {
    pub ts_ms: i64,
    pub source: String,
    pub model: String,
    pub uncached_input: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    pub output: u64,
    pub thinking: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedDbFile {
    mtime_ns: u128,
    db_size: u64,
    wal_size: u64,
    /// After a checkpoint SQLite writes the WAL again from its start without shrinking it (Antigravity
    /// caps it at 64 MB), so new turns can leave the database file and the WAL size unchanged.
    wal_mtime_ns: u128,
    is_index_only: bool,
    records: Vec<TurnUsageRecord>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ScanCacheFile {
    version: u32,
    files: BTreeMap<String, CachedDbFile>,
}

#[derive(Debug, Clone)]
pub struct ScanOutcome {
    pub records: Vec<TurnUsageRecord>,
    pub scanned_dbs: usize,
    pub cached_dbs: usize,
    pub skipped_index_dbs: usize,
    pub errors: Vec<String>,
}

pub fn discover_t3_antigravity_profile_dirs(home: &Path) -> Vec<PathBuf> {
    let mut state_dirs = Vec::new();
    if let Ok(t3_home) = std::env::var("T3CODE_HOME") {
        let trimmed = t3_home.trim();
        if !trimmed.is_empty() {
            let base = PathBuf::from(trimmed);
            state_dirs.push(base.join("userdata"));
            state_dirs.push(base.join("dev"));
            state_dirs.push(base);
        }
    }
    let default_t3 = home.join(".t3");
    state_dirs.push(default_t3.join("userdata"));
    state_dirs.push(default_t3.join("dev"));

    let mut seen = HashSet::new();
    let mut profiles = Vec::new();
    for state_dir in state_dirs {
        let providers_dir = state_dir.join("providers").join("antigravity");
        let Ok(entries) = fs::read_dir(&providers_dir) else {
            continue;
        };
        let mut items: Vec<_> = entries.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for entry in items {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let canon = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if seen.insert(canon) {
                profiles.push(path);
            }
        }
    }
    profiles
}

pub fn expand_tilde_path(home: &Path, raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        home.join(rest)
    } else if trimmed == "~" {
        home.to_path_buf()
    } else {
        PathBuf::from(trimmed)
    }
}

fn classify_root_source(dir: &Path) -> &'static str {
    let lower = dir.to_string_lossy().to_ascii_lowercase();
    if lower.contains("cli") || lower.contains("acp") {
        "cli"
    } else {
        "desktop"
    }
}

pub fn default_conversation_roots(home: &Path) -> Vec<(&'static str, PathBuf)> {
    let mut roots = Vec::new();

    if let Ok(configured) = std::env::var("ANTIGRAVITY_DATA_DIR") {
        for raw in configured.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let expanded = expand_tilde_path(home, raw);
            let nested = expanded.join("conversations");
            let dir = if nested.is_dir() { nested } else { expanded };
            roots.push((classify_root_source(&dir), dir));
        }
    }

    if roots.is_empty() {
        roots.extend([
            (
                "desktop",
                home.join(".gemini").join("antigravity").join("conversations"),
            ),
            (
                "desktop",
                home.join(".gemini")
                    .join("antigravity-ide")
                    .join("conversations"),
            ),
            (
                "desktop",
                home.join(".gemini")
                    .join("antigravity-backup")
                    .join("conversations"),
            ),
            (
                "desktop",
                home.join(".config").join("antigravity").join("conversations"),
            ),
            (
                "cli",
                home.join(".gemini")
                    .join("antigravity-cli")
                    .join("conversations"),
            ),
        ]);
    }

    // T3 Code isolated Antigravity ACP profiles (`~/.t3/{userdata,dev}/providers/antigravity/<hash>/antigravity-acp/conversations`)
    for profile_dir in discover_t3_antigravity_profile_dirs(home) {
        let acp_root = profile_dir.join("antigravity-acp");
        let conv_dir = acp_root.join("conversations");
        roots.push(("cli", if conv_dir.is_dir() { conv_dir } else { acp_root }));
    }

    // User-configured extra third-party `--gemini-dir` / `--app-data-dir` directories in `client.json`
    if let Some(cfg) = read_json_opt::<ClientConfig>(&client_config_path(home)) {
        for raw in &cfg.extra_scan_dirs {
            if !raw.trim().is_empty() {
                let expanded = expand_tilde_path(home, raw);
                let nested = expanded.join("conversations");
                let dir = if nested.is_dir() { nested } else { expanded };
                roots.push((classify_root_source(&dir), dir));
            }
        }
        for raw in &cfg.extra_gemini_dirs {
            if !raw.trim().is_empty() {
                let gdir = expand_tilde_path(home, raw);
                for sub in ["antigravity", "antigravity-cli", "antigravity-acp", "antigravity-ide"] {
                    let conv = gdir.join(sub).join("conversations");
                    roots.push((classify_root_source(&conv), conv));
                }
            }
        }
    }

    // Auto-learned `<appDataDir>/conversations` captured passively from Hook `artifactDirectoryPath`
    if let Some(discovered) = read_json_opt::<Vec<String>>(&discovered_roots_path(home)) {
        for raw in discovered {
            if !raw.trim().is_empty() {
                let dir = PathBuf::from(raw.trim());
                roots.push((classify_root_source(&dir), dir));
            }
        }
    }

    roots
}

fn file_mtime_ns_and_size(path: &Path) -> Option<(u128, u64, i64)> {
    let meta = fs::metadata(path).ok()?;
    let dur = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    let ns = dur.as_nanos();
    let ms = dur.as_millis() as i64;
    Some((ns, meta.len(), ms))
}

/// Size and modification time of the database's WAL file, (0, 0) when it has none.
fn wal_size_and_mtime_of(db_path: &Path) -> (u64, u128) {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-wal");
    fs::metadata(PathBuf::from(os))
        .map(|m| {
            let mtime_ns = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_nanos());
            (m.len(), mtime_ns)
        })
        .unwrap_or((0, 0))
}

fn collect_db_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for entry in items {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_db_files(&path, out);
        } else if ft.is_file()
            && path.extension().and_then(|s| s.to_str()) == Some("db")
        {
            out.push(path);
        }
    }
}

pub fn scan_local_conversations(home: &Path, use_cache: bool) -> ScanOutcome {
    let roots = default_conversation_roots(home);
    scan_conversation_roots(&roots, Some(&scan_cache_path(home)), use_cache)
}

pub fn scan_conversation_roots(
    roots: &[(&str, PathBuf)],
    cache_file: Option<&Path>,
    use_cache: bool,
) -> ScanOutcome {
    let prev_cache: ScanCacheFile = if use_cache {
        cache_file
            .and_then(read_json_opt::<ScanCacheFile>)
            .filter(|c| c.version == SCAN_CACHE_VERSION)
            .unwrap_or_default()
    } else {
        ScanCacheFile::default()
    };

    let mut next_files = BTreeMap::new();
    let mut all_records = Vec::new();
    let mut scanned_dbs = 0usize;
    let mut cached_dbs = 0usize;
    let mut skipped_index_dbs = 0usize;
    let mut errors = Vec::new();
    let mut dirty = false;

    let mut seen_db_paths = HashSet::new();
    for (source, root_dir) in roots {
        let mut db_paths = Vec::new();
        collect_db_files(root_dir, &mut db_paths);

        for db_path in db_paths {
            let canon_db = fs::canonicalize(&db_path).unwrap_or_else(|_| db_path.clone());
            if !seen_db_paths.insert(canon_db) {
                continue;
            }
            let key = db_path.to_string_lossy().into_owned();
            let Some((mtime_ns, db_size, fallback_ms)) = file_mtime_ns_and_size(&db_path) else {
                continue;
            };
            let (wal_size, wal_mtime_ns) = wal_size_and_mtime_of(&db_path);

            if use_cache
                && let Some(cached) = prev_cache.files.get(&key)
                && cached.mtime_ns == mtime_ns
                && cached.db_size == db_size
                && cached.wal_size == wal_size
                && cached.wal_mtime_ns == wal_mtime_ns
            {
                if cached.is_index_only {
                    skipped_index_dbs += 1;
                } else {
                    cached_dbs += 1;
                    all_records.extend(cached.records.iter().cloned());
                }
                next_files.insert(key, cached.clone());
                continue;
            }

            dirty = true;
            match read_single_conversation_db(&db_path, source, fallback_ms) {
                Ok(None) => {
                    skipped_index_dbs += 1;
                    next_files.insert(
                        key,
                        CachedDbFile {
                            mtime_ns,
                            db_size,
                            wal_size,
                            wal_mtime_ns,
                            is_index_only: true,
                            records: Vec::new(),
                        },
                    );
                }
                Ok(Some(records)) => {
                    scanned_dbs += 1;
                    all_records.extend(records.iter().cloned());
                    next_files.insert(
                        key,
                        CachedDbFile {
                            mtime_ns,
                            db_size,
                            wal_size,
                            wal_mtime_ns,
                            is_index_only: false,
                            records,
                        },
                    );
                }
                Err(err) => {
                    errors.push(format!("{}: {err}", db_path.display()));
                    if let Some(cached) = prev_cache.files.get(&key) {
                        all_records.extend(cached.records.iter().cloned());
                        next_files.insert(key, cached.clone());
                    }
                }
            }
        }
    }

    if next_files.len() != prev_cache.files.len() {
        dirty = true;
    }
    if dirty
        && let Some(cf) = cache_file
    {
        let _ = write_json_compact_atomic(
            cf,
            &ScanCacheFile {
                version: SCAN_CACHE_VERSION,
                files: next_files,
            },
        );
    }

    ScanOutcome {
        records: all_records,
        scanned_dbs,
        cached_dbs,
        skipped_index_dbs,
        errors,
    }
}

/// Opens a single SQLite conversation database strictly read-only (`SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX`
/// + `PRAGMA busy_timeout = 50;`), filters out non-conversation index DBs via `sqlite_master`,
/// and decodes + deduplicates `gen_metadata` and `steps` usage records.
pub fn read_single_conversation_db(
    path: &Path,
    source: &str,
    fallback_ts_ms: i64,
) -> Result<Option<Vec<TurnUsageRecord>>, String> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags).map_err(|e| e.to_string())?;
    let _ = conn.execute_batch("PRAGMA busy_timeout = 50;");

    let mut tables = HashSet::new();
    {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            tables.insert(r);
        }
    }

    // Filter out non-conversation index DBs such as `conversation_summaries.db`.
    if !tables.contains("gen_metadata") && !tables.contains("steps") {
        return Ok(None);
    }

    let mut trajectory_ts: Option<i64> = None;
    if tables.contains("trajectory_metadata_blob")
        && let Ok(mut stmt) = conn.prepare("SELECT data FROM trajectory_metadata_blob")
        && let Ok(rows) = stmt.query_map([], |row| row.get::<_, Vec<u8>>(0))
    {
        for blob in rows.flatten() {
            if let Some(ts) = decode_trajectory_timestamp_ms(&blob) {
                trajectory_ts = Some(ts);
                break;
            }
        }
    }

    let mut generations: Vec<(i64, DecodedTurnMeta)> = Vec::new();
    if tables.contains("gen_metadata") {
        let mut stmt = conn
            .prepare("SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY rowid")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, i64>(0).unwrap_or(0), row.get::<_, Vec<u8>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (idx, blob) = r.map_err(|e| e.to_string())?;
            if let Some(meta) = decode_turn_metadata(&blob, false) {
                generations.push((idx, meta));
            }
        }
    }

    let mut steps: Vec<(i64, DecodedTurnMeta)> = Vec::new();
    if tables.contains("steps") {
        let has_status_cols = has_step_type_and_status(&conn);
        let sql = if has_status_cols {
            "SELECT idx, metadata FROM steps WHERE step_type = 15 AND status IN (3, 5, 6, 7) AND metadata IS NOT NULL ORDER BY rowid"
        } else {
            "SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY rowid"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, i64>(0).unwrap_or(0), row.get::<_, Vec<u8>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for r in rows {
            let (idx, blob) = r.map_err(|e| e.to_string())?;
            if let Some(meta) = decode_turn_metadata(&blob, true) {
                steps.push((idx, meta));
            }
        }
    }

    Ok(Some(reconcile_db_candidates(
        source,
        &generations,
        &steps,
        trajectory_ts,
        fallback_ts_ms,
    )))
}

fn has_step_type_and_status(conn: &Connection) -> bool {
    let Ok(mut stmt) = conn.prepare("PRAGMA table_info(steps)") else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return false;
    };
    let cols: HashSet<String> = rows.flatten().collect();
    cols.contains("step_type") && cols.contains("status")
}

#[derive(Debug, Clone)]
struct Candidate {
    ts_ms: i64,
    ts_quality: u8,
    model: String,
    model_quality: u8,
    uncached_input: u64,
    cache_write: u64,
    cache_read: u64,
    output: u64,
    thinking: u64,
    keys: Vec<String>,
}

fn reconcile_db_candidates(
    source: &str,
    generations: &[(i64, DecodedTurnMeta)],
    steps: &[(i64, DecodedTurnMeta)],
    trajectory_ts: Option<i64>,
    fallback_ts_ms: i64,
) -> Vec<TurnUsageRecord> {
    // Learn model_id -> concrete model name within this DB
    let mut learned: HashMap<u64, Option<String>> = HashMap::new();
    for (_, meta) in generations.iter().chain(steps.iter()) {
        if meta.model_id > 0 && is_concrete_model(&meta.model) {
            match learned.get(&meta.model_id) {
                None => {
                    learned.insert(meta.model_id, Some(meta.model.clone()));
                }
                Some(Some(prev)) if rate_model(prev) != rate_model(&meta.model) => {
                    learned.insert(meta.model_id, None);
                }
                _ => {}
            }
        }
    }

    let gen_by_idx: HashMap<i64, &DecodedTurnMeta> =
        generations.iter().map(|(idx, m)| (*idx, m)).collect();
    let mut raw_candidates: Vec<Candidate> = Vec::new();

    for (is_step, list) in [(true, steps), (false, generations)] {
        for (row_ord, (idx, entry)) in list.iter().enumerate() {
            for (u_ord, u) in entry.usages.iter().enumerate() {
                let total_tok = u
                    .uncached_input
                    .saturating_add(u.cache_write)
                    .saturating_add(u.cache_read)
                    .saturating_add(u.output);
                if total_tok == 0 {
                    continue;
                }
                let model_id = if u.model_id > 0 {
                    u.model_id
                } else {
                    entry.model_id
                };
                let paired_gen = if is_step { gen_by_idx.get(idx).copied() } else { None };
                let matches_id = |m: &DecodedTurnMeta| model_id == 0 || m.model_id == model_id;

                let direct_model = if matches_id(entry) && !entry.model.is_empty() {
                    entry.model.as_str()
                } else if let Some(g) = paired_gen
                    && matches_id(g)
                    && !g.model.is_empty()
                {
                    g.model.as_str()
                } else {
                    ""
                };

                let (resolved_model, model_quality) = if is_concrete_model(direct_model) {
                    (direct_model.to_string(), 4)
                } else if let Some(Some(l)) = learned.get(&model_id) {
                    (l.clone(), 3)
                } else if let Some(enum_name) = lookup_model_enum(model_id) {
                    (enum_name.to_string(), 2)
                } else if !direct_model.is_empty() {
                    (direct_model.to_string(), 1)
                } else if model_id > 0 {
                    (format!("antigravity-model-{model_id}"), 0)
                } else {
                    ("antigravity-unknown".to_string(), 0)
                };

                let (ts_ms, ts_quality) = if let Some(t) = entry.timestamp_ms {
                    (t, 2)
                } else if let Some(g) = paired_gen
                    && let Some(gt) = g.timestamp_ms
                {
                    (gt, 2)
                } else if let Some(tt) = trajectory_ts {
                    (tt, 1)
                } else {
                    (fallback_ts_ms, 0)
                };

                let mut keys = u.dedupe_keys.clone();
                if keys.is_empty() && u_ord == 0 && gen_by_idx.contains_key(idx) {
                    // Primary usage of paired step/generation at same `idx` without explicit response ID
                    keys.push(format!("idx:{idx}:primary"));
                } else if keys.is_empty() {
                    let tag = if is_step { "s" } else { "g" };
                    keys.push(format!("local:{tag}:{row_ord}:{u_ord}"));
                }

                raw_candidates.push(Candidate {
                    ts_ms,
                    ts_quality,
                    model: resolved_model,
                    model_quality,
                    uncached_input: u.uncached_input,
                    cache_write: u.cache_write,
                    cache_read: u.cache_read,
                    output: u.output,
                    thinking: u.thinking,
                    keys,
                });
            }
        }
    }

    // Union-Find merge across shared response/request dedupe keys
    let n = raw_candidates.len();
    let mut parent: Vec<usize> = (0..n).collect();
    fn find(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }

    let mut key_owner: HashMap<String, usize> = HashMap::new();
    for i in 0..n {
        let keys = raw_candidates[i].keys.clone();
        for k in keys {
            if let Some(&prev) = key_owner.get(&k) {
                let ra = find(&mut parent, prev);
                let rb = find(&mut parent, i);
                if ra != rb {
                    // Merge `rb` into `ra`
                    let b = raw_candidates[rb].clone();
                    let a = &mut raw_candidates[ra];
                    if b.model_quality > a.model_quality {
                        a.model = b.model;
                        a.model_quality = b.model_quality;
                    }
                    if b.ts_quality > a.ts_quality
                        || (b.ts_quality == a.ts_quality && b.ts_ms < a.ts_ms)
                    {
                        a.ts_ms = b.ts_ms;
                        a.ts_quality = b.ts_quality;
                    }
                    a.uncached_input = a.uncached_input.max(b.uncached_input);
                    a.cache_write = a.cache_write.max(b.cache_write);
                    a.cache_read = a.cache_read.max(b.cache_read);
                    a.output = a.output.max(b.output);
                    a.thinking = a.thinking.max(b.thinking);
                    parent[rb] = ra;
                }
            } else {
                key_owner.insert(k, i);
            }
        }
    }

    let src = if source == "cli" { "cli" } else { "desktop" };
    let mut out = Vec::new();
    for i in 0..n {
        if find(&mut parent, i) == i {
            let c = &raw_candidates[i];
            out.push(TurnUsageRecord {
                ts_ms: c.ts_ms,
                source: src.to_string(),
                model: rate_model(&c.model),
                uncached_input: c.uncached_input,
                cache_write: c.cache_write,
                cache_read: c.cache_read,
                output: c.output,
                thinking: c.thinking,
            });
        }
    }
    out
}

pub fn aggregate_hourly_buckets(
    records: &[TurnUsageRecord],
    lookback_days: u32,
    now_ms: i64,
) -> Vec<HourlyBucket> {
    let days = lookback_days.max(1) as i64;
    let min_ts = to_hour_bucket_ms(now_ms - days * 24 * 3_600_000);
    let max_ts = now_ms + 24 * 3_600_000;

    #[derive(Default)]
    struct Acc {
        hour_ms: i64,
        source: String,
        model: String,
        uncached_in: u64,
        cache_write: u64,
        cache_read: u64,
        output: u64,
        thinking: u64,
        steps: u64,
    }

    let mut map: BTreeMap<(i64, String, String), Acc> = BTreeMap::new();
    for r in records {
        if r.ts_ms < min_ts || r.ts_ms > max_ts {
            continue;
        }
        let hour_ms = to_hour_bucket_ms(r.ts_ms);
        let model = if r.model.trim().is_empty() {
            "antigravity-unknown".to_string()
        } else {
            r.model.trim().chars().take(64).collect()
        };
        let key = (hour_ms, r.source.clone(), model.clone());
        let entry = map.entry(key).or_insert_with(|| Acc {
            hour_ms,
            source: r.source.clone(),
            model,
            ..Default::default()
        });
        entry.uncached_in = entry.uncached_in.saturating_add(r.uncached_input);
        entry.cache_write = entry.cache_write.saturating_add(r.cache_write);
        entry.cache_read = entry.cache_read.saturating_add(r.cache_read);
        entry.output = entry.output.saturating_add(r.output);
        entry.thinking = entry.thinking.saturating_add(r.thinking);
        entry.steps = entry.steps.saturating_add(1);
    }

    map.into_values()
        .map(|a| {
            let input_tokens = a.uncached_in.saturating_add(a.cache_write);
            let est_usd = estimate_usage_usd(
                &a.model,
                a.uncached_in,
                a.output,
                a.cache_read,
                a.cache_write,
            );
            HourlyBucket {
                hour_ms: a.hour_ms,
                source: a.source,
                model: a.model,
                input_tokens,
                output_tokens: a.output,
                cache_read_tokens: a.cache_read,
                thinking_tokens: a.thinking,
                steps: a.steps,
                est_usd,
            }
        })
        .collect()
}

pub fn default_lookback_days() -> u32 {
    DEFAULT_LOOKBACK_DAYS
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{thread, time::Duration};
    use tempfile::TempDir;

    #[test]
    fn a_write_after_a_checkpoint_only_moves_the_wal_mtime() {
        let tmp = TempDir::new().unwrap();
        let db = tmp.path().join("conversation.db");
        let conn = Connection::open(&db).unwrap();
        // As Antigravity opens its conversation databases
        conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0))
            .unwrap();
        conn.query_row("PRAGMA journal_size_limit=67108864", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap();
        conn.execute_batch("CREATE TABLE steps (payload BLOB)")
            .unwrap();
        let insert = || {
            conn.execute("INSERT INTO steps VALUES (randomblob(3000))", [])
                .unwrap();
        };
        for _ in 0..20 {
            insert();
        }
        // After a checkpoint the next write starts the WAL over from its start, keeping its size
        conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))
            .unwrap();
        insert();
        let key = || {
            let (mtime_ns, db_size, _) = file_mtime_ns_and_size(&db).unwrap();
            let (wal_size, wal_mtime_ns) = wal_size_and_mtime_of(&db);
            (mtime_ns, db_size, wal_size, wal_mtime_ns)
        };
        let before = key();
        thread::sleep(Duration::from_millis(50));
        insert();
        let after = key();

        assert_eq!((before.0, before.1, before.2), (after.0, after.1, after.2));
        assert_ne!(before.3, after.3);
    }
}
