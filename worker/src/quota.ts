import type {
  MemberQuotaSnapshotRow,
  MemberRow,
  QuotaPoolCycleRow,
  UsageBucketRow,
} from "./db.js";
import { classifyModelFamily, estimateUsageUsd, type ModelFamily } from "./pricing.js";

export const HOUR_MS = 3_600_000;
export const QUOTA_EPOCH_SENTINEL_MS = 86_400_000;
export const RESET_TOLERANCE_MS = 10 * 60_000; // ±10 分钟容差

export interface PoolSpec {
  id: "gemini-5h" | "gemini-weekly" | "3p-5h" | "3p-weekly";
  label: string;
  family: ModelFamily;
  window: "5h" | "weekly";
  durationHours: number;
  pctCol: keyof Pick<
    MemberQuotaSnapshotRow,
    "gemini_5h_pct" | "gemini_weekly_pct" | "third_party_5h_pct" | "third_party_weekly_pct"
  >;
  resetCol: keyof Pick<
    MemberQuotaSnapshotRow,
    | "gemini_5h_reset_at"
    | "gemini_weekly_reset_at"
    | "third_party_5h_reset_at"
    | "third_party_weekly_reset_at"
  >;
}

export const POOL_SPECS: readonly PoolSpec[] = [
  {
    id: "gemini-5h",
    label: "Gemini 5h",
    family: "gemini",
    window: "5h",
    durationHours: 5,
    pctCol: "gemini_5h_pct",
    resetCol: "gemini_5h_reset_at",
  },
  {
    id: "gemini-weekly",
    label: "Gemini Weekly",
    family: "gemini",
    window: "weekly",
    durationHours: 168,
    pctCol: "gemini_weekly_pct",
    resetCol: "gemini_weekly_reset_at",
  },
  {
    id: "3p-5h",
    label: "Claude & GPT 5h",
    family: "thirdParty",
    window: "5h",
    durationHours: 5,
    pctCol: "third_party_5h_pct",
    resetCol: "third_party_5h_reset_at",
  },
  {
    id: "3p-weekly",
    label: "Claude & GPT Weekly",
    family: "thirdParty",
    window: "weekly",
    durationHours: 168,
    pctCol: "third_party_weekly_pct",
    resetCol: "third_party_weekly_reset_at",
  },
];

export interface ParsedQuotaSnapshot {
  planTier: string;
  accountLabel: string;
  source: string;
  observedAt: number;
  gemini5hPct: number | null;
  gemini5hResetAt: number | null;
  geminiWeeklyPct: number | null;
  geminiWeeklyResetAt: number | null;
  thirdParty5hPct: number | null;
  thirdParty5hResetAt: number | null;
  thirdPartyWeeklyPct: number | null;
  thirdPartyWeeklyResetAt: number | null;
}

export interface SharedPoolMemberShare {
  memberId: string;
  memberName: string;
  color: string;
  tokens: number;
  estUsd: number;
  usageSharePct: number;
  attributedDropPct: number;
}

export interface SharedPoolStatus {
  pool: PoolSpec["id"];
  label: string;
  family: ModelFamily;
  window: "5h" | "weekly";
  remainingPct: number | null;
  previousPct: number | null;
  dropPct: number | null;
  resetAt: number | null;
  observedAt: number | null;
  memberShares: SharedPoolMemberShare[];
}

