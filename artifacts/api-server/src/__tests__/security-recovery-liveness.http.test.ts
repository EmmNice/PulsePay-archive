import type { AddressInfo } from "node:net";

import bcrypt from "bcryptjs";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createIdentityTestDb, truncateIdentity } from "../identity/__tests__/pgliteHarness";

/*
 * Emergency Lock / Duress recovery (src/security/) joined to identity (src/identity/), end to end
 * over a real socket and PGlite with both real schemas: lock → recovery start → email code →
 * password → liveness selfie (identity/recoveryHooks) → lift, plus every refusal. The face provider
 * is simulated, so the verdict is seeded; the session, one-time proof and its binding are real.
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

process.env.ALLOW_TEST_MODE = "true";
process.env.FACIAL_ENROLLMENT_PROVIDER = "mock";
process.env.IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS = "0";

const { encryptPii } = await import("../piiCrypto");
const { securityRestrictionCommands } = await import("../migrate_security_restriction");
const { registerSecurityRoutes } = await import("../security/routes");
const { securityRestrictionGate } = await import("../security/gate");
const restriction = await import("../security/restriction");
const svc = await import("../identity/facialEnrollmentService");
const { recordConfirmedVerification } = await import("../identity/identityVault");
const { mockFaceProviderControl } = await import("../identity/providers/mockFaceProvider");

const USER = "cust-live";
const PASSWORD = "Correct-Horse-9";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  const id = req.header("x-test-user");
  if (id) req.session = { userId: id, destroy: (cb: () => void) => cb() };
  next();
});
app.use(securityRestrictionGate());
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
// The identity route the gate must refuse while restricted (a stand-in handler: reaching it = not refused).
app.post("/api/identity/facial/enrollment/initiate", isAuthenticated, (_req, res) => { res.status(201).json({ reached: true }); });

let base = "";
let server: any;
beforeAll(async () => {
  await client.exec(`
    ALTER TABLE users ADD COLUMN password_hash text, ADD COLUMN transfer_pin_hash text,
      ADD COLUMN forces_pin_reset boolean NOT NULL DEFAULT false, ADD COLUMN pin_attempts integer NOT NULL DEFAULT 0,
      ADD COLUMN pin_last_failed_at timestamp, ADD COLUMN account_locked_until timestamp,
      ADD COLUMN is_manually_locked boolean NOT NULL DEFAULT false, ADD COLUMN bound_device_id text,
      ADD COLUMN account_state text DEFAULT 'ACTIVE', ADD COLUMN reactivation_otp text,
      ADD COLUMN reactivation_otp_expires_at timestamp, ADD COLUMN known_device_hashes text, ADD COLUMN last_device_hash text,
      ADD COLUMN facial_verification_attempts integer NOT NULL DEFAULT 0, ADD COLUMN facial_verification_blocked_until timestamp;
    CREATE TABLE virtual_cards (id serial PRIMARY KEY, user_id text, card_id text, status text, freeze_reason text);
  `);
  for (const q of securityRestrictionCommands()) await client.exec(q);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server?.close(); await client.close(); });

const call = async (method: string, path: string, body?: unknown, user = USER) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", "x-test-user": user }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const restrictionOf = async () => (await client.query<any>(`SELECT security_restriction FROM users WHERE id = $1`, [USER])).rows[0].security_restriction;

let n = 0;
async function subject() {
  return (await client.query<any>(`SELECT provider_subject_id FROM facial_enrollments WHERE user_id = $1`, [USER])).rows[0].provider_subject_id as string;
}
async function enrollFace() {
  const s = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
  await svc.redeemCaptureToken(s.captureToken);
  const job = `job_mock_enr_${++n}`;
  mockFaceProviderControl.seedJob(job, { subjectId: await subject(), state: "CLEAR", createdAt: new Date() });
  expect((await svc.completeSession(USER, s.sessionId, { jobRef: job })).status).toBe("PASSED");
}
/** What the customer's browser does on the hosted capture page: redeem the token, produce a job. */
async function capture(captureUrl: string, state: "CLEAR" | "BLOCK") {
  const token = decodeURIComponent(/c=([^&]+)/.exec(captureUrl)![1]);
  await svc.redeemCaptureToken(token);
  const job = `job_mock_rec_${++n}`;
  mockFaceProviderControl.seedJob(job, { subjectId: await subject(), state, createdAt: new Date() });
  return job;
}
async function lockAndProve(): Promise<string> {
  await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor: { type: "CUSTOMER", id: USER } });
  const start = await call("POST", "/api/security/recovery/start", {});
  expect(start.status).toBe(200);
  const id = start.body.recovery.id as string;
  expect((await call("POST", "/api/security/recovery/verify-email", { requestId: id, code: "135790" })).status).toBe(200);
  const pw = await call("POST", "/api/security/recovery/verify-password", { requestId: id, password: PASSWORD });
  expect(pw.status).toBe(200);
  expect(pw.body.recovery.nextStep).toBe("FACE");
  return id;
}

