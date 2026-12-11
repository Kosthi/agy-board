import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  checkLoginRateLimit,
  clearLoginFailures,
  clearWebSessionCookie,
  clientRateLimitBucket,
  consumeOneTimeTicket,
  createOneTimeTicket,
  extractBearerToken,
  issueWebSessionCookie,
  recordLoginFailure,
  resolveAuth,
} from "./auth.js";
import {
  hashPasswordPbkdf2,
  maskEmailHint,
  normalizeEmail,
  normalizeSha256Hex,
  normalizeUsername,
  randomToken,
  sha256Hex,
  timingSafeEqualStr,
  validatePasswordStrength,
  verifyPasswordPbkdf2,
} from "./crypto.js";
import {
  deleteSetting,
  ensureSchema,
  getBoardTitle,
  getTrackingStartAt,
  MEMBER_PALETTE,
  setSetting,
  type Env,
  type MemberRow,
  type WebUserRow,
} from "./db.js";
import { encodeInviteUri } from "./invite.js";
import {
  estimateUsageUsd,
  loadDynamicPricing,
  PRICING_REFRESH_INTERVAL_MS,
  refreshDynamicPricing,
} from "./pricing.js";
import {
  describeAllocationOverflow,
  HOUR_MS,
  measureAllocationOverflow,
  parseIncomingSubscriptionQuota,
  upsertMemberQuotaAndCycles,
} from "./quota.js";
import {
  buildBoardPayload,
  normalizePeriod,
  normalizeSourceFilter,
  normalizeTzOffsetMinutes,
} from "./stats.js";

export const app = new Hono<{ Bindings: Env }>();

// Precomputed dummy PBKDF2 hash used when a username does not exist to prevent timing enumeration.
let dummyPbkdf2HashPromise: Promise<string> | null = null;
function getDummyPbkdf2Hash(): Promise<string> {
  dummyPbkdf2HashPromise ??= hashPasswordPbkdf2("agy-board-dummy-timing-guard");
  return dummyPbkdf2HashPromise;
}

// Per-isolate throttle to avoid firing concurrent OpenRouter pricing fetches on cold boot.
let lastBgPricingAttemptMs = 0;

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
  return c.json({ ok: true, service: "agy-board", version: "0.1.3", boardTitle });
});

// Public pre-login handshake: reveals ONLY whether initial setup is needed & current session status (zero board data).
app.get("/api/auth/status", async (c) => {
  const now = Date.now();
  const [boardTitle, auth, userCountRow, memberCountRow] = await Promise.all([
    getBoardTitle(c.env.DB, c.env),
    resolveAuth(c, now),
    c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM web_users").first<{ cnt: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM members WHERE active = 1").first<{
      cnt: number;
    }>(),
  ]);

  const webUserCount = Number(userCountRow?.cnt) || 0;
  const memberCount = Number(memberCountRow?.cnt) || 0;
  const hasAdminKeyConfigured = Boolean(c.env.ADMIN_KEY?.trim());
  const initialized = webUserCount > 0 || memberCount > 0;

  return c.json({
    ok: true,
    boardTitle,
    initialized,
    hasWebUsers: webUserCount > 0,
    hasAdminKeyConfigured,
    requiresAdminKeyForSetup: !initialized && hasAdminKeyConfigured,
    authenticated: auth.authenticated,
    scope: auth.scope,
    username: auth.user?.username ?? null,
    memberId: auth.member?.id ?? null,
    memberName: auth.member?.name ?? null,
  });
});

