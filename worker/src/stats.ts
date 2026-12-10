import type { AuthContext } from "./auth.js";
import {
  getBoardTitle,
  getTrackingStartAt,
  type Env,
  type MemberQuotaSnapshotRow,
  type MemberRow,
  type QuotaPoolCycleRow,
  type UsageBucketRow,
} from "./db.js";
import {
  classifyModelFamily,
  estimateCacheSavedUsd,
  estimateUsageUsd,
  formatModelDisplayLabel,
  loadDynamicPricing,
  lookupRate,
  type DynamicRatesMap,
  type ModelFamily,
} from "./pricing.js";
import {
  buildSharedQuotaOverview,
  HOUR_MS,
  resolveMemberAllocations,
  round1,
  round4,
  type SharedQuotaOverview,
} from "./quota.js";

const DAY_MS = 24 * HOUR_MS;
const ONLINE_THRESHOLD_MS = 15 * 60_000;

export type BoardPeriod = "today" | "7d" | "30d";
export type SourceFilter = "all" | "desktop" | "cli";

export interface MemberDeviceRow {
  member_id: string;
  device_id: string;
  platform: string | null;
  client_version: string | null;
  first_seen_at: number;
  last_seen_at: number;
}

export interface TrendMemberSlice {
  memberId: string;
  tokens: number;
  estUsd: number;
}

export interface TrendPoint {
  bucketMs: number;
  label: string;
  tokens: number;
  estUsd: number;
  geminiTokens: number;
  thirdPartyTokens: number;
  byMember: TrendMemberSlice[];
}

export interface ModelBreakdownItem {
  model: string;
  label: string;
  family: ModelFamily;
  tokens: number;
  steps: number;
  estUsd: number;
  sharePct: number;
  rateLabel: string;
}

export interface MemberDeviceSummary {
  tag: string;
  platform: string;
  clientVersion: string;
  lastSeenAt: number;
}

export interface MemberDailyBar {
  dayMs: number;
  label: string;
  tokens: number;
  estUsd: number;
  steps: number;
}

export interface BoardMemberSummary {
  id: string;
  name: string;
  role: string;
  color: string;
  emailHint: string | null;
  hasBoundEmail: boolean;
  accountStatus: string;
  online: boolean;
  lastSeenAt: number | null;
  lastClientVersion: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  cacheHitPct: number;
  desktopPct: number;
  cliPct: number;
  steps: number;
  estUsd: number;
  sharePct: number;
  allocatedPct: number;
  isCustomQuota: boolean;
  /** The admin's pinned value as saved; differs from allocatedPct when over-allocated pins were scaled down. */
  customQuotaPct: number | null;
  weeklyPoolDropSharePct: number;
  /** Which weekly pool weeklyPoolDropSharePct comes from (the larger share); null when both are 0. */
  weeklyPoolSource: "gemini-weekly" | "3p-weekly" | null;
  personalQuotaUsedPct: number;
  topModel: { label: string; sharePct: number } | null;
  devices: MemberDeviceSummary[];
  models: Array<{ label: string; family: ModelFamily; tokens: number; steps: number; estUsd: number; sharePct: number }>;
  daily7d: MemberDailyBar[];
}

export interface BoardPayload {
  ok: true;
  boardTitle: string;
  trackingStartAt: number | null;
  pricingMeta: {
    updatedAt: number | null;
    source: string;
    modelCount: number;
  };
  serverVersion: string;
  period: BoardPeriod;
  sourceFilter: SourceFilter;
  generatedAt: number;
  viewer: {
    authenticated: boolean;
    scope: "admin" | "member" | "guest";
    username: string | null;
    memberId: string | null;
    memberName: string | null;
  };
  summary: {
    memberCount: number;
    onlineCount: number;
    maxMembers: number;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    thinkingTokens: number;
    cacheHitPct: number;
    cacheSavedUsd: number;
    desktopPct: number;
    cliPct: number;
    totalSteps: number;
    totalUsd: number;
    consensusAccountLabel: string;
  };
  sharedQuota: SharedQuotaOverview;
  members: BoardMemberSummary[];
  trends: {
    hourly: TrendPoint[];
    daily: TrendPoint[];
    weekly: TrendPoint[];
  };
  models: ModelBreakdownItem[];
}

export function normalizePeriod(raw: string | undefined): BoardPeriod {
  if (raw === "7d" || raw === "30d") return raw;
  return "today";
}