export interface SharedQuotaOverview {
  configured: boolean;
  planTier: string;
  observedAt: number | null;
  pools: SharedPoolStatus[];
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function sameResetWindow(a: number | null | undefined, b: number | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return Math.abs(a - b) <= RESET_TOLERANCE_MS;
}

function normalizePlanTier(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "";
  const up = s.toUpperCase();
  if (up.includes("ULTRA")) return "Google AI Ultra";
  if (up.includes("PRO")) return "Google AI Pro";
  if (up === "FREE") return "Free";
  return s.slice(0, 40);
}

function parseBucketPct(bucket: unknown): number | null {
  if (!bucket || typeof bucket !== "object") return null;
  const obj = bucket as Record<string, unknown>;
  if (obj.remainingPct !== undefined && obj.remainingPct !== null) {
    const n = Number(obj.remainingPct);
    if (Number.isFinite(n)) return round1(Math.max(0, Math.min(100, n)));
  }
  const rawFrac = obj.remainingFraction ?? obj.remaining_fraction;
  if (rawFrac !== undefined && rawFrac !== null) {
    const f = Number(rawFrac);
    if (Number.isFinite(f)) {
      const pct = f > 1 && f <= 100 ? f : f * 100;
      return round1(Math.max(0, Math.min(100, pct)));
    }
  }
  return null;
}

function parseBucketResetAt(bucket: unknown): number | null {
  if (!bucket || typeof bucket !== "object") return null;
  const obj = bucket as Record<string, unknown>;
  const raw = obj.resetAtMs ?? obj.resetAt ?? obj.resetTime ?? obj.reset_time ?? null;
  if (raw === null || raw === undefined || raw === "") return null;
  const ms = typeof raw === "number" ? raw : Date.parse(String(raw));
  if (!Number.isFinite(ms) || ms <= QUOTA_EPOCH_SENTINEL_MS) {
    return null;
  }
  return Math.round(ms);
}

export function parseIncomingSubscriptionQuota(
  raw: unknown,
  now: number,
): ParsedQuotaSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const buckets =
    root.buckets && typeof root.buckets === "object"
      ? (root.buckets as Record<string, unknown>)
      : root;

  const gemini5hPct = parseBucketPct(buckets["gemini-5h"]);
  const gemini5hResetAt = parseBucketResetAt(buckets["gemini-5h"]);
  const geminiWeeklyPct = parseBucketPct(buckets["gemini-weekly"]);
  const geminiWeeklyResetAt = parseBucketResetAt(buckets["gemini-weekly"]);
  const thirdParty5hPct = parseBucketPct(buckets["3p-5h"]);
  const thirdParty5hResetAt = parseBucketResetAt(buckets["3p-5h"]);
  const thirdPartyWeeklyPct = parseBucketPct(buckets["3p-weekly"]);
  const thirdPartyWeeklyResetAt = parseBucketResetAt(buckets["3p-weekly"]);

  if (
    gemini5hPct === null &&
    geminiWeeklyPct === null &&
    thirdParty5hPct === null &&
    thirdPartyWeeklyPct === null
  ) {
    return null;
  }

  const rawObs = Number(root.observedAt ?? now);
  const observedAt =
    Number.isFinite(rawObs) && rawObs > QUOTA_EPOCH_SENTINEL_MS
      ? Math.min(Math.round(rawObs), now + 5 * 60_000)
      : now;

  return {
    planTier: normalizePlanTier(root.planTier ?? root.plan_tier),
    accountLabel: typeof root.accountLabel === "string" ? root.accountLabel.trim().slice(0, 48) : "",
    source: typeof root.source === "string" ? root.source.trim().slice(0, 24) || "sync" : "sync",
    observedAt,
    gemini5hPct,
    gemini5hResetAt,
    geminiWeeklyPct,
    geminiWeeklyResetAt,
    thirdParty5hPct,
    thirdParty5hResetAt,
    thirdPartyWeeklyPct,
    thirdPartyWeeklyResetAt,
  };
}

interface PoolCandidate {
  memberId: string;
  pct: number;
  resetAt: number | null;
  observedAt: number;
}

/**
 * Masterless monotonic consensus for a single shared quota pool:
 * - Groups active unexpired observations (`resetAt > now`) by the latest active `resetAt` (±10m tolerance).
 * - Filters out single-member impossible low outliers when 2+ peers recently agree >= 25% higher.
 * - Within the same cycle window, picks the monotonically lowest remaining percentage.
 * - Expired reset timestamps (`resetAt <= now`) automatically evaluate to `100%` remaining.
 */