beforeEach(async () => {
  await truncateIdentity(client);
  await client.exec(`
    DROP TRIGGER IF EXISTS security_incident_events_no_change ON security_incident_events;
    DELETE FROM security_incident_events; DELETE FROM security_recovery_requests; DELETE FROM security_incidents;
    CREATE TRIGGER security_incident_events_no_change BEFORE UPDATE OR DELETE ON security_incident_events
      FOR EACH ROW EXECUTE FUNCTION security_incident_events_append_only();
  `);
  mockFaceProviderControl.reset();
  codes.clear();
  process.env.IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS = "0";
  await client.query(
    `INSERT INTO users (id, email, first_name, kyc_tier, identity_status, bvn_verified, bvn_encrypted, password_hash, transfer_pin_hash)
     VALUES ($1, 'cust@pulsepay.test', 'Chi', 1, 'VERIFIED', true, $2, $3, $4)`,
    [USER, encryptPii("22244444444"), await bcrypt.hash(PASSWORD, 4), await bcrypt.hash("4826", 4)],
  );
  await recordConfirmedVerification({ userId: USER, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: "R-1", dedupeKey: "BVN:PASSED:R-1" });
});

describe("emergency-lock recovery with the identity system's liveness check", () => {
  it("lock → email → password → live selfie → unlocked", async () => {
    await enrollFace();
    const id = await lockAndProve();
    const status = await call("GET", "/api/security/recovery/status");
    expect(status.body.recovery.faceCheckMethod).toBe("LIVENESS");

    const start = await call("POST", "/api/security/recovery/face/start", { requestId: id });
    expect(start.status).toBe(201);
    expect(start.body.captureUrl).toMatch(/^https:\/\/pulsepay\.test\/identity\/face-capture#s=/);
    const job = await capture(start.body.captureUrl, "CLEAR");

    const confirm = await call("POST", "/api/security/recovery/face/confirm", { requestId: id, sessionId: start.body.sessionId, jobId: job });
    expect(confirm.status).toBe(200);
    expect(confirm.body.recovery.nextStep).toBe("READY");
    // The same proof cannot be spent twice.
    expect((await call("POST", "/api/security/recovery/face/confirm", { requestId: id, sessionId: start.body.sessionId, jobId: job })).status).toBe(401);

    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
    const done = await call("POST", "/api/security/recovery/complete", { requestId: id });
    expect(done.status).toBe(200);
    expect(await restrictionOf()).toBeNull();
    const ev = (await client.query<any>(`SELECT event FROM security_incident_events ORDER BY id`)).rows.map((r) => r.event);
    for (const e of ["LIVENESS_CHECK_STARTED", "PROOF_FACE_PASSED", "RESTRICTION_LIFTED"]) expect(ev).toContain(e);
    const rec = (await client.query<any>(`SELECT face_method FROM security_recovery_requests WHERE id = $1`, [id])).rows[0];
    expect(rec.face_method).toBe("identity:LIVENESS");
  });

  it("a failed liveness check leaves the account locked", async () => {
    await enrollFace();
    const id = await lockAndProve();
    const start = await call("POST", "/api/security/recovery/face/start", { requestId: id });
    const job = await capture(start.body.captureUrl, "BLOCK");
    const confirm = await call("POST", "/api/security/recovery/face/confirm", { requestId: id, sessionId: start.body.sessionId, jobId: job });
    expect(confirm.status).toBe(401);
    expect((await call("POST", "/api/security/recovery/complete", { requestId: id })).body.code).toBe("RECOVERY_INCOMPLETE");
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
  });

  it("a selfie cannot be taken before the email code and password", async () => {
    await enrollFace();
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor: { type: "CUSTOMER", id: USER } });
    const id = (await call("POST", "/api/security/recovery/start", {})).body.recovery.id;
    const r = await call("POST", "/api/security/recovery/face/start", { requestId: id });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("STEPS_OUT_OF_ORDER");
  });

  it("a face enrolled too recently cannot unlock the account (cooling-off)", async () => {
    await enrollFace();
    process.env.IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS = "72";
    const id = await lockAndProve();
    const r = await call("POST", "/api/security/recovery/face/start", { requestId: id });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("FACE_ENROLLMENT_TOO_RECENT");
  });

  it("a proof from one recovery request cannot be spent on another", async () => {
    await enrollFace();
    const first = await lockAndProve();
    const start = await call("POST", "/api/security/recovery/face/start", { requestId: first });
    const job = await capture(start.body.captureUrl, "CLEAR");
    // Request #1 is cancelled and a new one opened; the proof was bound to #1.
    expect((await call("POST", "/api/security/recovery/cancel", { requestId: first })).status).toBe(200);
    const second = (await call("POST", "/api/security/recovery/start", {})).body.recovery.id as string;
    expect(second).not.toBe(first);
    await call("POST", "/api/security/recovery/verify-email", { requestId: second, code: "135790" });
    await call("POST", "/api/security/recovery/verify-password", { requestId: second, password: PASSWORD });
    const r = await call("POST", "/api/security/recovery/face/confirm", { requestId: second, sessionId: start.body.sessionId, jobId: job });
    expect(r.status).toBe(401);
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
  });

  it("another customer cannot use this customer's session", async () => {
    await enrollFace();
    const id = await lockAndProve();
    const start = await call("POST", "/api/security/recovery/face/start", { requestId: id });
    const job = await capture(start.body.captureUrl, "CLEAR");
    const r = await call("POST", "/api/security/recovery/face/confirm", { requestId: id, sessionId: start.body.sessionId, jobId: job }, "someone-else");
    expect(r.status).toBe(404);
  });

  it("without an enrolled face the app falls back to the identity-photo check, or to support", async () => {
    await lockAndProve();
    const status = await call("GET", "/api/security/recovery/status");
    expect(status.body.recovery.faceCheckMethod).not.toBe("LIVENESS");
    const r = await call("POST", "/api/security/recovery/face/start", { requestId: status.body.recovery.id });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("LIVENESS_CHECK_UNAVAILABLE");
  });

  it("while restricted, nobody can enrol a new face to vouch for a later recovery", async () => {
    expect((await call("POST", "/api/identity/facial/enrollment/initiate", { consent: true })).status).toBe(201);
    await restriction.activateSecurityRestriction(USER, "DURESS", { via: "test", actor: { type: "CUSTOMER", id: USER } });
    const duress = await call("POST", "/api/identity/facial/enrollment/initiate", { consent: true });
    expect(duress).toEqual({ status: 503, body: { code: "SERVICE_DISABLED", message: "This service is currently unavailable." } });
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor: { type: "CUSTOMER", id: USER } });
    expect((await call("POST", "/api/identity/facial/enrollment/initiate", { consent: true })).body.code).toBe("EMERGENCY_LOCK_ACTIVE");
  });
});