export function normalizeSourceFilter(raw: string | undefined): SourceFilter {
  if (raw === "desktop" || raw === "cli") return raw;
  return "all";
}

/** Normalizes JS `Date.prototype.getTimezoneOffset()` (minutes west of UTC, e.g. 480 for UTC-8, -480 for UTC+8). */
export function normalizeTzOffsetMinutes(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-840, Math.min(840, Math.round(n)));
}

function periodStartMs(period: BoardPeriod, curDay: number): number {
  switch (period) {
    case "today":
      return curDay;
    case "7d":
      return curDay - 6 * DAY_MS;
    case "30d":
      return curDay - 29 * DAY_MS;
  }
}

function bucketUsd(row: UsageBucketRow, dynamicRates?: DynamicRatesMap): number {
  const inp = Number(row.input_tokens) || 0;
  const out = Number(row.output_tokens) || 0;
  const cr = Number(row.cache_read_tokens) || 0;
  if (inp + out + cr > 0) {
    return estimateUsageUsd(row.model, inp, out, cr, dynamicRates);
  }
  const stored = Number(row.est_usd);
  return Number.isFinite(stored) && stored > 0 ? stored : 0;
}

function formatShiftedShortHour(ms: number, tzShiftMs: number): string {
  const d = new Date(ms + tzShiftMs);
  return `${String(d.getUTCHours()).padStart(2, "0")}:00`;
}

function formatShiftedShortDay(ms: number, tzShiftMs: number): string {
  const d = new Date(ms + tzShiftMs);
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;
}

function localDayStartMs(ms: number, tzShiftMs: number): number {
  return Math.floor((ms + tzShiftMs) / DAY_MS) * DAY_MS - tzShiftMs;
}

function fmtRateNum(n: number): string {
  return Number.isInteger(n) ? String(n) : String(round4(n));
}

