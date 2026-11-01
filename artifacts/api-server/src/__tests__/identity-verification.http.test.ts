import type { AddressInfo } from "node:net";

import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createIdentityTestDb, truncateIdentity } from "../identity/__tests__/pgliteHarness";

/*
 * The central identity-verification service (identity/verification.ts + verificationRoutes.ts):
 * automatic, risk-based face checks, over a real socket on PGlite. bytID is a double with the real
 * response shapes, so every PulsePay rule (binding, single use, attempts, escalation) is the real code.
 */

const { client, db: testDb } = await createIdentityTestDb();
vi.mock("../db", () => ({ get db() { return testDb; }, pool: { query: (q: string, p?: unknown[]) => client.query(q, p as any[]) } }));
const events: Array<{ type: string; details?: string }> = [];
vi.mock("../securityTelemetry", async (orig) => ({
  ...(await orig<any>()),
  logSecurityEvent: async (type: string, o: any) => { events.push({ type, details: o?.details }); },
  getClientIp: () => "127.0.0.1",
}));

const bx = { sessions: new Map<string, any>(), next: { status: "verified", face: "matched", score: 92, duplicate: "clear" }, matches: 0 };
vi.mock("../identity/providers/bytid.js", () => {
  class BytidError extends Error { constructor(readonly code: string, m: string, readonly httpStatus: number) { super(m); } }
  return {
    BytidError,
    isBytidConfigured: () => process.env.TEST_BYTID_OFF !== "1",
    bytidMatchThreshold: () => 80,
    bytid: {
      createLivenessSession: async (o: any) => {
        const id = `1b7c3f4e-0000-4000-8000-${String(bx.sessions.size + 1).padStart(12, "0")}`;
        const s = { id, reference: o.reference, status: "pending", usable_for_face_match: false, url: `https://bytid.com/liveness/${id}#t` };
        bx.sessions.set(id, s);
        return s;
      },
      getLivenessSession: async (id: string) => bx.sessions.get(id),
      faceMatch: async (o: any) => {
        const s = bx.sessions.get(o.livenessSessionId);
        if (!s || s.status !== "passed" || s.used) throw new BytidError("liveness_not_usable", "used", 422);
        s.used = true; bx.matches += 1;
        return { id: "v1", reference: o.reference, status: bx.next.status, face_match: { status: bx.next.face, score: bx.next.score, liveness: "passed" }, duplicate_check: { status: bx.next.duplicate } };
      },
    },
  };
});

const { encryptPii } = await import("../piiCrypto");
const { securityRestrictionCommands } = await import("../migrate_security_restriction");
const { identityCheck, registerVerificationRoutes, sessionRiskGate, flagSessionForVerification } = await import("../identity/verificationRoutes");
const { effectiveLimitsPayload, evaluateSpend, CBN_REACTIVATION_DAILY_LIMIT } = await import("../limits");

const USER = "cust-idv";
const sessions = new Map<string, any>();

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  const u = req.header("x-test-user");
  if (u) {
    const sid = req.header("x-test-session") ?? `s-${u}`;
    if (!sessions.has(sid)) sessions.set(sid, { id: sid, userId: u });
    req.session = sessions.get(sid);
  }
  next();
});
app.use(sessionRiskGate());
const isAuthenticated = (req: any, res: any, next: any) => (req.session?.userId ? next() : res.status(401).end());
registerVerificationRoutes(app, { isAuthenticated, limiter: (_r: any, _s: any, n: any) => n(), publicOrigin: () => "https://pulsepay.test" });
// Stand-ins for the protected routes, wired with the real middleware.
app.patch("/api/auth/profile", isAuthenticated, identityCheck("PHONE_CHANGE", (req) => (req.body?.phone ? `phone_change:${req.body.phone}` : null)), (req: any, res) => {
  res.json({ changed: req.body.phone, verified: !!req.identityVerified });
});
app.patch("/api/auth/password", isAuthenticated, identityCheck("SENSITIVE_CHANGE", () => "password_change"), (_req, res) => { res.json({ ok: true }); });
app.post("/api/transfers/internal", isAuthenticated, (_req, res) => { res.json({ sent: true }); });
app.get("/api/wallet", isAuthenticated, (_req, res) => { res.json({ balance: 1 }); });

