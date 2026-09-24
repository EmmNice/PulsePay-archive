import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import session from "express-session";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "node:http";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "s".repeat(48);

const { bearerSessionShim, signSessionId, withSessionCookie, seedRebuiltSession, respondUnauthorized } =
  await import("../bearerSession.js");
const { issueAccessToken } = await import("../bearerTokens.js");
const { inactivityCheck, requireRecentActivity, STEP_UP_IDLE_MS } = await import("../security.js");
const { USER_SESSION_COOKIE } = await import("../integrations/auth/oidcAuth.js");

const SECRET = process.env.SESSION_SECRET!;
const store = new session.MemoryStore();

let server: Server;
let base: string;

function seedStoredSession(sid: string, data: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    store.set(
      sid,
      {
        cookie: {
          originalMaxAge: 30 * 24 * 60 * 60 * 1000,
          expires: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          httpOnly: true,
          path: "/",
        },
        ...data,
      } as never,
      (err) => (err ? reject(err) : resolve()),
    );
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());

  app.use(bearerSessionShim);
  app.use(
    session({
      name: USER_SESSION_COOKIE,
      secret: SECRET,
      store,
      resave: false,
      saveUninitialized: false,
      rolling: true,
    }),
  );
  app.use(inactivityCheck);

  app.get("/whoami", (req, res) => {
    const sess = req.session as unknown as Record<string, unknown>;
    res.json({ userId: sess.userId ?? null, sid: req.session.id, clientKind: sess.clientKind ?? null });
  });

  app.post("/pay", requireRecentActivity, (_req, res) => res.json({ paid: true }));

  app.get("/needs-auth", (req, res) => {
    const sess = req.session as unknown as Record<string, unknown>;
    if (!sess.userId) {
      respondUnauthorized(req, res);
      return;
    }
    res.json({ ok: true });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

function bearer(sid: string, userId = "user-1", familyId = "fam-1"): string {
  const issued = issueAccessToken({ userId, sessionId: sid, familyId });
  if (!issued) throw new Error("could not mint an access token");
  return issued.token;
}

describe("a verified bearer token hydrates the session it names", () => {
  it("resolves the same session a cookie would have, from the Authorization header alone", async () => {
    await seedStoredSession("sid-hydrate", { userId: "user-1" });

    const response = await fetch(`${base}/whoami`, {
      headers: { Authorization: `Bearer ${bearer("sid-hydrate")}` },
    });
    const body = await readJson(response);

    expect(body.sid).toBe("sid-hydrate");
    expect(body.userId).toBe("user-1");
  });

  it("needs no cookie at all — the header is sufficient", async () => {
    await seedStoredSession("sid-nocookie", { userId: "user-2" });
    const response = await fetch(`${base}/whoami`, {
      headers: { Authorization: `Bearer ${bearer("sid-nocookie", "user-2")}` },
    });
    expect((await readJson(response)).userId).toBe("user-2");
  });

  it("cannot invent a session: a token naming an absent session authenticates nobody", async () => {
    const response = await fetch(`${base}/whoami`, {
      headers: { Authorization: `Bearer ${bearer("sid-does-not-exist")}` },
    });
    const body = await readJson(response);
    expect(body.userId).toBeNull();
    expect(body.sid).not.toBe("sid-does-not-exist");
  });

  it("cannot be pointed at somebody else's session by editing the token", async () => {
    await seedStoredSession("sid-victim", { userId: "victim" });

    const token = bearer("sid-attacker");
    const parts = token.split(".");
    parts[2] = Buffer.from("sid-victim", "utf8").toString("base64url");

    const response = await fetch(`${base}/whoami`, {
      headers: { Authorization: `Bearer ${parts.join(".")}` },
    });
    const body = await readJson(response);
    expect(body.userId).toBeNull();
    expect(body.sid).not.toBe("sid-victim");
  });

  it("ignores an expired token rather than hydrating from it", async () => {
    await seedStoredSession("sid-expired", { userId: "user-1" });
    const issued = issueAccessToken(
      { userId: "user-1", sessionId: "sid-expired", familyId: "fam-1" },
      Date.now() - 60 * 60 * 1000,
    )!;
    const response = await fetch(`${base}/whoami`, {
      headers: { Authorization: `Bearer ${issued.token}` },
    });
    expect((await readJson(response)).userId).toBeNull();
  });
});

describe("the step-up gate cannot fail open for a bearer request", () => {
  it("refuses a payment on a bearer session that has been idle too long", async () => {
    await seedStoredSession("sid-stale", {
      userId: "user-1",
      lastUserActivity: Date.now() - (STEP_UP_IDLE_MS + 5 * 60 * 1000),
    });

    const response = await fetch(`${base}/pay`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer("sid-stale")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ amount: 100 }),
    });

    expect(response.status).toBe(401);
    expect((await readJson(response)).code).toBe("STEP_UP_REQUIRED");
  });

  it("allows a payment on a bearer session that has just been active", async () => {
    await seedStoredSession("sid-fresh", {
      userId: "user-1",
      lastUserActivity: Date.now() - 1000,
    });

    const response = await fetch(`${base}/pay`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer("sid-fresh")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ amount: 100 }),
    });

    expect(response.status).toBe(200);
    expect((await readJson(response)).paid).toBe(true);
  });

  it("accepts a recent PIN verification as satisfying the step-up, as it does for cookies", async () => {
    await seedStoredSession("sid-steppedup", {
      userId: "user-1",
      lastUserActivity: Date.now() - (STEP_UP_IDLE_MS + 5 * 60 * 1000),
      stepUpVerifiedAt: Date.now() - 1000,
    });

    const response = await fetch(`${base}/pay`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer("sid-steppedup")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ amount: 100 }),
    });
    expect(response.status).toBe(200);
  });

  it("documents the fail-open this design exists to avoid", async () => {
    const response = await fetch(`${base}/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 100 }),
    });
    expect(response.status).toBe(200);
  });
});

describe("the cookie path is untouched", () => {
  it("still authenticates from a properly signed cookie, with no bearer token present", async () => {
    await seedStoredSession("sid-cookie", { userId: "cookie-user" });
    const cookie = `${USER_SESSION_COOKIE}=${encodeURIComponent(signSessionId("sid-cookie", SECRET))}`;

    const response = await fetch(`${base}/whoami`, { headers: { Cookie: cookie } });
    const body = await readJson(response);
    expect(body.sid).toBe("sid-cookie");
    expect(body.userId).toBe("cookie-user");
  });

  it("answers a plain 401 with no code when no bearer token was involved", async () => {
    const response = await fetch(`${base}/needs-auth`);
    expect(response.status).toBe(401);
    expect(await readJson(response)).toEqual({ message: "Unauthorized" });
  });

  it("serves the request from the cookie when the bearer token has expired", async () => {
    await seedStoredSession("sid-both", { userId: "both-user" });
    const expired = issueAccessToken(
      { userId: "both-user", sessionId: "sid-both", familyId: "fam-1" },
      Date.now() - 60 * 60 * 1000,
    )!;

    const response = await fetch(`${base}/whoami`, {
      headers: {
        Cookie: `${USER_SESSION_COOKIE}=${encodeURIComponent(signSessionId("sid-both", SECRET))}`,
        Authorization: `Bearer ${expired.token}`,
      },
    });
    const body = await readJson(response);
    expect(body.sid).toBe("sid-both");
    expect(body.userId).toBe("both-user");
  });

  it("prefers the bearer token when both are present and valid", async () => {
    await seedStoredSession("sid-a", { userId: "user-a" });
    await seedStoredSession("sid-b", { userId: "user-b" });

    const response = await fetch(`${base}/whoami`, {
      headers: {
        Cookie: `${USER_SESSION_COOKIE}=${encodeURIComponent(signSessionId("sid-a", SECRET))}`,
        Authorization: `Bearer ${bearer("sid-b", "user-b")}`,
      },
    });
    const body = await readJson(response);
    expect(body.sid).toBe("sid-b");
    expect(body.userId).toBe("user-b");
  });
});

describe("the 401 tells the client what to do", () => {
  it("reports an expired token so the app refreshes instead of signing out", async () => {
    const expired = issueAccessToken(
      { userId: "user-1", sessionId: "sid-nothere", familyId: "fam-1" },
      Date.now() - 60 * 60 * 1000,
    )!;
    const response = await fetch(`${base}/needs-auth`, {
      headers: { Authorization: `Bearer ${expired.token}` },
    });
    expect(response.status).toBe(401);
    expect((await readJson(response)).code).toBe("ACCESS_TOKEN_EXPIRED");
  });

  it("reports a bad token distinctly from an expired one", async () => {
    const response = await fetch(`${base}/needs-auth`, {
      headers: { Authorization: "Bearer total-nonsense" },
    });
    expect(response.status).toBe(401);
    expect((await readJson(response)).code).toBe("ACCESS_TOKEN_INVALID");
  });

  it("reports a dead session for a good token naming a session that is gone", async () => {
    const response = await fetch(`${base}/needs-auth`, {
      headers: { Authorization: `Bearer ${bearer("sid-evicted")}` },
    });
    expect(response.status).toBe(401);
    expect((await readJson(response)).code).toBe("SESSION_REVOKED");
  });
});

describe("withSessionCookie", () => {
  it("adds the session cookie when the header is empty", () => {
    expect(withSessionCookie(undefined, "s:abc.sig")).toBe(
      `${USER_SESSION_COOKIE}=${encodeURIComponent("s:abc.sig")}`,
    );
  });

  it("keeps other cookies, including the admin capability cookie", () => {
    const result = withSessionCookie("pulse_admin_session=xyz; theme=dark", "s:abc.sig");
    expect(result).toContain("pulse_admin_session=xyz");
    expect(result).toContain("theme=dark");
    expect(result).toContain(`${USER_SESSION_COOKIE}=`);
  });

  it("replaces an existing session cookie rather than appending a second", () => {
    const result = withSessionCookie(`${USER_SESSION_COOKIE}=old; theme=dark`, "s:new.sig");
    expect(result).toContain("theme=dark");
    expect(result).not.toContain(`${USER_SESSION_COOKIE}=old`);
    expect(result.match(new RegExp(`${USER_SESSION_COOKIE}=`, "g"))).toHaveLength(1);
  });
});

describe("seedRebuiltSession", () => {
  it("carries activity forward so a refresh cannot launder staleness past the step-up", () => {
    const lastUsed = new Date(Date.now() - 60 * 60 * 1000);
    const sess: Record<string, unknown> = {};

    seedRebuiltSession(sess, { userId: "user-1", lastUsedAt: lastUsed, clientKind: "mobile" });

    expect(sess.userId).toBe("user-1");
    expect(sess.previousActivityAt).toBe(lastUsed.getTime());
    expect(sess.lastUserActivity).toBe(lastUsed.getTime());
  });

  it("pins the client kind from the family record, not from a request header", () => {
    const sess: Record<string, unknown> = {};
    seedRebuiltSession(sess, { userId: "u", lastUsedAt: null, clientKind: "mobile" });
    expect(sess.clientKind).toBe("mobile");
  });

  it("ignores a client kind it does not recognise", () => {
    const sess: Record<string, unknown> = {};
    seedRebuiltSession(sess, { userId: "u", lastUsedAt: null, clientKind: "wat" });
    expect(sess.clientKind).toBeUndefined();
  });

  it("leaves the activity stamps unset when the family has no recorded use", () => {
    const sess: Record<string, unknown> = {};
    seedRebuiltSession(sess, { userId: "u", lastUsedAt: null, clientKind: null });
    expect(sess.previousActivityAt).toBeUndefined();
  });
});

describe("wiring: the shim must run before the session middleware", () => {
  const appSource = readFileSync(join(import.meta.dirname, "..", "app.ts"), "utf8");

  it("mounts the shim in app.ts", () => {
    expect(appSource).toContain("app.use(bearerSessionShim)");
  });

  it("mounts it before registerRoutes, which is what installs the session middleware", () => {
    const shimAt = appSource.indexOf("app.use(bearerSessionShim)");
    const routesAt = appSource.indexOf("await registerRoutes(");
    expect(shimAt).toBeGreaterThan(-1);
    expect(routesAt).toBeGreaterThan(-1);
    expect(shimAt).toBeLessThan(routesAt);
  });

  it("mounts it next to the cookie shim it is modelled on", () => {
    const legacyAt = appSource.indexOf("app.use(legacySessionCookieShim)");
    const shimAt = appSource.indexOf("app.use(bearerSessionShim)");
    expect(legacyAt).toBeGreaterThan(-1);
    expect(shimAt).toBeGreaterThan(legacyAt);
    expect(shimAt - legacyAt).toBeLessThan(1200);
  });

  it("registers the refresh-token migration at boot", () => {
    expect(appSource).toContain("runRefreshTokensMigration()");
  });
});

describe("wiring: both auth resolvers answer through respondUnauthorized", () => {
  it("routes.ts does not answer a bare 401 of its own", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
    const resolver = source.slice(
      source.indexOf("const isAuthenticated = async"),
      source.indexOf("const getUserId ="),
    );
    expect(resolver).toContain("respondUnauthorized(req, res)");
    expect(resolver).not.toContain('res.status(401).json({ message: "Unauthorized" })');
  });

  it("localAuth.ts does not answer a bare 401 of its own", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");
    const resolver = source.slice(source.indexOf("export const isLocalAuthenticated"));
    expect(resolver).toContain("respondUnauthorized(req, res)");
    expect(resolver).not.toContain('res.status(401).json({ message: "Unauthorized" })');
  });

  it("logout revokes the refresh family, or signing out on a phone is cosmetic", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "localAuth.ts"), "utf8");
    const logout = source.slice(
      source.indexOf('app.post("/api/auth/logout"'),
      source.indexOf('app.post("/api/auth/verify-password"'),
    );
    expect(logout).toContain("revokeFamiliesForSession(");
  });
});
