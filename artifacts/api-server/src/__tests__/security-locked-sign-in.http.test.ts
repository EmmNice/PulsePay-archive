import type { AddressInfo } from "node:net";

import bcrypt from "bcryptjs";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createIdentityTestDb, truncateIdentity } from "../identity/__tests__/pgliteHarness";

/*
 * EMERGENCY LOCK, UNLOCKED FROM THE LOGIN SCREEN: password → live face check → unlocked → signed in.
 *
 * End to end over a real socket and a real Postgres engine (PGlite) with BOTH real schemas:
 *   lock → recovery start → email code → password → LIVENESS selfie (identity/recoveryHooks) →
 *   lift; and every way that chain must refuse. The face provider is the SIMULATED one, so the
 *   biometric verdict is seeded, but the session, the one-time proof and its binding to the
 *   recovery request are the real code.
 */

const { client, db: testDb } = await createIdentityTestDb();

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: { query: (q: string, p?: unknown[]) => client.query(q, p as any[]) },
}));
vi.mock("../securityTelemetry", async (orig) => ({
  ...(await orig<any>()),
  logSecurityEvent: async () => {},
  getClientIp: (req: any) => req?.ip ?? "127.0.0.1",
}));
vi.mock("../rateLimitStore", () => ({ sharedRateLimitStore: () => undefined }));
vi.mock("../cards/lifecycle.js", () => ({ freezeAllCardsForUser: async () => [], transition: async () => ({ ok: true }) }));
vi.mock("../cards/lifecycle", () => ({ freezeAllCardsForUser: async () => [], transition: async () => ({ ok: true }) }));
vi.mock("../transferHold", async (orig) => ({ ...(await orig<any>()), revokeSessionsForSecurityAction: async () => {} }));
vi.mock("../refreshTokenStore", async (orig) => ({ ...(await orig<any>()), revokeAllFamiliesForUser: async () => {} }));
vi.mock("../biometricAuth", async (orig) => ({ ...(await orig<any>()), revokeBiometricToken: async () => {} }));
vi.mock("../biometricPin", async (orig) => ({ ...(await orig<any>()), revokeTxnBiometricToken: async () => {} }));
vi.mock("../webauthn", async (orig) => ({ ...(await orig<any>()), revokeWebauthnCredential: async () => {} }));
vi.mock("../requestSigning", async (orig) => ({ ...(await orig<any>()), revokeSigningSecret: async () => {} }));
// The emailed code: issued and checked in memory (the real channel is covered by its own suite).
const codes = new Map<string, string>();
vi.mock("../contactVerification.js", () => ({
  issueCode: async (o: any) => { codes.set(`${o.userId}:${o.channel}`, "135790"); return { sent: true, masked: "c•••@x", destination: o.destination, undeliverable: false, expiresAt: new Date() }; },
  verifyCode: async (o: any) => codes.get(`${o.userId}:${o.channel}`) === o.code
    ? { ok: true } : { ok: false, code: "INCORRECT", message: "Incorrect code.", attemptsLeft: 4 },
  maskEmail: (e: string) => e,
}));

// bytID, controlled per test: a sandbox-like double with the real response shapes.
const bytidState = { sessions: new Map<string, any>(), matches: [] as any[], next: { status: "verified", face: "matched", score: 92, duplicate: "clear" } };
vi.mock("../identity/providers/bytid.js", () => {
  class BytidError extends Error { constructor(readonly code: string, message: string, readonly httpStatus: number) { super(message); } }
  return {
    BytidError,
    isBytidConfigured: () => true,
    bytidMatchThreshold: () => 80,
    bytid: {
      createLivenessSession: async (o: any) => {
        const id = `0b7c3f4e-0000-4000-8000-${String(bytidState.sessions.size + 1).padStart(12, "0")}`;
        const s = { id, reference: o.reference, environment: "test", status: "pending", usable_for_face_match: false, url: `https://bytid.com/liveness/${id}#tok`, redirect: o.redirectUrl };
        bytidState.sessions.set(id, s);
        return s;
      },
      getLivenessSession: async (id: string) => bytidState.sessions.get(id),
      faceMatch: async (o: any) => {
        const s = bytidState.sessions.get(o.livenessSessionId);
        if (!s || s.status !== "passed" || s.used) throw new BytidError("liveness_not_usable", "not usable", 422);
        s.used = true;
        bytidState.matches.push(o);
        const n = bytidState.next;
        return { id: "ver-1", reference: o.reference, status: n.status, face_match: { status: n.face, score: n.score, liveness: "passed" }, duplicate_check: { status: n.duplicate } };
      },
    },
  };
});

