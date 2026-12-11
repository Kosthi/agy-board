import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto.js";
import { ensureSchema, type Env } from "../src/db.js";
import { app } from "../src/index.js";
import { parseOpenRouterModelsPricing, refreshDynamicPricing } from "../src/pricing.js";
import { buildBoardPayload } from "../src/stats.js";

/**
 * Lightweight in-memory `D1Database` adapter over Node 24's built-in `node:sqlite`
 * so every Worker SQL query, transaction batch, and conflict clause is verified end-to-end.
 */
function createMemoryD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");

  class PreparedStmt {
    constructor(
      private readonly sql: string,
      private readonly params: unknown[] = [],
    ) {}

    bind(...values: unknown[]) {
      return new PreparedStmt(
        this.sql,
        values.map((v) => (v === undefined ? null : v)),
      );
    }

    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(this.sql);
      const row = stmt.get(...(this.params as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) return (row[colName] as T) ?? null;
      return row as T;
    }

    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const stmt = sqlite.prepare(this.sql);
      const results = stmt.all(...(this.params as never[])) as T[];
      return {
        results,
        success: true,
        meta: {} as D1Meta & Record<string, unknown>,
      };
    }

    async run(): Promise<D1Result> {
      const stmt = sqlite.prepare(this.sql);
      stmt.run(...(this.params as never[]));
      return {
        results: [],
        success: true,
        meta: {} as D1Meta & Record<string, unknown>,
      };
    }

    async raw<T = unknown[]>(): Promise<T[]> {
      const res = await this.all<Record<string, unknown>>();
      return res.results.map((r) => Object.values(r) as unknown as T);
    }
  }

  return {
    prepare(query: string) {
      return new PreparedStmt(query) as unknown as D1PreparedStatement;
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN");
      try {
        const out: D1Result<T>[] = [];
        for (const s of statements) {
          out.push((await (s as unknown as PreparedStmt).run()) as D1Result<T>);
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

describe("agy-board Cloudflare Worker + D1 API", () => {
  it("enforces monotonic usage_buckets, masterless ±10m shared-pool consensus, proportional drop_pct attribution, and mismatch safety", async () => {
    const env: Env = {
      DB: createMemoryD1(),
      ADMIN_KEY: "secret_admin_key_123",
      BOARD_TITLE: "测试家庭共享组",
    };

    // 1. Admin creates 2 family members (Alice & Bob) with bound Gmail hashes
    const createAliceRes = await app.request(
      "https://board.example.com/api/admin/members",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Key": "secret_admin_key_123",
        },
        body: JSON.stringify({
          name: "Alice",
          role: "admin",
          email: "Alice@Gmail.com",
        }),
      },
      env,
    );
    expect(createAliceRes.status).toBe(200);
    const aliceCreated = (await createAliceRes.json()) as {
      ok: boolean;
      token: string;
      inviteUri: string;
      member: { id: string; expectedEmailHash: string; emailHint: string };
    };
    expect(aliceCreated.ok).toBe(true);
    expect(aliceCreated.inviteUri.startsWith("agyboard://join?d=")).toBe(true);
    expect(aliceCreated.member.emailHint).toBe("al***@gmail.com");

    // Alice (admin role) can invite Bob using her own Bearer token without X-Admin-Key!
    const bobHash = await sha256Hex("bob@gmail.com");
    const createBobRes = await app.request(
      "https://board.example.com/api/admin/members",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceCreated.token}`,
        },
        body: JSON.stringify({
          name: "Bob",
          role: "member",
          expectedEmailHash: bobHash,
          emailHint: "bo***@gmail.com",
        }),
      },
      env,
    );
    expect(createBobRes.status).toBe(200);
    const bobCreated = (await createBobRes.json()) as {
      token: string;
      member: { id: string };
    };

    const now = Date.now();
    const hourMs = Math.floor(now / 3_600_000) * 3_600_000;
    const weeklyResetIso = new Date(now + 4 * 24 * 3_600_000).toISOString();
    // Bob reports reset_time +4 minutes apart (within ±10m tolerance -> same cycle!)
    const weeklyResetSlightlyJitteredIso = new Date(
      now + 4 * 24 * 3_600_000 + 4 * 60_000,
    ).toISOString();

    // 2. Alice syncs Gemini usage ($3.00 worth) + official quota (Gemini Weekly 75% remaining, 3p-5h untouched 1970 sentinel)
    const aliceSync1 = await app.request(
      "https://board.example.com/api/sync",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceCreated.token}`,
        },
        body: JSON.stringify({
          schemaVersion: 1,
          syncMode: "full",
          deviceId: "macbook-alice-01",
          client: { kind: "cli", version: "0.1.0", platform: "macOS" },
          account: {
            emailHash: aliceCreated.member.expectedEmailHash,
            source: "desktop-app-storage",
            status: "verified",
          },
          syncedAt: now,
          lookbackDays: 31,
          subscriptionQuota: {
            emailHash: aliceCreated.member.expectedEmailHash,
            planTier: "ULTRA",
            source: "agy-usage-cli",
            observedAt: now - 60_000,
            buckets: {
              "gemini-weekly": {
                remainingFraction: 0.75,
                resetTime: weeklyResetIso,
              },
              "3p-5h": {
                remainingFraction: 1.0,
                resetTime: "1970-01-01T00:00:00Z",
              },
            },
          },
          buckets: [
            {
              hourMs,
              source: "desktop",
              model: "gemini-4-carbon",
              // 1M input ($2.0) + 100k output ($1.0) = $3.00
              inputTokens: 1_000_000,
              outputTokens: 100_000,
              cacheReadTokens: 0,
              thinkingTokens: 10_000,
              steps: 12,
              estUsd: 3.0,
            },
          ],
        }),
      },
      env,
    );
    expect(aliceSync1.status).toBe(200);
    const aliceSyncJson = (await aliceSync1.json()) as {
      acceptedBuckets: number;
      quotaUpdated: boolean;
    };
    expect(aliceSyncJson.acceptedBuckets).toBe(1);
    expect(aliceSyncJson.quotaUpdated).toBe(true);

    // 3. Monotonic grow-only bucket protection: if Alice cleans local DB and uploads smaller numbers for same bucket, historical max stays!
    await app.request(
      "https://board.example.com/api/sync",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceCreated.token}`,
        },
        body: JSON.stringify({
          schemaVersion: 1,
          syncMode: "delta",
          deviceId: "macbook-alice-01",
          client: { kind: "cli", version: "0.1.0" },
          account: {
            emailHash: aliceCreated.member.expectedEmailHash,
            source: "desktop-app-storage",
            status: "verified",
          },
          syncedAt: now,
          lookbackDays: 31,
          buckets: [
            {
              hourMs,
              source: "desktop",
              model: "gemini-4-carbon",
              inputTokens: 50_000, // much smaller!
              outputTokens: 5_000,
              cacheReadTokens: 0,
              thinkingTokens: 0,
              steps: 1,
              estUsd: 0.15,
            },
          ],
        }),
      },
      env,
    );

    // 4. Bob syncs Gemini usage ($1.00 worth) + newer Gemini Weekly observation 60% remaining (same ±10m reset cycle -> drops to 60%, drop_pct = 40%!)
    const bobSync = await app.request(
      "https://board.example.com/api/sync",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobCreated.token}`,
        },
        body: JSON.stringify({
          schemaVersion: 1,
          syncMode: "full",
          deviceId: "linux-bob-01",
          client: { kind: "cli", version: "0.1.0", platform: "Linux" },
          account: {
            emailHash: bobHash,
            source: "statusline",
            status: "verified",
          },
          syncedAt: now,
          lookbackDays: 31,
          subscriptionQuota: {
            emailHash: bobHash,
            source: "agy-usage-cli",
            observedAt: now,
            buckets: {
              "gemini-weekly": {
                remainingFraction: 0.6,
                resetTime: weeklyResetSlightlyJitteredIso,
              },
            },
          },
          buckets: [
            {
              hourMs,
              source: "cli",
              model: "gemini-4-carbon",
              // 500k input ($1.00)
              inputTokens: 500_000,
              outputTokens: 0,
              cacheReadTokens: 0,
              thinkingTokens: 0,
              steps: 5,
              estUsd: 1.0,
            },
          ],
        }),
      },
      env,
    );
    expect(bobSync.status).toBe(200);

    // 5. Bob switches to an unrelated non-family email hash -> server rejects buckets & quota (pausedByAccountMismatch = true)
    const wrongHash = await sha256Hex("other-personal@gmail.com");
    const mismatchRes = await app.request(
      "https://board.example.com/api/sync",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobCreated.token}`,
        },
        body: JSON.stringify({
          schemaVersion: 1,
          syncMode: "delta",
          deviceId: "linux-bob-01",
          client: { kind: "cli", version: "0.1.0" },
          account: {
            emailHash: wrongHash,
            source: "statusline",
            status: "mismatch",
          },
          syncedAt: now,
          lookbackDays: 31,
          buckets: [
            {
              hourMs,
              source: "cli",
              model: "gemini-4-neon",
              inputTokens: 9_000_000,
              outputTokens: 1_000_000,
              cacheReadTokens: 0,
              thinkingTokens: 0,
              steps: 99,
              estUsd: 42.0,
            },
          ],
        }),
      },
      env,
    );
    const mismatchJson = (await mismatchRes.json()) as {
      pausedByAccountMismatch: boolean;
      acceptedBuckets: number;
    };
    expect(mismatchJson.pausedByAccountMismatch).toBe(true);
    expect(mismatchJson.acceptedBuckets).toBe(0);

    // 6. Unauthenticated guest request to /api/board MUST be blocked (401), while authenticated request succeeds!
    const guestBoardRes = await app.request(
      "https://board.example.com/api/board?period=today",
      {},
      env,
    );
    expect(guestBoardRes.status).toBe(401);

    const boardRes = await app.request(
      "https://board.example.com/api/board?period=today",
      {
        headers: {
          Authorization: `Bearer ${aliceCreated.token}`,
        },
      },
      env,
    );
    expect(boardRes.status).toBe(200);
    const board = (await boardRes.json()) as {
      summary: { totalUsd: number; totalTokens: number; memberCount: number };
      sharedQuota: {
        configured: boolean;
        planTier: string;
        pools: Array<{
          pool: string;
          remainingPct: number | null;
          dropPct: number | null;
          resetAt: number | null;
          memberShares: Array<{
            memberName: string;
            usageSharePct: number;
            attributedDropPct: number;
          }>;
        }>;
      };
    };

    // Alice $6.00 (preserved despite shrink attempt!) + Bob $2.00 (mismatch ignored!) = $8.00
    expect(board.summary.memberCount).toBe(2);
    expect(board.summary.totalUsd).toBeCloseTo(8.0, 4);
    expect(board.summary.totalTokens).toBe(1_600_000);

    expect(board.sharedQuota.configured).toBe(true);
    expect(board.sharedQuota.planTier).toBe("Google AI Ultra");

    const gwPool = board.sharedQuota.pools.find((p) => p.pool === "gemini-weekly") as unknown as {
      remainingPct: number;
      consumedPct: number;
      dropPct: number;
      reconciliationStatus: string;
      coveredMembers: number;
      memberCount: number;
      impliedTotalPoolUsd: number;
      usdPerPct: number;
      memberShares: Array<{
        memberName: string;
        usageSharePct: number;
        attributedDropPct: number;
      }>;
    };
    expect(gwPool.remainingPct).toBe(60);
    expect(gwPool.consumedPct).toBe(40);
    expect(gwPool.dropPct).toBe(40);
    // Both Alice and Bob synced up to `now` -> 100% reconciled (2/2), and $8.00 / 40% => $0.20/1% => $20.00 implied 100% weekly pool!
    expect(gwPool.reconciliationStatus).toBe("reconciled");
    expect(gwPool.coveredMembers).toBe(2);
    expect(gwPool.memberCount).toBe(2);
    expect(gwPool.usdPerPct).toBeCloseTo(0.2, 3);
    expect(gwPool.impliedTotalPoolUsd).toBeCloseTo(20.0, 2);
    // Alice has 75% of Gemini usage ($6/$8) -> 75% * 40% drop = 30% attributed drop!
    // Bob has 25% of Gemini usage ($2/$8) -> 25% * 40% drop = 10% attributed drop!
    const aliceShare = gwPool.memberShares.find((s) => s.memberName === "Alice")!;
    const bobShare = gwPool.memberShares.find((s) => s.memberName === "Bob")!;
    expect(aliceShare.usageSharePct).toBe(75);
    expect(aliceShare.attributedDropPct).toBe(30);
    expect(bobShare.usageSharePct).toBe(25);
    expect(bobShare.attributedDropPct).toBe(10);

    // 1970-01-01T00:00:00Z sentinel on 3p-5h must leave resetAt = null
    const tp5Pool = board.sharedQuota.pools.find((p) => p.pool === "3p-5h")!;
    expect(tp5Pool.remainingPct).toBe(100);
    expect(tp5Pool.resetAt).toBeNull();

    // 7. One-time passwordless login ticket (`agy-board open`) issues HttpOnly session cookie
    const ticketRes = await app.request(
      "https://board.example.com/api/auth/ticket",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceCreated.token}`,
        },
        body: JSON.stringify({ ttlSec: 120 }),
      },
      env,
    );
    expect(ticketRes.status).toBe(200);
    const ticketData = (await ticketRes.json()) as { ticket: string; scope: string };
    expect(ticketData.scope).toBe("admin");

    const enterRes = await app.request(
      `https://board.example.com/auth/enter?t=${encodeURIComponent(ticketData.ticket)}`,
      {},
      env,
    );
    expect(enterRes.status).toBe(302);
    expect(enterRes.headers.get("set-cookie")).toContain("agy_board_session=");

    // Ticket is strictly single-use
    const replayRes = await app.request(
      `https://board.example.com/auth/enter?t=${encodeURIComponent(ticketData.ticket)}`,
      {},
      env,
    );
    expect(replayRes.status).toBe(401);

    // 8. Admin can update existing member's quotaPct (while non-admin gets 403)
    const nonAdminPatchRes = await app.request(
      `https://board.example.com/api/admin/members/${encodeURIComponent(aliceCreated.member.id)}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bobCreated.token}`,
        },
        body: JSON.stringify({ quotaPct: 35 }),
      },
      env,
    );
    expect(nonAdminPatchRes.status).toBe(403);

    const patchPinRes = await app.request(
      `https://board.example.com/api/admin/members/${encodeURIComponent(aliceCreated.member.id)}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceCreated.token}`,
        },
        body: JSON.stringify({ quotaPct: 35, name: "Alice Pro" }),
      },
      env,
    );
    expect(patchPinRes.status).toBe(200);

    const boardAfterPin = await (
      await app.request(
        "https://board.example.com/api/board?period=today",
        { headers: { Authorization: `Bearer ${aliceCreated.token}` } },
        env,
      )
    ).json<{
      members: Array<{ id: string; name: string; allocatedPct: number; isCustomQuota: boolean }>;
    }>();
    const alicePinned = boardAfterPin.members.find((m) => m.id === aliceCreated.member.id)!;
    const bobAuto = boardAfterPin.members.find((m) => m.id === bobCreated.member.id)!;
    expect(alicePinned.name).toBe("Alice Pro");
    expect(alicePinned.isCustomQuota).toBe(true);
    expect(alicePinned.allocatedPct).toBe(35);
    // Remaining 65% automatically goes to Bob!
    expect(bobAuto.isCustomQuota).toBe(false);
    expect(bobAuto.allocatedPct).toBe(65);

    // Reset Alice's quotaPct back to null -> automatic 50/50 equal share restored!
    const patchResetRes = await app.request(
      `https://board.example.com/api/admin/members/${encodeURIComponent(aliceCreated.member.id)}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aliceCreated.token}`,
        },
        body: JSON.stringify({ quotaPct: null }),
      },
      env,
    );
    expect(patchResetRes.status).toBe(200);
    const boardAfterReset = await (
      await app.request(
        "https://board.example.com/api/board?period=today",
        { headers: { Authorization: `Bearer ${aliceCreated.token}` } },
        env,
      )
    ).json<{
      members: Array<{ id: string; allocatedPct: number; isCustomQuota: boolean }>;
    }>();
    for (const m of boardAfterReset.members) {
      expect(m.isCustomQuota).toBe(false);
      expect(m.allocatedPct).toBe(50);
    }
  });

  it("supports first-boot PBKDF2 username/password setup, session cookie auth, password rotation, and brute-force rate limiting", async () => {
    const env: Env = {
      DB: createMemoryD1(),
      BOARD_TITLE: "安全加密看板",
    };

    // 1. Before setup, /api/auth/status reports initialized=false and /api/board returns 401
    const st0 = await (
      await app.request("https://board.example.com/api/auth/status", {}, env)
    ).json<{ initialized: boolean; authenticated: boolean }>();
    expect(st0.initialized).toBe(false);
    expect(st0.authenticated).toBe(false);

    const blocked = await app.request("https://board.example.com/api/board", {}, env);
    expect(blocked.status).toBe(401);

    // 2. First-boot setup creates PBKDF2 admin user + optional family member
    const setupRes = await app.request(
      "https://board.example.com/api/auth/setup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "Koschei",
          password: "StrongPassword!2026",
          memberName: "Koschei",
          email: "koschei@gmail.com",
        }),
      },
      env,
    );
    expect(setupRes.status).toBe(200);
    const setupCookie = setupRes.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(setupCookie).toContain("agy_board_session=");
    const setupJson = await setupRes.json<{ ok: boolean; username: string; inviteUri: string }>();
    expect(setupJson.username).toBe("koschei");
    expect(setupJson.inviteUri).toContain("agyboard://join?d=");

    // Second unauthenticated setup attempt is forbidden (403)
    const replaySetup = await app.request(
      "https://board.example.com/api/auth/setup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "attacker", password: "StrongPassword!2026" }),
      },
      env,
    );
    expect(replaySetup.status).toBe(403);

    // 3. Session cookie from setup accesses /api/board
    const authedBoard = await app.request(
      "https://board.example.com/api/board",
      { headers: { Cookie: setupCookie } },
      env,
    );
    expect(authedBoard.status).toBe(200);

    // 4. Password rotation invalidates old cookie and issues fresh cookie
    const pwRes = await app.request(
      "https://board.example.com/api/auth/password",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: setupCookie,
        },
        body: JSON.stringify({
          currentPassword: "StrongPassword!2026",
          newPassword: "RotatedPassword#999",
        }),
      },
      env,
    );
    expect(pwRes.status).toBe(200);
    const oldCookieBoard = await app.request(
      "https://board.example.com/api/board",
      { headers: { Cookie: setupCookie } },
      env,
    );
    expect(oldCookieBoard.status).toBe(401);

    // 5. Login with new password succeeds
    const loginOk = await app.request(
      "https://board.example.com/api/auth/login",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.10",
        },
        body: JSON.stringify({
          username: "koschei",
          password: "RotatedPassword#999",
        }),
      },
      env,
    );
    expect(loginOk.status).toBe(200);

    // 6. Brute-force protection: 5 wrong attempts from an IP trigger 429 lockout on the 6th attempt
    for (let i = 0; i < 5; i++) {
      const bad = await app.request(
        "https://board.example.com/api/auth/login",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.77",
          },
          body: JSON.stringify({ username: "koschei", password: "wrong-password-attempt" }),
        },
        env,
      );
      expect(bad.status).toBe(401);
    }
    const lockedRes = await app.request(
      "https://board.example.com/api/auth/login",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.77",
        },
        body: JSON.stringify({ username: "koschei", password: "RotatedPassword#999" }),
      },
      env,
    );
    expect(lockedRes.status).toBe(429);
  });

  it("enforces trackingStartAt cutoff on sync/board, purges pre-cutoff buckets, and formats trends in viewer timezone", async () => {
    const env: Env = {
      DB: createMemoryD1(),
      ADMIN_KEY: "secret_admin_key_cutoff",
      BOARD_TITLE: "测试起算时间",
    };

    const createRes = await app.request(
      "https://board.example.com/api/admin/members",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Key": "secret_admin_key_cutoff",
        },
        body: JSON.stringify({ name: "Owner", role: "admin" }),
      },
      env,
    );
    expect(createRes.status).toBe(200);
    const { token } = (await createRes.json()) as { token: string };

    const hourMs = 3_600_000;
    const curHour = Math.floor(Date.now() / hourMs) * hourMs;
    const oldHour = curHour - 5 * hourMs;
    const preCutoffHour = curHour - 2 * hourMs;
    const cutoffMs = curHour - hourMs - 14 * 60_000; // e.g., 1h14m ago -> excludes curHour-2h, keeps curHour-1h and curHour
    const validHour = curHour - hourMs;

    // 1. Before setting trackingStartAt, both old and recent buckets are accepted
    const sync1 = await app.request(
      "https://board.example.com/api/sync",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          deviceId: "dev_linux_001",
          buckets: [
            {
              hourMs: oldHour,
              source: "cli",
              model: "gemini-4-carbon",
              inputTokens: 500_000,
              outputTokens: 10_000,
              cacheReadTokens: 0,
              steps: 3,
            },
            {
              hourMs: validHour,
              source: "cli",
              model: "gemini-4-carbon",
              inputTokens: 100_000,
              outputTokens: 5_000,
              cacheReadTokens: 0,
              steps: 2,
            },
          ],
        }),
      },
      env,
    );
    expect(sync1.status).toBe(200);
    const sync1Json = (await sync1.json()) as { acceptedBuckets: number };
    expect(sync1Json.acceptedBuckets).toBe(2);

    // 2. Admin sets trackingStartAt and purges pre-cutoff buckets
    const settingsRes = await app.request(
      "https://board.example.com/api/admin/settings",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Key": "secret_admin_key_cutoff",
        },
        body: JSON.stringify({
          trackingStartAt: cutoffMs,
          purgeBeforeTrackingStart: true,
        }),
      },
      env,
    );
    expect(settingsRes.status).toBe(200);
    const settingsJson = (await settingsRes.json()) as {
      ok: boolean;
      trackingStartAt: number | null;
      purgedBuckets: number;
    };
    // Takes effect from the next full hour, the first bucket the cutoff accepts
    expect(settingsJson.trackingStartAt).toBe(validHour);
    expect(settingsJson.purgedBuckets).toBe(1);

    // 3. Subsequent full sync with pre-cutoff buckets ignores preCutoffHour and accepts curHour
    const sync2 = await app.request(
      "https://board.example.com/api/sync",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          deviceId: "dev_linux_001",
          buckets: [
            {
              hourMs: preCutoffHour,
              source: "cli",
              model: "gemini-4-neon",
              inputTokens: 999_000,
              outputTokens: 10_000,
              cacheReadTokens: 0,
              steps: 5,
            },
            {
              hourMs: curHour,
              source: "cli",
              model: "gemini-4-neon",
              inputTokens: 20_000,
              outputTokens: 1_000,
              cacheReadTokens: 0,
              steps: 1,
            },
          ],
        }),
      },
      env,
    );
    expect(sync2.status).toBe(200);
    const sync2Json = (await sync2.json()) as { acceptedBuckets: number };
    expect(sync2Json.acceptedBuckets).toBe(1);

    // 4. Board summary includes only validHour + curHour (105k + 21k = 126k), and respects tz param
    const boardRes = await app.request(
      "https://board.example.com/api/board?period=30d&tz=480",
      { headers: { Authorization: `Bearer ${token}` } },
      env,
    );
    expect(boardRes.status).toBe(200);
    const boardJson = (await boardRes.json()) as {
      trackingStartAt: number | null;
      summary: { totalTokens: number };
      trends: { hourly: Array<{ bucketMs: number; label: string }> };
    };
    expect(boardJson.trackingStartAt).toBe(validHour);
    expect(boardJson.summary.totalTokens).toBe(126_000);
    const lastPt = boardJson.trends.hourly[boardJson.trends.hourly.length - 1]!;
    const expectedPstHour = `${String(new Date(lastPt.bucketMs - 8 * hourMs).getUTCHours()).padStart(2, "0")}:00`;
    expect(lastPt.label).toBe(expectedPstHour);
  });

  it("parses OpenRouter pricing and recalculates existing D1 usage buckets dynamically", async () => {
    const env: Env = {
      DB: createMemoryD1(),
      ADMIN_KEY: "secret_admin_pricing",
      BOARD_TITLE: "动态定价测试",
    };

    const parsed = parseOpenRouterModelsPricing({
      data: [
        {
          id: "google/gemini-4-carbon",
          name: "Google: Gemini 4 Carbon",
          pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002" },
        },
        {
          id: "google/gemini-4-carbon:batch",
          name: "Ignored Batch",
          pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000001" },
        },
        {
          id: "google/gemini-4-neon",
          name: "Google: Gemini 4 Neon",
          pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.00000015" },
        },
        {
          id: "anthropic/claude-opus-5.5",
          name: "Anthropic: Claude Opus 5.5",
          pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002" },
        },
        {
          id: "google/gemini-4-hydrogen",
          name: "Google: Gemini 4 Hydrogen",
          pricing: { prompt: "0.0000015", completion: "0.0000075", input_cache_read: "0.000000075" },
        },
        {
          id: "openai/gpt-oss-120b",
          name: "OpenAI: gpt-oss-120b",
          pricing: { prompt: "0.00000009", completion: "0.00000036", input_cache_read: "0" },
        },
      ],
    });
    expect(parsed["gemini-4-carbon"]?.inputPerM).toBe(4);
    expect(parsed["gemini-4-carbon"]?.outputPerM).toBe(20);
    expect(parsed["gemini-4-carbon"]?.cacheReadPerM).toBe(0.2);
    expect(parsed["claude-opus-5-5"]?.inputPerM).toBe(4);
    expect(Object.keys(parsed)).not.toContain("gemini-4-carbon-batch");

    // Create member and upload a Carbon bucket (1M input = $4 under current builtin)
    const createRes = await app.request(
      "https://board.example.com/api/admin/members",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Admin-Key": "secret_admin_pricing",
        },
        body: JSON.stringify({ name: "Alice", role: "admin" }),
      },
      env,
    );
    const { token } = (await createRes.json()) as { token: string };
    const curHour = Math.floor(Date.now() / 3_600_000) * 3_600_000;

    await app.request(
      "https://board.example.com/api/sync",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          deviceId: "dev_pricing_01",
          buckets: [
            {
              hourMs: curHour,
              source: "cli",
              model: "gemini-4-carbon",
              inputTokens: 1_000_000,
              outputTokens: 0,
              cacheReadTokens: 0,
              steps: 1,
            },
          ],
        }),
      },
      env,
    );

    // Simulate a future price change synced from OpenRouter ($6/M input for Carbon)
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "google/gemini-4-carbon", name: "Google: Gemini 4 Carbon", pricing: { prompt: "0.000006", completion: "0.00003", input_cache_read: "0.0000003" } },
            { id: "google/gemini-4-neon", name: "Google: Gemini 4 Neon", pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.00000015" } },
            { id: "google/gemini-4-hydrogen", name: "Google: Gemini 4 Hydrogen", pricing: { prompt: "0.0000015", completion: "0.0000075", input_cache_read: "0.000000075" } },
            { id: "anthropic/claude-opus-5.5", name: "Anthropic: Claude Opus 5.5", pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002" } },
            { id: "anthropic/claude-sonnet-5.5", name: "Anthropic: Claude Sonnet 5.5", pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000001" } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const snap = await refreshDynamicPricing(env.DB, Date.now(), mockFetch);
    expect(snap.modelCount).toBe(5);

    // Existing bucket should immediately recalculate to $6.00!
    const boardRes = await app.request(
      "https://board.example.com/api/board?period=today",
      { headers: { Authorization: `Bearer ${token}` } },
      env,
    );
    expect(boardRes.status).toBe(200);
    const boardJson = (await boardRes.json()) as {
      summary: { totalUsd: number };
      pricingMeta: { source: string; modelCount: number };
    };
    expect(boardJson.summary.totalUsd).toBe(6);
    expect(boardJson.pricingMeta.source).toBe("openrouter");
    expect(boardJson.pricingMeta.modelCount).toBe(5);
  });

  it("aligns today and 7d period totals strictly to viewer local calendar days matching daily7d and daily trends", async () => {
    const db = createMemoryD1();
    await ensureSchema(db);
    const env: Env = {
      DB: db,
      ADMIN_KEY: "secret_admin_tz_align",
      BOARD_TITLE: "本地自然日对齐测试",
    };

    // Pin clock to 2026-12-10 01:22:00 PST (UTC-8 => 2026-12-10T09:22:00Z)
    const now = Date.parse("2026-12-10T09:22:00Z");
    const memberId = "mem_koschei";
    await db
      .prepare(
        `INSERT INTO members (id, name, role, color, token_hash, active, created_at)
         VALUES (?, 'Koschei', 'admin', '#3b82f6', 'tok_hash_1', 1, ?)`,
      )
      .bind(memberId, now - 10 * 86_400_000)
      .run();

    // Seed 4 hourly buckets (all in UTC ms):
    // 1. 12/03 20:00 PST (= 12/04 04:00Z): inside rolling 168h, but OUTSIDE 7 PST calendar days (12/04..12/10)!
    // 2. 12/08 15:00 PST (= 12/08 23:00Z): inside 7 PST calendar days
    // 3. 12/09 14:00 PST (= 12/09 22:00Z): inside rolling 24h, on PST 12/09 (and CST 12/10 06:00!)
    // 4. 12/10 00:00 PST (= 12/10 08:00Z): on PST 12/10 (and CST 12/10 16:00)
    const seedBuckets = [
      { hourIso: "2026-12-04T04:00:00Z", input: 1_000_000, steps: 5 },
      { hourIso: "2026-12-08T23:00:00Z", input: 2_000_000, steps: 10 },
      { hourIso: "2026-12-09T22:00:00Z", input: 10_000_000, steps: 50 },
      { hourIso: "2026-12-10T08:00:00Z", input: 500_000, steps: 3 },
    ];
    for (const s of seedBuckets) {
      await db
        .prepare(
          `INSERT INTO usage_buckets (
            member_id, device_id, bucket_hour_ms, source, model,
            input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at
          ) VALUES (?, 'dev_mac', ?, 'desktop', 'gemini-4-carbon', ?, 0, 0, 0, ?, 0, ?)`,
        )
        .bind(memberId, Date.parse(s.hourIso), s.input, s.steps, now)
        .run();
    }

    const auth = { authenticated: true, scope: "admin" as const, user: null, member: null };

    // 1. PST (UTC-8, tzOffsetMinutes = 480) -> period = "today" must ONLY count 12/10 PST (500k), NOT 12/09 PST (10M)!
    const pstToday = await buildBoardPayload({
      db,
      env,
      period: "today",
      tzOffsetMinutes: 480,
      auth,
      now,
    });
    const mToday = pstToday.members[0]!;
    const bar1209 = mToday.daily7d.find((d) => d.label === "12/09")!;
    const bar1210 = mToday.daily7d.find((d) => d.label === "12/10")!;
    const trend1210 = pstToday.trends.daily[pstToday.trends.daily.length - 1]!;

    expect(bar1209.tokens).toBe(10_000_000);
    expect(bar1210.tokens).toBe(500_000);
    expect(mToday.totalTokens).toBe(bar1210.tokens);
    expect(mToday.estUsd).toBe(bar1210.estUsd);
    expect(mToday.steps).toBe(bar1210.steps);
    expect(pstToday.summary.totalTokens).toBe(trend1210.tokens);
    expect(pstToday.summary.totalUsd).toBe(trend1210.estUsd);

    // 2. PST period = "7d" must match exact 7-day calendar window (12/04..12/10 = 12.5M), excluding 12/03 PST!
    const pst7d = await buildBoardPayload({
      db,
      env,
      period: "7d",
      tzOffsetMinutes: 480,
      auth,
      now,
    });
    const m7d = pst7d.members[0]!;
    const sum7dTokens = m7d.daily7d.reduce((acc, d) => acc + d.tokens, 0);
    const sum7dSteps = m7d.daily7d.reduce((acc, d) => acc + d.steps, 0);
    expect(m7d.totalTokens).toBe(12_500_000);
    expect(m7d.totalTokens).toBe(sum7dTokens);
    expect(m7d.steps).toBe(sum7dSteps);
    expect(pst7d.summary.totalTokens).toBe(pst7d.trends.weekly[pst7d.trends.weekly.length - 1]!.tokens);

    // 3. Same DB viewed in UTC+8 (tzOffsetMinutes = -480): 12/09 22:00Z is 12/10 06:00 CST, so today includes 10.5M!
    const cstToday = await buildBoardPayload({
      db,
      env,
      period: "today",
      tzOffsetMinutes: -480,
      auth,
      now,
    });
    const mCst = cstToday.members[0]!;
    const cstBar1210 = mCst.daily7d.find((d) => d.label === "12/10")!;
    expect(mCst.totalTokens).toBe(10_500_000);
    expect(mCst.totalTokens).toBe(cstBar1210.tokens);
    expect(mCst.estUsd).toBe(cstBar1210.estUsd);
  });
});

