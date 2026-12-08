/// Model enum table, dynamic name normalizer, family classifier (`gemini` vs `thirdParty`),
/// and built-in USD reference cost estimator (USD per 1M tokens).

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ModelRate {
    pub id: &'static str,
    pub label: &'static str,
    pub input_per_m: f64,
    pub output_per_m: f64,
    pub cache_read_per_m: f64,
    pub cache_write_per_m: f64,
}

pub const FALLBACK_RATE: ModelRate = ModelRate {
    id: "unknown-fallback",
    label: "Unknown (Est.)",
    input_per_m: 2.0,
    output_per_m: 10.0,
    cache_read_per_m: 0.1,
    cache_write_per_m: 2.0,
};

pub const BUILTIN_RATES: &[ModelRate] = &[
    ModelRate { id: "claude-opus-5-5", label: "Claude Opus 5.5", input_per_m: 4.0, output_per_m: 20.0, cache_read_per_m: 0.2, cache_write_per_m: 5.0 },
    ModelRate { id: "claude-opus-5", label: "Claude Opus 5", input_per_m: 5.0, output_per_m: 25.0, cache_read_per_m: 0.5, cache_write_per_m: 6.25 },
    ModelRate { id: "claude-opus-4-8", label: "Claude Opus 4.8", input_per_m: 5.0, output_per_m: 25.0, cache_read_per_m: 0.5, cache_write_per_m: 6.25 },
    ModelRate { id: "claude-opus-4-7", label: "Claude Opus 4.7", input_per_m: 5.0, output_per_m: 25.0, cache_read_per_m: 0.5, cache_write_per_m: 6.25 },
    ModelRate { id: "claude-opus-4-6", label: "Claude Opus 4.6", input_per_m: 5.0, output_per_m: 25.0, cache_read_per_m: 0.5, cache_write_per_m: 6.25 },
    ModelRate { id: "claude-opus-4-5", label: "Claude Opus 4.5", input_per_m: 5.0, output_per_m: 25.0, cache_read_per_m: 0.5, cache_write_per_m: 6.25 },
    ModelRate { id: "claude-opus-4", label: "Claude Opus 4", input_per_m: 5.0, output_per_m: 25.0, cache_read_per_m: 0.5, cache_write_per_m: 6.25 },
    ModelRate { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", input_per_m: 2.0, output_per_m: 10.0, cache_read_per_m: 0.1, cache_write_per_m: 2.5 },
    ModelRate { id: "claude-sonnet-5", label: "Claude Sonnet 5", input_per_m: 2.0, output_per_m: 10.0, cache_read_per_m: 0.2, cache_write_per_m: 2.5 },
    ModelRate { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", input_per_m: 3.0, output_per_m: 15.0, cache_read_per_m: 0.3, cache_write_per_m: 3.75 },
    ModelRate { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", input_per_m: 3.0, output_per_m: 15.0, cache_read_per_m: 0.3, cache_write_per_m: 3.75 },
    ModelRate { id: "claude-sonnet-4", label: "Claude Sonnet 4", input_per_m: 3.0, output_per_m: 15.0, cache_read_per_m: 0.3, cache_write_per_m: 3.75 },
    ModelRate { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", input_per_m: 0.1, output_per_m: 0.5, cache_read_per_m: 0.01, cache_write_per_m: 0.125 },
    ModelRate { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", input_per_m: 1.0, output_per_m: 5.0, cache_read_per_m: 0.1, cache_write_per_m: 1.25 },
    ModelRate { id: "gemini-4-neon", label: "Gemini 4 Neon", input_per_m: 3.0, output_per_m: 15.0, cache_read_per_m: 0.15, cache_write_per_m: 3.0 },
    ModelRate { id: "gemini-4-carbon", label: "Gemini 4 Carbon", input_per_m: 4.0, output_per_m: 20.0, cache_read_per_m: 0.2, cache_write_per_m: 4.0 },
    ModelRate { id: "gemini-4-argon", label: "Gemini 4 Argon", input_per_m: 4.0, output_per_m: 20.0, cache_read_per_m: 0.2, cache_write_per_m: 4.0 },
    ModelRate { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", input_per_m: 1.5, output_per_m: 7.5, cache_read_per_m: 0.075, cache_write_per_m: 1.5 },
    ModelRate { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", input_per_m: 0.75, output_per_m: 3.75, cache_read_per_m: 0.075, cache_write_per_m: 0.75 },
    ModelRate { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash", input_per_m: 0.75, output_per_m: 3.75, cache_read_per_m: 0.075, cache_write_per_m: 0.75 },
    ModelRate { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash", input_per_m: 0.75, output_per_m: 3.75, cache_read_per_m: 0.075, cache_write_per_m: 0.75 },
    ModelRate { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite", input_per_m: 0.3, output_per_m: 2.5, cache_read_per_m: 0.03, cache_write_per_m: 0.3 },
    ModelRate { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", input_per_m: 1.5, output_per_m: 9.0, cache_read_per_m: 0.15, cache_write_per_m: 1.5 },
    ModelRate { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", input_per_m: 2.0, output_per_m: 12.0, cache_read_per_m: 0.2, cache_write_per_m: 2.0 },
    ModelRate { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash Lite", input_per_m: 0.25, output_per_m: 1.5, cache_read_per_m: 0.025, cache_write_per_m: 0.25 },
    ModelRate { id: "gemini-3.1-flash-image", label: "Gemini 3.1 Flash Image", input_per_m: 0.3, output_per_m: 2.5, cache_read_per_m: 0.03, cache_write_per_m: 0.3 },
    ModelRate { id: "gemini-3-pro", label: "Gemini 3 Pro", input_per_m: 2.0, output_per_m: 12.0, cache_read_per_m: 0.2, cache_write_per_m: 2.0 },
    ModelRate { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview", input_per_m: 0.5, output_per_m: 3.0, cache_read_per_m: 0.05, cache_write_per_m: 0.5 },
    ModelRate { id: "gemini-3-flash", label: "Gemini 3 Flash", input_per_m: 0.5, output_per_m: 3.0, cache_read_per_m: 0.05, cache_write_per_m: 0.5 },
    ModelRate { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", input_per_m: 1.25, output_per_m: 10.0, cache_read_per_m: 0.125, cache_write_per_m: 1.25 },
    ModelRate { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite", input_per_m: 0.1, output_per_m: 0.4, cache_read_per_m: 0.01, cache_write_per_m: 0.1 },
    ModelRate { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", input_per_m: 0.3, output_per_m: 2.5, cache_read_per_m: 0.03, cache_write_per_m: 0.3 },
    ModelRate { id: "gpt-oss-120b", label: "GPT-OSS 120B", input_per_m: 0.15, output_per_m: 0.6, cache_read_per_m: 0.015, cache_write_per_m: 0.15 },
];

/// Fallback enum mapping combining T3 Code's `MODEL_IDS` and `agy-family-cf`'s `MODEL_ENUM_MAP`.
pub fn lookup_model_enum(model_id: u64) -> Option<&'static str> {
    match model_id {
        246 => Some("gemini-2.5-pro"),
        281 | 282 => Some("claude-sonnet-4"),
        290 | 291 => Some("claude-opus-4"),
        312 => Some("gemini-2.5-flash"),
        313 | 329 => Some("gemini-2.5-flash-thinking"),
        330 => Some("gemini-2.5-flash-lite"),
        333 | 334 => Some("claude-sonnet-4-5"),
        340 | 341 => Some("claude-haiku-4-5"),
        342 => Some("gpt-oss-120b-medium"),
        1016 | 1036 | 1037 => Some("gemini-3.1-pro"),
        1018 | 1047 | 1084 => Some("gemini-3-flash-preview"),
        1019 | 1028 | 1198 => Some("gemini-3.5-flash-lite"),
        1020 => Some("gemini-3.5-flash-medium"),
        1021 => Some("gemini-3.1-flash-image"),
        1026 => Some("claude-opus-4-6"),
        1035 => Some("claude-sonnet-4-6"),
        1050 => Some("gemini-3.1-flash-lite"),
        1071 => Some("gemini-3.6-flash-high"),
        1072 => Some("gemini-3.6-flash-medium"),
        1073 => Some("gemini-3.6-flash-low"),
        1132 | 1133 => Some("gemini-3.5-flash-high"),
        1187 => Some("gemini-3.5-flash-extra-low"),
        1196 | 1266 => Some("gemini-3.6-flash"),
        1298 => Some("gemini-3.7-flash-high"),
        1299 => Some("gemini-3.7-flash-medium"),
        1300 => Some("gemini-3.7-flash-low"),
        1301 => Some("gemini-3.7-flash-tiered"),
        1318 => Some("gemini-3.8-flash-high"),
        1319 => Some("gemini-3.8-flash-medium"),
        1320 => Some("gemini-3.8-flash-low"),
        1322 => Some("gemini-3.8-flash-tiered"),
        1400..=1402 => Some("claude-opus-5-5"),
        1403..=1405 => Some("claude-sonnet-5-5"),
        1417..=1419 => Some("gemini-4-argon"),
        1427 | 1437 | 1438 => Some("gemini-4-carbon"),
        1525..=1531 | 1578 => Some("gemini-4-hydrogen"),
        1532..=1535 => Some("gemini-4-neon"),
        1537 => Some("gemini-pro-orchestrator-neon"),
        1667 => Some("gemini-pro-orchestrator"),
        1669 => Some("gemini-4-hydrogen-orchestrator"),
        1681 => Some("gemini-pro-orchestrator-argon"),
        _ => None,
    }
}

/// Normalizes a raw display/proto model string (e.g., `"Gemini 4 Carbon (Medium)"` -> `"gemini-4-carbon-medium"`,
/// `"Claude 4.6 Sonnet"` -> `"claude-sonnet-4-6"`).
pub fn normalize_raw_model_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(rest) = trimmed.strip_prefix("MODEL_PLACEHOLDER_M").or_else(|| trimmed.strip_prefix("model_placeholder_m"))
        && let Ok(num) = rest.parse::<u64>()
        && let Some(mapped) = lookup_model_enum(1000 + num)
    {
        return mapped.to_string();
    }

    let mut lower = trimmed.to_ascii_lowercase();
    // Convert trailing "(Medium)" into "-medium"
    if let Some(open_idx) = lower.rfind('(')
        && lower.ends_with(')')
    {
        let inner = lower[open_idx + 1..lower.len() - 1].trim().to_string();
        let prefix = lower[..open_idx].trim().to_string();
        if !inner.is_empty() {
            lower = format!("{prefix}-{inner}");
        } else {
            lower = prefix;
        }
    }

    let mut slug = String::with_capacity(lower.len());
    let mut prev_dash = false;
    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }

    // Reorder `claude-4.6-sonnet` -> `claude-sonnet-4-6`
    if let Some(after_claude) = slug.strip_prefix("claude-") {
        for tier in ["sonnet", "opus", "haiku"] {
            let needle = format!("-{tier}");
            if let Some(pos) = after_claude.find(&needle) {
                let ver = &after_claude[..pos];
                if !ver.is_empty() && ver.chars().all(|c| c.is_ascii_digit() || c == '.' || c == '-') {
                    let suffix = &after_claude[pos + needle.len()..];
                    return format!("claude-{tier}-{ver}{suffix}").replace('.', "-");
                }
            }
        }
        return slug.replace('.', "-");
    }

    slug
}

pub fn is_concrete_model(model: &str) -> bool {
    if model.starts_with("gemini-3-flash-agent")
        || model == "gemini-3-flash-a"
        || model == "gemini-3-flash-b"
    {
        return false;
    }
    let is_gemini = model
        .strip_prefix("gemini-")
        .is_some_and(|r| r.as_bytes().first().is_some_and(u8::is_ascii_digit));
    let is_claude = ["claude-sonnet-", "claude-opus-", "claude-haiku-"]
        .iter()
        .any(|p| {
            model
                .strip_prefix(p)
                .is_some_and(|r| r.as_bytes().first().is_some_and(u8::is_ascii_digit))
        });
    let is_gpt = model.starts_with("gpt-");
    is_gemini || is_claude || is_gpt
}

/// Collapses effort and routing variants to their base rate model.
pub fn rate_model(model: &str) -> String {
    let norm = normalize_raw_model_name(model);
    if norm.is_empty() {
        return String::new();
    }
    if norm.starts_with("gemini-3-flash-agent") || norm == "gemini-3-flash-a" || norm == "gemini-3-flash-b" {
        return "gemini-3.5-flash".to_string();
    }
    match norm.as_str() {
        "gemini-3.7-flash-safety-le" => return "gemini-3.7-flash".to_string(),
        "gemini-pro-orchestrator-neon" => return "gemini-4-neon".to_string(),
        "gemini-pro-orchestrator-argon" | "gemini-pro-orchestrator-g1-pro" => {
            return "gemini-4-argon".to_string();
        }
        "gemini-pro-orchestrator" => return "gemini-4-carbon".to_string(),
        _ => {}
    }

    const SUFFIXES: &[&str] = &[
        "-extra-low",
        "-low",
        "-medium",
        "-high",
        "-tiered",
        "-control",
        "-thinking",
        "-agent",
        "-orchestrator",
        "-trial",
        "-n",
        "-r",
    ];
    let mut base = norm.as_str();
    for suffix in SUFFIXES {
        if let Some(stripped) = base.strip_suffix(suffix) {
            base = stripped;
            break;
        }
    }
    if base == "gemini-3-flash" {
        "gemini-3-flash-preview".to_string()
    } else {
        base.to_string()
    }
}

/// Classifies a model into `"gemini"` or `"thirdParty"` (Claude & GPT shared pool).
pub fn classify_model_family(model: &str) -> &'static str {
    let low = model.to_ascii_lowercase();
    if low.contains("claude")
        || low.contains("sonnet")
        || low.contains("opus")
        || low.contains("haiku")
        || low.contains("gpt")
    {
        "thirdParty"
    } else {
        "gemini"
    }
}

pub fn lookup_rate(model: &str) -> ModelRate {
    let base = rate_model(model);
    if base.is_empty() {
        return FALLBACK_RATE;
    }
    let dashed = base.replace('.', "-");
    for rate in BUILTIN_RATES {
        if rate.id == base || rate.id.replace('.', "-") == dashed {
            return *rate;
        }
    }
    // Prefix / substring family fallback
    if dashed.contains("opus-5-5") {
        return BUILTIN_RATES[0];
    }
    if dashed.contains("sonnet-5-5") {
        return BUILTIN_RATES[7];
    }
    if dashed.contains("haiku-5-5") {
        return BUILTIN_RATES[12];
    }
    if dashed.contains("opus") {
        return BUILTIN_RATES[4];
    }
    if dashed.contains("sonnet") {
        return BUILTIN_RATES[9];
    }
    if dashed.contains("haiku") {
        return BUILTIN_RATES[13];
    }
    if dashed.contains("neon") {
        return BUILTIN_RATES[14];
    }
    if dashed.contains("carbon") {
        return BUILTIN_RATES[15];
    }
    if dashed.contains("argon") {
        return BUILTIN_RATES[16];
    }
    if dashed.contains("hydrogen") {
        return BUILTIN_RATES[17];
    }
    if dashed.contains("3-8-flash") || dashed.contains("3-7-flash") || dashed.contains("3-6-flash") {
        return BUILTIN_RATES[18];
    }
    if dashed.contains("3-5-flash-lite") {
        return BUILTIN_RATES[21];
    }
    if dashed.contains("3-5-flash") {
        return BUILTIN_RATES[22];
    }
    if dashed.contains("3-1-flash-lite") {
        return BUILTIN_RATES[24];
    }
    if dashed.contains("3-1-pro") || dashed.contains("3-pro") {
        return BUILTIN_RATES[23];
    }
    if dashed.contains("3-flash") {
        return BUILTIN_RATES[27];
    }
    if dashed.contains("2-5-flash-lite") {
        return BUILTIN_RATES[30];
    }
    if dashed.contains("2-5-pro") {
        return BUILTIN_RATES[29];
    }
    if dashed.contains("flash") {
        return BUILTIN_RATES[31];
    }
    if dashed.contains("gpt") {
        return BUILTIN_RATES[32];
    }
    FALLBACK_RATE
}

pub fn estimate_usage_usd(
    model: &str,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
) -> f64 {
    let rate = lookup_rate(model);
    let raw_usd = (input_tokens as f64 * rate.input_per_m
        + output_tokens as f64 * rate.output_per_m
        + cache_read_tokens as f64 * rate.cache_read_per_m
        + cache_write_tokens as f64 * rate.cache_write_per_m)
        / 1_000_000.0;
    (raw_usd * 10_000.0).round() / 10_000.0
}
