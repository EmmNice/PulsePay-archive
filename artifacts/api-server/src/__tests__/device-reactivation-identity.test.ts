/**
 * Device verification must not be completable without the password.
 *
 * THE FINDING
 * ─────────────────────────────────────────────────────────────────────────────
 * `POST /api/auth/reactivate` read the account to reactivate out of its own
 * request body:
 *
 *     const { userId, otp, deviceId } = req.body;
 *     const [user] = await db.select().from(users).where(eq(users.id, userId));
 *     const success = await completeReactivation(userId, otp.trim(), deviceId);
 *
 * There was no session check and no other proof of identity anywhere in the
 * handler. A user id is an identifier, not a secret — the 202 REQUIRES_REACTIVATION
 * response hands it out, and it appears elsewhere in the API — so the only thing
 * standing between a stranger and the account was the six-digit code. On success
 * the handler logs the caller in, rebinds the account to the caller's device and
 * deletes every other session, which is a complete takeover.
 *
 * The practical attack needed no password at all: anyone who could read the
 * customer's mailbox (a stale session on a shared machine, a forwarding rule, a
 * breached webmail password) could take the six digits from the email and post
 * them here. The whole point of this second factor is that it sits ON TOP of the
 * password; instead it had replaced it. This is the same mistake the admin OTP
 * routes made — see admin-auth-hardening.test.ts — in a customer-facing flow.
 *
 * The five-attempt cap in device-auth.ts did not compensate: every fresh login
 * mints a new code and resets the counter, so a stranger who can make the victim
 * log in repeatedly (or who simply waits for it) gets five fresh guesses each time,
 * and burning the code is itself a denial of service against the real owner.
 *
 * THE FIX THESE TESTS PIN
 * The password branch of /api/auth/login records the subject in the session; the
 * reactivate route reads it from there and never from the body.
 */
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
    // The attacker's request: correct user id, correct code, no password ever
    // presented. Before the fix the user id came from the body and this succeeded.
    expect(resolveReactivationSubject(undefined, NOW)).toEqual({
      userId: null,
      reason: "absent",
    });
    expect(resolveReactivationSubject({}, NOW)).toEqual({ userId: null, reason: "absent" });
  });

  it("refuses a session that was never through the reactivation branch", () => {
    // An ordinary logged-in session is not a licence to rebind somebody's device.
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
    // device-auth.ts gives the emailed code five minutes. The window here is
    // longer on purpose: an expired code should produce "request a new one",
    // not an unexplained 401 halfway through the flow.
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
    // and the DB lookup / OTP check use that subject, not anything from the body
    expect(body).toContain("const userId = subject.userId");
  });

  it("answers 401 with a code the clients can act on, not a 400", () => {
    // 400 read as "wrong code, try again". This is "you have not logged in",
    // and both clients need to send the customer back to the password screen.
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
    // The marker is written to a session belonging to a caller who is not yet
    // logged in. Promoting that same session id afterwards is session fixation.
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
    // Without this the cookie may never reach the client and the customer gets a
    // 401 on the next step with no way forward.
    expect(window).toContain("saveSession(req)");
    expect(window).toContain("res.status(503)");
  });
});
