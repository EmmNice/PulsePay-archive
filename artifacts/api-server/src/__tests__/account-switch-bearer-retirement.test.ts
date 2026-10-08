/*
 * A handset that signed in to a new account kept authenticating as the OLD one.
 *
 * The app still held the old account's bearer pair. `bearerSessionShim` prefers the bearer
 * token over the cookie, so the new account's cookie was overridden; and when the old
 * session had gone, `/api/auth/refresh` found the new account's session "not reusable",
 * destroyed it and rebuilt one for the old account. These tests pin the two server-side
 * defences: a sign-in retires another account's family it arrives carrying, and a refresh
 * never replaces a session that belongs to someone else.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import session from "express-session";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "s".repeat(48);

const revoked: Array<{ familyId: string; reason: string }> = [];
const rotation = { userId: "user-A", familyId: "fam-A" };

vi.mock("../refreshTokenStore.js", () => ({
  bindFamilySession: vi.fn(async () => {}),
  createRefreshFamily: vi.fn(),
  destroySessionRow: vi.fn(async () => {}),
  revokeFamiliesForSession: vi.fn(async () => {}),
  revokeFamily: vi.fn(async (familyId: string, reason: string) => {
    revoked.push({ familyId, reason });
  }),
  rotateRefreshToken: vi.fn(async () => ({
    ok: true,
    userId: rotation.userId,
    familyId: rotation.familyId,
    token: "rotated",
    expiresAt: new Date(Date.now() + 86_400_000),
    previousSessionId: "sid-A-old",
    lastUsedAt: null,
    deviceId: null,
    clientKind: "mobile",
  })),
}));

vi.mock("../db.js", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: async () => [{ id: rotation.userId, isSuspended: false }],
  };
  return { db: chain, pool: {} };
});

const { foreignBearerFamily } = await import("../bearerSession.js");
const { issueAccessToken, ACCESS_TOKEN_TTL_MS } = await import("../bearerTokens.js");
const { registerBearerAuthRoutes } = await import("../bearerAuthRoutes.js");
const { USER_SESSION_COOKIE } = await import("../integrations/auth/oidcAuth.js");
const { signSessionId } = await import("../bearerSession.js");

const SECRET = process.env.SESSION_SECRET!;

function token(userId: string, familyId: string, now = Date.now()): string {
  const issued = issueAccessToken({ userId, sessionId: `sid-${userId}`, familyId }, now);
  if (!issued) throw new Error("could not mint an access token");
  return issued.token;
}

describe("foreignBearerFamily", () => {
  it("names the family when the sign-in carries another account's token", () => {
    expect(foreignBearerFamily(`Bearer ${token("user-A", "fam-A")}`, "user-B")).toBe("fam-A");
  });

  it("leaves the signing-in account's own family alone", () => {
    expect(foreignBearerFamily(`Bearer ${token("user-B", "fam-B")}`, "user-B")).toBeNull();
  });

  it("still names it when the token has expired — that is how a stale pair usually arrives", () => {
    const longAgo = Date.now() - 10 * ACCESS_TOKEN_TTL_MS;
    expect(foreignBearerFamily(`Bearer ${token("user-A", "fam-A", longAgo)}`, "user-B")).toBe("fam-A");
  });

  it("ignores a token whose signature does not verify, so nobody can name a family they never held", () => {
    const forged = token("user-A", "fam-A").replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    expect(foreignBearerFamily(`Bearer ${forged}`, "user-B")).toBeNull();
  });

  it("ignores a missing or malformed header", () => {
    for (const header of [undefined, "", "Basic abc", "Bearer", "Bearer not.a.token", ["x"], 42]) {
      expect(foreignBearerFamily(header, "user-B")).toBeNull();
    }
  });
});

describe("every sign-in path retires another account's family after its session is saved", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");

  for (const endpoint of [
    "/api/auth/verify-otp",
    "/api/auth/test-verify",
    "/api/auth/login",
    "/api/auth/biometric/login",
    "/api/auth/reactivate",
  ]) {
    it(endpoint, () => {
      const start = src.indexOf(`app.post("${endpoint}"`);
      expect(start, endpoint).toBeGreaterThan(-1);
      const next = src.indexOf("app.post(", start + 10);
      const route = src.slice(start, next === -1 ? undefined : next);
      const assigned = route.indexOf("req.session.userId =");
      const retired = route.indexOf(`retireForeignBearerFamily(req, `);
      expect(assigned, endpoint).toBeGreaterThan(-1);
      expect(retired, endpoint).toBeGreaterThan(assigned);
      expect(route.slice(retired - 10, retired)).toContain("await");
      expect(route).toContain(`"${endpoint}");`);
    });
  }

  it("no session is assigned a user anywhere it is not covered", () => {
    expect(src.match(/req\.session\.userId =/g)?.length).toBe(5);
  });
});

describe("POST /api/auth/refresh with another account's refresh token", () => {
  const store = new session.MemoryStore();
  let server: Server;
  let base: string;

  function seed(sid: string, data: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) =>
      store.set(
        sid,
        {
          cookie: { originalMaxAge: 86_400_000, expires: new Date(Date.now() + 86_400_000), httpOnly: true, path: "/" },
          ...data,
        } as never,
        (err) => (err ? reject(err) : resolve()),
      ),
    );
  }
  function read(sid: string): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => store.get(sid, (_e, s) => resolve((s as never) ?? null)));
  }
  const cookieFor = (sid: string) => `${USER_SESSION_COOKIE}=${encodeURIComponent(signSessionId(sid, SECRET))}`;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use(session({ name: USER_SESSION_COOKIE, secret: SECRET, store, resave: false, saveUninitialized: false }));
    registerBearerAuthRoutes(app);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    revoked.length = 0;
    rotation.userId = "user-A";
    rotation.familyId = "fam-A";
  });

  it("refuses, revokes the leftover family, and leaves the new account's session untouched", async () => {
    await seed("sid-B", { userId: "user-B" });
    const res = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieFor("sid-B") },
      body: JSON.stringify({ refreshToken: "account-A-refresh" }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code?: string }).code).toBe("SESSION_REVOKED");
    expect(revoked).toEqual([{ familyId: "fam-A", reason: "other_account_signed_in" }]);
    expect((await read("sid-B"))?.userId).toBe("user-B");
    expect(res.headers.get("set-cookie") ?? "").not.toContain(USER_SESSION_COOKIE);
  });

  it("still refreshes normally for the account the session belongs to", async () => {
    rotation.userId = "user-B";
    rotation.familyId = "fam-B";
    await seed("sid-B2", { userId: "user-B" });
    const res = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieFor("sid-B2") },
      body: JSON.stringify({ refreshToken: "account-B-refresh" }),
    });
    expect(res.status).toBe(200);
    expect(revoked).toEqual([]);
  });

  it("still rebuilds a session when the request carries none (cold start on a token alone)", async () => {
    const res = await fetch(`${base}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken: "account-A-refresh" }),
    });
    expect(res.status).toBe(200);
    expect(revoked).toEqual([]);
  });
});


describe("cookie-only account switching", () => {
  it("captures the pre-regeneration cookie principal and revokes all families for its SID", () => {
    const source = readFileSync(join(__dirname, "../localAuth.ts"), "utf8");
    expect(source).toContain("req.__previousAuthSession");
    expect(source).toContain('revokeFamiliesForSession(retirementSessionId, "other_account_signed_in")');
    expect(source).toContain("Could not complete account switch securely");
    expect(source).toContain("previous.userId !== userId");
  });
});


describe("pending cookie-family retirement", () => {
  it("persists the old SID, blocks every authenticated path, and retries it on the next sign-in", () => {
    const source = readFileSync(join(__dirname, "../localAuth.ts"), "utf8");
    const routes = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");
    expect(source).toContain("pendingRetirementSessionId = retirementSessionId");
    expect(source).toContain("Could not persist account-switch retirement");
    expect(source).toContain("previous?.pendingRetirementSessionId");
    expect(source).toContain("req.session?.pendingRetirementSessionId");
    expect(routes).toContain("req.session?.pendingRetirementSessionId");
  });
});