export async function buildBoardPayload(params: {
  db: D1Database;
  env: Env;
  period: BoardPeriod;
  sourceFilter?: SourceFilter;
  tzOffsetMinutes?: number;
  auth: AuthContext;
  now?: number;
}): Promise<BoardPayload> {
  const { db, env, period, auth } = params;
  const sourceFilter = params.sourceFilter ?? "all";
  const tzOffsetMinutes = params.tzOffsetMinutes ?? 0;
  const tzShiftMs = -tzOffsetMinutes * 60_000;
  const now = params.now ?? Date.now();
  const [boardTitle, trackingStartAt, dynamicPricing] = await Promise.all([
    getBoardTitle(db, env),
    getTrackingStartAt(db),
    loadDynamicPricing(db, now),
  ]);
  const dynamicRates = dynamicPricing.map;

  const rawLookbackStart = Math.floor((now - 31 * DAY_MS) / HOUR_MS) * HOUR_MS;
  const lookbackStart =
    trackingStartAt !== null ? Math.max(rawLookbackStart, trackingStartAt) : rawLookbackStart;

  const [membersRes, removedMembersRes, bucketsRes, snapsRes, cyclesRes, devicesRes] = await Promise.all([
    db
      .prepare("SELECT * FROM members WHERE active = 1 ORDER BY created_at ASC")
      .all<MemberRow>(),
    db
      .prepare("SELECT * FROM members WHERE active = 0 ORDER BY created_at ASC")
      .all<MemberRow>(),
    db
      .prepare("SELECT * FROM usage_buckets WHERE bucket_hour_ms >= ?")
      .bind(lookbackStart)
      .all<UsageBucketRow>(),
    db
      .prepare("SELECT * FROM member_quota_snapshots ORDER BY observed_at DESC")
      .all<MemberQuotaSnapshotRow>(),
    db.prepare("SELECT * FROM quota_pool_cycles").all<QuotaPoolCycleRow>(),
    db
      .prepare("SELECT * FROM member_devices ORDER BY last_seen_at DESC")
      .all<MemberDeviceRow>(),
  ]);

  const members = membersRes.results ?? [];
  const removedMembers = removedMembersRes.results ?? [];
  const allBucketsUnfiltered = bucketsRes.results ?? [];
  const snapshots = snapsRes.results ?? [];
  const cycles = cyclesRes.results ?? [];
  const deviceRows = devicesRes.results ?? [];

  // Shared quota consensus always uses full family usage across both surfaces
  const sharedQuota = buildSharedQuotaOverview({
    members,
    removedMembers,
    snapshots,
    cycles,
    buckets: allBucketsUnfiltered,
    dynamicRates,
    trackingStartAt,
    now,
  });

  const filteredBuckets =
    sourceFilter === "all"
      ? allBucketsUnfiltered
      : allBucketsUnfiltered.filter((b) =>
          sourceFilter === "cli" ? b.source === "cli" : b.source !== "cli",
        );

  const activeMemberIds = new Set(members.map((m) => m.id));
  const curDay = localDayStartMs(now, tzShiftMs);
  const rawStartMs = periodStartMs(period, curDay);
  const startMs = trackingStartAt !== null ? Math.max(rawStartMs, trackingStartAt) : rawStartMs;
  const maxBucketMs = Math.min(now + HOUR_MS, curDay + DAY_MS - 1);

  const devicesByMember = new Map<string, MemberDeviceSummary[]>();
  for (const d of deviceRows) {
    if (!activeMemberIds.has(d.member_id)) continue;
    const list = devicesByMember.get(d.member_id) ?? [];
    const cleanId = String(d.device_id || "").trim();
    list.push({
      tag: cleanId ? `#${cleanId.slice(-4)}` : "#dev",
      platform: d.platform || "Desktop",
      clientVersion: d.client_version || "0.1.1",
      lastSeenAt: Number(d.last_seen_at) || 0,
    });
    devicesByMember.set(d.member_id, list);
  }

  interface MemberAcc {
    input: number;
    output: number;
    cacheRead: number;
    thinking: number;
    desktopTokens: number;
    cliTokens: number;
    steps: number;
    usd: number;
    models: Map<string, { label: string; family: ModelFamily; tokens: number; steps: number; usd: number }>;
  }

  const accByMember = new Map<string, MemberAcc>();
  const member7dMap = new Map<string, Map<number, { tokens: number; usd: number; steps: number }>>();
  const modelMap = new Map<
    string,
    { rawModel: string; label: string; family: ModelFamily; tokens: number; steps: number; usd: number; rateLabel: string }
  >();

  let periodTotalTokens = 0;
  let periodInputTokens = 0;
  let periodOutputTokens = 0;
  let periodCacheReadTokens = 0;
  let periodThinkingTokens = 0;
  let periodCacheSavedUsd = 0;
  let periodDesktopTokens = 0;
  let periodCliTokens = 0;
  let periodTotalSteps = 0;
  let periodTotalUsd = 0;

  const min7dDay = curDay - 6 * DAY_MS;

  for (const b of filteredBuckets) {
    if (!activeMemberIds.has(b.member_id)) continue;
    if (b.bucket_hour_ms > maxBucketMs) continue;

    const inp = Number(b.input_tokens) || 0;
    const out = Number(b.output_tokens) || 0;
    const cr = Number(b.cache_read_tokens) || 0;
    const th = Number(b.thinking_tokens) || 0;
    const st = Number(b.steps) || 0;
    const usd = bucketUsd(b, dynamicRates);
    const tok = inp + out + cr;

    // Populate 7-day member mini-chart data regardless of whether `today` is selected
    const bDay = localDayStartMs(b.bucket_hour_ms, tzShiftMs);
    if (bDay >= min7dDay && bDay <= curDay) {
      let dMap = member7dMap.get(b.member_id);
      if (!dMap) {
        dMap = new Map();
        member7dMap.set(b.member_id, dMap);
      }
      const curD = dMap.get(bDay) ?? { tokens: 0, usd: 0, steps: 0 };
      curD.tokens += tok;
      curD.usd += usd;
      curD.steps += st;
      dMap.set(bDay, curD);
    }

    if (b.bucket_hour_ms < startMs) continue;

    const isCli = b.source === "cli";
    const mAcc = accByMember.get(b.member_id) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      thinking: 0,
      desktopTokens: 0,
      cliTokens: 0,
      steps: 0,
      usd: 0,
      models: new Map(),
    };
    mAcc.input += inp;
    mAcc.output += out;
    mAcc.cacheRead += cr;
    mAcc.thinking += th;
    if (isCli) mAcc.cliTokens += tok;
    else mAcc.desktopTokens += tok;
    mAcc.steps += st;
    mAcc.usd += usd;

    const dispLabel = formatModelDisplayLabel(b.model || "antigravity-unknown", dynamicRates);
    const fam = classifyModelFamily(b.model || "");
    const mm = mAcc.models.get(dispLabel) ?? {
      label: dispLabel,
      family: fam,
      tokens: 0,
      steps: 0,
      usd: 0,
    };
    mm.tokens += tok;
    mm.steps += st;
    mm.usd += usd;
    mAcc.models.set(dispLabel, mm);
    accByMember.set(b.member_id, mAcc);

    periodTotalTokens += tok;
    periodInputTokens += inp;
    periodOutputTokens += out;
    periodCacheReadTokens += cr;
    periodThinkingTokens += th;
    periodCacheSavedUsd += estimateCacheSavedUsd(b.model || "", cr, dynamicRates);
    if (isCli) periodCliTokens += tok;
    else periodDesktopTokens += tok;
    periodTotalSteps += st;
    periodTotalUsd += usd;

    const rate = lookupRate(b.model || "", dynamicRates);
    const rateLabel = `$${fmtRateNum(rate.inputPerM)}/$${fmtRateNum(rate.outputPerM)}/$${fmtRateNum(rate.cacheReadPerM)}`;
    const gEntry = modelMap.get(dispLabel) ?? {
      rawModel: b.model || dispLabel,
      label: dispLabel,
      family: fam,
      tokens: 0,
      steps: 0,
      usd: 0,
      rateLabel,
    };
    gEntry.tokens += tok;
    gEntry.steps += st;
    gEntry.usd += usd;
    modelMap.set(dispLabel, gEntry);
  }

  // Extract weekly pool attributed drop per member & resolved percentage allocations
  const gwPool = sharedQuota.pools.find((p) => p.pool === "gemini-weekly");
  const tpwPool = sharedQuota.pools.find((p) => p.pool === "3p-weekly");
  const allocations = resolveMemberAllocations(members);

  let onlineCount = 0;
  const memberRows: BoardMemberSummary[] = members.map((m) => {
    const alloc = allocations.get(m.id) ?? {
      quotaPct: members.length > 0 ? round1(100 / members.length) : 100,
      isCustom: false,
    };
    const acc = accByMember.get(m.id);
    const input = acc?.input ?? 0;
    const output = acc?.output ?? 0;
    const cacheRead = acc?.cacheRead ?? 0;
    const thinking = acc?.thinking ?? 0;
    const desktopTokens = acc?.desktopTokens ?? 0;
    const cliTokens = acc?.cliTokens ?? 0;
    const steps = acc?.steps ?? 0;
    const usd = acc?.usd ?? 0;
    const totalTokens = input + output + cacheRead;
    const promptTotal = input + cacheRead;
    const cacheHitPct = promptTotal > 0 ? round1((cacheRead / promptTotal) * 100) : 0;
    const surfTotal = desktopTokens + cliTokens;
    const desktopPct = surfTotal > 0 ? round1((desktopTokens / surfTotal) * 100) : 0;
    const cliPct = surfTotal > 0 ? round1(100 - desktopPct) : 0;

    const online = Boolean(m.last_seen_at && now - Number(m.last_seen_at) <= ONLINE_THRESHOLD_MS);
    if (online) onlineCount += 1;

    const ratio =
      periodTotalUsd > 0
        ? usd / periodTotalUsd
        : periodTotalTokens > 0
          ? totalTokens / periodTotalTokens
          : 0;

    const mModels = acc
      ? Array.from(acc.models.values())
          .map((item) => ({
            label: item.label,
            family: item.family,
            tokens: item.tokens,
            steps: item.steps,
            estUsd: round4(item.usd),
            sharePct: round1(
              (usd > 0 ? item.usd / usd : totalTokens > 0 ? item.tokens / totalTokens : 0) * 100,
            ),
          }))
          .sort((a, b) => b.estUsd - a.estUsd || b.tokens - a.tokens)
      : [];

    const topModel = mModels[0]
      ? { label: mModels[0].label, sharePct: mModels[0].sharePct }
      : null;

    const gwAttr = gwPool?.memberShares.find((s) => s.memberId === m.id)?.attributedDropPct ?? 0;
    const tpwAttr = tpwPool?.memberShares.find((s) => s.memberId === m.id)?.attributedDropPct ?? 0;
    const weeklyPoolDropSharePct = round1(Math.max(gwAttr, tpwAttr));
    const weeklyPoolSource: BoardMemberSummary["weeklyPoolSource"] =
      gwAttr <= 0 && tpwAttr <= 0 ? null : tpwAttr > gwAttr ? "3p-weekly" : "gemini-weekly";
    // How much of their personal allocated share of the weekly pool has been consumed:
    // e.g. if member used 5% of total weekly pool and their allocated limit is 25%, personalQuotaUsedPct = 20.0%
    const personalQuotaUsedPct = sharedQuota.configured
      ? round1((weeklyPoolDropSharePct / Math.max(0.5, alloc.quotaPct)) * 100)
      : round1((round1(ratio * 100) / Math.max(0.5, alloc.quotaPct)) * 100);

    const dMap = member7dMap.get(m.id);
    const daily7d: MemberDailyBar[] = [];
    for (let i = 6; i >= 0; i--) {
      const dayMs = curDay - i * DAY_MS;
      const d = dMap?.get(dayMs);
      daily7d.push({
        dayMs,
        label: formatShiftedShortDay(dayMs, tzShiftMs),
        tokens: d?.tokens ?? 0,
        estUsd: round4(d?.usd ?? 0),
        steps: d?.steps ?? 0,
      });
    }

    return {
      id: m.id,
      name: m.name,
      role: m.role,
      color: m.color,
      emailHint: m.email_hint || null,
      hasBoundEmail: Boolean(m.expected_email_hash),
      accountStatus: m.last_account_status || (m.expected_email_hash ? "unknown" : "unbound"),
      online,
      lastSeenAt: m.last_seen_at ? Number(m.last_seen_at) : null,
      lastClientVersion: m.last_client_version || null,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      thinkingTokens: thinking,
      totalTokens,
      cacheHitPct,
      desktopPct,
      cliPct,
      steps,
      estUsd: round4(usd),
      sharePct: round1(ratio * 100),
      allocatedPct: alloc.quotaPct,
      isCustomQuota: alloc.isCustom,
      customQuotaPct: alloc.isCustom ? Number(m.quota_pct) : null,
      weeklyPoolDropSharePct,
      weeklyPoolSource,
      personalQuotaUsedPct,
      topModel,
      devices: devicesByMember.get(m.id) ?? [],
      models: mModels.slice(0, 6),
      daily7d,
    };
  });

  memberRows.sort(
    (a, b) => b.estUsd - a.estUsd || b.totalTokens - a.totalTokens || a.name.localeCompare(b.name),
  );

  const models: ModelBreakdownItem[] = Array.from(modelMap.values())
    .map((v) => ({
      model: v.rawModel,
      label: v.label,
      family: v.family,
      tokens: v.tokens,
      steps: v.steps,
      estUsd: round4(v.usd),
      sharePct: round1(
        (periodTotalUsd > 0
          ? v.usd / periodTotalUsd
          : periodTotalTokens > 0
            ? v.tokens / periodTotalTokens
            : 0) * 100,
      ),
      rateLabel: v.rateLabel,
    }))
    .sort((a, b) => b.estUsd - a.estUsd || b.tokens - a.tokens);

  const trends = buildTrendSeries(filteredBuckets, activeMemberIds, now, tzShiftMs, dynamicRates);

  const totalPrompt = periodInputTokens + periodCacheReadTokens;
  const cacheHitPct = totalPrompt > 0 ? round1((periodCacheReadTokens / totalPrompt) * 100) : 0;
  const surfSum = periodDesktopTokens + periodCliTokens;
  const desktopPct = surfSum > 0 ? round1((periodDesktopTokens / surfSum) * 100) : 0;
  const cliPct = surfSum > 0 ? round1(100 - desktopPct) : 0;

  const latestLabelSnap = snapshots.find(
    (s) => activeMemberIds.has(s.member_id) && s.account_label?.trim(),
  );
  const consensusAccountLabel = latestLabelSnap?.account_label?.trim() || "";

  return {
    ok: true,
    boardTitle,
    trackingStartAt,
    pricingMeta: {
      updatedAt: dynamicPricing.snapshot?.updatedAt ?? null,
      source: dynamicPricing.snapshot?.source ?? "builtin",
      modelCount: dynamicPricing.snapshot?.modelCount ?? 0,
    },
    serverVersion: "0.1.3",
    period,
    sourceFilter,
    generatedAt: now,
    viewer: {
      authenticated: auth.authenticated,
      scope: auth.scope,
      username: auth.user?.username ?? null,
      memberId: auth.member?.id ?? null,
      memberName: auth.member?.name ?? null,
    },
    summary: {
      memberCount: members.length,
      onlineCount,
      maxMembers: 6,
      totalTokens: periodTotalTokens,
      inputTokens: periodInputTokens,
      outputTokens: periodOutputTokens,
      cacheReadTokens: periodCacheReadTokens,
      thinkingTokens: periodThinkingTokens,
      cacheHitPct,
      cacheSavedUsd: round4(periodCacheSavedUsd),
      desktopPct,
      cliPct,
      totalSteps: periodTotalSteps,
      totalUsd: round4(periodTotalUsd),
      consensusAccountLabel,
    },
    sharedQuota,
    members: memberRows,
    trends,
    models,
  };
}