process.env.ALLOW_TEST_MODE = "true";
process.env.FACIAL_ENROLLMENT_PROVIDER = "mock";
process.env.IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS = "0";


process.env.ALLOW_TEST_MODE = "true";

const { encryptPii } = await import("../piiCrypto");
const { securityRestrictionCommands } = await import("../migrate_security_restriction");
const { registerSecurityRoutes } = await import("../security/routes");
const restriction = await import("../security/restriction");
const recovery = await import("../security/recovery");
const { beginLockedSignIn } = recovery;
const { livenessAvailable } = await import("../identity/verification");

const USER = "cust-lock";
const PASSWORD = "Correct-Horse-9";
const DEVICE = "6f1c2a9e-1b2c-4d5e-8f90-a1b2c3d4e5f6";

/*
 * Sessions keyed by the x-test-sid header, kept between requests like express-session does.
 * POST /test/login stands in for the EMERGENCY_LOCK branch of POST /api/auth/login (localAuth.ts):
 * right password, then the same beginLockedSignIn call and the same session marker. The source
 * test at the bottom pins that the real login route does exactly this.
 */
const sessions = new Map<string, any>();
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  const sid = req.header("x-test-sid") ?? "anon";
  if (!sessions.has(sid)) sessions.set(sid, { id: sid, save: (cb: () => void) => cb() });
  req.session = sessions.get(sid);
  next();
});
app.post("/test/login", async (req: any, res) => {
  const u = (await client.query<any>(`SELECT * FROM users WHERE id = $1`, [USER])).rows[0];
  if (!(await bcrypt.compare(String(req.body.password ?? ""), u.password_hash))) { res.status(401).json({ code: "INVALID_CREDENTIALS" }); return; }
  if (u.security_restriction === "EMERGENCY_LOCK") {
    const locked = await beginLockedSignIn(USER, "127.0.0.1", { faceAvailable: await livenessAvailable(USER) });
    if (locked.kind === "SUPPORT" && locked.reason === "assisted_open" && locked.request && !locked.request.emailVerifiedAt) {
      const { issueCode } = await import("../contactVerification.js");
      await issueCode({ userId: USER, channel: "SECURITY_RECOVERY", destination: u.email } as any);
      req.session.pendingLockedSignIn = { userId: USER, requestId: locked.request.id, deviceId: null, startedAt: Date.now() };
      res.status(202).json({ code: "EMERGENCY_LOCK_SUPPORT_VERIFY" });
      return;
    }
    if (locked.kind === "SUPPORT") { res.status(403).json({ code: "EMERGENCY_LOCK_SUPPORT_REQUIRED", reason: locked.reason }); return; }
    req.session.pendingLockedSignIn = { userId: USER, requestId: locked.request.id, deviceId: req.body.deviceId ?? null, startedAt: Date.now() };
    res.status(202).json({ code: "EMERGENCY_LOCK_FACE_REQUIRED", attemptsLeft: locked.attemptsLeft });
    return;
  }
  const unlocked = req.session.lockUnlocked;
  res.json({ signedIn: true, viaUnlock: !!unlocked && unlocked.userId === USER && unlocked.deviceId === (req.body.deviceId ?? null) });
});
const isAuthenticated: express.RequestHandler = (req: any, res, next) => (req.session?.userId ? next() : res.status(401).json({ message: "Unauthorized" }));
registerSecurityRoutes(app, {
  isAuthenticated,
  getUserId: (req: any) => req.session.userId,
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
  isAdmin: (_req: any, _res: any, next: any) => next(),
  limiter: (_req: any, _res: any, next: any) => next(),
  auditLog: async () => {},
  publicOrigin: () => "https://pulsepay.test",
});