// --- Shared-pool drop attribution scenarios ---

const ADMIN_KEY = "secret_admin_key_123";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface TestMember {
  id: string;
  token: string;
  hash: string;
}

interface PoolShareView {
  memberName: string;
  attributedDropPct: number;
  removed?: boolean;
}

interface PoolView {
  pool: string;
  remainingPct: number | null;
  consumedPct: number | null;
  dropPct: number | null;
  partialCycle: boolean;
  baselineObservedAt: number | null;
  observedAt: number | null;
  reconciliationStatus: string;
  coveredMembers: number;
  memberCount: number;
  impliedTotalPoolUsd: number | null;
  memberShares: PoolShareView[];
}

interface BoardView {
  members: Array<{
    name: string;
    personalQuotaUsedPct: number;
    allocatedPct: number;
    isCustomQuota: boolean;
    customQuotaPct: number | null;
    weeklyPoolDropSharePct: number;
    weeklyPoolSource: string | null;
  }>;
  sharedQuota: {
    pools: PoolView[];
    reconciliationStatus: string;
    coveredMembers: number;
    memberCount: number;
    missingMembers: string[];
    missingDetails: Array<{
      memberId: string;
      memberName: string;
      devices: Array<{ tag: string; platform: string }>;
      lastSeenAt: number | null;
    }>;
  };
}

