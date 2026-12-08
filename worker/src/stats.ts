import type { AuthContext } from "./auth.js";
import {
  getBoardTitle,
  type Env,
  type MemberQuotaSnapshotRow,
  type MemberRow,
  type QuotaPoolCycleRow,
  type UsageBucketRow,
} from "./db.js";
import { classifyModelFamily, estimateUsageUsd, type ModelFamily } from "./pricing.js";
import {
  buildSharedQuotaOverview,
  HOUR_MS,
  round1,
  round4,
  type SharedQuotaOverview,
} from "./quota.js";

const DAY_MS = 24 * HOUR_MS;
const ONLINE_THRESHOLD_MS = 15 * 60_000;

export type BoardPeriod = "today" | "7d" | "30d";

export interface TrendPoint {
  bucketMs: number;
  label: string;
  tokens: number;
  estUsd: number;
  geminiTokens: number;
  thirdPartyTokens: number;
}

export interface ModelBreakdownItem {
  model: string;
  family: ModelFamily;
  tokens: number;
  steps: number;
  estUsd: number;
  sharePct: number;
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
  steps: number;
  estUsd: number;
  sharePct: number;
}

export interface BoardPayload {
  ok: true;
  boardTitle: string;
  period: BoardPeriod;
  generatedAt: number;
  viewer: {
    authenticated: boolean;
    scope: "admin" | "member" | "guest";
    memberId: string | null;
    memberName: string | null;
    bootstrapEmpty: boolean;
  };
  summary: {
    memberCount: number;
    onlineCount: number;
    totalTokens: number;
    totalSteps: number;
    totalUsd: number;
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

function periodStartMs(period: BoardPeriod, now: number): number {
  const hourNow = Math.floor(now / HOUR_MS) * HOUR_MS;
  switch (period) {
    case "today":
      return hourNow - 23 * HOUR_MS;
    case "7d":
      return hourNow - 7 * DAY_MS + HOUR_MS;
    case "30d":
      return hourNow - 30 * DAY_MS + HOUR_MS;
  }
}

function bucketUsd(row: UsageBucketRow): number {
  const stored = Number(row.est_usd);
  if (Number.isFinite(stored) && stored > 0) return stored;
  return estimateUsageUsd(
    row.model,
    Number(row.input_tokens) || 0,
    Number(row.output_tokens) || 0,
    Number(row.cache_read_tokens) || 0,
  );
}

function formatUtcShortHour(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCHours()).padStart(2, "0")}:00`;
}

function formatUtcShortDay(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export async function buildBoardPayload(params: {
  db: D1Database;
  env: Env;
  period: BoardPeriod;
  auth: AuthContext;
  now?: number;
}): Promise<BoardPayload> {
  const { db, env, period, auth } = params;
  const now = params.now ?? Date.now();
  const boardTitle = await getBoardTitle(db, env);

  // Look back 31 days in a single query to cover 30d period, 7d weekly quota cycles, and hourly/daily/weekly trends
  const lookbackStart = Math.floor((now - 31 * DAY_MS) / HOUR_MS) * HOUR_MS;

  const [membersRes, bucketsRes, snapsRes, cyclesRes] = await Promise.all([
    db
      .prepare("SELECT * FROM members WHERE active = 1 ORDER BY created_at ASC")
      .all<MemberRow>(),
    db
      .prepare("SELECT * FROM usage_buckets WHERE bucket_hour_ms >= ?")
      .bind(lookbackStart)
      .all<UsageBucketRow>(),
    db.prepare("SELECT * FROM member_quota_snapshots").all<MemberQuotaSnapshotRow>(),
    db.prepare("SELECT * FROM quota_pool_cycles").all<QuotaPoolCycleRow>(),
  ]);

  const members = membersRes.results ?? [];
  const allBuckets = bucketsRes.results ?? [];
  const snapshots = snapsRes.results ?? [];
  const cycles = cyclesRes.results ?? [];

  const sharedQuota = buildSharedQuotaOverview({
    members,
    snapshots,
    cycles,
    buckets: allBuckets,
    now,
  });

  const activeMemberIds = new Set(members.map((m) => m.id));
  const startMs = periodStartMs(period, now);

  interface MemberAcc {
    input: number;
    output: number;
    cacheRead: number;
    thinking: number;
    steps: number;
    usd: number;
  }
  const accByMember = new Map<string, MemberAcc>();
  const modelMap = new Map<string, { family: ModelFamily; tokens: number; steps: number; usd: number }>();

  let periodTotalTokens = 0;
  let periodTotalSteps = 0;
  let periodTotalUsd = 0;

  for (const b of allBuckets) {
    if (!activeMemberIds.has(b.member_id)) continue;
    if (b.bucket_hour_ms < startMs || b.bucket_hour_ms > now + HOUR_MS) continue;

    const inp = Number(b.input_tokens) || 0;
    const out = Number(b.output_tokens) || 0;
    const cr = Number(b.cache_read_tokens) || 0;
    const th = Number(b.thinking_tokens) || 0;
    const st = Number(b.steps) || 0;
    const usd = bucketUsd(b);
    const tok = inp + out + cr;

    const mAcc = accByMember.get(b.member_id) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      thinking: 0,
      steps: 0,
      usd: 0,
    };
    mAcc.input += inp;
    mAcc.output += out;
    mAcc.cacheRead += cr;
    mAcc.thinking += th;
    mAcc.steps += st;
    mAcc.usd += usd;
    accByMember.set(b.member_id, mAcc);

    periodTotalTokens += tok;
    periodTotalSteps += st;
    periodTotalUsd += usd;

    const modKey = b.model || "antigravity-unknown";
    const mEntry = modelMap.get(modKey) ?? {
      family: classifyModelFamily(modKey),
      tokens: 0,
      steps: 0,
      usd: 0,
    };
    mEntry.tokens += tok;
    mEntry.steps += st;
    mEntry.usd += usd;
    modelMap.set(modKey, mEntry);
  }

  let onlineCount = 0;
  const memberRows: BoardMemberSummary[] = members.map((m) => {
    const acc = accByMember.get(m.id) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      thinking: 0,
      steps: 0,
      usd: 0,
    };
    const totalTokens = acc.input + acc.output + acc.cacheRead;
    const online = Boolean(m.last_seen_at && now - Number(m.last_seen_at) <= ONLINE_THRESHOLD_MS);
    if (online) onlineCount += 1;

    const ratio =
      periodTotalUsd > 0
        ? acc.usd / periodTotalUsd
        : periodTotalTokens > 0
          ? totalTokens / periodTotalTokens
          : 0;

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
      inputTokens: acc.input,
      outputTokens: acc.output,
      cacheReadTokens: acc.cacheRead,
      thinkingTokens: acc.thinking,
      totalTokens,
      steps: acc.steps,
      estUsd: round4(acc.usd),
      sharePct: round1(ratio * 100),
    };
  });

  memberRows.sort((a, b) => b.estUsd - a.estUsd || b.totalTokens - a.totalTokens || a.name.localeCompare(b.name));

  const models: ModelBreakdownItem[] = Array.from(modelMap.entries())
    .map(([model, v]) => ({
      model,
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
    }))
    .sort((a, b) => b.estUsd - a.estUsd || b.tokens - a.tokens);

  const trends = buildTrendSeries(allBuckets, activeMemberIds, now);

  return {
    ok: true,
    boardTitle,
    period,
    generatedAt: now,
    viewer: {
      authenticated: auth.authenticated,
      scope: auth.scope,
      memberId: auth.member?.id ?? null,
      memberName: auth.member?.name ?? null,
      bootstrapEmpty: members.length === 0 && !(env.ADMIN_KEY?.trim()),
    },
    summary: {
      memberCount: members.length,
      onlineCount,
      totalTokens: periodTotalTokens,
      totalSteps: periodTotalSteps,
      totalUsd: round4(periodTotalUsd),
    },
    sharedQuota,
    members: memberRows,
    trends,
    models,
  };
}

function buildTrendSeries(
  allBuckets: readonly UsageBucketRow[],
  activeMemberIds: ReadonlySet<string>,
  now: number,
): { hourly: TrendPoint[]; daily: TrendPoint[]; weekly: TrendPoint[] } {
  const curHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const curDay = Math.floor(now / DAY_MS) * DAY_MS;

  const hourlyMap = new Map<number, TrendPoint>();
  for (let i = 23; i >= 0; i--) {
    const h = curHour - i * HOUR_MS;
    hourlyMap.set(h, {
      bucketMs: h,
      label: formatUtcShortHour(h),
      tokens: 0,
      estUsd: 0,
      geminiTokens: 0,
      thirdPartyTokens: 0,
    });
  }

  const dailyMap = new Map<number, TrendPoint>();
  for (let i = 13; i >= 0; i--) {
    const d = curDay - i * DAY_MS;
    dailyMap.set(d, {
      bucketMs: d,
      label: formatUtcShortDay(d),
      tokens: 0,
      estUsd: 0,
      geminiTokens: 0,
      thirdPartyTokens: 0,
    });
  }

  const weekMs = 7 * DAY_MS;
  const weeklyStarts: number[] = [];
  const weeklyMap = new Map<number, TrendPoint>();
  for (let i = 3; i >= 0; i--) {
    const w = curDay - (i * 7 + 6) * DAY_MS;
    weeklyStarts.push(w);
    weeklyMap.set(w, {
      bucketMs: w,
      label: `${formatUtcShortDay(w)}~`,
      tokens: 0,
      estUsd: 0,
      geminiTokens: 0,
      thirdPartyTokens: 0,
    });
  }

  for (const b of allBuckets) {
    if (!activeMemberIds.has(b.member_id)) continue;
    const tok =
      (Number(b.input_tokens) || 0) +
      (Number(b.output_tokens) || 0) +
      (Number(b.cache_read_tokens) || 0);
    const usd = bucketUsd(b);
    if (tok <= 0 && usd <= 0) continue;
    const fam = classifyModelFamily(b.model);

    const hPoint = hourlyMap.get(b.bucket_hour_ms);
    if (hPoint) {
      hPoint.tokens += tok;
      hPoint.estUsd = round4(hPoint.estUsd + usd);
      if (fam === "gemini") hPoint.geminiTokens += tok;
      else hPoint.thirdPartyTokens += tok;
    }

    const dayKey = Math.floor(b.bucket_hour_ms / DAY_MS) * DAY_MS;
    const dPoint = dailyMap.get(dayKey);
    if (dPoint) {
      dPoint.tokens += tok;
      dPoint.estUsd = round4(dPoint.estUsd + usd);
      if (fam === "gemini") dPoint.geminiTokens += tok;
      else dPoint.thirdPartyTokens += tok;
    }

    for (const wStart of weeklyStarts) {
      if (b.bucket_hour_ms >= wStart && b.bucket_hour_ms < wStart + weekMs) {
        const wPoint = weeklyMap.get(wStart)!;
        wPoint.tokens += tok;
        wPoint.estUsd = round4(wPoint.estUsd + usd);
        if (fam === "gemini") wPoint.geminiTokens += tok;
        else wPoint.thirdPartyTokens += tok;
        break;
      }
    }
  }

  return {
    hourly: Array.from(hourlyMap.values()),
    daily: Array.from(dailyMap.values()),
    weekly: Array.from(weeklyMap.values()),
  };
}