let base = "";
let server: any;
beforeAll(async () => {
  await client.exec(`ALTER TABLE users ADD COLUMN risk_rating text;`);
  for (const q of securityRestrictionCommands()) await client.exec(q);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server?.close(); await client.close(); });
beforeEach(async () => {
  await truncateIdentity(client);
  await client.exec(`DELETE FROM identity_challenges;`);
  bx.sessions.clear(); bx.matches = 0; bx.next = { status: "verified", face: "matched", score: 92, duplicate: "clear" };
  events.length = 0; sessions.clear();
  delete process.env.TEST_BYTID_OFF;
  await client.query(`INSERT INTO users (id, email, kyc_tier, bvn_verified, bvn_encrypted) VALUES ($1, 'c@x.ng', 1, true, $2)`, [USER, encryptPii("22244444401")]);
});

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", "x-test-user": USER, ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
/** What the app's face-check sheet does: start, the customer passes in the browser, confirm. */
async function passCheck(challengeId: string, outcome: "passed" | "failed" = "passed") {
  const start = await call("POST", `/api/identity/verification/${challengeId}/start`);
  expect(start.status).toBe(201);
  const sid = [...bx.sessions.keys()].pop()!;
  const s = bx.sessions.get(sid); s.status = outcome; s.usable_for_face_match = outcome === "passed";
  return call("POST", `/api/identity/verification/${challengeId}/confirm`);
}

describe("automatic triggering", () => {
  it("a phone-number change asks for a face check, then goes through with the pass", async () => {
    const first = await call("PATCH", "/api/auth/profile", { phone: "08031110000" });
    expect(first.status).toBe(428);
    expect(first.body).toMatchObject({ code: "IDENTITY_VERIFICATION_REQUIRED", reason: "PHONE_CHANGE" });
    expect(first.body.message).toMatch(/before we change your phone number/);
    expect((await passCheck(first.body.challengeId)).body.outcome).toBe("PASSED");
    const done = await call("PATCH", "/api/auth/profile", { phone: "08031110000" }, { "x-identity-challenge": first.body.challengeId });
    expect(done).toEqual({ status: 200, body: { changed: "08031110000", verified: true } });
  });

  it("ordinary requests never see a face check", async () => {
    expect((await call("GET", "/api/wallet")).status).toBe(200);
    expect((await call("POST", "/api/transfers/internal", { amount: 10 })).status).toBe(200);
  });

  it("a suspicious sign-in: browsing works, the first payment asks for a face check, then the session is clear", async () => {
    sessions.set(`s-${USER}`, { id: `s-${USER}`, userId: USER });
    flagSessionForVerification({ session: sessions.get(`s-${USER}`) }, "SUSPICIOUS_SIGN_IN");
    expect((await call("GET", "/api/wallet")).status).toBe(200);
    const pay = await call("POST", "/api/transfers/internal", { amount: 10 });
    expect(pay.status).toBe(428);
    expect(pay.body.reason).toBe("SUSPICIOUS_SIGN_IN");
    await passCheck(pay.body.challengeId);
    expect((await call("POST", "/api/transfers/internal", { amount: 10 }, { "x-identity-challenge": pay.body.challengeId })).status).toBe(200);
    // One pass clears the session: the next payment goes straight through.
    expect((await call("POST", "/api/transfers/internal", { amount: 10 })).status).toBe(200);
  });

  it("after a risky sign-in, a phone change needs ONE face check, not two in a row", async () => {
    sessions.set(`s-${USER}`, { id: `s-${USER}`, userId: USER });
    flagSessionForVerification({ session: sessions.get(`s-${USER}`) }, "NEW_DEVICE");
    const first = await call("PATCH", "/api/auth/profile", { phone: "08031110022" });
    expect(first.status).toBe(428);
    expect(first.body.reason).toBe("NEW_DEVICE");
    await passCheck(first.body.challengeId);
    // The app re-sends once with that pass: it covers the sign-in AND the phone change.
    const retry = await call("PATCH", "/api/auth/profile", { phone: "08031110022" }, { "x-identity-challenge": first.body.challengeId });
    expect(retry.status).toBe(200);
    expect(retry.body.verified).toBe(true);
    // Spent: a later phone change asks again, for that change only.
    const later = await call("PATCH", "/api/auth/profile", { phone: "08031110033" });
    expect(later.status).toBe(428);
    expect(later.body.reason).toBe("PHONE_CHANGE");
  });

  it("customers PulsePay can't face-check (no verified BVN/NIN, or the service is off) are never stuck", async () => {
    process.env.TEST_BYTID_OFF = "1";
    expect((await call("PATCH", "/api/auth/profile", { phone: "08031110000" })).body).toMatchObject({ verified: false });
    delete process.env.TEST_BYTID_OFF;
    await client.query(`UPDATE users SET bvn_verified = false WHERE id = $1`, [USER]);
    expect((await call("PATCH", "/api/auth/password", {})).status).toBe(200);
  });
});