export function reconcilePoolConsensus(
  candidates: readonly PoolCandidate[],
  now: number,
  maxAgeMs: number,
): { remainingPct: number | null; resetAt: number | null; observedAt: number | null } {
  if (candidates.length === 0) {
    return { remainingPct: null, resetAt: null, observedAt: null };
  }

  const fresh = candidates.filter((c) => c.observedAt > 0 && now - c.observedAt <= maxAgeMs);
  const pool = fresh.length > 0 ? fresh : candidates;

  const annotated = pool.map((c) => {
    const validReset = c.resetAt && c.resetAt > QUOTA_EPOCH_SENTINEL_MS ? c.resetAt : null;
    const expired = Boolean(validReset && validReset <= now);
    const activeFuture = Boolean(validReset && validReset > now);
    return {
      memberId: c.memberId,
      observedAt: c.observedAt,
      rawReset: validReset,
      activeFuture,
      effPct: expired ? 100 : round1(Math.max(0, Math.min(100, c.pct))),
    };
  });

  const activeFuture = annotated.filter((c) => c.activeFuture);
  if (activeFuture.length > 0) {
    const newest = [...activeFuture].sort(
      (a, b) => b.observedAt - a.observedAt || (b.rawReset ?? 0) - (a.rawReset ?? 0),
    )[0]!;

    // Early-reset guard: if Google reset the pool early and a strictly newer observation reports ~100% with no reset_time
    const earlyResets = annotated.filter(
      (c) =>
        !c.rawReset &&
        c.effPct >= 99.5 &&
        c.observedAt > newest.observedAt + (c.memberId === newest.memberId ? 5 * 60_000 : 15 * 60_000),
    );
    if (earlyResets.length > 0) {
      const winner = [...earlyResets].sort((a, b) => b.observedAt - a.observedAt)[0]!;
      return { remainingPct: 100, resetAt: null, observedAt: winner.observedAt };
    }

    const sameCycle = activeFuture.filter((c) => sameResetWindow(c.rawReset, newest.rawReset));
    const filtered = rejectPeerOutliers(sameCycle);
    filtered.sort((a, b) => {
      if (Math.abs(a.effPct - b.effPct) > 0.1) return a.effPct - b.effPct;
      return b.observedAt - a.observedAt;
    });
    const winner = filtered[0]!;
    return {
      remainingPct: winner.effPct,
      resetAt: winner.rawReset,
      observedAt: Math.max(winner.observedAt, newest.observedAt),
    };
  }

  const filtered = rejectPeerOutliers(annotated);
  filtered.sort((a, b) => {
    if (Math.abs(b.observedAt - a.observedAt) <= 15 * 60_000 && Math.abs(a.effPct - b.effPct) > 0.1) {
      return a.effPct - b.effPct;
    }
    return b.observedAt - a.observedAt || a.effPct - b.effPct;
  });
  const winner = filtered[0]!;
  return {
    remainingPct: winner.effPct,
    resetAt: winner.rawReset && winner.rawReset > now ? winner.rawReset : null,
    observedAt: winner.observedAt,
  };
}

function rejectPeerOutliers<
  T extends { memberId: string; effPct: number; observedAt: number },
>(list: readonly T[]): T[] {
  if (list.length < 3) return [...list];
  const kept = list.filter((cand) => {
    const corroboratingHigherPeers = list.filter(
      (peer) =>
        peer.memberId !== cand.memberId &&
        Math.abs(peer.observedAt - cand.observedAt) <= 15 * 60_000 &&
        peer.effPct - cand.effPct >= 25,
    );
    return corroboratingHigherPeers.length < 2;
  });
  return kept.length > 0 ? kept : [...list];
}