let base = "";
let server: any;
beforeAll(async () => {
  await client.exec(`
    ALTER TABLE users ADD COLUMN password_hash text, ADD COLUMN transfer_pin_hash text,
      ADD COLUMN forces_pin_reset boolean NOT NULL DEFAULT false, ADD COLUMN pin_attempts integer NOT NULL DEFAULT 0,
      ADD COLUMN pin_last_failed_at timestamp, ADD COLUMN account_locked_until timestamp,
      ADD COLUMN is_manually_locked boolean NOT NULL DEFAULT false, ADD COLUMN bound_device_id text,
      ADD COLUMN account_state text DEFAULT 'ACTIVE', ADD COLUMN reactivation_otp text,
      ADD COLUMN reactivation_otp_expires_at timestamp, ADD COLUMN known_device_hashes text, ADD COLUMN last_device_hash text;
    CREATE TABLE virtual_cards (id serial PRIMARY KEY, user_id text, card_id text, status text, freeze_reason text);
  `);
  for (const q of securityRestrictionCommands()) await client.exec(q);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server?.close(); await client.close(); });

beforeEach(async () => {
  await truncateIdentity(client);
  await client.exec(`
    DROP TRIGGER IF EXISTS security_incident_events_no_change ON security_incident_events;
    DELETE FROM security_incident_events; DELETE FROM security_recovery_requests; DELETE FROM security_incidents;
    CREATE TRIGGER security_incident_events_no_change BEFORE UPDATE OR DELETE ON security_incident_events
      FOR EACH ROW EXECUTE FUNCTION security_incident_events_append_only();
  `);
  sessions.clear();
  bytidState.sessions.clear(); bytidState.matches = []; bytidState.next = { status: "verified", face: "matched", score: 92, duplicate: "clear" };
  await client.query(
    `INSERT INTO users (id, email, first_name, kyc_tier, bvn_verified, bvn_encrypted, password_hash, transfer_pin_hash)
     VALUES ($1, 'lock@pulsepay.test', 'Ada', 1, true, $2, $3, $4)`,
    [USER, encryptPii("22244444401"), await bcrypt.hash(PASSWORD, 4), await bcrypt.hash("4826", 4)],
  );
  await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor: { type: "CUSTOMER", id: USER } });
});

