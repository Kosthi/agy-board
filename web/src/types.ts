export type BoardPeriod = "today" | "7d" | "30d";
export type TrendGranularity = "hourly" | "daily" | "weekly";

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
}

export interface SharedPoolStatus {
  pool: "gemini-5h" | "gemini-weekly" | "3p-5h" | "3p-weekly";
  label: string;
  family: "gemini" | "thirdParty";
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
  family: "gemini" | "thirdParty";
  tokens: number;
  steps: number;
  estUsd: number;
  sharePct: number;
}

export interface BoardPayload {
  ok: boolean;
  boardTitle: string;
  period: BoardPeriod;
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