async function addMember(env: Env, name: string, email: string): Promise<TestMember> {
  const res = await app.request(
    "https://board.example.com/api/admin/members",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
      body: JSON.stringify({ name, role: "member", email }),
    },
    env,
  );
  expect(res.status).toBe(200);
  const j = (await res.json()) as { token: string; member: { id: string; expectedEmailHash: string } };
  return { id: j.member.id, token: j.token, hash: j.member.expectedEmailHash };
}

/** Gemini 4 Carbon input-only bucket worth `usd` dollars ($4 per 1M input tokens). */
function carbonBucket(hourMs: number, usd: number) {
  return {
    hourMs,
    source: "desktop",
    model: "gemini-4-carbon",
    inputTokens: Math.round(usd * 250_000),
    outputTokens: 0,
    cacheReadTokens: 0,
    thinkingTokens: 0,
    steps: 1,
    estUsd: usd,
  };
}

function weeklyQuota(observedAt: number, remainingFraction: number, resetAt: number, source = "agy-usage-cli") {
  return {
    source,
    observedAt,
    buckets: { "gemini-weekly": { remainingFraction, resetTime: new Date(resetAt).toISOString() } },
  };
}

async function syncAs(
  env: Env,
  m: TestMember,
  payload: {
    subscriptionQuota?: unknown;
    buckets?: unknown[];
    deviceId?: string;
    platform?: string;
    moreBatches?: boolean;
    emailHash?: string;
  },
): Promise<void> {
  const res = await app.request(
    "https://board.example.com/api/sync",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${m.token}` },
      body: JSON.stringify({
        schemaVersion: 1,
        syncMode: "delta",
        deviceId: payload.deviceId ?? `dev-${m.id}`,
        client: { kind: "cli", version: "0.1.3", ...(payload.platform ? { platform: payload.platform } : {}) },
        account: { emailHash: payload.emailHash ?? m.hash, source: "desktop-app-storage", status: "verified" },
        syncedAt: Date.now(),
        lookbackDays: 31,
        ...(payload.subscriptionQuota ? { subscriptionQuota: payload.subscriptionQuota } : {}),
        ...(payload.moreBatches ? { moreBatches: true } : {}),
        buckets: payload.buckets ?? [],
      }),
    },
    env,
  );
  expect(res.status).toBe(200);
}

async function boardFor(env: Env, m: TestMember): Promise<BoardView> {
  const res = await app.request(
    "https://board.example.com/api/board?period=7d",
    { headers: { Authorization: `Bearer ${m.token}` } },
    env,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as BoardView;
}

function poolOf(board: BoardView, id: string): PoolView {
  return board.sharedQuota.pools.find((p) => p.pool === id)!;
}

function shareOf(pool: PoolView, name: string): PoolShareView {
  return pool.memberShares.find((s) => s.memberName === name)!;
}

describe("shared-pool drop attribution", () => {
  it("only attributes usage up to the quota reading", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com");
    const bob = await addMember(env, "Bob", "bob@gmail.com");
    const now = Date.now();
    const readAt = now - 3 * HOUR;
    const readHour = Math.floor(readAt / HOUR) * HOUR;

    // Alice's agy reading says 10% used, all of it her own $1: $0.50 the hour before the reading
    // plus $0.50 inside the reading's own hour (kept, at most 1h of slack).
    await syncAs(env, alice, {
      subscriptionQuota: weeklyQuota(readAt, 0.9, now + 3 * DAY),
      buckets: [carbonBucket(readHour - HOUR, 0.5), carbonBucket(readHour, 0.5)],
    });
    // Bob (no agy CLI) spends $3 after the reading: not part of that 10% yet.
    await syncAs(env, bob, { buckets: [carbonBucket(Math.floor(now / HOUR) * HOUR, 3)] });

    const gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    expect(gw.remainingPct).toBe(90);
    expect(gw.observedAt).toBe(readAt);
    expect(shareOf(gw, "Alice").attributedDropPct).toBe(10);
    expect(shareOf(gw, "Bob").attributedDropPct).toBe(0);
    expect(gw.impliedTotalPoolUsd).toBeCloseTo(10, 2);
    expect(gw.reconciliationStatus).toBe("reconciled");
  });

  it("clears a member's pool that a later report leaves out instead of keeping it under the new time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
      const t0 = Math.floor(Date.now() / HOUR) * HOUR;
      const report = (observedAt: number, buckets: Record<string, unknown>) => ({
        source: "agy-usage-cli",
        observedAt,
        buckets,
      });
      vi.setSystemTime(t0);
      const alice = await addMember(env, "Alice", "alice@gmail.com");
      const bob = await addMember(env, "Bob", "bob@gmail.com");
      // An unused 5h pool is full and has no reset time
      await syncAs(env, alice, { subscriptionQuota: report(t0, { "3p-5h": { remainingFraction: 1 } }) });
      vi.setSystemTime(t0 + 5 * 60_000);
      const resetTime = new Date(t0 + 4 * HOUR).toISOString();
      await syncAs(env, bob, { subscriptionQuota: report(t0 + 5 * 60_000, { "3p-5h": { remainingFraction: 0.9, resetTime } }) });

      // Alice's next report could not read 3p-5h. Kept under this report's time, her old 100% with no
      // reset time would look like an early reset and wipe Bob's cycle.
      vi.setSystemTime(t0 + 30 * 60_000);
      await syncAs(env, alice, {
        subscriptionQuota: report(t0 + 30 * 60_000, { "gemini-weekly": { remainingFraction: 0.8, resetTime } }),
      });
      const tp5 = poolOf(await boardFor(env, alice), "3p-5h");
      expect(tp5).toMatchObject({ remainingPct: 90, observedAt: t0 + 5 * 60_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the time of the lowest reading when a newer report of the same cycle reads higher", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com");
    const bob = await addMember(env, "Bob", "bob@gmail.com");
    const carol = await addMember(env, "Carol", "carol@gmail.com");
    const now = Date.now();
    const readAt = now - 3 * HOUR;
    const resetAt = now + 3 * DAY;

    await syncAs(env, alice, {
      subscriptionQuota: weeklyQuota(readAt, 0.6, resetAt),
      buckets: [carbonBucket(Math.floor(readAt / HOUR) * HOUR - HOUR, 4)],
    });
    // Carol's newer report still says 70%: a stale view of the same cycle
    await syncAs(env, carol, { subscriptionQuota: weeklyQuota(now, 0.7, resetAt, "statusline") });
    await syncAs(env, bob, { buckets: [carbonBucket(Math.floor(now / HOUR) * HOUR, 3)] });

    const gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    expect(gw.remainingPct).toBe(60);
    expect(gw.observedAt).toBe(readAt);
    expect(shareOf(gw, "Alice").attributedDropPct).toBe(40);
    expect(shareOf(gw, "Bob").attributedDropPct).toBe(0);
    expect(gw.impliedTotalPoolUsd).toBeCloseTo(10, 2);
  });

  it("keeps a removed member's in-cycle usage in the pool total instead of re-assigning it", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com");
    const bob = await addMember(env, "Bob", "bob@gmail.com");
    const carol = await addMember(env, "Carol", "carol@gmail.com");
    const now = Date.now();
    const usedHour = Math.floor(now / HOUR) * HOUR - 2 * HOUR;

    await syncAs(env, carol, { buckets: [carbonBucket(usedHour, 3)] });
    await syncAs(env, bob, { buckets: [carbonBucket(usedHour, 0.5)] });
    await syncAs(env, alice, {
      subscriptionQuota: weeklyQuota(now, 0.6, now + 3 * DAY),
      buckets: [carbonBucket(usedHour, 0.5)],
    });

    const removeRes = await app.request(
      `https://board.example.com/api/admin/members/${carol.id}`,
      { method: "DELETE", headers: { "X-Admin-Key": ADMIN_KEY } },
      env,
    );
    expect(removeRes.status).toBe(200);

    const board = await boardFor(env, alice);
    expect(board.members.map((m) => m.name).sort()).toEqual(["Alice", "Bob"]);
    const gw = poolOf(board, "gemini-weekly");
    // Coverage and member counts only consider current members
    expect(gw.memberCount).toBe(2);
    expect(gw.coveredMembers).toBe(2);
    expect(gw.reconciliationStatus).toBe("reconciled");
    // Carol's $3 of the $4 still explains 30 of the 40 points
    expect(shareOf(gw, "Alice").attributedDropPct).toBe(5);
    expect(shareOf(gw, "Bob").attributedDropPct).toBe(5);
    expect(shareOf(gw, "Carol")).toMatchObject({ removed: true, attributedDropPct: 30 });
    expect(shareOf(gw, "Alice").removed).toBeUndefined();
    expect(gw.impliedTotalPoolUsd).toBeCloseTo(10, 2);
    // Allocations cover current members only: 50% each, Alice used 5 of her 50
    expect(board.members.find((m) => m.name === "Alice")!.personalQuotaUsedPct).toBe(10);
  });

  it("counts usage once when a removed member is added again and re-uploads it from the same device", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com");
    const carol = await addMember(env, "Carol", "carol@gmail.com");
    const now = Date.now();
    const usedHour = Math.floor(now / HOUR) * HOUR - 2 * HOUR;
    await syncAs(env, carol, { deviceId: "carol-mac-0001", buckets: [carbonBucket(usedHour, 3)] });

    expect((await adminCall(env, "DELETE", `/api/admin/members/${carol.id}`)).status).toBe(200);
    // Added again under a new id, her client uploads the same local history from the same device
    const carolAgain = await addMember(env, "Carol", "carol@gmail.com");
    await syncAs(env, carolAgain, { deviceId: "carol-mac-0001", buckets: [carbonBucket(usedHour, 3)] });
    await syncAs(env, alice, {
      subscriptionQuota: weeklyQuota(now, 0.6, now + 3 * DAY),
      buckets: [carbonBucket(usedHour, 1)],
    });

    const gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    // $3 + $1 explain the 40 points, with Carol's $3 counted once, under her current membership
    expect(gw.memberShares.map((s) => [s.memberName, s.attributedDropPct, s.removed ?? false])).toEqual([
      ["Carol", 30, false],
      ["Alice", 10, false],
    ]);
    expect(gw.impliedTotalPoolUsd).toBeCloseTo(10, 2);
  });
});

