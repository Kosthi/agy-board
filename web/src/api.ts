import type {
  AuthStatusPayload,
  BoardPayload,
  BoardPeriod,
  CreateMemberResponse,
  SetupAdminResponse,
  SourceFilter,
  WebUserSummary,
} from "./types";

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: Record<string, unknown> | null = null;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const errMsg =
      (data && typeof data.error === "string" && data.error) ||
      `请求失败 (HTTP ${res.status})`;
    const err = new Error(errMsg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data as unknown as T;
}

export async function fetchAuthStatus(): Promise<AuthStatusPayload> {
  const res = await fetch("/api/auth/status", {
    credentials: "same-origin",
  });
  return parseJsonOrThrow<AuthStatusPayload>(res);
}

export async function setupInitialAdmin(input: {
  username: string;
  password: string;
  boardTitle?: string;
  memberName?: string;
  email?: string;
  adminKey?: string;
}): Promise<SetupAdminResponse> {
  const res = await fetch("/api/auth/setup", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJsonOrThrow<SetupAdminResponse>(res);
}

export async function loginWithCredentials(input: {
  username?: string;
  password?: string;
  adminKey?: string;
}): Promise<void> {
  const res = await fetch("/api/auth/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export async function changeOwnPassword(input: {
  currentPassword: string;
  newPassword: string;
}): Promise<void> {
  const res = await fetch("/api/auth/password", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export async function logoutSession(): Promise<void> {
  await fetch("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
  });
}

export async function fetchBoard(
  period: BoardPeriod,
  source: SourceFilter = "all",
): Promise<BoardPayload> {
  const qs = new URLSearchParams({
    period,
    source,
    tz: String(new Date().getTimezoneOffset()),
  });
  const res = await fetch(`/api/board?${qs.toString()}`, {
    credentials: "same-origin",
  });
  return parseJsonOrThrow<BoardPayload>(res);
}

export async function createMember(input: {
  name: string;
  email?: string;
  role: "member" | "admin";
  quotaPct?: number;
  webUsername?: string;
  webPassword?: string;
}): Promise<CreateMemberResponse> {
  const res = await fetch("/api/admin/members", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJsonOrThrow<CreateMemberResponse>(res);
}

export async function updateMember(
  memberId: string,
  input: {
    name?: string;
    role?: "member" | "admin";
    quotaPct?: number | null;
    email?: string;
    clearEmail?: boolean;
  },
): Promise<{
  ok: boolean;
  member: {
    id: string;
    name: string;
    role: string;
    quotaPct: number | null;
    emailHint: string | null;
    hasBoundEmail: boolean;
  };
}> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(memberId)}`, {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJsonOrThrow(res);
}

export async function rotateMemberToken(
  memberId: string,
): Promise<{ ok: boolean; token: string; inviteUri: string }> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(memberId)}/rotate-token`, {
    method: "POST",
    credentials: "same-origin",
  });
  return parseJsonOrThrow<{ ok: boolean; token: string; inviteUri: string }>(res);
}

export async function removeMember(memberId: string): Promise<void> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(memberId)}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export async function fetchWebUsers(): Promise<WebUserSummary[]> {
  const res = await fetch("/api/admin/web-users", {
    credentials: "same-origin",
  });
  const data = await parseJsonOrThrow<{ ok: boolean; users: WebUserSummary[] }>(res);
  return data.users;
}

export async function upsertWebUser(input: {
  username: string;
  password: string;
  role: "member" | "admin";
  memberId?: string;
}): Promise<{ ok: boolean; updated: boolean; username: string }> {
  const res = await fetch("/api/admin/web-users", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJsonOrThrow<{ ok: boolean; updated: boolean; username: string }>(res);
}

export async function deleteWebUser(userId: string): Promise<void> {
  const res = await fetch(`/api/admin/web-users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export async function updateBoardSettings(input: {
  boardTitle?: string;
  trackingStartAt?: number | null;
  purgeBeforeTrackingStart?: boolean;
}): Promise<{
  ok: boolean;
  boardTitle: string;
  trackingStartAt: number | null;
  purgedBuckets: number;
}> {
  const res = await fetch("/api/admin/settings", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJsonOrThrow(res);
}

export async function refreshModelPricing(): Promise<{
  ok: boolean;
  updatedAt: number;
  source: string;
  modelCount: number;
}> {
  const res = await fetch("/api/admin/pricing/refresh", {
    method: "POST",
    credentials: "same-origin",
  });
  return parseJsonOrThrow(res);
}
