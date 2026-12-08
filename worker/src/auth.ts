import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { randomToken, sha256Hex, timingSafeEqualStr } from "./crypto.js";
import type { Env, MemberRow, WebUserRow } from "./db.js";

export const SESSION_COOKIE_NAME = "agy_board_session";
const SESSION_TTL_MS = 14 * 24 * 3_600_000; // 14 days
const MAX_LOGIN_FAILURES = 5;
const FAILURE_WINDOW_MS = 10 * 60_000; // 10 minutes
const LOCKOUT_DURATION_MS = 15 * 60_000; // 15 minutes

export interface AuthContext {
  authenticated: boolean;
  scope: "admin" | "member" | "guest";
  user: WebUserRow | null;
  member: MemberRow | null;
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export async function clientRateLimitBucket(c: Context<{ Bindings: Env }>): Promise<string> {
  const rawIp =
    c.req.header("CF-Connecting-IP")?.trim() ||
    c.req.header("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "local";
  return sha256Hex(`agy-board-rl:${rawIp}`);
}

export async function checkLoginRateLimit(
  db: D1Database,
  bucketKey: string,
  now: number,
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const row = await db
    .prepare("SELECT failures, locked_until, updated_at FROM auth_rate_limits WHERE bucket_key = ?")
    .bind(bucketKey)
    .first<{ failures: number; locked_until: number | null; updated_at: number }>();

  if (!row) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (row.locked_until && row.locked_until > now) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((row.locked_until - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export async function recordLoginFailure(
  db: D1Database,
  bucketKey: string,
  now: number,
): Promise<void> {
  const row = await db
    .prepare("SELECT failures, locked_until, updated_at FROM auth_rate_limits WHERE bucket_key = ?")
    .bind(bucketKey)
    .first<{ failures: number; locked_until: number | null; updated_at: number }>();

  const expiredWindow = !row || now - row.updated_at > FAILURE_WINDOW_MS;
  const nextFailures = expiredWindow ? 1 : (Number(row.failures) || 0) + 1;
  const lockedUntil = nextFailures >= MAX_LOGIN_FAILURES ? now + LOCKOUT_DURATION_MS : null;

  await db
    .prepare(
      `INSERT INTO auth_rate_limits (bucket_key, failures, locked_until, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (bucket_key) DO UPDATE SET
         failures = excluded.failures,
         locked_until = excluded.locked_until,
         updated_at = excluded.updated_at`,
    )
    .bind(bucketKey, nextFailures, lockedUntil, now)
    .run();
}

export async function clearLoginFailures(db: D1Database, bucketKey: string): Promise<void> {
  await db
    .prepare("DELETE FROM auth_rate_limits WHERE bucket_key = ?")
    .bind(bucketKey)
    .run();
}

export async function resolveAuth(
  c: Context<{ Bindings: Env }>,
  now = Date.now(),
): Promise<AuthContext> {
  const env = c.env;
  const db = env.DB;

  // 1. Direct X-Admin-Key header (CLI / automation)
  const headerAdminKey = c.req.header("X-Admin-Key")?.trim() || "";
  const configuredAdminKey = env.ADMIN_KEY?.trim() || "";
  if (configuredAdminKey && headerAdminKey && timingSafeEqualStr(headerAdminKey, configuredAdminKey)) {
    return { authenticated: true, scope: "admin", user: null, member: null };
  }

  // 2. Bearer member token (CLI sync / status / invite)
  const bearer = extractBearerToken(c.req.header("Authorization"));
  if (bearer) {
    if (configuredAdminKey && timingSafeEqualStr(bearer, configuredAdminKey)) {
      return { authenticated: true, scope: "admin", user: null, member: null };
    }
    const tokenHash = await sha256Hex(bearer);
    const member = await db
      .prepare("SELECT * FROM members WHERE token_hash = ? AND active = 1")
      .bind(tokenHash)
      .first<MemberRow>();
    if (member) {
      return {
        authenticated: true,
        scope: member.role === "admin" ? "admin" : "member",
        user: null,
        member,
      };
    }
  }

  // 3. HttpOnly Web Session Cookie (Username/Password login or `agy-board open` ticket)
  const rawSession = getCookie(c, SESSION_COOKIE_NAME)?.trim();
  if (rawSession) {
    const sessionHash = await sha256Hex(rawSession);
    const session = await db
      .prepare("SELECT * FROM web_sessions WHERE session_hash = ? AND expires_at > ?")
      .bind(sessionHash, now)
      .first<{
        session_hash: string;
        user_id: string | null;
        member_id: string | null;
        scope: string;
        expires_at: number;
      }>();

    if (session) {
      let webUser: WebUserRow | null = null;
      if (session.user_id) {
        webUser = await db
          .prepare("SELECT * FROM web_users WHERE id = ?")
          .bind(session.user_id)
          .first<WebUserRow>();
        // If web account was deleted after session creation, invalidate access
        if (!webUser) {
          return { authenticated: false, scope: "guest", user: null, member: null };
        }
      }

      const targetMemberId = webUser?.member_id ?? session.member_id;
      let member: MemberRow | null = null;
      if (targetMemberId) {
        member = await db
          .prepare("SELECT * FROM members WHERE id = ? AND active = 1")
          .bind(targetMemberId)
          .first<MemberRow>();
      }

      if (webUser) {
        const isAdmin = webUser.role === "admin" || member?.role === "admin";
        return {
          authenticated: true,
          scope: isAdmin ? "admin" : "member",
          user: webUser,
          member,
        };
      }

      if (session.scope === "admin" && !session.member_id) {
        return { authenticated: true, scope: "admin", user: null, member: null };
      }

      if (member) {
        return {
          authenticated: true,
          scope: member.role === "admin" || session.scope === "admin" ? "admin" : "member",
          user: null,
          member,
        };
      }
    }
  }

  return { authenticated: false, scope: "guest", user: null, member: null };
}

export async function issueWebSessionCookie(
  c: Context<{ Bindings: Env }>,
  params: {
    scope: "admin" | "member";
    userId?: string | null;
    memberId?: string | null;
    now?: number;
  },
): Promise<void> {
  const now = params.now ?? Date.now();
  const rawToken = randomToken("ags_", 24);
  const sessionHash = await sha256Hex(rawToken);
  const expiresAt = now + SESSION_TTL_MS;

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").bind(now),
    c.env.DB.prepare(
      `INSERT INTO web_sessions (session_hash, user_id, member_id, scope, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      sessionHash,
      params.userId ?? null,
      params.memberId ?? null,
      params.scope,
      expiresAt,
      now,
      now,
    ),
  ]);

  const isSecure = new URL(c.req.url).protocol === "https:";
  setCookie(c, SESSION_COOKIE_NAME, rawToken, {
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecure,
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export async function clearWebSessionCookie(c: Context<{ Bindings: Env }>): Promise<void> {
  const rawSession = getCookie(c, SESSION_COOKIE_NAME)?.trim();
  if (rawSession) {
    const sessionHash = await sha256Hex(rawSession);
    await c.env.DB.prepare("DELETE FROM web_sessions WHERE session_hash = ?")
      .bind(sessionHash)
      .run();
  }
  deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
}

export async function createOneTimeTicket(
  db: D1Database,
  params: { scope: "admin" | "member"; memberId: string | null; ttlSec: number; now: number },
): Promise<{ ticket: string; expiresInSec: number }> {
  const expiresInSec = Math.max(30, Math.min(600, Math.round(params.ttlSec || 120)));
  const ticket = randomToken("agt_", 24);
  const ticketHash = await sha256Hex(ticket);

  await db.batch([
    db.prepare("DELETE FROM web_tickets WHERE expires_at <= ?").bind(params.now),
    db
      .prepare(
        `INSERT INTO web_tickets (ticket_hash, member_id, scope, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(
        ticketHash,
        params.memberId,
        params.scope,
        params.now + expiresInSec * 1000,
        params.now,
      ),
  ]);

  return { ticket, expiresInSec };
}

export async function consumeOneTimeTicket(
  db: D1Database,
  rawTicket: string,
  now: number,
): Promise<{ scope: "admin" | "member"; memberId: string | null } | null> {
  const trimmed = rawTicket.trim();
  if (!trimmed.startsWith("agt_")) return null;
  const ticketHash = await sha256Hex(trimmed);
  const row = await db
    .prepare("SELECT * FROM web_tickets WHERE ticket_hash = ? AND expires_at > ?")
    .bind(ticketHash, now)
    .first<{ ticket_hash: string; member_id: string | null; scope: string; expires_at: number }>();
  if (!row) return null;

  await db.prepare("DELETE FROM web_tickets WHERE ticket_hash = ?").bind(ticketHash).run();
  return {
    scope: row.scope === "admin" ? "admin" : "member",
    memberId: row.member_id,
  };
}