// First-boot web administrator username & password initialization
app.post("/api/auth/setup", async (c) => {
  const now = Date.now();
  const [userCountRow, memberCountRow] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM web_users").first<{ cnt: number }>(),
    c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM members WHERE active = 1").first<{
      cnt: number;
    }>(),
  ]);
  const alreadyInitialized =
    (Number(userCountRow?.cnt) || 0) > 0 || (Number(memberCountRow?.cnt) || 0) > 0;
  const auth = await resolveAuth(c, now);

  // Once initialized, only an already-authenticated admin (e.g. via ADMIN_KEY) can run setup
  if (alreadyInitialized && !(auth.authenticated && auth.scope === "admin")) {
    return c.json({ ok: false, error: "看板已完成初始化，请使用管理员账号密码登录" }, 403);
  }

  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));

  const configuredAdminKey = c.env.ADMIN_KEY?.trim() || "";
  if (configuredAdminKey && !(auth.authenticated && auth.scope === "admin")) {
    const providedKey = typeof body.adminKey === "string" ? body.adminKey.trim() : "";
    if (!providedKey || !timingSafeEqualStr(providedKey, configuredAdminKey)) {
      return c.json({ ok: false, error: "此看板已配置 ADMIN_KEY，首次设置账号密码需校验 ADMIN_KEY" }, 401);
    }
  }

  const username = normalizeUsername(body.username);
  if (!username) {
    return c.json(
      { ok: false, error: "用户名需为 2~32 位字母、数字、下划线、点或连字符" },
      400,
    );
  }
  const password = typeof body.password === "string" ? body.password : "";
  const pwErr = validatePasswordStrength(password);
  if (pwErr) {
    return c.json({ ok: false, error: pwErr }, 400);
  }

  const existingUser = await c.env.DB.prepare("SELECT id FROM web_users WHERE username = ?")
    .bind(username)
    .first<{ id: string }>();
  if (existingUser) {
    return c.json({ ok: false, error: `用户名 "${username}" 已存在` }, 409);
  }

  if (typeof body.boardTitle === "string" && body.boardTitle.trim()) {
    await setSetting(c.env.DB, "boardTitle", body.boardTitle.trim().slice(0, 60), now);
  }
  const existingTrackingStart = await getTrackingStartAt(c.env.DB);
  if (existingTrackingStart === null) {
    const defaultTrackingStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    await setSetting(c.env.DB, "trackingStartAt", String(defaultTrackingStart), now);
  }
  const boardTitle = await getBoardTitle(c.env.DB, c.env);

  // Optionally create the admin's own family member & CLI invite in the same step
  let createdMember: {
    id: string;
    name: string;
    role: string;
    color: string;
    expectedEmailHash: string | null;
    emailHint: string | null;
  } | null = null;
  let rawMemberToken: string | null = null;
  let inviteUri: string | null = null;

  const memberName =
    typeof body.memberName === "string" ? body.memberName.trim().slice(0, 40) : "";
  if (memberName && (Number(memberCountRow?.cnt) || 0) < 6) {
    const rawEmail = normalizeEmail(body.email);
    const expectedEmailHash = rawEmail ? await sha256Hex(rawEmail) : null;
    const emailHint = rawEmail ? maskEmailHint(rawEmail) : null;
    const memberId = randomToken("mem_", 9);
    rawMemberToken = randomToken("agm_", 24);
    const tokenHash = await sha256Hex(rawMemberToken);
    const color = MEMBER_PALETTE[0]!;

    await c.env.DB.prepare(
      `INSERT INTO members (
        id, name, role, color, token_hash, expected_email_hash, email_hint, active, created_at, last_account_status
      ) VALUES (?, ?, 'admin', ?, ?, ?, ?, 1, ?, ?)`,
    )
      .bind(
        memberId,
        memberName,
        color,
        tokenHash,
        expectedEmailHash,
        emailHint,
        now,
        expectedEmailHash ? "unknown" : "unbound",
      )
      .run();

    createdMember = {
      id: memberId,
      name: memberName,
      role: "admin",
      color,
      expectedEmailHash,
      emailHint,
    };
    const baseUrl = new URL(c.req.url).origin;
    inviteUri = encodeInviteUri({
      url: baseUrl,
      token: rawMemberToken,
      memberName,
      boardTitle,
      expectedEmailHash,
    });
  }

  const userId = randomToken("usr_", 9);
  const passwordHash = await hashPasswordPbkdf2(password);
  await c.env.DB.prepare(
    `INSERT INTO web_users (id, username, password_hash, role, member_id, created_at, updated_at)
     VALUES (?, ?, ?, 'admin', ?, ?, ?)`,
  )
    .bind(userId, username, passwordHash, createdMember?.id ?? null, now, now)
    .run();

  await issueWebSessionCookie(c, {
    scope: "admin",
    userId,
    memberId: createdMember?.id ?? null,
    now,
  });

  return c.json({
    ok: true,
    username,
    scope: "admin",
    boardTitle,
    ...(createdMember && rawMemberToken && inviteUri
      ? { member: createdMember, token: rawMemberToken, inviteUri }
      : {}),
  });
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
    username: auth.user?.username ?? null,
    memberId: auth.member?.id ?? null,
    memberName: auth.member?.name ?? null,
    role: auth.member?.role ?? (auth.scope === "admin" ? "admin" : null),
    expectedEmailHash: auth.member?.expected_email_hash ?? null,
    boardTitle,
  });
});