async function adminCall(env: Env, method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(
    `https://board.example.com${path}`,
    {
      method,
      headers: { "Content-Type": "application/json", "X-Admin-Key": ADMIN_KEY },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    env,
  );
}

async function errorOf(res: Response): Promise<string> {
  return ((await res.json()) as { error: string }).error;
}

describe("member quota allocation", () => {
  it("rejects pins that leave auto-split members less than 1% each, on add and on edit", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com"); // auto
    // Out-of-range pins are rejected on add, same as on edit (no silent clamping)
    expect((await adminCall(env, "POST", "/api/admin/members", { name: "Bob", quotaPct: 120 })).status).toBe(400);
    expect((await adminCall(env, "POST", "/api/admin/members", { name: "Bob", quotaPct: 0.5 })).status).toBe(400);
    expect((await adminCall(env, "POST", "/api/admin/members", { name: "Bob", quotaPct: 60 })).status).toBe(200);

    // 60 + 40 pinned would leave auto-split Alice 0%
    const tooMuch = await adminCall(env, "POST", "/api/admin/members", { name: "Carol", quotaPct: 40 });
    expect(tooMuch.status).toBe(400);
    expect(await errorOf(tooMuch)).toContain("最多 99%");
    const carolRes = await adminCall(env, "POST", "/api/admin/members", { name: "Carol", quotaPct: 39 });
    expect(carolRes.status).toBe(200);
    const carolId = ((await carolRes.json()) as { member: { id: string } }).member.id;

    let board = await boardFor(env, alice);
    const alloc = (name: string) => board.members.find((m) => m.name === name)!;
    expect(alloc("Alice")).toMatchObject({ allocatedPct: 1, isCustomQuota: false, customQuotaPct: null });
    expect(alloc("Carol")).toMatchObject({ allocatedPct: 39, isCustomQuota: true, customQuotaPct: 39 });

    // Raising a pin into Alice's last 1% is rejected; pinning Alice herself to that 1% is fine
    expect((await adminCall(env, "PATCH", `/api/admin/members/${carolId}`, { quotaPct: 40 })).status).toBe(400);
    expect((await adminCall(env, "PATCH", `/api/admin/members/${alice.id}`, { quotaPct: 1 })).status).toBe(200);

    // Pins now fill 100%: a new auto-split member would get nothing
    const dave = await adminCall(env, "POST", "/api/admin/members", { name: "Dave" });
    expect(dave.status).toBe(400);
    expect(await errorOf(dave)).toContain("1 名自动均分成员");
    // Switching a pin back to auto always fits
    expect((await adminCall(env, "PATCH", `/api/admin/members/${carolId}`, { quotaPct: null })).status).toBe(200);
    board = await boardFor(env, alice);
    expect(alloc("Carol")).toMatchObject({ allocatedPct: 39, isCustomQuota: false });
  });

  it("shows the saved pin of an over-allocated board and lets the admin shrink it step by step", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com");
    const bob = await addMember(env, "Bob", "bob@gmail.com");
    // Saved before totals were validated: 60 + 60
    await env.DB.prepare("UPDATE members SET quota_pct = 60").run();

    let board = await boardFor(env, alice);
    const alloc = (name: string) => board.members.find((m) => m.name === name)!;
    expect(alloc("Alice")).toMatchObject({ allocatedPct: 50, isCustomQuota: true, customQuotaPct: 60 });

    // Growing the overflow is rejected; edits that shrink it or leave the pin alone go through
    expect((await adminCall(env, "PATCH", `/api/admin/members/${alice.id}`, { quotaPct: 70 })).status).toBe(400);
    expect((await adminCall(env, "PATCH", `/api/admin/members/${alice.id}`, { quotaPct: 55 })).status).toBe(200);
    expect((await adminCall(env, "PATCH", `/api/admin/members/${bob.id}`, { name: "Bobby", quotaPct: 60 })).status).toBe(200);
    expect((await adminCall(env, "PATCH", `/api/admin/members/${bob.id}`, { quotaPct: 45 })).status).toBe(200);

    board = await boardFor(env, alice);
    expect(alloc("Alice")).toMatchObject({ allocatedPct: 55, customQuotaPct: 55 });
    expect(alloc("Bobby")).toMatchObject({ allocatedPct: 45, customQuotaPct: 45 });
  });
});