describe("replay and reuse", () => {
  it("a pass works once: the same challenge can't be presented again", async () => {
    const c = (await call("PATCH", "/api/auth/password", {})).body.challengeId;
    await passCheck(c);
    expect((await call("PATCH", "/api/auth/password", {}, { "x-identity-challenge": c })).status).toBe(200);
    const replay = await call("PATCH", "/api/auth/password", {}, { "x-identity-challenge": c });
    expect(replay.status).toBe(428);
    expect(replay.body.challengeId).not.toBe(c);
  });

  it("a pass is bound to its action: a phone-change pass can't change a different number or the password", async () => {
    const c = (await call("PATCH", "/api/auth/profile", { phone: "08031110000" })).body.challengeId;
    await passCheck(c);
    expect((await call("PATCH", "/api/auth/profile", { phone: "08039999999" }, { "x-identity-challenge": c })).status).toBe(428);
    expect((await call("PATCH", "/api/auth/password", {}, { "x-identity-challenge": c })).status).toBe(428);
    // Still valid for the action it was raised for.
    expect((await call("PATCH", "/api/auth/profile", { phone: "08031110000" }, { "x-identity-challenge": c })).status).toBe(200);
  });

  it("another customer can't use someone's challenge", async () => {
    const c = (await call("PATCH", "/api/auth/password", {})).body.challengeId;
    await passCheck(c);
    await client.query(`INSERT INTO users (id, email, kyc_tier, bvn_verified, bvn_encrypted) VALUES ('other', 'o@x.ng', 1, true, $1)`, [encryptPii("22244444402")]);
    const r = await fetch(base + "/api/auth/password", { method: "PATCH", headers: { "content-type": "application/json", "x-test-user": "other", "x-identity-challenge": c }, body: "{}" });
    expect(r.status).toBe(428);
    expect((await fetch(base + `/api/identity/verification/${c}`, { headers: { "x-test-user": "other" } })).status).toBe(404);
  });

  it("an unspent pass is offered again only to the session that earned it", async () => {
    const own = { "x-test-session": "s-own" };
    const c = (await call("PATCH", "/api/auth/password", {}, own)).body.challengeId;
    await passCheck(c);
    // Same session, same action, no header (e.g. the first retry failed on a spent PIN grant).
    const again = await call("PATCH", "/api/auth/password", {}, own);
    expect(again.status).toBe(428);
    expect(again.body).toMatchObject({ challengeId: c, status: "PASSED" });
    // Another session of the same customer gets a fresh check, not the pass.
    const other = await call("PATCH", "/api/auth/password", {}, { "x-test-session": "s-other" });
    expect(other.status).toBe(428);
    expect(other.body.challengeId).not.toBe(c);
    expect(other.body.status).toBe("PENDING");
    expect((await call("PATCH", "/api/auth/password", {}, { ...own, "x-identity-challenge": c })).status).toBe(200);
  });

  it("an expired pass is refused", async () => {
    const c = (await call("PATCH", "/api/auth/password", {})).body.challengeId;
    await passCheck(c);
    await client.query(`UPDATE identity_challenges SET expires_at = now() - interval '1 second' WHERE id = $1`, [c]);
    expect((await call("PATCH", "/api/auth/password", {}, { "x-identity-challenge": c })).status).toBe(428);
  });

  it("a provider liveness session can't be read twice into two passes", async () => {
    const c = (await call("PATCH", "/api/auth/password", {})).body.challengeId;
    await passCheck(c);
    expect(bx.matches).toBe(1);
    // Confirming again returns the stored PASSED without a second face match.
    expect((await call("POST", `/api/identity/verification/${c}/confirm`)).body.outcome).toBe("PASSED");
    expect(bx.matches).toBe(1);
  });
});