export async function upsertMemberQuotaAndCycles(
  db: D1Database,
  memberId: string,
  parsed: ParsedQuotaSnapshot,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO member_quota_snapshots (
        member_id, plan_tier, account_label, source,
        gemini_5h_pct, gemini_5h_reset_at,
        gemini_weekly_pct, gemini_weekly_reset_at,
        third_party_5h_pct, third_party_5h_reset_at,
        third_party_weekly_pct, third_party_weekly_reset_at,
        observed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (member_id) DO UPDATE SET
        plan_tier = CASE WHEN excluded.plan_tier != '' THEN excluded.plan_tier ELSE member_quota_snapshots.plan_tier END,
        account_label = CASE WHEN excluded.account_label != '' THEN excluded.account_label ELSE member_quota_snapshots.account_label END,
        source = excluded.source,
        gemini_5h_pct = COALESCE(excluded.gemini_5h_pct, member_quota_snapshots.gemini_5h_pct),
        gemini_5h_reset_at = CASE WHEN excluded.gemini_5h_pct IS NOT NULL THEN excluded.gemini_5h_reset_at ELSE member_quota_snapshots.gemini_5h_reset_at END,
        gemini_weekly_pct = COALESCE(excluded.gemini_weekly_pct, member_quota_snapshots.gemini_weekly_pct),
        gemini_weekly_reset_at = CASE WHEN excluded.gemini_weekly_pct IS NOT NULL THEN excluded.gemini_weekly_reset_at ELSE member_quota_snapshots.gemini_weekly_reset_at END,
        third_party_5h_pct = COALESCE(excluded.third_party_5h_pct, member_quota_snapshots.third_party_5h_pct),
        third_party_5h_reset_at = CASE WHEN excluded.third_party_5h_pct IS NOT NULL THEN excluded.third_party_5h_reset_at ELSE member_quota_snapshots.third_party_5h_reset_at END,
        third_party_weekly_pct = COALESCE(excluded.third_party_weekly_pct, member_quota_snapshots.third_party_weekly_pct),
        third_party_weekly_reset_at = CASE WHEN excluded.third_party_weekly_pct IS NOT NULL THEN excluded.third_party_weekly_reset_at ELSE member_quota_snapshots.third_party_weekly_reset_at END,
        observed_at = excluded.observed_at,
        updated_at = excluded.updated_at`,
    )
    .bind(
      memberId,
      parsed.planTier,
      parsed.accountLabel,
      parsed.source,
      parsed.gemini5hPct,
      parsed.gemini5hResetAt,
      parsed.geminiWeeklyPct,
      parsed.geminiWeeklyResetAt,
      parsed.thirdParty5hPct,
      parsed.thirdParty5hResetAt,
      parsed.thirdPartyWeeklyPct,
      parsed.thirdPartyWeeklyResetAt,
      parsed.observedAt,
      now,
    )
    .run();

  // Recompute consensus cycles across active members
  const snapRes = await db
    .prepare(
      `SELECT q.* FROM member_quota_snapshots q
       JOIN members m ON m.id = q.member_id
       WHERE m.active = 1 AND (m.last_account_status IS NULL OR m.last_account_status != 'mismatch')`,
    )
    .all<MemberQuotaSnapshotRow>();
  const snapshots = snapRes.results ?? [];

  const cycleRes = await db.prepare("SELECT * FROM quota_pool_cycles").all<QuotaPoolCycleRow>();
  const prevCycles = new Map<string, QuotaPoolCycleRow>(
    (cycleRes.results ?? []).map((r) => [r.pool, r]),
  );

  const stmts: D1PreparedStatement[] = [];
  for (const spec of POOL_SPECS) {
    const candidates: PoolCandidate[] = [];
    for (const s of snapshots) {
      const pct = s[spec.pctCol];
      if (pct !== null && pct !== undefined && Number.isFinite(Number(pct))) {
        candidates.push({
          memberId: s.member_id,
          pct: Number(pct),
          resetAt: s[spec.resetCol] ? Number(s[spec.resetCol]) : null,
          observedAt: Number(s.observed_at) || now,
        });
      }
    }
    const maxAgeMs = spec.durationHours * HOUR_MS;
    const consensus = reconcilePoolConsensus(candidates, now, maxAgeMs);
    if (consensus.remainingPct === null || consensus.observedAt === null) continue;

    const prev = prevCycles.get(spec.id);
    const sameCycle =
      prev &&
      (sameResetWindow(prev.reset_at, consensus.resetAt) ||
        (!prev.reset_at && prev.remaining_pct >= 99.5 && consensus.resetAt !== null));

    let startPct = 100;
    let remainingPct = consensus.remainingPct;
    let previousPct: number | null = null;
    let startedAt = consensus.observedAt;
    let resetAt = consensus.resetAt;

    if (sameCycle && prev) {
      startPct = Math.max(prev.start_pct, consensus.remainingPct, 100);
      startedAt = prev.started_at;
      resetAt = consensus.resetAt ?? prev.reset_at;
      // Monotonic protection within the same reset cycle
      remainingPct = Math.min(prev.remaining_pct, consensus.remainingPct);
      previousPct =
        remainingPct < prev.remaining_pct ? prev.remaining_pct : prev.previous_pct;
    }

    stmts.push(
      db
        .prepare(
          `INSERT INTO quota_pool_cycles (
            pool, reset_at, start_pct, remaining_pct, previous_pct, started_at, observed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (pool) DO UPDATE SET
            reset_at = excluded.reset_at,
            start_pct = excluded.start_pct,
            remaining_pct = excluded.remaining_pct,
            previous_pct = excluded.previous_pct,
            started_at = excluded.started_at,
            observed_at = excluded.observed_at`,
        )
        .bind(
          spec.id,
          resetAt,
          startPct,
          remainingPct,
          previousPct,
          startedAt,
          consensus.observedAt,
        ),
    );
  }

  if (stmts.length > 0) {
    await db.batch(stmts);
  }
}

const TIER_RANK: Record<string, number> = {
  "Google AI Ultra": 3,
  "Google AI Pro": 2,
  Free: 1,
};

function pickConsensusPlanTier(snapshots: readonly MemberQuotaSnapshotRow[]): string {
  const votes = new Map<string, { count: number; latest: number }>();
  for (const s of snapshots) {
    const tier = normalizePlanTier(s.plan_tier);
    if (!tier) continue;
    const cur = votes.get(tier) ?? { count: 0, latest: 0 };
    cur.count += 1;
    cur.latest = Math.max(cur.latest, Number(s.observed_at) || 0);
    votes.set(tier, cur);
  }
  let best = "";
  let bestMeta: { count: number; rank: number; latest: number } | null = null;
  for (const [tier, info] of votes.entries()) {
    const rank = TIER_RANK[tier] ?? 0;
    if (
      !bestMeta ||
      info.count > bestMeta.count ||
      (info.count === bestMeta.count && rank > bestMeta.rank) ||
      (info.count === bestMeta.count && rank === bestMeta.rank && info.latest > bestMeta.latest)
    ) {
      best = tier;
      bestMeta = { count: info.count, rank, latest: info.latest };
    }
  }
  return best;
}

/**
 * Evaluates all 4 shared quota pools via monotonic consensus and computes each member's
 * proportional share of the cycle's `drop_pct` based on their same-model-family usage.
 */
export function buildSharedQuotaOverview(params: {
  members: readonly MemberRow[];
  snapshots: readonly MemberQuotaSnapshotRow[];
  cycles: readonly QuotaPoolCycleRow[];
  buckets: readonly UsageBucketRow[];
  now: number;
}): SharedQuotaOverview {
  const { members, snapshots, cycles, buckets, now } = params;
  const activeMemberIds = new Set(members.map((m) => m.id));
  const validSnapshots = snapshots.filter((s) => activeMemberIds.has(s.member_id));

  if (validSnapshots.length === 0 && cycles.length === 0) {
    return {
      configured: false,
      planTier: "",
      observedAt: null,
      pools: POOL_SPECS.map((spec) => ({
        pool: spec.id,
        label: spec.label,
        family: spec.family,
        window: spec.window,
        remainingPct: null,
        previousPct: null,
        dropPct: null,
        resetAt: null,
        observedAt: null,
        memberShares: [],
      })),
    };
  }

  const cycleMap = new Map<string, QuotaPoolCycleRow>(cycles.map((c) => [c.pool, c]));
  const planTier = pickConsensusPlanTier(validSnapshots);
  let latestObserved: number | null = null;
  const pools: SharedPoolStatus[] = [];

  for (const spec of POOL_SPECS) {
    const candidates: PoolCandidate[] = [];
    for (const s of validSnapshots) {
      const pct = s[spec.pctCol];
      if (pct !== null && pct !== undefined && Number.isFinite(Number(pct))) {
        candidates.push({
          memberId: s.member_id,
          pct: Number(pct),
          resetAt: s[spec.resetCol] ? Number(s[spec.resetCol]) : null,
          observedAt: Number(s.observed_at) || now,
        });
      }
    }

    const windowMs = spec.durationHours * HOUR_MS;
    const consensus = reconcilePoolConsensus(candidates, now, windowMs);
    const storedCycle = cycleMap.get(spec.id);

    let remainingPct = consensus.remainingPct;
    let resetAt = consensus.resetAt;
    let observedAt = consensus.observedAt;
    let previousPct: number | null = null;
    let startPct = 100;

    if (storedCycle) {
      const cycleExpired = Boolean(storedCycle.reset_at && storedCycle.reset_at <= now);
      if (cycleExpired && (remainingPct === null || resetAt === null)) {
        remainingPct = 100;
        resetAt = null;
      } else if (remainingPct !== null && sameResetWindow(storedCycle.reset_at, resetAt)) {
        remainingPct = Math.min(remainingPct, storedCycle.remaining_pct);
        resetAt = resetAt ?? storedCycle.reset_at;
        previousPct = storedCycle.previous_pct;
        startPct = storedCycle.start_pct || 100;
        observedAt = Math.max(observedAt ?? 0, storedCycle.observed_at);
      } else if (remainingPct === null) {
        remainingPct = cycleExpired ? 100 : storedCycle.remaining_pct;
        resetAt = cycleExpired ? null : storedCycle.reset_at;
        previousPct = cycleExpired ? null : storedCycle.previous_pct;
        startPct = storedCycle.start_pct || 100;
        observedAt = storedCycle.observed_at;
      }
    }

    if (observedAt !== null) {
      latestObserved = latestObserved === null ? observedAt : Math.max(latestObserved, observedAt);
    }

    const dropPct =
      remainingPct !== null ? round1(Math.max(0, startPct - remainingPct)) : null;

    // Cycle start floored to natural hour bucket
    const cycleAnchor = resetAt && resetAt > now ? resetAt : observedAt ?? now;
    const cycleStartHourMs = Math.floor((cycleAnchor - windowMs) / HOUR_MS) * HOUR_MS;

    // Aggregate same-family usage per member within [cycleStartHourMs, now]
    const perMember = new Map<string, { tokens: number; usd: number }>();
    let totalFamilyUsd = 0;
    let totalFamilyTokens = 0;

    for (const b of buckets) {
      if (!activeMemberIds.has(b.member_id)) continue;
      if (b.bucket_hour_ms < cycleStartHourMs || b.bucket_hour_ms > now + HOUR_MS) continue;
      if (classifyModelFamily(b.model) !== spec.family) continue;

      const tokens =
        (Number(b.input_tokens) || 0) +
        (Number(b.output_tokens) || 0) +
        (Number(b.cache_read_tokens) || 0);
      const usd =
        Number(b.est_usd) > 0
          ? Number(b.est_usd)
          : estimateUsageUsd(
              b.model,
              Number(b.input_tokens) || 0,
              Number(b.output_tokens) || 0,
              Number(b.cache_read_tokens) || 0,
            );
      if (tokens <= 0 && usd <= 0) continue;

      const cur = perMember.get(b.member_id) ?? { tokens: 0, usd: 0 };
      cur.tokens += tokens;
      cur.usd += usd;
      perMember.set(b.member_id, cur);
      totalFamilyTokens += tokens;
      totalFamilyUsd += usd;
    }

    const memberShares: SharedPoolMemberShare[] = [];
    for (const m of members) {
      const u = perMember.get(m.id) ?? { tokens: 0, usd: 0 };
      const ratio =
        totalFamilyUsd > 0
          ? u.usd / totalFamilyUsd
          : totalFamilyTokens > 0
            ? u.tokens / totalFamilyTokens
            : 0;
      const usageSharePct = round1(ratio * 100);
      const attributedDropPct =
        dropPct !== null && dropPct > 0 ? round1(dropPct * ratio) : 0;

      if (u.tokens > 0 || u.usd > 0 || members.length <= 6) {
        memberShares.push({
          memberId: m.id,
          memberName: m.name,
          color: m.color,
          tokens: u.tokens,
          estUsd: round4(u.usd),
          usageSharePct,
          attributedDropPct,
        });
      }
    }
    memberShares.sort((a, b) => b.estUsd - a.estUsd || b.tokens - a.tokens);

    pools.push({
      pool: spec.id,
      label: spec.label,
      family: spec.family,
      window: spec.window,
      remainingPct,
      previousPct,
      dropPct,
      resetAt: resetAt && resetAt > now ? resetAt : null,
      observedAt,
      memberShares,
    });
  }

  const configured = pools.some((p) => p.remainingPct !== null);
  return {
    configured,
    planTier,
    observedAt: latestObserved,
    pools,
  };
}
