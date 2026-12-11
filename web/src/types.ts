export type BoardPeriod = "today" | "7d" | "30d";
export type SourceFilter = "all" | "desktop" | "cli";
export type TrendGranularity = "hourly" | "daily" | "weekly";
export type SortField = "share" | "tokens" | "drop";
export type AdminTab = "members" | "web-users" | "password" | "settings";
export type GuideOsTab = "darwin-arm64" | "darwin-x64" | "linux-x64" | "linux-arm64" | "win-x64";

export interface AuthStatusPayload {
  ok: boolean;
  boardTitle: string;
  initialized: boolean;
  hasWebUsers: boolean;
  hasAdminKeyConfigured: boolean;
  requiresAdminKeyForSetup: boolean;
  authenticated: boolean;
  scope: "admin" | "member" | "guest";
  username: string | null;
  memberId: string | null;
  memberName: string | null;
}

export interface WebUserSummary {
  id: string;
  username: string;
  role: string;
  memberId: string | null;
  memberName: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SharedPoolMemberShare {
  memberId: string;
  memberName: string;
  color: string;
  tokens: number;
  estUsd: number;
  usageSharePct: number;
  attributedDropPct: number;
  /** Removed from the board; their in-cycle usage still counts toward the pool total. */
  removed?: boolean;
}

export type PoolReconciliationStatus =
  | "unconfigured"
  | "idle"
  | "reconciled"
  | "pending_sync"
  | "unattributed";

export interface DeviceLabel {
  tag: string;
  platform: string;
}

export interface MissingSyncMember {
  memberId: string;
  memberName: string;
  /** The member's devices still to sync; listed only when more than one of their devices is awaited. */
  devices: DeviceLabel[];
  /** When those devices (or the member, before devices were recorded) last reached the board; null = never. */
  lastSeenAt: number | null;
}

export interface SharedPoolStatus {
  pool: "gemini-5h" | "gemini-weekly" | "3p-5h" | "3p-weekly";
  label: string;
  family: "gemini" | "thirdParty";
  window: "5h" | "weekly";
  remainingPct: number | null;
  /** 100 - remainingPct: everything used this cycle. */
  consumedPct: number | null;
  previousPct: number | null;
  /** The attributable drop: equals consumedPct, except in a partial cycle (baseline reading - remainingPct). */
  dropPct: number | null;
  /** The cycle began before trackingStartAt: only the drop since baselineObservedAt is attributed. */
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
  /** Which weekly pool weeklyPoolDropSharePct comes from; null when both are 0. */
  weeklyPoolSource: "gemini-weekly" | "3p-weekly" | null;
  personalQuotaUsedPct: number;
  topModel: { label: string; sharePct: number } | null;
  devices: MemberDeviceSummary[];
  models: Array<{
    label: string;
    family: "gemini" | "thirdParty";
    tokens: number;
    steps: number;
    estUsd: number;
    sharePct: number;
  }>;
  daily7d: MemberDailyBar[];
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
  family: "gemini" | "thirdParty";
  tokens: number;
  steps: number;
  estUsd: number;
  sharePct: number;
  rateLabel: string;
}

export interface BoardPayload {
  ok: boolean;
  boardTitle: string;
  trackingStartAt: number | null;
  pricingMeta?: {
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

export interface CreateMemberResponse {
  ok: boolean;
  boardTitle: string;
  member: {
    id: string;
    name: string;
    role: string;
    color: string;
    expectedEmailHash: string | null;
    emailHint: string | null;
  };
  webUsername?: string;
  token: string;
  inviteUri: string;
}

export interface SetupAdminResponse {
  ok: boolean;
  username: string;
  scope: "admin";
  boardTitle: string;
  member?: CreateMemberResponse["member"];
  token?: string;
  inviteUri?: string;
}
