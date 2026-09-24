import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const { resolveReactivationSubject, REACTIVATION_CHALLENGE_TTL_MS } = await import(
  "../localAuth.js"
);

const NOW = 1_760_000_000_000;

describe("resolveReactivationSubject", () => {
  it("names the account only when the password step wrote the marker", () => {
    const subject = resolveReactivationSubject(
      { pendingReactivation: { userId: "user-1", startedAt: NOW } },
      NOW + 1_000,
    );
    expect(subject.userId).toBe("user-1");
  });

  it("refuses a caller with no session at all — the original attack", () => {
    expect(resolveReactivationSubject(undefined, NOW)).toEqual({
      userId: null,
      reason: "absent",
    });
    expect(resolveReactivationSubject({}, NOW)).toEqual({ userId: null, reason: "absent" });
  });

  it("refuses a session that was never through the reactivation branch", () => {
    expect(resolveReactivationSubject({ userId: "user-1" } as any, NOW).userId).toBeNull();
  });

  it("refuses a malformed or empty marker rather than trusting part of it", () => {
    for (const pendingReactivation of [
      null,
      "user-1",
      { userId: "" },
      { userId: "   ", startedAt: NOW },
      { userId: "user-1" },
      { userId: "user-1", startedAt: 0 },
      { userId: "user-1", startedAt: "soon" },
      { userId: 42, startedAt: NOW },
    ]) {
      expect(
        resolveReactivationSubject({ pendingReactivation } as any, NOW).userId,
        JSON.stringify(pendingReactivation),
      ).toBeNull();
    }
  });

  it("expires the marker, so a password check does not stay valid indefinitely", () => {
    const session = { pendingReactivation: { userId: "user-1", startedAt: NOW } };
    expect(resolveReactivationSubject(session, NOW + REACTIVATION_CHALLENGE_TTL_MS - 1).userId).toBe(
      "user-1",
    );
    expect(resolveReactivationSubject(session, NOW + REACTIVATION_CHALLENGE_TTL_MS)).toEqual({
      userId: null,
      reason: "expired",
    });
  });

  it("outlives the code itself, so the customer is told to log in again", () => {
    expect(REACTIVATION_CHALLENGE_TTL_MS).toBeGreaterThan(5 * 60 * 1000);
  });

  it("rejects a marker dated in the future instead of treating it as fresh", () => {
    expect(
      resolveReactivationSubject(
        { pendingReactivation: { userId: "user-1", startedAt: NOW + 60_000 } },
        NOW,
      ),
    ).toEqual({ userId: null, reason: "expired" });
  });
});

describe("the reactivate route", () => {
  const auth = read("localAuth.ts");
  const handler = auth.slice(auth.indexOf('app.post("/api/auth/reactivate"'));
  const body = handler.slice(0, handler.indexOf("\n  });"));

  it("no longer destructures a user id out of the request body", () => {
    expect(body).not.toContain("const { userId, otp, deviceId } = req.body");
  });

  it("takes its subject from the session", () => {
    expect(body).toContain("resolveReactivationSubject(req.session)");
    expect(body).toContain("const userId = subject.userId");
  });

  it("answers 401 with a code the clients can act on, not a 400", () => {
    expect(body).toContain('code: "REACTIVATION_NOT_STARTED"');
    expect(body).toContain("res.status(401)");
  });

  it("audits an attempt that arrives with no proven password step", () => {
    expect(body).toContain('logSecurityEvent("unauthorized_access"');
    expect(body).toContain('severity: "high"');
  });

  it("still fails closed if a client sends a user id that is not its own", () => {
    expect(body).toContain("req.body.userId !== userId");
  });

  it("issues a new session id before promoting the session", () => {
    const regenerateAt = body.indexOf("regenerateSession(req)");
    const promoteAt = body.indexOf("req.session.userId = user.id");
    expect(regenerateAt).toBeGreaterThan(-1);
    expect(promoteAt).toBeGreaterThan(regenerateAt);
  });
});

describe("only the password path can start a reactivation", () => {
  const auth = read("localAuth.ts");

  it("writes the marker exactly once, inside the login handler", () => {
    const writes = auth.match(/session\.pendingReactivation = /g) ?? [];
    expect(writes).toHaveLength(1);

    const loginAt = auth.indexOf('app.post("/api/auth/login"');
    const reactivateAt = auth.indexOf('app.post("/api/auth/reactivate"');
    const writeAt = auth.indexOf("session.pendingReactivation = ");
    expect(writeAt).toBeGreaterThan(loginAt);
    expect(writeAt).toBeLessThan(reactivateAt);
  });

  it("persists the marker before answering 202, or fails the login", () => {
    const loginAt = auth.indexOf('app.post("/api/auth/login"');
    const writeAt = auth.indexOf("session.pendingReactivation = ", loginAt);
    const window = auth.slice(writeAt, auth.indexOf('code: "REQUIRES_REACTIVATION"', writeAt));
    expect(window).toContain("saveSession(req)");
    expect(window).toContain("res.status(503)");
  });
});