const call = async (sid: string, path: string, body: unknown = {}) => {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-test-sid": sid }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const restrictionOf = async () => (await client.query<any>(`SELECT security_restriction FROM users WHERE id = $1`, [USER])).rows[0].security_restriction;
const events = async () => (await client.query<any>(`SELECT event FROM security_incident_events WHERE user_id = $1 ORDER BY id`, [USER])).rows.map((r) => r.event);
/** The customer does the selfie in bytID's page: the provider marks the session passed or failed. */
async function selfie(sid: string, outcome: "passed" | "failed") {
  const start = await call(sid, "/api/auth/locked/face/start");
  expect(start.status).toBe(201);
  const id = [...bytidState.sessions.keys()].pop()!;
  const s = bytidState.sessions.get(id); s.status = outcome; s.usable_for_face_match = outcome === "passed";
  return call(sid, "/api/auth/locked/face/confirm");
}

describe("unlocking an Emergency Lock at sign-in, from a new phone", () => {
  it("password → face check required (no session) → live selfie passes → unlocked → signed in on that device", async () => {
    const login = await call("phone-2", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    expect(login.status).toBe(202);
    expect(login.body).toMatchObject({ code: "EMERGENCY_LOCK_FACE_REQUIRED", attemptsLeft: 3 });
    expect(sessions.get("phone-2").userId).toBeUndefined(); // nothing usable yet
    const ok = await selfie("phone-2", "passed");
    expect(ok.status).toBe(200);
    expect(ok.body.unlocked).toBe(true);
    expect(await restrictionOf()).toBeNull();
    expect(bytidState.matches).toHaveLength(1);
    // The app signs in again with the same password on the same phone, and gets in.
    const again = await call("phone-2", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    expect(again.body).toMatchObject({ signedIn: true, viaUnlock: true });
    const ev = await events();
    expect(ev).toEqual(expect.arrayContaining(["RECOVERY_STARTED", "PROOF_PASSWORD_PASSED", "LOGIN_FACE_CHECK_REQUIRED", "LIVENESS_CHECK_STARTED", "LIVENESS_FACE_MATCH", "PROOF_FACE_PASSED", "RESTRICTION_LIFTED", "UNLOCKED_AT_SIGN_IN", "CARDS_RESTORED"]));
  });

  it("a wrong password asks for nothing and changes nothing", async () => {
    expect((await call("p", "/test/login", { password: "nope", deviceId: DEVICE })).status).toBe(401);
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
  });

  it("a face that doesn't match keeps the account locked; after 3 tries the attempt is closed", async () => {
    bytidState.next = { status: "verified", face: "not_matched", score: 31, duplicate: "clear" };
    await call("p", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    const one = await selfie("p", "passed");
    expect(one.status).toBe(401);
    expect(one.body).toMatchObject({ code: "FACE_CHECK_FAILED", attemptsLeft: 2 });
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
    await selfie("p", "failed"); // a spoof fails liveness
    const last = await selfie("p", "passed");
    expect(last.body).toMatchObject({ code: "FACE_CHECK_FAILED_FINAL", attemptsLeft: 0 });
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
    // That sign-in is over; a new sign-in starts a new attempt (the lock still holds, nothing timed).
    expect((await call("p", "/api/auth/locked/face/start")).status).toBe(409);
    const fresh = await call("p", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    expect(fresh.body).toMatchObject({ code: "EMERGENCY_LOCK_FACE_REQUIRED", attemptsLeft: 3 });
    expect((await events()).filter((e) => e === "PROOF_FACE_FAILED")).toHaveLength(3);
  });

  it("the face check can't be started or confirmed without the password step in THIS session", async () => {
    await call("phone-a", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    expect((await call("phone-b", "/api/auth/locked/face/start")).status).toBe(401);
    expect((await call("phone-b", "/api/auth/locked/face/confirm")).status).toBe(401);
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
  });

  it("the app cannot confirm before a selfie was started", async () => {
    await call("p", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    expect((await call("p", "/api/auth/locked/face/confirm")).body.code).toBe("FACE_CHECK_NOT_STARTED");
  });

  it("a stale sign-in marker is refused", async () => {
    await call("p", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    sessions.get("p").pendingLockedSignIn.startedAt = Date.now() - 31 * 60 * 1000;
    expect((await call("p", "/api/auth/locked/face/start")).status).toBe(401);
  });

  it("no verified BVN/NIN to compare with: no bypass, PulsePay support confirms identity instead", async () => {
    await client.query(`UPDATE users SET bvn_verified = false, bvn_encrypted = NULL WHERE id = $1`, [USER]);
    const login = await call("p", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    expect(login.status).toBe(403);
    expect(login.body).toMatchObject({ code: "EMERGENCY_LOCK_SUPPORT_REQUIRED", reason: "no_face_reference" });
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
    expect(await events()).toContain("LOGIN_SUPPORT_RECOVERY_REQUIRED");
  });

  it("after a duress incident, only support can unlock", async () => {
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor: { type: "CUSTOMER", id: USER } });
    const login = await call("p", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    expect(login.body).toMatchObject({ code: "EMERGENCY_LOCK_SUPPORT_REQUIRED", reason: "duress" });
  });

  it("no face reference: support opens an unlock, the customer proves password + email at sign-in, two staff approve", async () => {
    await client.query(`UPDATE users SET bvn_verified = false, bvn_encrypted = NULL WHERE id = $1`, [USER]);
    const A = { id: "staff-a", name: "Ada", staffId: "PP1001", email: "a@pulsepay.test" };
    const B = { id: "staff-b", name: "Bola", staffId: "PP1002", email: "b@pulsepay.test" };
    const S = { id: "staff-s", name: "Sade", staffId: "PP1003", email: "s@pulsepay.test" };
    const r = await recovery.openAssistedRecovery(USER, A, "Customer called from the registered number", null);
    const login = await call("p", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    expect(login.body.code).toBe("EMERGENCY_LOCK_SUPPORT_VERIFY");
    expect((await call("p", "/api/auth/locked/email/verify", { code: "000000" })).status).toBe(400);
    expect((await call("p", "/api/auth/locked/email/verify", { code: "135790" })).body.verified).toBe(true);
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK"); // not by the customer alone
    await recovery.overrideFaceCheck(r.id, S, "VIDEO_CALL_ID_CHECK", "Video call: face matched the NIN slip and the selfie on file, answered account questions.", null);
    await recovery.reviewAssistedRecovery(r.id, A, "approve", "identity confirmed on video", null);
    await recovery.secondApproveAssistedRecovery(r.id, B, null);
    expect(await restrictionOf()).toBeNull();
  });

  it("the unlock only signs in the device the face check was done on", async () => {
    await call("p", "/test/login", { password: PASSWORD, deviceId: DEVICE });
    await selfie("p", "passed");
    const other = await call("p", "/test/login", { password: PASSWORD, deviceId: "11111111-2222-4333-8444-555555555555" });
    expect(other.body).toMatchObject({ signedIn: true, viaUnlock: false });
  });
});

describe("the real login route", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const read = (f: string) => fs.readFileSync(path.resolve(__dirname, "..", f), "utf8");
  const login = (() => { const s = read("localAuth.ts"); const i = s.indexOf('app.post("/api/auth/login"'); return s.slice(i, s.indexOf("app.post(", i + 30)); })();

  it("asks for the face check after the password, before any session or device step", () => {
    const lockAt = login.indexOf('securityRestriction === "EMERGENCY_LOCK"');
    expect(lockAt).toBeGreaterThan(login.indexOf("bcrypt.compare"));
    expect(lockAt).toBeLessThan(login.indexOf("initiateReactivation("));
    expect(lockAt).toBeLessThan(login.indexOf("regenerateSession(req)"));
    expect(login).toContain("beginLockedSignIn(user.id");
    expect(login).toContain('code: "EMERGENCY_LOCK_FACE_REQUIRED"');
    expect(login).toContain('code: "EMERGENCY_LOCK_SUPPORT_REQUIRED"');
  });

  it("lets the post-unlock sign-in through only for the same account, device and within 10 minutes", () => {
    expect(login).toMatch(/lockUnlocked\.userId === user\.id/);
    expect(login).toMatch(/Date\.now\(\) - lockUnlocked\.at < 10 \* 60 \* 1000/);
    expect(login).toMatch(/\(lockUnlocked\.deviceId \?\? null\) === \(\(req\.body\.deviceId/);
    expect(login).toMatch(/restricted_limit_reason = 'NEW_DEVICE'/);
  });

  it("no token, biometric sign-in or timer lifts the lock", () => {
    expect(read("bearerAuthRoutes.ts")).toMatch(/securityRestriction === "EMERGENCY_LOCK"/);
    expect(read("localAuth.ts")).toMatch(/!user\.isVerified \|\| \(user as any\)\.securityRestriction === "EMERGENCY_LOCK"\) \{\s*await revokeBiometricToken/);
    expect(read("security/restriction.ts")).not.toMatch(/security_restricted_at\s*<\s*now\(\)/);
  });
});
