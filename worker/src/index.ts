import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  clearWebSessionCookie,
  consumeOneTimeTicket,
  createOneTimeTicket,
  extractBearerToken,
  issueWebSessionCookie,
  resolveAuth,
} from "./auth.js";
import {
  maskEmailHint,
  normalizeEmail,
  normalizeSha256Hex,
  randomToken,
  sha256Hex,
  timingSafeEqualStr,
} from "./crypto.js";
import {
  ensureSchema,
  getBoardTitle,
  MEMBER_PALETTE,
  setSetting,
  type Env,
  type MemberRow,
} from "./db.js";
import { encodeInviteUri } from "./invite.js";
import { estimateUsageUsd } from "./pricing.js";
import {
  HOUR_MS,
  parseIncomingSubscriptionQuota,
  upsertMemberQuotaAndCycles,
} from "./quota.js";
import { buildBoardPayload, normalizePeriod } from "./stats.js";

export const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", cors());

app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (path.startsWith("/api/") || path.startsWith("/auth/")) {
    await ensureSchema(c.env.DB);
  }
  await next();
});

app.get("/api/health", async (c) => {
  const boardTitle = await getBoardTitle(c.env.DB, c.env);
  return c.json({ ok: true, service: "agy-board", version: "0.1.0", boardTitle });
});

app.get("/api/auth/me", async (c) => {
  const auth = await resolveAuth(c);
  const boardTitle = await getBoardTitle(c.env.DB, c.env);
  if (!auth.authenticated) {
    return c.json({ authenticated: false, scope: "guest", boardTitle }, 401);
  }
  return c.json({
    authenticated: true,
    scope: auth.scope,
    memberId: auth.member?.id ?? null,
    memberName: auth.member?.name ?? null,
    role: auth.member?.role ?? (auth.scope === "admin" ? "admin" : null),
    expectedEmailHash: auth.member?.expected_email_hash ?? null,
    boardTitle,
  });
});

app.post("/api/auth/login", async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const adminKeyInput = typeof body.adminKey === "string" ? body.adminKey.trim() : "";
  const tokenInput = typeof body.token === "string" ? body.token.trim() : "";
  const configuredAdminKey = c.env.ADMIN_KEY?.trim() || "";

  if (adminKeyInput) {
    if (!configuredAdminKey || !timingSafeEqualStr(adminKeyInput, configuredAdminKey)) {
      return c.json({ ok: false, error: "管理员密钥无效" }, 401);
    }
    await issueWebSessionCookie(c, { scope: "admin", memberId: null });
    return c.json({ ok: true, scope: "admin" });
  }

  if (tokenInput) {
    const tokenHash = await sha256Hex(tokenInput);
    const member = await c.env.DB.prepare(
      "SELECT * FROM members WHERE token_hash = ? AND active = 1",
    )
      .bind(tokenHash)
      .first<MemberRow>();
    if (!member) {
      return c.json({ ok: false, error: "成员 Token 无效或已被停用" }, 401);
    }
    const scope = member.role === "admin" ? "admin" : "member";
    await issueWebSessionCookie(c, { scope, memberId: member.id });
    return c.json({ ok: true, scope, memberId: member.id, memberName: member.name });
  }

  return c.json({ ok: false, error: "请输入管理员密钥或成员 Token" }, 400);
});

app.post("/api/auth/logout", async (c) => {
  await clearWebSessionCookie(c);
  return c.json({ ok: true });
});

app.post("/api/auth/ticket", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated) {
    return c.json({ ok: false, error: "未认证，无法签发一次性免密票据" }, 401);
  }
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const ttlSec = Number(body.ttlSec) || 120;
  const { ticket, expiresInSec } = await createOneTimeTicket(c.env.DB, {
    scope: auth.scope === "admin" ? "admin" : "member",
    memberId: auth.member?.id ?? null,
    ttlSec,
    now,
  });
  const origin = new URL(c.req.url).origin;
  return c.json({
    ok: true,
    ticket,
    scope: auth.scope,
    expiresInSec,
    enterUrl: `${origin}/auth/enter?t=${encodeURIComponent(ticket)}`,
  });
});

app.get("/auth/enter", async (c) => {
  const now = Date.now();
  const rawTicket = c.req.query("t") || "";
  const consumed = await consumeOneTimeTicket(c.env.DB, rawTicket, now);
  if (!consumed) {
    return c.text("一次性登录链接已过期或已使用，请在终端重新执行 agy-board open。", 401);
  }
  await issueWebSessionCookie(c, {
    scope: consumed.scope,
    memberId: consumed.memberId,
    now,
  });
  return c.redirect("/", 302);
});

