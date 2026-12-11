export type ModelFamily = "gemini" | "thirdParty";

export interface RateEntry {
  id: string;
  label: string;
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
}

export type DynamicRatesMap = ReadonlyMap<string, RateEntry>;

export interface DynamicPricingSnapshot {
  updatedAt: number;
  source: string;
  modelCount: number;
  rates: Record<string, RateEntry>;
}

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const PRICING_REFRESH_INTERVAL_MS = 24 * 3_600_000;
const DYNAMIC_PRICING_SETTING_KEY = "dynamicModelRates";
const MEMORY_CACHE_TTL_MS = 5 * 60_000;

const FALLBACK_RATE: RateEntry = {
  id: "unknown-fallback",
  label: "Unknown (Est.)",
  inputPerM: 2.0,
  outputPerM: 10.0,
  cacheReadPerM: 0.1,
};

export const BUILTIN_RATES: readonly RateEntry[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", inputPerM: 4.0, outputPerM: 20.0, cacheReadPerM: 0.2 },
  { id: "claude-opus-5", label: "Claude Opus 5", inputPerM: 5.0, outputPerM: 25.0, cacheReadPerM: 0.5 },
  { id: "claude-opus-4-6", label: "Claude Opus 4.6", inputPerM: 5.0, outputPerM: 25.0, cacheReadPerM: 0.5 },
  { id: "claude-opus-4-5", label: "Claude Opus 4.5", inputPerM: 5.0, outputPerM: 25.0, cacheReadPerM: 0.5 },
  { id: "claude-opus-4", label: "Claude Opus 4", inputPerM: 5.0, outputPerM: 25.0, cacheReadPerM: 0.5 },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", inputPerM: 2.0, outputPerM: 10.0, cacheReadPerM: 0.1 },
  { id: "claude-sonnet-5", label: "Claude Sonnet 5", inputPerM: 2.0, outputPerM: 10.0, cacheReadPerM: 0.2 },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.3 },
  { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.3 },
  { id: "claude-sonnet-4", label: "Claude Sonnet 4", inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.3 },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", inputPerM: 0.1, outputPerM: 0.5, cacheReadPerM: 0.01 },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", inputPerM: 1.0, outputPerM: 5.0, cacheReadPerM: 0.1 },
  { id: "gemini-4-neon", label: "Gemini 4 Neon", inputPerM: 3.0, outputPerM: 15.0, cacheReadPerM: 0.15 },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon", inputPerM: 4.0, outputPerM: 20.0, cacheReadPerM: 0.2 },
  { id: "gemini-4-argon", label: "Gemini 4 Argon", inputPerM: 4.0, outputPerM: 20.0, cacheReadPerM: 0.2 },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.075 },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", inputPerM: 0.825, outputPerM: 4.125, cacheReadPerM: 0.0825 },
  { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash", inputPerM: 0.75, outputPerM: 3.75, cacheReadPerM: 0.075 },
  { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash", inputPerM: 0.75, outputPerM: 3.75, cacheReadPerM: 0.075 },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite", inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.03 },
  { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", inputPerM: 1.5, outputPerM: 9.0, cacheReadPerM: 0.15 },
  { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", inputPerM: 2.0, outputPerM: 12.0, cacheReadPerM: 0.2 },
  { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash Lite", inputPerM: 0.25, outputPerM: 1.5, cacheReadPerM: 0.025 },
  { id: "gemini-3.1-flash-image", label: "Gemini 3.1 Flash Image", inputPerM: 0.5, outputPerM: 3.0, cacheReadPerM: 0.03 },
  { id: "gemini-3-pro", label: "Gemini 3 Pro", inputPerM: 2.0, outputPerM: 12.0, cacheReadPerM: 0.2 },
  { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview", inputPerM: 0.5, outputPerM: 3.0, cacheReadPerM: 0.05 },
  { id: "gemini-3-flash", label: "Gemini 3 Flash", inputPerM: 0.5, outputPerM: 3.0, cacheReadPerM: 0.05 },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", inputPerM: 1.25, outputPerM: 10.0, cacheReadPerM: 0.125 },
  { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite", inputPerM: 0.1, outputPerM: 0.4, cacheReadPerM: 0.01 },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.03 },
  { id: "gpt-oss-120b", label: "GPT-OSS 120B", inputPerM: 0.09, outputPerM: 0.36, cacheReadPerM: 0.015 },
];

const BUILTIN_BY_KEY = new Map<string, RateEntry>(
  BUILTIN_RATES.map((r) => [r.id.replaceAll(".", "-"), r]),
);

const PRICING_MEM_CACHE = new WeakMap<
  D1Database,
  { loadedAt: number; snapshot: DynamicPricingSnapshot | null; map: DynamicRatesMap }
>();

export function invalidateDynamicPricingCache(db: D1Database): void {
  PRICING_MEM_CACHE.delete(db);
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function classifyModelFamily(model: string): ModelFamily {
  const low = model.toLowerCase();
  if (
    low.includes("claude") ||
    low.includes("sonnet") ||
    low.includes("opus") ||
    low.includes("haiku") ||
    low.includes("gpt")
  ) {
    return "thirdParty";
  }
  return "gemini";
}

export function normalizeRateKey(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function resolveWithDynamic(builtin: RateEntry, dynamicRates?: DynamicRatesMap): RateEntry {
  if (!dynamicRates || dynamicRates.size === 0) return builtin;
  return dynamicRates.get(builtin.id.replaceAll(".", "-")) ?? builtin;
}

export function lookupRate(model: string, dynamicRates?: DynamicRatesMap): RateEntry {
  const key = normalizeRateKey(model);
  if (!key) return FALLBACK_RATE;
  if (dynamicRates) {
    const dynExact = dynamicRates.get(key);
    if (dynExact) return dynExact;
  }
  const exact = BUILTIN_BY_KEY.get(key);
  if (exact) return resolveWithDynamic(exact, dynamicRates);

  if (key.includes("opus-5-5")) return resolveWithDynamic(BUILTIN_RATES[0]!, dynamicRates);
  if (key.includes("sonnet-5-5")) return resolveWithDynamic(BUILTIN_RATES[5]!, dynamicRates);
  if (key.includes("haiku-5-5")) return resolveWithDynamic(BUILTIN_RATES[10]!, dynamicRates);
  if (key.includes("opus")) return resolveWithDynamic(BUILTIN_RATES[2]!, dynamicRates);
  if (key.includes("sonnet")) return resolveWithDynamic(BUILTIN_RATES[7]!, dynamicRates);
  if (key.includes("haiku")) return resolveWithDynamic(BUILTIN_RATES[11]!, dynamicRates);
  if (key.includes("neon")) return resolveWithDynamic(BUILTIN_RATES[12]!, dynamicRates);
  if (key.includes("carbon")) return resolveWithDynamic(BUILTIN_RATES[13]!, dynamicRates);
  if (key.includes("argon")) return resolveWithDynamic(BUILTIN_RATES[14]!, dynamicRates);
  if (key.includes("hydrogen")) return resolveWithDynamic(BUILTIN_RATES[15]!, dynamicRates);
  if (key.includes("3-8-flash") || key.includes("3-7-flash") || key.includes("3-6-flash")) {
    return resolveWithDynamic(BUILTIN_RATES[16]!, dynamicRates);
  }
  if (key.includes("3-5-flash-lite")) return resolveWithDynamic(BUILTIN_RATES[19]!, dynamicRates);
  if (key.includes("3-5-flash")) return resolveWithDynamic(BUILTIN_RATES[20]!, dynamicRates);
  if (key.includes("3-1-flash-lite")) return resolveWithDynamic(BUILTIN_RATES[22]!, dynamicRates);
  if (key.includes("3-1-pro") || key.includes("3-pro")) {
    return resolveWithDynamic(BUILTIN_RATES[21]!, dynamicRates);
  }
  if (key.includes("3-flash")) return resolveWithDynamic(BUILTIN_RATES[25]!, dynamicRates);
  if (key.includes("2-5-flash-lite")) return resolveWithDynamic(BUILTIN_RATES[28]!, dynamicRates);
  if (key.includes("2-5-pro")) return resolveWithDynamic(BUILTIN_RATES[27]!, dynamicRates);
  if (key.includes("flash")) return resolveWithDynamic(BUILTIN_RATES[29]!, dynamicRates);
  if (key.includes("gpt")) return resolveWithDynamic(BUILTIN_RATES[30]!, dynamicRates);
  return FALLBACK_RATE;
}

export function estimateCacheSavedUsd(
  model: string,
  cacheReadTokens: number,
  dynamicRates?: DynamicRatesMap,
): number {
  const cached = Math.max(0, cacheReadTokens);
  if (!cached) return 0;
  const r = lookupRate(model, dynamicRates);
  const delta = Math.max(0, r.inputPerM - r.cacheReadPerM);
  return Math.round(((cached * delta) / 1_000_000) * 10_000) / 10_000;
}

export function formatModelDisplayLabel(model: string, dynamicRates?: DynamicRatesMap): string {
  const trimmed = model.trim();
  if (!trimmed) return "Unknown Model";
  const r = lookupRate(trimmed, dynamicRates);
  if (r.id !== "unknown-fallback") {
    return r.label;
  }
  return trimmed;
}

export function estimateUsageUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  dynamicRates?: DynamicRatesMap,
): number {
  const r = lookupRate(model, dynamicRates);
  const usd =
    (Math.max(0, inputTokens) * r.inputPerM +
      Math.max(0, outputTokens) * r.outputPerM +
      Math.max(0, cacheReadTokens) * r.cacheReadPerM) /
    1_000_000;
  return Math.round(usd * 10_000) / 10_000;
}

export function parseOpenRouterModelsPricing(payload: unknown): Record<string, RateEntry> {
  if (!payload || typeof payload !== "object") return {};
  const list = (payload as { data?: unknown }).data;
  if (!Array.isArray(list)) return {};

  const out: Record<string, RateEntry> = {};
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!rawId || rawId.includes(":") || rawId.startsWith("~")) continue;

    let shortId = "";
    if (rawId.startsWith("google/gemini-")) shortId = rawId.slice("google/".length);
    else if (rawId.startsWith("anthropic/claude-")) shortId = rawId.slice("anthropic/".length);
    else if (rawId.startsWith("openai/gpt-")) shortId = rawId.slice("openai/".length);
    else continue;

    const pricing = obj.pricing;
    if (!pricing || typeof pricing !== "object") continue;
    const p = pricing as Record<string, unknown>;
    const rawIn = Number(p.prompt);
    const rawOut = Number(p.completion);
    const rawCache = Number(p.input_cache_read);
    if (!Number.isFinite(rawIn) || !Number.isFinite(rawOut) || rawIn < 0 || rawOut < 0) continue;
    if (rawIn === 0 && rawOut === 0) continue;

    const inputPerM = round4(rawIn * 1_000_000);
    const outputPerM = round4(rawOut * 1_000_000);
    if (inputPerM > 500 || outputPerM > 2000) continue;

    const key = normalizeRateKey(shortId);
    if (!key) continue;

    const builtin = BUILTIN_BY_KEY.get(key);
    const parsedCachePerM =
      Number.isFinite(rawCache) && rawCache > 0 ? round4(rawCache * 1_000_000) : 0;
    const cacheReadPerM =
      parsedCachePerM > 0
        ? parsedCachePerM
        : builtin
          ? builtin.cacheReadPerM
          : round4(inputPerM * 0.1);

    const rawName = typeof obj.name === "string" ? obj.name.trim() : "";
    const cleanedName = rawName.replace(/^(?:Google|Anthropic|OpenAI)\s*:\s*/i, "").trim();
    const label = builtin?.label || cleanedName || shortId;

    out[key] = {
      id: key,
      label: label.slice(0, 48),
      inputPerM,
      outputPerM,
      cacheReadPerM,
    };
  }
  return out;
}

export async function loadDynamicPricing(
  db: D1Database,
  now = Date.now(),
): Promise<{ snapshot: DynamicPricingSnapshot | null; map: DynamicRatesMap }> {
  const cached = PRICING_MEM_CACHE.get(db);
  if (cached && now - cached.loadedAt < MEMORY_CACHE_TTL_MS) {
    return { snapshot: cached.snapshot, map: cached.map };
  }

  let snapshot: DynamicPricingSnapshot | null = null;
  const map = new Map<string, RateEntry>();
  try {
    const row = await db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(DYNAMIC_PRICING_SETTING_KEY)
      .first<{ value: string }>();
    if (row?.value) {
      const parsed = JSON.parse(row.value) as DynamicPricingSnapshot;
      if (parsed && typeof parsed === "object" && parsed.rates && typeof parsed.rates === "object") {
        for (const [k, v] of Object.entries(parsed.rates)) {
          if (
            v &&
            typeof v.inputPerM === "number" &&
            typeof v.outputPerM === "number" &&
            typeof v.cacheReadPerM === "number" &&
            Number.isFinite(v.inputPerM) &&
            Number.isFinite(v.outputPerM) &&
            Number.isFinite(v.cacheReadPerM)
          ) {
            map.set(k, v);
          }
        }
        snapshot = {
          updatedAt: Number(parsed.updatedAt) || 0,
          source: typeof parsed.source === "string" ? parsed.source : "openrouter",
          modelCount: map.size,
          rates: parsed.rates,
        };
      }
    }
  } catch {
    // Fallback cleanly to BUILTIN_RATES
  }

  PRICING_MEM_CACHE.set(db, { loadedAt: now, snapshot, map });
  return { snapshot, map };
}

export async function refreshDynamicPricing(
  db: D1Database,
  now = Date.now(),
  fetcher: typeof fetch = fetch,
): Promise<DynamicPricingSnapshot> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let res: Response;
  try {
    res = await fetcher(OPENROUTER_MODELS_URL, {
      headers: {
        Accept: "application/json",
        "User-Agent": "agy-board/0.1.4",
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new Error(`拉取 OpenRouter 模型价格失败 (HTTP ${res.status})`);
  }
  const payload = await res.json();
  const rates = parseOpenRouterModelsPricing(payload);
  const modelCount = Object.keys(rates).length;
  if (modelCount < 5) {
    throw new Error(`解析到的模型定价数量异常 (${modelCount})，已保留现有价格`);
  }

  const snapshot: DynamicPricingSnapshot = {
    updatedAt: now,
    source: "openrouter",
    modelCount,
    rates,
  };

  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(DYNAMIC_PRICING_SETTING_KEY, JSON.stringify(snapshot), now)
    .run();

  invalidateDynamicPricingCache(db);
  return snapshot;
}