app.post("/api/auth/login", async (c) => {
  const now = Date.now();
  const rlBucket = await clientRateLimitBucket(c);
  const rl = await checkLoginRateLimit(c.env.DB, rlBucket, now);
  if (!rl.allowed) {
    return c.json(
      {
        ok: false,
        error: `登录失败次数过多，请等待 ${Math.ceil(rl.retryAfterSec / 60)} 分钟后再试`,
        retryAfterSec: rl.retryAfterSec,
      },
      429,
    );
  }

  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));
  const rawUsername = typeof body.username === "string" ? body.username.trim() : "";
  const rawPassword = typeof body.password === "string" ? body.password : "";
  const adminKeyInput = typeof body.adminKey === "string" ? body.adminKey.trim() : "";
  const configuredAdminKey = c.env.ADMIN_KEY?.trim() || "";

  // Mode 1: Standard Username + Password login
  if (rawUsername || rawPassword) {
    const cleanUser = normalizeUsername(rawUsername);
    const userRow = cleanUser
      ? await c.env.DB.prepare("SELECT * FROM web_users WHERE username = ?")
          .bind(cleanUser)
          .first<WebUserRow>()
      : null;

    const hashToVerify = userRow ? userRow.password_hash : await getDummyPbkdf2Hash();
    const matched = await verifyPasswordPbkdf2(rawPassword, hashToVerify);

    if (!userRow || !matched) {
      await recordLoginFailure(c.env.DB, rlBucket, now);
      return c.json({ ok: false, error: "用户名或密码错误" }, 401);
    }

    await clearLoginFailures(c.env.DB, rlBucket);
    const scope = userRow.role === "admin" ? "admin" : "member";
    await issueWebSessionCookie(c, {
      scope,
      userId: userRow.id,
      memberId: userRow.member_id,
      now,
    });
    return c.json({
      ok: true,
      scope,
      username: userRow.username,
      memberId: userRow.member_id,
    });
  }

  // Mode 2: Emergency recovery via Cloudflare ADMIN_KEY secret (if configured)
  if (adminKeyInput) {
    if (!configuredAdminKey || !timingSafeEqualStr(adminKeyInput, configuredAdminKey)) {
      await recordLoginFailure(c.env.DB, rlBucket, now);
      return c.json({ ok: false, error: "管理员密钥无效" }, 401);
    }
    await clearLoginFailures(c.env.DB, rlBucket);
    await issueWebSessionCookie(c, { scope: "admin", userId: null, memberId: null, now });
    return c.json({ ok: true, scope: "admin" });
  }

  return c.json({ ok: false, error: "请输入用户名与密码" }, 400);
});

app.post("/api/auth/password", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated || !auth.user) {
    return c.json({ ok: false, error: "请先使用网页账号密码登录" }, 401);
  }

  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));
  const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";

  const validCurrent = await verifyPasswordPbkdf2(currentPassword, auth.user.password_hash);
  if (!validCurrent) {
    return c.json({ ok: false, error: "当前密码不正确" }, 401);
  }
  const pwErr = validatePasswordStrength(newPassword);
  if (pwErr) {
    return c.json({ ok: false, error: pwErr }, 400);
  }

  const nextHash = await hashPasswordPbkdf2(newPassword);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE web_users SET password_hash = ?, updated_at = ? WHERE id = ?").bind(
      nextHash,
      now,
      auth.user.id,
    ),
    // Revoke all old sessions for this user and issue a fresh cookie
    c.env.DB.prepare("DELETE FROM web_sessions WHERE user_id = ?").bind(auth.user.id),
  ]);

  await issueWebSessionCookie(c, {
    scope: auth.scope === "admin" ? "admin" : "member",
    userId: auth.user.id,
    memberId: auth.user.member_id,
    now,
  });

  return c.json({ ok: true });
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
  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));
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