app.get("/api/board", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  const period = normalizePeriod(c.req.query("period"));
  const payload = await buildBoardPayload({
    db: c.env.DB,
    env: c.env,
    period,
    auth,
    now,
  });
  return c.json(payload);
});

app.post("/api/sync", async (c) => {
  const now = Date.now();
  const bearer = extractBearerToken(c.req.header("Authorization"));
  if (!bearer) {
    return c.json({ ok: false, error: "缺少 Bearer 成员 Token" }, 401);
  }
  const tokenHash = await sha256Hex(bearer);
  const member = await c.env.DB.prepare(
    "SELECT * FROM members WHERE token_hash = ? AND active = 1",
  )
    .bind(tokenHash)
    .first<MemberRow>();
  if (!member) {
    return c.json({ ok: false, error: "成员 Token 无效或已被移除" }, 401);
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object") {
    return c.json({ ok: false, error: "无效的 JSON 同步载荷" }, 400);
  }

  const rawDeviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
  const deviceId = /^[a-zA-Z0-9_-]{6,36}$/.test(rawDeviceId) ? rawDeviceId : "default-device";
  const clientObj =
    body.client && typeof body.client === "object"
      ? (body.client as Record<string, unknown>)
      : {};
  const clientVersion =
    typeof clientObj.version === "string" ? clientObj.version.trim().slice(0, 24) : null;
  const platform =
    typeof clientObj.platform === "string" ? clientObj.platform.trim().slice(0, 24) : null;

  const accountObj =
    body.account && typeof body.account === "object"
      ? (body.account as Record<string, unknown>)
      : {};
  const reportedEmailHash = normalizeSha256Hex(accountObj.emailHash);
  const expectedHash = normalizeSha256Hex(member.expected_email_hash);

  let accountStatus: "verified" | "mismatch" | "unbound" | "unknown";
  if (!expectedHash) {
    accountStatus = "unbound";
  } else if (!reportedEmailHash) {
    accountStatus = "unknown";
  } else if (reportedEmailHash === expectedHash) {
    accountStatus = "verified";
  } else {
    accountStatus = "mismatch";
  }

  const pausedByAccountMismatch = accountStatus === "mismatch";
  const rawBuckets = Array.isArray(body.buckets) ? body.buckets : [];
  if (rawBuckets.length > 1000) {
    return c.json({ ok: false, error: "单批次最多允许上报 1000 个小时桶" }, 400);
  }

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE members
       SET last_seen_at = ?, last_client_version = COALESCE(?, last_client_version), last_account_status = ?
       WHERE id = ?`,
    ).bind(now, clientVersion, accountStatus, member.id),
    c.env.DB.prepare(
      `INSERT INTO member_devices (member_id, device_id, platform, client_version, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (member_id, device_id) DO UPDATE SET
         platform = COALESCE(excluded.platform, member_devices.platform),
         client_version = COALESCE(excluded.client_version, member_devices.client_version),
         last_seen_at = excluded.last_seen_at`,
    ).bind(member.id, deviceId, platform, clientVersion, now, now),
  ];

  let acceptedBuckets = 0;
  const minAllowedHourMs = now - 40 * 24 * HOUR_MS;
  const maxAllowedHourMs = now + 24 * HOUR_MS;

  if (!pausedByAccountMismatch) {
    for (const item of rawBuckets) {
      if (!item || typeof item !== "object") continue;
      const b = item as Record<string, unknown>;
      const rawHour = Number(b.hourMs);
      if (!Number.isFinite(rawHour)) continue;
      const hourMs = Math.floor(rawHour / HOUR_MS) * HOUR_MS;
      if (hourMs < minAllowedHourMs || hourMs > maxAllowedHourMs) continue;

      const source = b.source === "cli" ? "cli" : "desktop";
      const model =
        (typeof b.model === "string" ? b.model.trim().slice(0, 64) : "") || "antigravity-unknown";
      const inputTokens = Math.max(0, Math.floor(Number(b.inputTokens) || 0));
      const outputTokens = Math.max(0, Math.floor(Number(b.outputTokens) || 0));
      const cacheReadTokens = Math.max(0, Math.floor(Number(b.cacheReadTokens) || 0));
      const thinkingTokens = Math.max(0, Math.floor(Number(b.thinkingTokens) || 0));
      const steps = Math.max(0, Math.floor(Number(b.steps) || 0));
      if (inputTokens + outputTokens + cacheReadTokens === 0 && steps === 0) continue;

      const estUsd = estimateUsageUsd(model, inputTokens, outputTokens, cacheReadTokens);

      // Monotonic grow-only UPSERT: prevents local session cleanup from shrinking historical totals!
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO usage_buckets (
            member_id, device_id, bucket_hour_ms, source, model,
            input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (member_id, device_id, bucket_hour_ms, source, model) DO UPDATE SET
            input_tokens = MAX(usage_buckets.input_tokens, excluded.input_tokens),
            output_tokens = MAX(usage_buckets.output_tokens, excluded.output_tokens),
            cache_read_tokens = MAX(usage_buckets.cache_read_tokens, excluded.cache_read_tokens),
            thinking_tokens = MAX(usage_buckets.thinking_tokens, excluded.thinking_tokens),
            steps = MAX(usage_buckets.steps, excluded.steps),
            est_usd = MAX(usage_buckets.est_usd, excluded.est_usd),
            updated_at = excluded.updated_at`,
        ).bind(
          member.id,
          deviceId,
          hourMs,
          source,
          model,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          thinkingTokens,
          Math.max(1, steps),
          estUsd,
          now,
        ),
      );
      acceptedBuckets += 1;
    }
  }

  await c.env.DB.batch(stmts);

  // Masterless shared-pool quota consensus: any verified (or unbound) family member's quota snapshot contributes!
  let quotaUpdated = false;
  if (!pausedByAccountMismatch && body.subscriptionQuota) {
    const parsedQuota = parseIncomingSubscriptionQuota(body.subscriptionQuota, now);
    if (parsedQuota) {
      await upsertMemberQuotaAndCycles(c.env.DB, member.id, parsedQuota, now);
      quotaUpdated = true;
    }
  }

  const board = await buildBoardPayload({
    db: c.env.DB,
    env: c.env,
    period: "today",
    auth: {
      authenticated: true,
      scope: member.role === "admin" ? "admin" : "member",
      member,
    },
    now,
  });
  const meSummary = board.members.find((m) => m.id === member.id);

  return c.json({
    ok: true,
    acceptedBuckets,
    pausedByAccountMismatch,
    quotaUpdated,
    syncedAt: now,
    syncIntervalSeconds: 60,
    boardTitle: board.boardTitle,
    member: {
      id: member.id,
      name: member.name,
      role: member.role,
      expectedEmailHash: member.expected_email_hash,
      accountStatus,
      sharePct: meSummary?.sharePct ?? 0,
      todayTokens: meSummary?.totalTokens ?? 0,
      todayUsd: meSummary?.estUsd ?? 0,
    },
    sharedQuota: board.sharedQuota,
  });
});