describe("failed and repeated checks", () => {
  it("a face that doesn't match the BVN photo fails; three tries and the action stays blocked", async () => {
    bx.next = { status: "verified", face: "not_matched", score: 30, duplicate: "clear" };
    const c = (await call("PATCH", "/api/auth/password", {})).body.challengeId;
    const one = await passCheck(c);
    expect(one.status).toBe(401);
    expect(one.body).toMatchObject({ code: "FACE_CHECK_FAILED", attemptsLeft: 2 });
    await passCheck(c);
    const third = await passCheck(c);
    expect(third.body).toMatchObject({ code: "FACE_CHECK_FAILED_FINAL", attemptsLeft: 0, status: "FAILED" });
    expect((await call("POST", `/api/identity/verification/${c}/start`)).status).toBe(409);
    expect((await call("PATCH", "/api/auth/password", {}, { "x-identity-challenge": c })).status).toBe(428);
  });

  it("a spoof (failed liveness), a low score and a face already verified as someone else all fail", async () => {
    let c = (await call("PATCH", "/api/auth/password", {})).body.challengeId;
    expect((await passCheck(c, "failed")).status).toBe(401);
    bx.next = { status: "verified", face: "matched", score: 70, duplicate: "clear" };
    expect((await passCheck(c)).status).toBe(401);
    bx.next = { status: "verified", face: "matched", score: 99, duplicate: "flagged" };
    expect((await passCheck(c)).status).toBe(401);
    c = c;
  });

  it("three failed checks in a day: no more tries, the account is flagged HIGH for review", async () => {
    bx.next = { status: "verified", face: "not_matched", score: 20, duplicate: "clear" };
    for (let i = 0; i < 3; i += 1) {
      const c = (await call("PATCH", "/api/auth/profile", { phone: `0803111000${i}` })).body.challengeId;
      for (let t = 0; t < 3; t += 1) await passCheck(c);
    }
    expect((await client.query<any>(`SELECT risk_rating FROM users WHERE id = $1`, [USER])).rows[0].risk_rating).toBe("HIGH");
    expect(events.map((e) => e.type)).toContain("identity_verification_repeated_failures");
    const next = (await call("PATCH", "/api/auth/password", {})).body.challengeId;
    const r = await call("POST", `/api/identity/verification/${next}/start`);
    expect(r).toMatchObject({ status: 429, body: { code: "TOO_MANY_FAILED_CHECKS" } });
  });
});

describe("the CBN ₦20,000 cap after a phone-number change", () => {
  const until = new Date(Date.now() + 23 * 3600_000);

  it("the limit engine refuses more than ₦20,000 in 24 hours, whatever the tier", () => {
    const r = evaluateSpend({ tier: 3 as any, amount: 25_000, spent: 0, reactivationLimitUntil: until });
    expect(r).toMatchObject({ code: "CBN_REACTIVATION_LIMIT", limit: CBN_REACTIVATION_DAILY_LIMIT });
    expect(evaluateSpend({ tier: 3 as any, amount: 5_000, spent: 16_000, reactivationLimitUntil: until })?.code).toBe("CBN_REACTIVATION_LIMIT");
    expect(evaluateSpend({ tier: 3 as any, amount: 5_000, spent: 10_000, reactivationLimitUntil: until })).toBeNull();
  });

  it("the app is told the same limit, why, and until when; it ends by itself", () => {
    const p = effectiveLimitsPayload({ kycTier: 3, reactivationLimitUntil: until, restrictedLimitReason: "PHONE_CHANGE" });
    expect(p.daily).toBe(20_000);
    expect(p.reducedLimit).toMatchObject({ amount: 20_000, reason: "PHONE_CHANGE" });
    expect(p.reducedLimit!.message).toMatch(/changed your phone number/);
    const later = effectiveLimitsPayload({ kycTier: 3, reactivationLimitUntil: until, restrictedLimitReason: "PHONE_CHANGE" }, new Date(until.getTime() + 1000));
    expect(later.reducedLimit).toBeNull();
    expect(later.daily).toBeGreaterThan(20_000);
  });
});
