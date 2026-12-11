import type {
  MemberDeviceRow,
  MemberQuotaSnapshotRow,
  MemberRow,
  QuotaPoolCycleRow,
  UsageBucketRow,
} from "./db.js";
import {
  classifyModelFamily,
  estimateUsageUsd,
  type DynamicRatesMap,
  type ModelFamily,
} from "./pricing.js";

export const HOUR_MS = 3_600_000;
export const QUOTA_EPOCH_SENTINEL_MS = 86_400_000;
export const RESET_TOLERANCE_MS = 10 * 60_000; // ±10 分钟容差

export type PoolReconciliationStatus =
  | "unconfigured"
  | "idle"
  | "reconciled"
  | "pending_sync"
  | "unattributed";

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
  observedCol: keyof Pick<
    MemberQuotaSnapshotRow,
    | "gemini_5h_observed_at"
    | "gemini_weekly_observed_at"
    | "third_party_5h_observed_at"
    | "third_party_weekly_observed_at"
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
    observedCol: "gemini_5h_observed_at",
  },
  {
    id: "gemini-weekly",
    label: "Gemini Weekly",
    family: "gemini",
    window: "weekly",
    durationHours: 168,
    pctCol: "gemini_weekly_pct",
    resetCol: "gemini_weekly_reset_at",
    observedCol: "gemini_weekly_observed_at",
  },
  {
    id: "3p-5h",
    label: "Claude & GPT 5h",
    family: "thirdParty",
    window: "5h",
    durationHours: 5,
    pctCol: "third_party_5h_pct",
    resetCol: "third_party_5h_reset_at",
    observedCol: "third_party_5h_observed_at",
  },
  {
    id: "3p-weekly",
    label: "Claude & GPT Weekly",
    family: "thirdParty",
    window: "weekly",
    durationHours: 168,
    pctCol: "third_party_weekly_pct",
    resetCol: "third_party_weekly_reset_at",
    observedCol: "third_party_weekly_observed_at",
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
  /** Member was removed from the board; their in-cycle usage still counts toward the pool total. */
  removed?: boolean;
}

export interface SharedPoolStatus {
  pool: PoolSpec["id"];
  label: string;
  family: ModelFamily;
  window: "5h" | "weekly";
  remainingPct: number | null;
  /** 100 - remainingPct: everything used this cycle. */
  consumedPct: number | null;
  previousPct: number | null;
  /** The attributable drop: equals consumedPct, except in a partial cycle (baseline reading - remainingPct). */
  dropPct: number | null;
  /**
   * The cycle began before trackingStartAt, so usage before that was never received: only the drop
   * since the first reading at/after trackingStartAt (baselineObservedAt) is attributed.
   */
  partialCycle: boolean;
  /** Partial cycles: when the baseline reading was taken (null until one at/after trackingStartAt arrives). */
  baselineObservedAt: number | null;
  resetAt: number | null;
  observedAt: number | null;
  cycleTokens: number;
  cycleUsd: number;
  coveredMembers: number;
  memberCount: number;
  missingMembers: string[];
  missingDetails: MissingSyncMember[];
  reconciliationStatus: PoolReconciliationStatus;
  usdPerPct: number | null;
  impliedTotalPoolUsd: number | null;
  tokensPerPct: number | null;
  impliedTotalPoolTokens: number | null;
  memberShares: SharedPoolMemberShare[];
}

export interface SharedQuotaOverview {
  configured: boolean;
  planTier: string;
  observedAt: number | null;
  contributorCount: number;
  latestContributorName: string;
  reconciliationStatus: PoolReconciliationStatus;
  coveredMembers: number;
  memberCount: number;
  missingMembers: string[];
  missingDetails: MissingSyncMember[];
  pools: SharedPoolStatus[];
}

/** How the board names a device: "#" + the last 4 characters of its id, and its platform. */
export interface DeviceLabel {
  tag: string;
  platform: string;
}

export interface MissingSyncMember {
  memberId: string;
  memberName: string;
  /** The member's devices still to sync; listed only when more than one of their devices is awaited. */
  devices: DeviceLabel[];
  /** When those devices last reached the board; null = never synced. */
  lastSeenAt: number | null;
}

