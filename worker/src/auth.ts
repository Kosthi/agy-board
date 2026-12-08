import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { randomToken, sha256Hex, timingSafeEqualStr } from "./crypto.js";
import type { Env, MemberRow } from "./db.js";

export const SESSION_COOKIE_NAME = "agy_board_session";
const SESSION_TTL_MS = 30 * 24 * 3_600_000; // 30 days

export interface AuthContext {
  authenticated: boolean;
  scope: "admin" | "member" | "guest";
  member: MemberRow | null;
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export async function resolveAuth(
  c: Context<{ Bindings: Env }>,
  now = Date.now(),
): Promise<AuthContext> {
  const env = c.env;
  const db = env.DB;

  // 1. Direct X-Admin-Key header
  const headerAdminKey = c.req.header("X-Admin-Key")?.trim() || "";
  const configuredAdminKey = env.ADMIN_KEY?.trim() || "";
  if (configuredAdminKey && headerAdminKey && timingSafeEqualStr(headerAdminKey, configuredAdminKey)) {
    return { authenticated: true, scope: "admin", member: null };
  }

  // 2. Bearer member token (admin-role member gets `scope: "admin"`)
  const bearer = extractBearerToken(c.req.header("Authorization"));
  if (bearer) {
    if (configuredAdminKey && timingSafeEqualStr(bearer, configuredAdminKey)) {
      return { authenticated: true, scope: "admin", member: null };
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
        member,
      };
    }
  }

  // 3. HttpOnly Web Session Cookie
  const rawSession = getCookie(c, SESSION_COOKIE_NAME)?.trim();
  if (rawSession) {
    const sessionHash = await sha256Hex(rawSession);
    const session = await db
      .prepare("SELECT * FROM web_sessions WHERE session_hash = ? AND expires_at > ?")
      .bind(sessionHash, now)
      .first<{
        session_hash: string;
        member_id: string | null;
        scope: string;
        expires_at: number;
      }>();

    if (session) {
      if (session.scope === "admin" && !session.member_id) {
        return { authenticated: true, scope: "admin", member: null };
      }
      if (session.member_id) {
        const member = await db
          .prepare("SELECT * FROM members WHERE id = ? AND active = 1")
          .bind(session.member_id)
          .first<MemberRow>();
        if (member) {
          return {
            authenticated: true,
            scope: member.role === "admin" || session.scope === "admin" ? "admin" : "member",
            member,
          };
        }
      }
    }
  }

  return { authenticated: false, scope: "guest", member: null };
}

export async function issueWebSessionCookie(
  c: Context<{ Bindings: Env }>,
  params: { scope: "admin" | "member"; memberId: string | null; now?: number },
): Promise<void> {
  const now = params.now ?? Date.now();
  const rawToken = randomToken("ags_", 24);
  const sessionHash = await sha256Hex(rawToken);
  const expiresAt = now + SESSION_TTL_MS;

  await c.env.DB.prepare(
    `INSERT INTO web_sessions (session_hash, member_id, scope, expires_at, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(sessionHash, params.memberId, params.scope, expiresAt, now, now)
    .run();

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