describe("removing the duress PIN after using it: the real PIN and password, then a code to the email; no face check", () => {
  const PIN = "4826";
  const DURESS = "1212"; // a repeating pattern is accepted

  it("set → used (duress on, cover answers) → removed with the real PIN + password → account normal", async () => {
    const set = await call("POST", "/api/security/duress-pin", { pin: DURESS, currentPin: PIN, password: PASSWORD });
    expect(set.status).toBe(200);
    // The duress PIN is typed somewhere: duress mode switches on silently.
    const { verifyTransferPin } = await import("../pin");
    expect((await verifyTransferPin(USER, DURESS)).duress).toBe(true);
    expect(await restrictionOf()).toBe("DURESS");
    await client.query(`INSERT INTO virtual_cards (user_id, card_id, status, freeze_reason) VALUES ($1, 'card_1', 'frozen', 'SECURITY_DURESS')`, [USER]);

    // Typing the duress PIN again to remove it only gets the cover, and nothing changes.
    const withDuress = await call("DELETE", "/api/security/duress-pin", { currentPin: DURESS, password: PASSWORD });
    expect(withDuress.status).toBe(503);
    expect(await restrictionOf()).toBe("DURESS");
    // A wrong password changes nothing either.
    expect((await call("DELETE", "/api/security/duress-pin", { currentPin: PIN, password: "nope" })).status).toBe(401);
    expect(await restrictionOf()).toBe("DURESS");

    // The real PIN and password: a code goes to the email on the account. Nothing removed yet.
    const sent = await call("DELETE", "/api/security/duress-pin", { currentPin: PIN, password: PASSWORD });
    expect(sent.status).toBe(202);
    expect(sent.body).toMatchObject({ code: "CODE_SENT", via: "email" });
    expect(await restrictionOf()).toBe("DURESS");
    // A wrong code changes nothing.
    expect((await call("DELETE", "/api/security/duress-pin", { currentPin: PIN, password: PASSWORD, code: "000000" })).status).toBe(400);
    expect(await restrictionOf()).toBe("DURESS");
    // The right code: removed, duress mode ended, the account is back to normal.
    const removed = await call("DELETE", "/api/security/duress-pin", { currentPin: PIN, password: PASSWORD, code: "135790" });
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ success: true, duressPin: { set: false }, duressEnded: true });
    expect(await restrictionOf()).toBeNull();
    const row = (await client.query<any>(`SELECT duress_pin_hash FROM users WHERE id = $1`, [USER])).rows[0];
    expect(row.duress_pin_hash).toBeNull();
    const inc = (await client.query<any>(`SELECT status FROM security_incidents WHERE user_id = $1 AND kind = 'DURESS'`, [USER])).rows;
    expect(inc.map((r) => r.status)).toEqual(["RECOVERED"]);
    const ev = (await client.query<any>(`SELECT event FROM security_incident_events WHERE user_id = $1 ORDER BY id`, [USER])).rows.map((r) => r.event);
    expect(ev).toEqual(expect.arrayContaining(["DURESS_PIN_REMOVED", "RESTRICTION_LIFTED"]));
    // Security settings show it off.
    expect((await call("GET", "/api/security/protection")).body.duressPin.set).toBe(false);
  });

  it("removing it without duress mode on: just removed", async () => {
    expect((await call("POST", "/api/security/duress-pin", { pin: "1111", currentPin: PIN, password: PASSWORD })).status).toBe(200);
    expect((await call("DELETE", "/api/security/duress-pin", { currentPin: PIN, password: PASSWORD })).status).toBe(202);
    const removed = await call("DELETE", "/api/security/duress-pin", { currentPin: PIN, password: PASSWORD, code: "135790" });
    expect(removed.status).toBe(200);
    expect(removed.body.duressEnded).toBeUndefined();
    expect(await restrictionOf()).toBeNull();
  });

  it("under an Emergency Lock, removal waits for recovery", async () => {
    expect((await call("POST", "/api/security/duress-pin", { pin: "2222", currentPin: PIN, password: PASSWORD })).status).toBe(200);
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor: { type: "CUSTOMER", id: USER } });
    const r = await call("DELETE", "/api/security/duress-pin", { currentPin: PIN, password: PASSWORD });
    expect(r.body.code).toBe("EMERGENCY_LOCK_ACTIVE");
    expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
  });
});