export function deviceLabel(d: Pick<MemberDeviceRow, "device_id" | "platform">): DeviceLabel {
  const cleanId = String(d.device_id || "").trim();
  return { tag: cleanId ? `#${cleanId.slice(-4)}` : "#dev", platform: d.platform || "Desktop" };
}

/** A device that has not synced for this long is taken as retired and no longer awaited. */
const DEVICE_RETIRED_AFTER_MS = 7 * 24 * 3_600_000;

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function sameResetWindow(a: number | null | undefined, b: number | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return Math.abs(a - b) <= RESET_TOLERANCE_MS;
}

interface TimedReading {
  pct: number;
  observedAt: number;
}

/**
 * Readings are rounded to 0.1 pt: two within half of that are the same value. (Comparing with `> 0.1`
 * would make a 0.1 step equal or not depending on floating-point error.)
 */
const SAME_PCT_EPS = 0.05;

/**
 * Picks the lower of two readings from the same cycle and keeps the time that reading was taken,
 * so attribution never counts usage that happened after the value it explains.
 * The same value keeps the earlier time: usage up to then already explains it. Every sync reports all
 * pools at its own probe time, so taking the later time would let a sync that never touched this pool
 * make every other device look behind.
 */
function pickLowerReading(a: TimedReading, b: TimedReading): TimedReading {
  if (Math.abs(a.pct - b.pct) >= SAME_PCT_EPS) return a.pct < b.pct ? a : b;
  return { pct: Math.min(a.pct, b.pct), observedAt: Math.min(a.observedAt, b.observedAt) };
}