// --- Admin Management Endpoints ---

async function requireAdminOrBootstrap(
  c: Parameters<typeof resolveAuth>[0],
  now: number,
): Promise<{ allowed: boolean; isBootstrap: boolean }> {
  const auth = await resolveAuth(c, now);
  if (auth.authenticated && auth.scope === "admin") {
    return { allowed: true, isBootstrap: false };
  }
  // First-boot bootstrap when ADMIN_KEY is not configured and zero members exist yet
  if (!(c.env.ADMIN_KEY?.trim())) {
    const countRow = await c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM members").first<{
      cnt: number;
    }>();
    if ((Number(countRow?.cnt) || 0) === 0) {
      return { allowed: true, isBootstrap: true };
    }
  }
  return { allowed: false, isBootstrap: false };
}

app.get("/api/admin/members", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  const rows = await c.env.DB.prepare(
    "SELECT id, name, role, color, expected_email_hash, email_hint, active, created_at, last_seen_at, last_client_version, last_account_status FROM members ORDER BY created_at ASC",
  ).all<Omit<MemberRow, "token_hash">>();
  return c.json({ ok: true, members: rows.results ?? [] });
});

app.post("/api/admin/members", async (c) => {
  const now = Date.now();
  const perm = await requireAdminOrBootstrap(c, now);
  if (!perm.allowed) {
    return c.json({ ok: false, error: "需要管理员权限（X-Admin-Key 或 admin 角色成员登录）" }, 403);
  }

  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";
  if (!name) {
    return c.json({ ok: false, error: "成员名称不能为空" }, 400);
  }

  const activeCountRow = await c.env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM members WHERE active = 1",
  ).first<{ cnt: number }>();
  const activeCount = Number(activeCountRow?.cnt) || 0;
  if (activeCount >= 6) {
    return c.json(
      { ok: false, error: "Google 家庭组最多支持 6 名活跃成员（1 名管理员 + 5 名家庭成员）" },
      400,
    );
  }

  const role =
    perm.isBootstrap || body.role === "admin" ? "admin" : "member";

  // Accept either pre-hashed SHA-256 (`expectedEmailHash` + `emailHint` from Rust CLI)
  // OR optional email from admin web UI (hashed in-memory and never persisted in plaintext!).
  let expectedEmailHash = normalizeSha256Hex(body.expectedEmailHash);
  let emailHint =
    typeof body.emailHint === "string" ? body.emailHint.trim().slice(0, 48) || null : null;

  const rawEmail = normalizeEmail(body.email);
  if (!expectedEmailHash && rawEmail) {
    expectedEmailHash = await sha256Hex(rawEmail);
    emailHint = maskEmailHint(rawEmail);
  }

  const id = randomToken("mem_", 9);
  const rawToken = randomToken("agm_", 24);
  const tokenHash = await sha256Hex(rawToken);
  const color =
    typeof body.color === "string" && /^#[0-9a-fA-F]{6}$/.test(body.color)
      ? body.color
      : MEMBER_PALETTE[activeCount % MEMBER_PALETTE.length]!;

  await c.env.DB.prepare(
    `INSERT INTO members (
      id, name, role, color, token_hash, expected_email_hash, email_hint, active, created_at, last_account_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind(
      id,
      name,
      role,
      color,
      tokenHash,
      expectedEmailHash,
      emailHint,
      now,
      expectedEmailHash ? "unknown" : "unbound",
    )
    .run();

  if (perm.isBootstrap) {
    await issueWebSessionCookie(c, { scope: "admin", memberId: id, now });
  }

  const boardTitle = await getBoardTitle(c.env.DB, c.env);
  const baseUrl = new URL(c.req.url).origin;
  const inviteUri = encodeInviteUri({
    url: baseUrl,
    token: rawToken,
    memberName: name,
    boardTitle,
    expectedEmailHash,
  });

  return c.json({
    ok: true,
    boardTitle,
    member: {
      id,
      name,
      role,
      color,
      expectedEmailHash,
      emailHint,
    },
    token: rawToken,
    inviteUri,
  });
});

app.post("/api/admin/members/:id/rotate-token", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  const id = c.req.param("id");
  const member = await c.env.DB.prepare("SELECT * FROM members WHERE id = ? AND active = 1")
    .bind(id)
    .first<MemberRow>();
  if (!member) {
    return c.json({ ok: false, error: "未找到该成员" }, 404);
  }

  const rawToken = randomToken("agm_", 24);
  const tokenHash = await sha256Hex(rawToken);
  await c.env.DB.prepare("UPDATE members SET token_hash = ? WHERE id = ?")
    .bind(tokenHash, id)
    .run();

  const boardTitle = await getBoardTitle(c.env.DB, c.env);
  const baseUrl = new URL(c.req.url).origin;
  const inviteUri = encodeInviteUri({
    url: baseUrl,
    token: rawToken,
    memberName: member.name,
    boardTitle,
    expectedEmailHash: member.expected_email_hash,
  });

  return c.json({
    ok: true,
    token: rawToken,
    inviteUri,
  });
});

app.delete("/api/admin/members/:id", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  const id = c.req.param("id");
  await c.env.DB.prepare("UPDATE members SET active = 0 WHERE id = ?").bind(id).run();
  await c.env.DB.prepare("DELETE FROM web_sessions WHERE member_id = ?").bind(id).run();
  return c.json({ ok: true });
});

app.post("/api/admin/settings", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  const body = await c.req.json<Record<string, unknown>>().catch((): Record<string, unknown> => ({}));
  if (typeof body.boardTitle === "string" && body.boardTitle.trim()) {
    await setSetting(c.env.DB, "boardTitle", body.boardTitle.trim().slice(0, 60), now);
  }
  const boardTitle = await getBoardTitle(c.env.DB, c.env);
  return c.json({ ok: true, boardTitle });
});

// Fallback to Cloudflare Workers Static Assets (`web/dist`)
app.all("*", async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text("agy-board API running. Build web/dist to serve dashboard assets.", 404);
});

export default app;
