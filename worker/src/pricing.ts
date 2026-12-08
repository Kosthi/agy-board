export type ModelFamily = "gemini" | "thirdParty";

export interface RateEntry {
  id: string;
  label: string;
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM: number;
}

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
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon", inputPerM: 2.0, outputPerM: 10.0, cacheReadPerM: 0.1 },
  { id: "gemini-4-argon", label: "Gemini 4 Argon", inputPerM: 2.0, outputPerM: 10.0, cacheReadPerM: 0.1 },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.075 },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", inputPerM: 0.75, outputPerM: 3.75, cacheReadPerM: 0.075 },
  { id: "gemini-3.7-flash", label: "Gemini 3.7 Flash", inputPerM: 0.75, outputPerM: 3.75, cacheReadPerM: 0.075 },
  { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash", inputPerM: 0.75, outputPerM: 3.75, cacheReadPerM: 0.075 },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite", inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.03 },
  { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", inputPerM: 1.5, outputPerM: 9.0, cacheReadPerM: 0.15 },
  { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", inputPerM: 2.0, outputPerM: 12.0, cacheReadPerM: 0.2 },
  { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash Lite", inputPerM: 0.25, outputPerM: 1.5, cacheReadPerM: 0.025 },
  { id: "gemini-3.1-flash-image", label: "Gemini 3.1 Flash Image", inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.03 },
  { id: "gemini-3-pro", label: "Gemini 3 Pro", inputPerM: 2.0, outputPerM: 12.0, cacheReadPerM: 0.2 },
  { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview", inputPerM: 0.5, outputPerM: 3.0, cacheReadPerM: 0.05 },
  { id: "gemini-3-flash", label: "Gemini 3 Flash", inputPerM: 0.5, outputPerM: 3.0, cacheReadPerM: 0.05 },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", inputPerM: 1.25, outputPerM: 10.0, cacheReadPerM: 0.125 },
  { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite", inputPerM: 0.1, outputPerM: 0.4, cacheReadPerM: 0.01 },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.03 },
  { id: "gpt-oss-120b", label: "GPT-OSS 120B", inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: 0.015 },
];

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

export function lookupRate(model: string): RateEntry {
  const key = normalizeRateKey(model);
  if (!key) return FALLBACK_RATE;
  for (const r of BUILTIN_RATES) {
    if (r.id.replaceAll(".", "-") === key) return r;
  }
  if (key.includes("opus-5-5")) return BUILTIN_RATES[0]!;
  if (key.includes("sonnet-5-5")) return BUILTIN_RATES[5]!;
  if (key.includes("haiku-5-5")) return BUILTIN_RATES[10]!;
  if (key.includes("opus")) return BUILTIN_RATES[2]!;
  if (key.includes("sonnet")) return BUILTIN_RATES[7]!;
  if (key.includes("haiku")) return BUILTIN_RATES[11]!;
  if (key.includes("neon")) return BUILTIN_RATES[12]!;
  if (key.includes("carbon")) return BUILTIN_RATES[13]!;
  if (key.includes("argon")) return BUILTIN_RATES[14]!;
  if (key.includes("hydrogen")) return BUILTIN_RATES[15]!;
  if (key.includes("3-8-flash") || key.includes("3-7-flash") || key.includes("3-6-flash")) return BUILTIN_RATES[16]!;
  if (key.includes("3-5-flash-lite")) return BUILTIN_RATES[19]!;
  if (key.includes("3-5-flash")) return BUILTIN_RATES[20]!;
  if (key.includes("3-1-flash-lite")) return BUILTIN_RATES[22]!;
  if (key.includes("3-1-pro") || key.includes("3-pro")) return BUILTIN_RATES[21]!;
  if (key.includes("3-flash")) return BUILTIN_RATES[25]!;
  if (key.includes("2-5-flash-lite")) return BUILTIN_RATES[28]!;
  if (key.includes("2-5-pro")) return BUILTIN_RATES[27]!;
  if (key.includes("flash")) return BUILTIN_RATES[29]!;
  if (key.includes("gpt")) return BUILTIN_RATES[30]!;
  return FALLBACK_RATE;
}

export function estimateCacheSavedUsd(
  model: string,
  cacheReadTokens: number,
): number {
  const cached = Math.max(0, cacheReadTokens);
  if (!cached) return 0;
  const r = lookupRate(model);
  const delta = Math.max(0, r.inputPerM - r.cacheReadPerM);
  return Math.round(((cached * delta) / 1_000_000) * 10_000) / 10_000;
}

export function formatModelDisplayLabel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return "Unknown Model";
  const r = lookupRate(trimmed);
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
): number {
  const r = lookupRate(model);
  const usd =
    (Math.max(0, inputTokens) * r.inputPerM +
      Math.max(0, outputTokens) * r.outputPerM +
      Math.max(0, cacheReadTokens) * r.cacheReadPerM) /
    1_000_000;
  return Math.round(usd * 10_000) / 10_000;
}