function buildTrendSeries(
  buckets: readonly UsageBucketRow[],
  activeMemberIds: ReadonlySet<string>,
  now: number,
  tzShiftMs: number,
  dynamicRates?: DynamicRatesMap,
): { hourly: TrendPoint[]; daily: TrendPoint[]; weekly: TrendPoint[] } {
  const curHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const curDay = localDayStartMs(now, tzShiftMs);

  interface MutablePoint extends Omit<TrendPoint, "byMember"> {
    memberMap: Map<string, { tokens: number; estUsd: number }>;
  }

  const makePoint = (bucketMs: number, label: string): MutablePoint => ({
    bucketMs,
    label,
    tokens: 0,
    estUsd: 0,
    geminiTokens: 0,
    thirdPartyTokens: 0,
    memberMap: new Map(),
  });

  const hourlyMap = new Map<number, MutablePoint>();
  for (let i = 23; i >= 0; i--) {
    const h = curHour - i * HOUR_MS;
    hourlyMap.set(h, makePoint(h, formatShiftedShortHour(h, tzShiftMs)));
  }

  const dailyMap = new Map<number, MutablePoint>();
  for (let i = 13; i >= 0; i--) {
    const d = curDay - i * DAY_MS;
    dailyMap.set(d, makePoint(d, formatShiftedShortDay(d, tzShiftMs)));
  }

  const weekMs = 7 * DAY_MS;
  const weeklyStarts: number[] = [];
  const weeklyMap = new Map<number, MutablePoint>();
  for (let i = 3; i >= 0; i--) {
    const w = curDay - (i * 7 + 6) * DAY_MS;
    weeklyStarts.push(w);
    weeklyMap.set(w, makePoint(w, `${formatShiftedShortDay(w, tzShiftMs)}~`));
  }

  const maxBucketMs = Math.min(now + HOUR_MS, curDay + DAY_MS - 1);

  const addBucket = (pt: MutablePoint, memberId: string, tok: number, usd: number, fam: ModelFamily) => {
    pt.tokens += tok;
    pt.estUsd += usd;
    if (fam === "gemini") pt.geminiTokens += tok;
    else pt.thirdPartyTokens += tok;
    const m = pt.memberMap.get(memberId) ?? { tokens: 0, estUsd: 0 };
    m.tokens += tok;
    m.estUsd += usd;
    pt.memberMap.set(memberId, m);
  };

  for (const b of buckets) {
    if (!activeMemberIds.has(b.member_id)) continue;
    if (b.bucket_hour_ms > maxBucketMs) continue;
    const tok =
      (Number(b.input_tokens) || 0) +
      (Number(b.output_tokens) || 0) +
      (Number(b.cache_read_tokens) || 0);
    const usd = bucketUsd(b, dynamicRates);
    if (tok <= 0 && usd <= 0) continue;
    const fam = classifyModelFamily(b.model);

    const hPoint = hourlyMap.get(b.bucket_hour_ms);
    if (hPoint) addBucket(hPoint, b.member_id, tok, usd, fam);

    const dayKey = localDayStartMs(b.bucket_hour_ms, tzShiftMs);
    const dPoint = dailyMap.get(dayKey);
    if (dPoint) addBucket(dPoint, b.member_id, tok, usd, fam);

    for (const wStart of weeklyStarts) {
      if (b.bucket_hour_ms >= wStart && b.bucket_hour_ms < wStart + weekMs) {
        addBucket(weeklyMap.get(wStart)!, b.member_id, tok, usd, fam);
        break;
      }
    }
  }

  const finalize = (m: Map<number, MutablePoint>): TrendPoint[] =>
    Array.from(m.values()).map(({ memberMap, estUsd, ...rest }) => ({
      ...rest,
      estUsd: round4(estUsd),
      byMember: Array.from(memberMap.entries()).map(([memberId, v]) => ({
        memberId,
        tokens: v.tokens,
        estUsd: round4(v.estUsd),
      })),
    }));

  return {
    hourly: finalize(hourlyMap),
    daily: finalize(dailyMap),
    weekly: finalize(weeklyMap),
  };
}