// Protected Board Dashboard API: strictly requires login session, Bearer member token, or X-Admin-Key
app.get("/api/board", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated) {
    return c.json({ ok: false, error: "请先登录账号密码以查看家庭组看板" }, 401);
  }
  const period = normalizePeriod(c.req.query("period"));
  const sourceFilter = normalizeSourceFilter(c.req.query("source"));
  const tzOffsetMinutes = normalizeTzOffsetMinutes(c.req.query("tz"));
  const payload = await buildBoardPayload({
    db: c.env.DB,
    env: c.env,
    period,
    sourceFilter,
    tzOffsetMinutes,
    auth,
    now,
  });

  // Trigger non-blocking background pricing sync if dynamic rates are missing or >24h stale
  const pricingStale =
    !payload.pricingMeta.updatedAt || now - payload.pricingMeta.updatedAt >= PRICING_REFRESH_INTERVAL_MS;
  if (pricingStale && now - lastBgPricingAttemptMs >= 10 * 60_000) {
    lastBgPricingAttemptMs = now;
    try {
      c.executionCtx.waitUntil(refreshDynamicPricing(c.env.DB, now).catch(() => {}));
    } catch {
      // No ExecutionContext in unit test harness
    }
  }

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
  // The client splits a large sync into several requests and marks all but the last with
  // `moreBatches: true`. Only the last one, with the account not mismatched, proves that this
  // device's usage up to now is all on the board.
  const coversDevice = !pausedByAccountMismatch && body.moreBatches !== true;
  const rawBuckets = Array.isArray(body.buckets) ? body.buckets : [];
  if (rawBuckets.length > 1000) {
    return c.json({ ok: false, error: "单批次最多允许上报 1000 个小时桶" }, 400);
  }

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE members
       SET last_seen_at = ?,
           last_coverage_at = CASE WHEN ? = 0 THEN ? ELSE last_coverage_at END,
           last_client_version = COALESCE(?, last_client_version),
           last_account_status = ?
       WHERE id = ?`,
    ).bind(
      now,
      coversDevice ? 0 : 1,
      now,
      clientVersion,
      accountStatus,
      member.id,
    ),
    // last_coverage_at stays 0 until the device completes a covering sync. A sync that does not cover
    // keeps the old value; on a row from before the column existed (NULL) it pins the fallback to the
    // old last_seen_at, so this and later non-covering syncs never count as coverage.
    c.env.DB.prepare(
      `INSERT INTO member_devices (member_id, device_id, platform, client_version, first_seen_at, last_seen_at, last_coverage_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (member_id, device_id) DO UPDATE SET
         platform = COALESCE(excluded.platform, member_devices.platform),
         client_version = COALESCE(excluded.client_version, member_devices.client_version),
         last_seen_at = excluded.last_seen_at,
         last_coverage_at = CASE WHEN excluded.last_coverage_at > 0 THEN excluded.last_coverage_at
           ELSE COALESCE(member_devices.last_coverage_at, member_devices.last_seen_at) END`,
    ).bind(member.id, deviceId, platform, clientVersion, now, now, coversDevice ? now : 0),
  ];

  let acceptedBuckets = 0;
  const [trackingStartAt, dynamicPricing] = await Promise.all([
    getTrackingStartAt(c.env.DB),
    loadDynamicPricing(c.env.DB, now),
  ]);
  const minAllowedHourMs = Math.max(now - 40 * 24 * HOUR_MS, trackingStartAt ?? 0);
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

      const estUsd = estimateUsageUsd(
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        dynamicPricing.map,
      );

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

  let quotaUpdated = false;
  if (!pausedByAccountMismatch && body.subscriptionQuota) {
    const parsedQuota = parseIncomingSubscriptionQuota(body.subscriptionQuota, now);
    if (parsedQuota) {
      await upsertMemberQuotaAndCycles(c.env.DB, member.id, parsedQuota, now, trackingStartAt);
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
      user: null,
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
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限（管理员账号登录或 X-Admin-Key）" }, 403);
  }

  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";
  if (!name) {
    return c.json({ ok: false, error: "成员名称不能为空" }, 400);
  }

  // Optional web username + password created alongside the member
  const rawWebUser = typeof body.webUsername === "string" ? body.webUsername.trim() : "";
  const rawWebPass = typeof body.webPassword === "string" ? body.webPassword : "";
  let cleanWebUser: string | null = null;
  if (rawWebUser || rawWebPass) {
    cleanWebUser = normalizeUsername(rawWebUser);
    if (!cleanWebUser) {
      return c.json(
        { ok: false, error: "网页登录用户名需为 2~32 位字母、数字、下划线、点或连字符" },
        400,
      );
    }
    const pwErr = validatePasswordStrength(rawWebPass);
    if (pwErr) {
      return c.json({ ok: false, error: pwErr }, 400);
    }
    const dup = await c.env.DB.prepare("SELECT id FROM web_users WHERE username = ?")
      .bind(cleanWebUser)
      .first<{ id: string }>();
    if (dup) {
      return c.json({ ok: false, error: `网页登录用户名 "${cleanWebUser}" 已存在` }, 409);
    }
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

  const role = body.role === "admin" ? "admin" : "member";
  // Same rule as PATCH: blank/0 = auto split, anything else must be 1–100 (no silent clamping)
  let quotaPct: number | null = null;
  if (body.quotaPct !== undefined && body.quotaPct !== null && body.quotaPct !== "" && body.quotaPct !== 0 && body.quotaPct !== "0") {
    const parsed = Number(body.quotaPct);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) {
      return c.json({ ok: false, error: "配额比例需在 1% ~ 100% 之间，或留空自动均分" }, 400);
    }
    quotaPct = Math.round(parsed * 10) / 10;
  }

  // Adding a member never frees share: the new plan (existing pins + this one) must already fit
  const existingQuotaRows = await c.env.DB.prepare("SELECT quota_pct FROM members WHERE active = 1").all<{
    quota_pct: number | null;
  }>();
  const overflow = measureAllocationOverflow([
    ...(existingQuotaRows.results ?? []).map((r) => r.quota_pct),
    quotaPct,
  ]);
  if (overflow.excessPct > 0) {
    return c.json({ ok: false, error: describeAllocationOverflow(overflow) }, 400);
  }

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
      id, name, role, color, token_hash, expected_email_hash, email_hint, quota_pct, active, created_at, last_account_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind(
      id,
      name,
      role,
      color,
      tokenHash,
      expectedEmailHash,
      emailHint,
      quotaPct,
      now,
      expectedEmailHash ? "unknown" : "unbound",
    )
    .run();

  if (cleanWebUser) {
    const webUserId = randomToken("usr_", 9);
    const pwHash = await hashPasswordPbkdf2(rawWebPass);
    await c.env.DB.prepare(
      `INSERT INTO web_users (id, username, password_hash, role, member_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(webUserId, cleanWebUser, pwHash, role, id, now, now)
      .run();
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
    ...(cleanWebUser ? { webUsername: cleanWebUser } : {}),
    token: rawToken,
    inviteUri,
  });
});

