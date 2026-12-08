import type { BoardPayload, BoardPeriod, CreateMemberResponse } from "./types";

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
    throw new Error(errMsg);
  }
  return data as unknown as T;
}

export async function fetchBoard(period: BoardPeriod): Promise<BoardPayload> {
  const res = await fetch(`/api/board?period=${encodeURIComponent(period)}`, {
    credentials: "same-origin",
  });
  return parseJsonOrThrow<BoardPayload>(res);
}

export async function loginWithSecret(secret: string): Promise<void> {
  const trimmed = secret.trim();
  const payload = trimmed.startsWith("agm_")
    ? { token: trimmed }
    : { adminKey: trimmed };
  const res = await fetch("/api/auth/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}

export async function logoutSession(): Promise<void> {
  await fetch("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
  });
}

export async function createMember(input: {
  name: string;
  email?: string;
  role: "member" | "admin";
}): Promise<CreateMemberResponse> {
  const res = await fetch("/api/admin/members", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJsonOrThrow<CreateMemberResponse>(res);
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

export async function updateBoardTitle(boardTitle: string): Promise<void> {
  const res = await fetch("/api/admin/settings", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardTitle }),
  });
  await parseJsonOrThrow<{ ok: boolean }>(res);
}