/** When this pool's value in the snapshot was read (rows from before per-pool columns use the row time). */
function snapshotPoolObservedAt(s: MemberQuotaSnapshotRow, spec: PoolSpec, now: number): number {
  return Number(s[spec.observedCol]) || Number(s.observed_at) || now;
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

  // Capped at arrival: a reporter whose clock runs ahead must not set a reading time its own sync
  // cannot reach, since a device counts as synced only from the reading time on.
  const rawObs = Number(root.observedAt ?? now);
  const observedAt =
    Number.isFinite(rawObs) && rawObs > QUOTA_EPOCH_SENTINEL_MS
      ? Math.min(Math.round(rawObs), now)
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
      if (Math.abs(a.effPct - b.effPct) >= SAME_PCT_EPS) return a.effPct - b.effPct;
      return a.observedAt - b.observedAt;
    });
    const winner = filtered[0]!;
    return {
      remainingPct: winner.effPct,
      resetAt: winner.rawReset,
      // When this value was first read (ties prefer the earliest), not the newest report overall:
      // a newer report of the same or a higher value must not pull later usage into its attribution.
      observedAt: winner.observedAt,
    };
  }

  const filtered = rejectPeerOutliers(annotated);
  filtered.sort((a, b) => {
    if (Math.abs(b.observedAt - a.observedAt) <= 15 * 60_000 && Math.abs(a.effPct - b.effPct) >= SAME_PCT_EPS) {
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
  trackingStartAt: number | null,
): Promise<void> {
  // A pool missing from this report keeps its older value AND its older observation time, so the
  // row-level observed_at (last report) never makes a stale pool value look freshly read.
  // (Pre-existing rows without per-pool times fall back to their previous row-level observed_at.)
  const observedIfReported = (pct: number | null) => (pct !== null ? parsed.observedAt : null);
  await db
    .prepare(
      `INSERT INTO member_quota_snapshots (
        member_id, plan_tier, account_label, source,
        gemini_5h_pct, gemini_5h_reset_at, gemini_5h_observed_at,
        gemini_weekly_pct, gemini_weekly_reset_at, gemini_weekly_observed_at,
        third_party_5h_pct, third_party_5h_reset_at, third_party_5h_observed_at,
        third_party_weekly_pct, third_party_weekly_reset_at, third_party_weekly_observed_at,
        observed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (member_id) DO UPDATE SET
        plan_tier = CASE WHEN excluded.plan_tier != '' THEN excluded.plan_tier ELSE member_quota_snapshots.plan_tier END,
        account_label = CASE WHEN excluded.account_label != '' THEN excluded.account_label ELSE member_quota_snapshots.account_label END,
        source = excluded.source,
        gemini_5h_pct = COALESCE(excluded.gemini_5h_pct, member_quota_snapshots.gemini_5h_pct),
        gemini_5h_reset_at = CASE WHEN excluded.gemini_5h_pct IS NOT NULL THEN excluded.gemini_5h_reset_at ELSE member_quota_snapshots.gemini_5h_reset_at END,
        gemini_5h_observed_at = CASE WHEN excluded.gemini_5h_pct IS NOT NULL THEN excluded.gemini_5h_observed_at
          WHEN member_quota_snapshots.gemini_5h_pct IS NOT NULL THEN COALESCE(member_quota_snapshots.gemini_5h_observed_at, member_quota_snapshots.observed_at)
          ELSE NULL END,
        gemini_weekly_pct = COALESCE(excluded.gemini_weekly_pct, member_quota_snapshots.gemini_weekly_pct),
        gemini_weekly_reset_at = CASE WHEN excluded.gemini_weekly_pct IS NOT NULL THEN excluded.gemini_weekly_reset_at ELSE member_quota_snapshots.gemini_weekly_reset_at END,
        gemini_weekly_observed_at = CASE WHEN excluded.gemini_weekly_pct IS NOT NULL THEN excluded.gemini_weekly_observed_at
          WHEN member_quota_snapshots.gemini_weekly_pct IS NOT NULL THEN COALESCE(member_quota_snapshots.gemini_weekly_observed_at, member_quota_snapshots.observed_at)
          ELSE NULL END,
        third_party_5h_pct = COALESCE(excluded.third_party_5h_pct, member_quota_snapshots.third_party_5h_pct),
        third_party_5h_reset_at = CASE WHEN excluded.third_party_5h_pct IS NOT NULL THEN excluded.third_party_5h_reset_at ELSE member_quota_snapshots.third_party_5h_reset_at END,
        third_party_5h_observed_at = CASE WHEN excluded.third_party_5h_pct IS NOT NULL THEN excluded.third_party_5h_observed_at
          WHEN member_quota_snapshots.third_party_5h_pct IS NOT NULL THEN COALESCE(member_quota_snapshots.third_party_5h_observed_at, member_quota_snapshots.observed_at)
          ELSE NULL END,
        third_party_weekly_pct = COALESCE(excluded.third_party_weekly_pct, member_quota_snapshots.third_party_weekly_pct),
        third_party_weekly_reset_at = CASE WHEN excluded.third_party_weekly_pct IS NOT NULL THEN excluded.third_party_weekly_reset_at ELSE member_quota_snapshots.third_party_weekly_reset_at END,
        third_party_weekly_observed_at = CASE WHEN excluded.third_party_weekly_pct IS NOT NULL THEN excluded.third_party_weekly_observed_at
          WHEN member_quota_snapshots.third_party_weekly_pct IS NOT NULL THEN COALESCE(member_quota_snapshots.third_party_weekly_observed_at, member_quota_snapshots.observed_at)
          ELSE NULL END,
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
      observedIfReported(parsed.gemini5hPct),
      parsed.geminiWeeklyPct,
      parsed.geminiWeeklyResetAt,
      observedIfReported(parsed.geminiWeeklyPct),
      parsed.thirdParty5hPct,
      parsed.thirdParty5hResetAt,
      observedIfReported(parsed.thirdParty5hPct),
      parsed.thirdPartyWeeklyPct,
      parsed.thirdPartyWeeklyResetAt,
      observedIfReported(parsed.thirdPartyWeeklyPct),
      parsed.observedAt,
      now,
    )
    .run();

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
          observedAt: snapshotPoolObservedAt(s, spec, now),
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

    let remainingPct = consensus.remainingPct;
    let previousPct: number | null = null;
    let startedAt = consensus.observedAt;
    let resetAt = consensus.resetAt;
    let observedAt = consensus.observedAt;
    // Baseline reading: a new cycle's first reading
    let startPct = consensus.remainingPct;
    let baselineObservedAt = consensus.observedAt;

    if (sameCycle && prev) {
      startedAt = prev.started_at;
      resetAt = consensus.resetAt ?? prev.reset_at;
      // Monotonic min within the cycle, stored together with the time that minimum was read
      const lower = pickLowerReading(
        { pct: prev.remaining_pct, observedAt: Number(prev.observed_at) || 0 },
        { pct: consensus.remainingPct, observedAt: consensus.observedAt },
      );
      remainingPct = lower.pct;
      observedAt = lower.observedAt || consensus.observedAt;
      previousPct =
        remainingPct < prev.remaining_pct ? prev.remaining_pct : prev.previous_pct;
      // Keep the cycle's baseline unless it predates trackingStartAt (or was never recorded). Then use the
      // earliest reading known at/after trackingStartAt: the stored one if it qualifies, else this one.
      const prevBaselineAt =
        prev.baseline_observed_at !== null && prev.baseline_observed_at !== undefined
          ? Number(prev.baseline_observed_at)
          : null;
      if (prevBaselineAt !== null && (trackingStartAt === null || prevBaselineAt >= trackingStartAt)) {
        startPct = prev.start_pct;
        baselineObservedAt = prevBaselineAt;
      } else if (trackingStartAt !== null && Number(prev.observed_at) >= trackingStartAt) {
        startPct = prev.remaining_pct;
        baselineObservedAt = Number(prev.observed_at);
      } else {
        startPct = remainingPct;
        baselineObservedAt = observedAt;
      }
    }

    stmts.push(
      db
        .prepare(
          `INSERT INTO quota_pool_cycles (
            pool, reset_at, start_pct, remaining_pct, previous_pct, started_at, observed_at, baseline_observed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (pool) DO UPDATE SET
            reset_at = excluded.reset_at,
            start_pct = excluded.start_pct,
            remaining_pct = excluded.remaining_pct,
            previous_pct = excluded.previous_pct,
            started_at = excluded.started_at,
            observed_at = excluded.observed_at,
            baseline_observed_at = excluded.baseline_observed_at`,
        )
        .bind(
          spec.id,
          resetAt,
          startPct,
          remainingPct,
          previousPct,
          startedAt,
          observedAt,
          baselineObservedAt,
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

/** Smallest share an auto-split member may get: manual pins must leave at least this much for each of them. */
export const MIN_AUTO_ALLOCATION_PCT = 1;

export interface AllocationOverflow {
  /** How many points the manual pins exceed `maxPinnedPct` by (0 = valid plan). */
  excessPct: number;
  pinnedSumPct: number;
  autoCount: number;
  maxPinnedPct: number;
}

/**
 * Checks a set of member quota settings (`null` = auto split): pins may total at most 100%,
 * minus MIN_AUTO_ALLOCATION_PCT for every auto-split member.
 */
export function measureAllocationOverflow(quotaPcts: ReadonlyArray<number | null>): AllocationOverflow {
  let pinnedSum = 0;
  let autoCount = 0;
  for (const raw of quotaPcts) {
    const n = raw === null || raw === undefined ? NaN : Number(raw);
    if (Number.isFinite(n) && n > 0) pinnedSum += Math.min(100, Math.max(0.5, n));
    else autoCount += 1;
  }
  const pinnedSumPct = round1(pinnedSum);
  const maxPinnedPct = 100 - autoCount * MIN_AUTO_ALLOCATION_PCT;
  return {
    excessPct: Math.max(0, round1(pinnedSumPct - maxPinnedPct)),
    pinnedSumPct,
    autoCount,
    maxPinnedPct,
  };
}

export function describeAllocationOverflow(o: AllocationOverflow): string {
  return o.autoCount > 0
    ? `手动指定的份额合计 ${o.pinnedSumPct}%，还要给 ${o.autoCount} 名自动均分成员各留至少 ${MIN_AUTO_ALLOCATION_PCT}%，指定合计最多 ${o.maxPinnedPct}%。请先调低已指定的份额`
    : `手动指定的份额合计 ${o.pinnedSumPct}%，不能超过 100%`;
}

/**
 * Resolves each active member's percentage quota allocation (manual pins + automatic equal split of remainder).
 * Pins that leave less than MIN_AUTO_ALLOCATION_PCT per auto member (only possible in data saved before the
 * admin API validated totals) are scaled down proportionally together with the auto members' nominal share.
 */
export function resolveMemberAllocations(members: readonly MemberRow[]): Map<string, { quotaPct: number; isCustom: boolean }> {
  const result = new Map<string, { quotaPct: number; isCustom: boolean }>();
  if (members.length === 0) return result;

  const entries = members.map((m) => {
    const raw = m.quota_pct;
    const num = raw !== null && raw !== undefined ? Number(raw) : NaN;
    const isCustom = Number.isFinite(num) && num > 0;
    return {
      id: m.id,
      pinned: isCustom ? Math.min(100, Math.max(0.5, num)) : null,
      isCustom,
    };
  });

  const pinned = entries.filter((e) => e.isCustom);
  const auto = entries.filter((e) => !e.isCustom);
  const pinnedSum = pinned.reduce((s, e) => s + (e.pinned ?? 0), 0);

  if (pinned.length === 0) {
    const eq = round1(100 / entries.length);
    for (const e of entries) result.set(e.id, { quotaPct: eq, isCustom: false });
    return result;
  }

  if (round1(pinnedSum) <= 100 - auto.length * MIN_AUTO_ALLOCATION_PCT) {
    const rem = Math.max(0, 100 - pinnedSum);
    const autoShare = auto.length > 0 ? round1(rem / auto.length) : 0;
    for (const e of entries) {
      result.set(e.id, {
        quotaPct: e.isCustom ? round1(e.pinned!) : autoShare,
        isCustom: e.isCustom,
      });
    }
    return result;
  }

  const autoNom = auto.length > 0 ? Math.max(5, 100 / entries.length) : 0;
  const weightSum = pinnedSum + auto.length * autoNom;
  for (const e of entries) {
    const w = e.isCustom ? e.pinned! : autoNom;
    result.set(e.id, {
      quotaPct: round1((w / weightSum) * 100),
      isCustom: e.isCustom,
    });
  }
  return result;
}

/**
 * Evaluates all 4 shared quota pools via monotonic consensus, verifies sync coverage across
 * all family members ("是不是都统计到位了"), derives implied 100% total weekly pool capacity,
 * and computes each member's proportional share of the consumed official limit.
 */
export function buildSharedQuotaOverview(params: {
  members: readonly MemberRow[];
  /** Members removed from the board (active = 0). */
  removedMembers?: readonly MemberRow[];
  snapshots: readonly MemberQuotaSnapshotRow[];
  cycles: readonly QuotaPoolCycleRow[];
  buckets: readonly UsageBucketRow[];
  /** Every member's devices: a member is synced only once each device they used recently has. */
  devices: readonly MemberDeviceRow[];
  dynamicRates?: DynamicRatesMap;
  trackingStartAt: number | null;
  now: number;
}): SharedQuotaOverview {
  const { members, snapshots, cycles, buckets, dynamicRates, trackingStartAt, now } = params;
  const activeMemberIds = new Set(members.map((m) => m.id));
  // Removed members can no longer sync, but what they already used this cycle is part of the official
  // drop: keep it in the pool totals (shown as removed) instead of re-assigning it to everyone else.
  // They are never part of coverage, member counts, or allocations.
  const removedMembers = (params.removedMembers ?? []).filter((m) => !activeMemberIds.has(m.id));
  const countedMemberIds = new Set([...activeMemberIds, ...removedMembers.map((m) => m.id)]);
  // A member removed and added again gets a new id, and their client re-uploads the same local history
  // from the same device under it: count such usage once, under the current member.
  const bucketIdentity = (b: UsageBucketRow) => `${b.device_id}|${b.bucket_hour_ms}|${b.source}|${b.model}`;
  const activeBucketIds = new Set(
    buckets.filter((b) => activeMemberIds.has(b.member_id)).map(bucketIdentity),
  );
  const countedBuckets = buckets.filter(
    (b) =>
      activeMemberIds.has(b.member_id) ||
      (countedMemberIds.has(b.member_id) && !activeBucketIds.has(bucketIdentity(b))),
  );
  const memberNameById = new Map(members.map((m) => [m.id, m.name]));
  const everyoneMissing: MissingSyncMember[] = members.map((m) => ({
    memberId: m.id,
    memberName: m.name,
    devices: [],
    lastSeenAt: Number(m.last_seen_at) || null,
  }));
  // The devices each member's sync check waits for: those seen in the last 7 days (older ones are
  // taken as retired), or the latest one when all have gone quiet, so a member never counts as synced
  // just because they stopped syncing. Every sync records its device, so a member without any has never synced.
  const awaitedDevicesByMember = new Map<string, MemberDeviceRow[]>();
  for (const m of members) {
    const own = params.devices
      .filter((d) => d.member_id === m.id)
      .sort((a, b) => (Number(b.last_seen_at) || 0) - (Number(a.last_seen_at) || 0));
    if (own.length === 0) continue;
    const recent = own.filter((d) => (Number(d.last_seen_at) || 0) >= now - DEVICE_RETIRED_AFTER_MS);
    awaitedDevicesByMember.set(m.id, recent.length > 0 ? recent : [own[0]!]);
  }
  const validSnapshots = snapshots
    .filter((s) => activeMemberIds.has(s.member_id))
    .sort((a, b) => (Number(b.observed_at) || 0) - (Number(a.observed_at) || 0));

  const latestContributorName = validSnapshots[0]
    ? memberNameById.get(validSnapshots[0].member_id) || ""
    : "";

  if (validSnapshots.length === 0 && cycles.length === 0) {
    return {
      configured: false,
      planTier: "",
      observedAt: null,
      contributorCount: 0,
      latestContributorName: "",
      reconciliationStatus: "unconfigured",
      coveredMembers: 0,
      memberCount: members.length,
      missingMembers: members.map((m) => m.name),
      missingDetails: everyoneMissing,
      pools: POOL_SPECS.map((spec) => ({
        pool: spec.id,
        label: spec.label,
        family: spec.family,
        window: spec.window,
        remainingPct: null,
        consumedPct: null,
        previousPct: null,
        dropPct: null,
        partialCycle: false,
        baselineObservedAt: null,
        resetAt: null,
        observedAt: null,
        cycleTokens: 0,
        cycleUsd: 0,
        coveredMembers: 0,
        memberCount: members.length,
        missingMembers: members.map((m) => m.name),
        missingDetails: everyoneMissing,
        reconciliationStatus: "unconfigured",
        usdPerPct: null,
        impliedTotalPoolUsd: null,
        tokensPerPct: null,
        impliedTotalPoolTokens: null,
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
          observedAt: snapshotPoolObservedAt(s, spec, now),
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
    // The stored row when it describes the current cycle (it carries the cycle's baseline reading)
    let currentCycle: QuotaPoolCycleRow | null = null;

    if (storedCycle) {
      const cycleExpired = Boolean(storedCycle.reset_at && storedCycle.reset_at <= now);
      if (cycleExpired && (remainingPct === null || resetAt === null)) {
        remainingPct = 100;
        resetAt = null;
      } else if (remainingPct !== null && sameResetWindow(storedCycle.reset_at, resetAt)) {
        const lower = pickLowerReading(
          { pct: remainingPct, observedAt: observedAt ?? 0 },
          { pct: storedCycle.remaining_pct, observedAt: Number(storedCycle.observed_at) || 0 },
        );
        remainingPct = lower.pct;
        observedAt = lower.observedAt || observedAt;
        resetAt = resetAt ?? storedCycle.reset_at;
        previousPct = storedCycle.previous_pct;
        currentCycle = storedCycle;
      } else if (remainingPct === null) {
        remainingPct = cycleExpired ? 100 : storedCycle.remaining_pct;
        resetAt = cycleExpired ? null : storedCycle.reset_at;
        previousPct = cycleExpired ? null : storedCycle.previous_pct;
        observedAt = storedCycle.observed_at;
        if (!cycleExpired) currentCycle = storedCycle;
      }
    }

    if (observedAt !== null) {
      latestObserved = latestObserved === null ? observedAt : Math.max(latestObserved, observedAt);
    }

    const consumedPct =
      remainingPct !== null ? round1(Math.max(0, 100 - remainingPct)) : null;

    // Official reset window start: [resetAt - windowMs, observedAt]
    const cycleAnchor = resetAt && resetAt > now ? resetAt : observedAt ?? now;
    const cycleStartMs = cycleAnchor - windowMs;
    // A cycle that began before trackingStartAt (e.g. the first one after deploying) used quota we have no
    // usage for. Only the drop since the first reading at/after trackingStartAt can be attributed, against
    // usage from that reading's hour on. Until such a reading arrives, nothing is attributed.
    const partialCycle =
      trackingStartAt !== null && resetAt !== null && resetAt > now && cycleStartMs < trackingStartAt;
    let baselineObservedAt: number | null = null;
    let startPct: number | null = 100;
    if (partialCycle) {
      const storedAt = currentCycle?.baseline_observed_at;
      if (currentCycle && storedAt !== null && storedAt !== undefined && Number(storedAt) >= trackingStartAt) {
        baselineObservedAt = Number(storedAt);
        startPct = Number(currentCycle.start_pct);
      } else if (currentCycle && Number(currentCycle.observed_at) >= trackingStartAt) {
        // Baseline predates a later-moved trackingStartAt: the stored reading is the earliest known since
        // (the next write stores the same choice)
        baselineObservedAt = Number(currentCycle.observed_at);
        startPct = Number(currentCycle.remaining_pct);
      } else {
        startPct = remainingPct;
      }
    }
    const dropPct =
      remainingPct !== null && startPct !== null ? round1(Math.max(0, startPct - remainingPct)) : null;
    const usageStartMs = partialCycle ? (baselineObservedAt ?? trackingStartAt) : cycleStartMs;
    const usageStartHourMs = Math.floor(usageStartMs / HOUR_MS) * HOUR_MS;
    // remainingPct only reflects usage up to the moment it was read; anything later belongs to the
    // next reading. Buckets are hourly, so the hour containing observedAt is kept (≤1h of slack) —
    // dropping it would lose all usage of a cycle that started within that hour.
    const usageEndHourMs =
      observedAt !== null ? Math.floor(observedAt / HOUR_MS) * HOUR_MS : now + HOUR_MS;

    // Aggregate same-family usage per member within [usageStartHourMs, usageEndHourMs]
    const perMember = new Map<string, { tokens: number; usd: number }>();
    let totalFamilyUsd = 0;
    let totalFamilyTokens = 0;

    for (const b of countedBuckets) {
      if (b.bucket_hour_ms < usageStartHourMs || b.bucket_hour_ms > usageEndHourMs) continue;
      if (classifyModelFamily(b.model) !== spec.family) continue;

      const inp = Number(b.input_tokens) || 0;
      const out = Number(b.output_tokens) || 0;
      const cr = Number(b.cache_read_tokens) || 0;
      const tokens = inp + out + cr;
      const usd =
        tokens > 0
          ? estimateUsageUsd(b.model, inp, out, cr, dynamicRates)
          : Number(b.est_usd) || 0;
      if (tokens <= 0 && usd <= 0) continue;

      const cur = perMember.get(b.member_id) ?? { tokens: 0, usd: 0 };
      cur.tokens += tokens;
      cur.usd += usd;
      perMember.set(b.member_id, cur);
      totalFamilyTokens += tokens;
      totalFamilyUsd += usd;
    }

    // Coverage check: has every active family member synced from each device they used recently since
    // `observedAt`? A sync even seconds earlier may miss usage the reading already shows.
    const targetSyncMs = observedAt ?? now;
    const isCovered = (d: MemberDeviceRow) => {
      const cov = Number(d.last_coverage_at) || 0;
      return cov > 0 && cov >= targetSyncMs;
    };
    const missingMembers: string[] = [];
    const missingDetails: MissingSyncMember[] = [];
    let coveredMembers = 0;
    for (const m of members) {
      const awaited = awaitedDevicesByMember.get(m.id) ?? [];
      const pending = awaited.filter((d) => !isCovered(d));
      if (awaited.length > 0 && pending.length === 0) {
        coveredMembers += 1;
        continue;
      }
      missingMembers.push(m.name);
      missingDetails.push({
        memberId: m.id,
        memberName: m.name,
        devices: awaited.length > 1 ? pending.map(deviceLabel) : [],
        lastSeenAt: Math.max(0, ...pending.map((d) => Number(d.last_seen_at) || 0)) || null,
      });
    }

    let reconciliationStatus: PoolReconciliationStatus;
    if (remainingPct === null || dropPct === null) {
      reconciliationStatus = "unconfigured";
    } else if (dropPct <= 0.1) {
      // Nothing to attribute (in a partial cycle the pool may still show quota used before tracking began)
      reconciliationStatus = "idle";
    } else if (totalFamilyTokens === 0 && totalFamilyUsd === 0) {
      // Official quota dropped, yet ZERO tokens were reported by any member in this family pool!
      reconciliationStatus = "unattributed";
    } else if (coveredMembers < members.length) {
      reconciliationStatus = "pending_sync";
    } else {
      reconciliationStatus = "reconciled";
    }

    // Implied 100% total pool capacity when the attributable drop >= 0.5% and usage > 0
    let usdPerPct: number | null = null;
    let impliedTotalPoolUsd: number | null = null;
    let tokensPerPct: number | null = null;
    let impliedTotalPoolTokens: number | null = null;
    if (dropPct !== null && dropPct >= 0.5 && totalFamilyUsd > 0) {
      usdPerPct = round4(totalFamilyUsd / dropPct);
      impliedTotalPoolUsd = round2(usdPerPct * 100);
      tokensPerPct = Math.round(totalFamilyTokens / dropPct);
      impliedTotalPoolTokens = Math.round(tokensPerPct * 100);
    }

    const effectiveDrop = dropPct ?? 0;
    const shareOf = (m: MemberRow, removed: boolean): SharedPoolMemberShare => {
      const u = perMember.get(m.id) ?? { tokens: 0, usd: 0 };
      const ratio =
        totalFamilyUsd > 0
          ? u.usd / totalFamilyUsd
          : totalFamilyTokens > 0
            ? u.tokens / totalFamilyTokens
            : 0;
      return {
        memberId: m.id,
        memberName: m.name,
        color: m.color,
        tokens: u.tokens,
        estUsd: round4(u.usd),
        usageSharePct: round1(ratio * 100),
        attributedDropPct: effectiveDrop > 0 ? round1(effectiveDrop * ratio) : 0,
        ...(removed ? { removed: true } : {}),
      };
    };
    const memberShares: SharedPoolMemberShare[] = members.map((m) => shareOf(m, false));
    for (const m of removedMembers) {
      const u = perMember.get(m.id);
      if (u && (u.tokens > 0 || u.usd > 0)) memberShares.push(shareOf(m, true));
    }
    memberShares.sort((a, b) => b.estUsd - a.estUsd || b.tokens - a.tokens);

    pools.push({
      pool: spec.id,
      label: spec.label,
      family: spec.family,
      window: spec.window,
      remainingPct,
      consumedPct,
      previousPct,
      dropPct,
      partialCycle,
      baselineObservedAt,
      resetAt: resetAt && resetAt > now ? resetAt : null,
      observedAt,
      cycleTokens: totalFamilyTokens,
      cycleUsd: round4(totalFamilyUsd),
      coveredMembers,
      memberCount: members.length,
      missingMembers,
      missingDetails,
      reconciliationStatus,
      usdPerPct,
      impliedTotalPoolUsd,
      tokensPerPct,
      impliedTotalPoolTokens,
      memberShares,
    });
  }

  const configured = pools.some((p) => p.remainingPct !== null);
  const weeklyPools = pools.filter((p) => p.window === "weekly" && p.remainingPct !== null);
  const evalPools = weeklyPools.length > 0 ? weeklyPools : pools.filter((p) => p.remainingPct !== null);

  let overallStatus: PoolReconciliationStatus = "unconfigured";
  let overallCovered = 0;
  let overallMissing: string[] = members.map((m) => m.name);
  let overallMissingDetails = everyoneMissing;

  if (evalPools.length > 0) {
    const status =
      (["unattributed", "pending_sync", "reconciled"] as const).find((s) =>
        evalPools.some((p) => p.reconciliationStatus === s),
      ) ?? evalPools[0]!.reconciliationStatus;
    // Pools keep their own reading time. A device counts only once it synced at/after a reading, so among
    // pools in this status the latest reading awaits every device the others do: its list is complete.
    const worst = evalPools
      .filter((p) => p.reconciliationStatus === status)
      .reduce((a, b) => ((b.observedAt ?? now) > (a.observedAt ?? now) ? b : a));
    overallStatus = worst.reconciliationStatus;
    overallCovered = worst.coveredMembers;
    overallMissing = worst.missingMembers;
    overallMissingDetails = worst.missingDetails;
  }

  return {
    configured,
    planTier,
    // The latest reading received. A pool's own observedAt stays at the first reading of its current
    // value, so it can be hours old while readings keep arriving.
    observedAt: validSnapshots[0] ? Number(validSnapshots[0].observed_at) : latestObserved,
    contributorCount: validSnapshots.length,
    latestContributorName,
    reconciliationStatus: overallStatus,
    coveredMembers: overallCovered,
    memberCount: members.length,
    missingMembers: overallMissing,
    missingDetails: overallMissingDetails,
    pools,
  };
}