app.get("/api/admin/web-users", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  const rows = await c.env.DB.prepare(
    `SELECT u.id, u.username, u.role, u.member_id AS memberId, m.name AS memberName, u.created_at AS createdAt, u.updated_at AS updatedAt
     FROM web_users u
     LEFT JOIN members m ON m.id = u.member_id
     ORDER BY u.created_at ASC`,
  ).all<{
    id: string;
    username: string;
    role: string;
    memberId: string | null;
    memberName: string | null;
    createdAt: number;
    updatedAt: number;
  }>();
  return c.json({ ok: true, users: rows.results ?? [] });
});

// Create a new web login account OR reset an existing username's password
app.post("/api/admin/web-users", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));
  const username = normalizeUsername(body.username);
  if (!username) {
    return c.json(
      { ok: false, error: "用户名需为 2~32 位字母、数字、下划线、点或连字符" },
      400,
    );
  }
  const password = typeof body.password === "string" ? body.password : "";
  const pwErr = validatePasswordStrength(password);
  if (pwErr) {
    return c.json({ ok: false, error: pwErr }, 400);
  }
  const role = body.role === "admin" ? "admin" : "member";
  const memberId =
    typeof body.memberId === "string" && body.memberId.trim() ? body.memberId.trim() : null;
  const pwHash = await hashPasswordPbkdf2(password);

  const existing = await c.env.DB.prepare("SELECT id FROM web_users WHERE username = ?")
    .bind(username)
    .first<{ id: string }>();

  if (existing) {
    await c.env.DB.batch([
      c.env.DB.prepare(
        "UPDATE web_users SET password_hash = ?, role = ?, member_id = COALESCE(?, member_id), updated_at = ? WHERE id = ?",
      ).bind(pwHash, role, memberId, now, existing.id),
      c.env.DB.prepare("DELETE FROM web_sessions WHERE user_id = ?").bind(existing.id),
    ]);
    return c.json({ ok: true, updated: true, id: existing.id, username, role });
  }

  const id = randomToken("usr_", 9);
  await c.env.DB.prepare(
    `INSERT INTO web_users (id, username, password_hash, role, member_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, username, pwHash, role, memberId, now, now)
    .run();

  return c.json({ ok: true, updated: false, id, username, role });
});

app.delete("/api/admin/web-users/:id", async (c) => {
  const auth = await resolveAuth(c);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  const targetId = c.req.param("id");
  if (auth.user?.id === targetId) {
    return c.json({ ok: false, error: "不能删除当前正在登录的管理员账号" }, 400);
  }
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM web_users WHERE id = ?").bind(targetId),
    c.env.DB.prepare("DELETE FROM web_sessions WHERE user_id = ?").bind(targetId),
  ]);
  return c.json({ ok: true });
});

app.patch("/api/admin/members/:id", async (c) => {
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

  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));

  let nextName = member.name;
  if (typeof body.name === "string") {
    const trimmed = body.name.trim().slice(0, 40);
    if (!trimmed) {
      return c.json({ ok: false, error: "成员昵称不能为空" }, 400);
    }
    nextName = trimmed;
  }

  let nextRole = member.role;
  if (body.role === "admin" || body.role === "member") {
    nextRole = body.role;
  }

  let nextQuotaPct: number | null = member.quota_pct;
  if ("quotaPct" in body) {
    if (body.quotaPct === null || body.quotaPct === "" || body.quotaPct === 0 || body.quotaPct === "0") {
      nextQuotaPct = null;
    } else {
      const parsed = Number(body.quotaPct);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) {
        return c.json({ ok: false, error: "配额比例需在 1% ~ 100% 之间，或留空恢复自动均分" }, 400);
      }
      nextQuotaPct = Math.round(parsed * 10) / 10;
    }
  }

  if (nextQuotaPct !== member.quota_pct) {
    const quotaRows =
      (
        await c.env.DB.prepare("SELECT id, quota_pct FROM members WHERE active = 1").all<{
          id: string;
          quota_pct: number | null;
        }>()
      ).results ?? [];
    const before = measureAllocationOverflow(quotaRows.map((r) => r.quota_pct));
    const after = measureAllocationOverflow(
      quotaRows.map((r) => (r.id === id ? nextQuotaPct : r.quota_pct)),
    );
    // Reject changes that create or grow an over-allocation. Boards saved before totals were validated
    // may already be over: edits that don't make it worse are allowed, so they can be fixed one member at a time.
    if (after.excessPct > before.excessPct) {
      return c.json({ ok: false, error: describeAllocationOverflow(after) }, 400);
    }
  }

  let nextEmailHash = member.expected_email_hash;
  let nextEmailHint = member.email_hint;
  let nextAccountStatus = member.last_account_status;

  if (body.clearEmail === true) {
    nextEmailHash = null;
    nextEmailHint = null;
    nextAccountStatus = "unbound";
  } else if (typeof body.email === "string" && body.email.trim()) {
    const cleanEmail = normalizeEmail(body.email);
    if (!cleanEmail) {
      return c.json({ ok: false, error: "邮箱格式无效" }, 400);
    }
    const hashed = await sha256Hex(cleanEmail);
    if (hashed !== member.expected_email_hash) {
      nextEmailHash = hashed;
      nextEmailHint = maskEmailHint(cleanEmail);
      nextAccountStatus = "unknown";
    }
  }

  const stmts = [
    c.env.DB.prepare(
      `UPDATE members
       SET name = ?, role = ?, quota_pct = ?, expected_email_hash = ?, email_hint = ?, last_account_status = ?
       WHERE id = ?`,
    ).bind(
      nextName,
      nextRole,
      nextQuotaPct,
      nextEmailHash,
      nextEmailHint,
      nextAccountStatus,
      id,
    ),
  ];

  if (nextRole !== member.role) {
    stmts.push(
      c.env.DB.prepare("UPDATE web_users SET role = ?, updated_at = ? WHERE member_id = ?").bind(
        nextRole,
        now,
        id,
      ),
    );
  }

  await c.env.DB.batch(stmts);

  return c.json({
    ok: true,
    member: {
      id,
      name: nextName,
      role: nextRole,
      quotaPct: nextQuotaPct,
      emailHint: nextEmailHint,
      hasBoundEmail: Boolean(nextEmailHash),
    },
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
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE members SET active = 0 WHERE id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM web_sessions WHERE member_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM web_users WHERE member_id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});

app.post("/api/admin/settings", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));
  if (typeof body.boardTitle === "string" && body.boardTitle.trim()) {
    await setSetting(c.env.DB, "boardTitle", body.boardTitle.trim().slice(0, 60), now);
  }

  if ("trackingStartAt" in body) {
    const raw = body.trackingStartAt;
    if (raw === null || raw === "" || raw === 0 || raw === "0") {
      await deleteSetting(c.env.DB, "trackingStartAt");
    } else {
      const parsedMs =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Date.parse(String(raw));
      if (!Number.isFinite(parsedMs) || parsedMs < 946_684_800_000 || parsedMs > now + 365 * 24 * HOUR_MS) {
        return c.json({ ok: false, error: "无效的起算时间格式" }, 400);
      }
      await setSetting(c.env.DB, "trackingStartAt", String(Math.round(parsedMs)), now);
    }
  }

  const trackingStartAt = await getTrackingStartAt(c.env.DB);
  let purgedBuckets = 0;
  if (body.purgeBeforeTrackingStart === true && trackingStartAt !== null) {
    const countRow = await c.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM usage_buckets WHERE bucket_hour_ms < ?",
    )
      .bind(trackingStartAt)
      .first<{ cnt: number }>();
    purgedBuckets = Number(countRow?.cnt) || 0;
    if (purgedBuckets > 0) {
      await c.env.DB.prepare("DELETE FROM usage_buckets WHERE bucket_hour_ms < ?")
        .bind(trackingStartAt)
        .run();
    }
  }

  const boardTitle = await getBoardTitle(c.env.DB, c.env);
  return c.json({ ok: true, boardTitle, trackingStartAt, purgedBuckets });
});

app.post("/api/admin/pricing/refresh", async (c) => {
  const now = Date.now();
  const auth = await resolveAuth(c, now);
  if (!auth.authenticated || auth.scope !== "admin") {
    return c.json({ ok: false, error: "需要管理员权限" }, 403);
  }
  try {
    const snap = await refreshDynamicPricing(c.env.DB, now);
    return c.json({
      ok: true,
      updatedAt: snap.updatedAt,
      source: snap.source,
      modelCount: snap.modelCount,
    });
  } catch (err) {
    return c.json(
      { ok: false, error: err instanceof Error ? err.message : "同步模型价格失败" },
      502,
    );
  }
});

app.all("*", async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text("agy-board API running. Build web/dist to serve dashboard assets.", 404);
});

const workerHandler: ExportedHandler<Env> = {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  scheduled: async (_controller, env, ctx) => {
    ctx.waitUntil(
      (async () => {
        await ensureSchema(env.DB);
        await refreshDynamicPricing(env.DB, Date.now());
      })().catch(() => {}),
    );
  },
};

export default workerHandler;