describe("personal weekly pool source", () => {
  it("names the weekly pool each member's estimate comes from", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com");
    const bob = await addMember(env, "Bob", "bob@gmail.com");
    await addMember(env, "Carol", "carol@gmail.com");
    const now = Date.now();
    const usedHour = Math.floor(now / HOUR) * HOUR - 2 * HOUR;
    const opusBucket = { ...carbonBucket(usedHour, 1), model: "claude-opus-5-5" };

    await syncAs(env, bob, { buckets: [opusBucket] });
    await syncAs(env, alice, {
      subscriptionQuota: {
        source: "agy-usage-cli",
        observedAt: now,
        buckets: {
          "gemini-weekly": { remainingFraction: 0.9, resetTime: new Date(now + 3 * DAY).toISOString() },
          "3p-weekly": { remainingFraction: 0.7, resetTime: new Date(now + 5 * DAY).toISOString() },
        },
      },
      buckets: [carbonBucket(usedHour, 1)],
    });

    const board = await boardFor(env, alice);
    const m = (name: string) => board.members.find((x) => x.name === name)!;
    expect(m("Alice")).toMatchObject({ weeklyPoolSource: "gemini-weekly", weeklyPoolDropSharePct: 10 });
    expect(m("Bob")).toMatchObject({ weeklyPoolSource: "3p-weekly", weeklyPoolDropSharePct: 30 });
    expect(m("Carol")).toMatchObject({ weeklyPoolSource: null, weeklyPoolDropSharePct: 0 });
  });
});

describe("cycles that began before trackingStartAt", () => {
  it("rounds a mid-hour tracking start up to the hour its first accepted bucket starts", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com");
    const bob = await addMember(env, "Bob", "bob@gmail.com");
    const now = Date.now();
    const thisHour = Math.floor(now / HOUR) * HOUR;
    const startHour = thisHour - 24 * HOUR;
    const res = await adminCall(env, "POST", "/api/admin/settings", { trackingStartAt: startHour + 30 * 60_000 });
    expect(((await res.json()) as { trackingStartAt: number }).trackingStartAt).toBe(startHour + HOUR);

    // The cycle began at :40, after the raw start but inside the hour whose bucket is rejected
    const weeklyReset = new Date(startHour + 40 * 60_000 + 7 * DAY).toISOString();
    const weekly = (observedAt: number, remainingFraction: number) => ({
      source: "agy-usage-cli",
      observedAt,
      buckets: { "gemini-weekly": { remainingFraction, resetTime: weeklyReset } },
    });
    const firstReadAt = thisHour - 20 * HOUR;
    await syncAs(env, alice, {
      subscriptionQuota: weekly(firstReadAt, 0.8),
      buckets: [carbonBucket(startHour, 2)], // rejected: its hour starts before the effective start
    });
    await syncAs(env, bob, {
      subscriptionQuota: weekly(now, 0.7),
      buckets: [carbonBucket(thisHour - 2 * HOUR, 1)],
    });

    const gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    // Only the drop since the first reading after the (rounded) start is Bob's
    expect(gw).toMatchObject({ consumedPct: 30, dropPct: 10, partialCycle: true, baselineObservedAt: firstReadAt });
    expect(shareOf(gw, "Bob").attributedDropPct).toBe(10);
  });

  it("attributes only the drop since the first reading after trackingStartAt, against usage from that reading on", async () => {
    const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
    const alice = await addMember(env, "Alice", "alice@gmail.com");
    const bob = await addMember(env, "Bob", "bob@gmail.com");
    const now = Date.now();
    const thisHour = Math.floor(now / HOUR) * HOUR;
    // Tracking began a day ago, inside a weekly cycle that started 4 days ago
    const trackingStartAt = thisHour - 24 * HOUR;
    expect((await adminCall(env, "POST", "/api/admin/settings", { trackingStartAt })).status).toBe(200);
    const weeklyReset = new Date(now + 3 * DAY).toISOString();
    const weekly = (observedAt: number, remainingFraction: number) => ({
      source: "agy-usage-cli",
      observedAt,
      buckets: { "gemini-weekly": { remainingFraction, resetTime: weeklyReset } },
    });
    const firstReadAt = now - 6 * HOUR;

    // Alice used $2 after tracking began but before the first reading; that drop is part of the baseline
    await syncAs(env, alice, {
      subscriptionQuota: weekly(firstReadAt, 0.6),
      buckets: [carbonBucket(trackingStartAt + HOUR, 2)],
    });
    let gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    expect(gw).toMatchObject({
      consumedPct: 40,
      dropPct: 0,
      partialCycle: true,
      baselineObservedAt: firstReadAt,
      reconciliationStatus: "idle",
    });

    // Bob then used $1; the weekly pool fell 60% -> 50%. The 5h window began after tracking start: full cycle.
    const bobReadAt = thisHour - 30 * 60_000;
    await syncAs(env, bob, {
      subscriptionQuota: {
        ...weekly(bobReadAt, 0.5),
        buckets: {
          "gemini-weekly": { remainingFraction: 0.5, resetTime: weeklyReset },
          "gemini-5h": { remainingFraction: 0.8, resetTime: new Date(bobReadAt + 4 * HOUR).toISOString() },
        },
      },
      buckets: [carbonBucket(Math.floor(bobReadAt / HOUR) * HOUR, 1)],
    });
    let board = await boardFor(env, alice);
    gw = poolOf(board, "gemini-weekly");
    expect(gw).toMatchObject({ consumedPct: 50, dropPct: 10, partialCycle: true, reconciliationStatus: "reconciled" });
    expect(shareOf(gw, "Bob").attributedDropPct).toBe(10);
    expect(shareOf(gw, "Alice").attributedDropPct).toBe(0);
    expect(gw.impliedTotalPoolUsd).toBeCloseTo(10, 2);
    const g5 = poolOf(board, "gemini-5h");
    expect(g5).toMatchObject({ consumedPct: 20, dropPct: 20, partialCycle: false, baselineObservedAt: null });
    expect(shareOf(g5, "Bob").attributedDropPct).toBe(20);

    // Saving other settings leaves the cycle alone
    expect((await adminCall(env, "POST", "/api/admin/settings", { boardTitle: "Family" })).status).toBe(200);
    expect(shareOf(poolOf(await boardFor(env, alice), "gemini-weekly"), "Bob").attributedDropPct).toBe(10);

    // Start moved past the baseline but not past Bob's reading: the board awaits a reading until the next
    // write, which makes Bob's reading (still the pool's lowest) the baseline
    expect((await adminCall(env, "POST", "/api/admin/settings", { trackingStartAt: thisHour - HOUR })).status).toBe(200);
    gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    expect(gw).toMatchObject({ dropPct: 0, partialCycle: true, baselineObservedAt: null, reconciliationStatus: "idle" });
    await syncAs(env, bob, { subscriptionQuota: weekly(Date.now(), 0.5) });
    gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    expect(gw).toMatchObject({ dropPct: 0, partialCycle: true, baselineObservedAt: bobReadAt, reconciliationStatus: "idle" });
    expect(shareOf(gw, "Bob").attributedDropPct).toBe(0);

    // Start moved past every reading (to this hour; starts take effect on full hours): nothing is
    // attributed until the next reading, which becomes the baseline even when the pool has not moved
    // (equal readings keep the earlier time, which here predates the start)
    expect((await adminCall(env, "POST", "/api/admin/settings", { trackingStartAt: thisHour })).status).toBe(200);
    gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    expect(gw).toMatchObject({ dropPct: 0, partialCycle: true, baselineObservedAt: null });
    const sameReadAt = Date.now();
    await syncAs(env, bob, { subscriptionQuota: weekly(sameReadAt, 0.5) });
    gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    expect(gw).toMatchObject({ consumedPct: 50, dropPct: 0, partialCycle: true, baselineObservedAt: sameReadAt });
    // The pool then drops: all of that drop is since the baseline
    await syncAs(env, alice, { subscriptionQuota: weekly(Date.now(), 0.45) });
    gw = poolOf(await boardFor(env, alice), "gemini-weekly");
    expect(gw).toMatchObject({ consumedPct: 55, dropPct: 5, partialCycle: true, baselineObservedAt: sameReadAt });
  });
});

describe("per-device sync coverage", () => {
  const MIN = 60_000;
  const otherAccount = "f".repeat(64);

  it("waits for each device a member used recently, counting one only after a sync that leaves none of its usage off the board", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
      const t0 = Math.floor(Date.now() / HOUR) * HOUR;
      vi.setSystemTime(t0 - 8 * DAY);
      const alice = await addMember(env, "Alice", "alice@gmail.com");
      const bob = await addMember(env, "Bob", "bob@gmail.com");
      // A laptop Alice stopped using 8 days ago
      await syncAs(env, alice, { deviceId: "alice-old-e5f6", platform: "Linux" });

      // Her Mac and Windows machines both last synced before Bob's reading
      vi.setSystemTime(t0);
      await syncAs(env, alice, { deviceId: "alice-mac-a1b2", platform: "macOS" });
      vi.setSystemTime(t0 + MIN);
      await syncAs(env, alice, { deviceId: "alice-win-c3d4", platform: "Windows" });
      vi.setSystemTime(t0 + 10 * MIN);
      await syncAs(env, bob, {
        subscriptionQuota: weeklyQuota(t0 + 10 * MIN, 0.9, t0 + 3 * DAY),
        buckets: [carbonBucket(t0, 1)],
      });
      let sq = (await boardFor(env, bob)).sharedQuota;
      expect(sq).toMatchObject({ reconciliationStatus: "pending_sync", coveredMembers: 1, memberCount: 2 });
      expect(sq.missingDetails).toEqual([
        {
          memberId: alice.id,
          memberName: "Alice",
          devices: [
            { tag: "#c3d4", platform: "Windows" },
            { tag: "#a1b2", platform: "macOS" },
          ],
          lastSeenAt: t0 + MIN,
        },
      ]);

      // The Mac syncs: only the Windows machine is still awaited
      vi.setSystemTime(t0 + 11 * MIN);
      await syncAs(env, alice, { deviceId: "alice-mac-a1b2", platform: "macOS" });
      sq = (await boardFor(env, bob)).sharedQuota;
      expect(sq.missingDetails).toEqual([
        {
          memberId: alice.id,
          memberName: "Alice",
          devices: [{ tag: "#c3d4", platform: "Windows" }],
          lastSeenAt: t0 + MIN,
        },
      ]);

      // Windows sends the first part of a split sync, then syncs logged into another account with usage
      // the board drops: neither counts
      await syncAs(env, alice, { deviceId: "alice-win-c3d4", platform: "Windows", moreBatches: true });
      sq = (await boardFor(env, bob)).sharedQuota;
      expect(sq.missingMembers).toEqual(["Alice"]);
      // A sync that does not count still shows the device as active
      expect(sq.missingDetails[0]?.lastSeenAt).toBe(t0 + 11 * MIN);
      await syncAs(env, alice, {
        deviceId: "alice-win-c3d4",
        platform: "Windows",
        emailHash: otherAccount,
        buckets: [carbonBucket(t0, 2)],
      });
      expect((await boardFor(env, bob)).sharedQuota.missingMembers).toEqual(["Alice"]);

      // Still logged into the other account, with nothing left to upload: the client reports a mismatch
      // only then, so Windows counts. Everyone is synced, and the retired laptop is not awaited
      await syncAs(env, alice, { deviceId: "alice-win-c3d4", platform: "Windows", emailHash: otherAccount });
      sq = (await boardFor(env, bob)).sharedQuota;
      expect(sq).toMatchObject({ reconciliationStatus: "reconciled", coveredMembers: 2, missingMembers: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still waits for a member whose devices all went quiet, and for one who never synced", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
      const t0 = Math.floor(Date.now() / HOUR) * HOUR;
      vi.setSystemTime(t0 - 8 * DAY);
      const bob = await addMember(env, "Bob", "bob@gmail.com");
      const dave = await addMember(env, "Dave", "dave@gmail.com");
      await syncAs(env, dave, { deviceId: "dave-old-0001", platform: "Linux" });
      vi.setSystemTime(t0);
      const carol = await addMember(env, "Carol", "carol@gmail.com");
      await syncAs(env, bob, {
        subscriptionQuota: weeklyQuota(t0, 0.9, t0 + 3 * DAY),
        buckets: [carbonBucket(t0 - HOUR, 1)],
      });
      let sq = (await boardFor(env, bob)).sharedQuota;
      expect(sq).toMatchObject({ reconciliationStatus: "pending_sync", coveredMembers: 1, memberCount: 3 });
      expect(sq.missingDetails).toEqual([
        { memberId: dave.id, memberName: "Dave", devices: [], lastSeenAt: t0 - 8 * DAY },
        { memberId: carol.id, memberName: "Carol", devices: [], lastSeenAt: null },
      ]);

      // Dave syncs from a new machine: his old one now counts as retired
      vi.setSystemTime(t0 + MIN);
      await syncAs(env, dave, { deviceId: "dave-new-0002", platform: "macOS" });
      sq = (await boardFor(env, bob)).sharedQuota;
      expect(sq).toMatchObject({ coveredMembers: 2, missingMembers: ["Carol"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a device only from the reading time on, with reading times capped at their arrival", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
      const t0 = Math.floor(Date.now() / HOUR) * HOUR;
      vi.setSystemTime(t0);
      const alice = await addMember(env, "Alice", "alice@gmail.com");
      const bob = await addMember(env, "Bob", "bob@gmail.com");
      await syncAs(env, alice, {});
      // Alice's next turn starts right after her sync and already shows in Bob's reading 30 s later
      vi.setSystemTime(t0 + 30_000);
      await syncAs(env, bob, { subscriptionQuota: weeklyQuota(t0 + 30_000, 0.9, t0 + 3 * DAY) });
      expect((await boardFor(env, bob)).sharedQuota.missingMembers).toEqual(["Alice"]);

      // Bob's clock runs 3 minutes ahead: his reading time is capped at its arrival, so his own sync
      // covers it, while Alice's sync a minute earlier does not
      vi.setSystemTime(t0 + MIN);
      await syncAs(env, alice, {});
      vi.setSystemTime(t0 + 2 * MIN);
      await syncAs(env, bob, { subscriptionQuota: weeklyQuota(t0 + 5 * MIN, 0.85, t0 + 3 * DAY) });
      const board = await boardFor(env, bob);
      expect(poolOf(board, "gemini-weekly").observedAt).toBe(t0 + 2 * MIN);
      expect(board.sharedQuota).toMatchObject({ coveredMembers: 1, missingMembers: ["Alice"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the reading time when a later reading shows the same value, and moves it on a 0.1 drop", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
      const t0 = Math.floor(Date.now() / HOUR) * HOUR;
      const resetAt = t0 + 3 * DAY;
      vi.setSystemTime(t0);
      const alice = await addMember(env, "Alice", "alice@gmail.com");
      const bob = await addMember(env, "Bob", "bob@gmail.com");
      await syncAs(env, alice, { subscriptionQuota: weeklyQuota(t0, 0.9, resetAt), buckets: [carbonBucket(t0, 1)] });
      vi.setSystemTime(t0 + 5 * MIN);
      await syncAs(env, bob, {});
      expect((await boardFor(env, bob)).sharedQuota.reconciliationStatus).toBe("reconciled");

      // Bob's next sync reads the pool again. He used none of it, so it still shows 90%: Alice has not
      // synced since, but none of her usage can be missing from the 10% drop.
      vi.setSystemTime(t0 + 20 * MIN);
      await syncAs(env, bob, { subscriptionQuota: weeklyQuota(t0 + 20 * MIN, 0.9, resetAt) });
      let board = await boardFor(env, bob);
      expect(poolOf(board, "gemini-weekly").observedAt).toBe(t0);
      // The board still reports when the latest reading arrived
      expect(board.sharedQuota).toMatchObject({ reconciliationStatus: "reconciled", observedAt: t0 + 20 * MIN });

      // 90.0 -> 89.9 is a new value (|90 - 89.9| computes to just under 0.1): everyone must sync after it
      vi.setSystemTime(t0 + 30 * MIN);
      await syncAs(env, bob, { subscriptionQuota: weeklyQuota(t0 + 30 * MIN, 0.899, resetAt) });
      board = await boardFor(env, bob);
      expect(poolOf(board, "gemini-weekly")).toMatchObject({ remainingPct: 89.9, observedAt: t0 + 30 * MIN });
      expect(board.sharedQuota).toMatchObject({ reconciliationStatus: "pending_sync", missingMembers: ["Alice"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("sums up from the weekly pool read last when both weekly pools wait for syncs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const env: Env = { DB: createMemoryD1(), ADMIN_KEY, BOARD_TITLE: "t" };
      const t0 = Math.floor(Date.now() / HOUR) * HOUR;
      vi.setSystemTime(t0);
      const alice = await addMember(env, "Alice", "alice@gmail.com");
      const bob = await addMember(env, "Bob", "bob@gmail.com");
      await addMember(env, "Carol", "carol@gmail.com");
      const weekly = (gemini: number | null, claude: number) => ({
        source: "agy-usage-cli",
        observedAt: Date.now(),
        buckets: {
          ...(gemini !== null
            ? { "gemini-weekly": { remainingFraction: gemini, resetTime: new Date(t0 + 3 * DAY).toISOString() } }
            : {}),
          "3p-weekly": { remainingFraction: claude, resetTime: new Date(t0 + 5 * DAY).toISOString() },
        },
      });
      await syncAs(env, bob, {
        subscriptionQuota: weekly(0.9, 0.9),
        buckets: [carbonBucket(t0, 1), { ...carbonBucket(t0, 1), model: "claude-opus-5-5" }],
      });
      vi.setSystemTime(t0 + 5 * MIN);
      await syncAs(env, alice, {});
      // A later report without the Gemini pool: Gemini keeps its t0 reading, which Alice's sync covers,
      // while the newer Claude reading still waits for her
      vi.setSystemTime(t0 + 10 * MIN);
      await syncAs(env, bob, { subscriptionQuota: weekly(null, 0.85) });

      const board = await boardFor(env, bob);
      expect(poolOf(board, "gemini-weekly")).toMatchObject({
        observedAt: t0,
        reconciliationStatus: "pending_sync",
        coveredMembers: 2,
      });
      expect(poolOf(board, "3p-weekly")).toMatchObject({
        observedAt: t0 + 10 * MIN,
        reconciliationStatus: "pending_sync",
        coveredMembers: 1,
      });
      expect(board.sharedQuota).toMatchObject({ coveredMembers: 1, missingMembers: ["Alice", "Carol"] });
    } finally {
      vi.useRealTimers();
    }
  });
});
