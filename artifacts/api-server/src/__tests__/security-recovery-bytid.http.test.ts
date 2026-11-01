import type { AddressInfo } from "node:net";

import bcrypt from "bcryptjs";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createIdentityTestDb, truncateIdentity } from "../identity/__tests__/pgliteHarness";

/*
 * Emergency Lock / Duress recovery (src/security/) joined to the Identity system (src/identity/).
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

const pass = (id: string, status = "passed") => { const x = bytidState.sessions.get(id); x.status = status; x.usable_for_face_match = status === "passed"; };

describe("emergency-lock recovery with bytID liveness + BVN photo match", () => {
  beforeEach(() => { bytidState.sessions.clear(); bytidState.matches.length = 0; bytidState.next = { status: "verified", face: "matched", score: 92, duplicate: "clear" }; });

  it("lock → email → password → bytID live selfie matched to the BVN photo → unlocked", async () => {
    const id = await lockAndProve();
    const st = await call("GET", "/api/security/recovery/status");
    expect(st.body.recovery).toMatchObject({ faceCheckMethod: "LIVENESS", faceCheckProvider: "bytid" });
    const start = await call("POST", "/api/security/recovery/face/start", { requestId: id });
    expect(start.status).toBe(201);
    expect(start.body.provider).toBe("bytid");
    expect(bytidState.sessions.get(start.body.sessionId).redirect).toBe("https://pulsepay.test/identity/liveness-return");

    // Not finished yet.
    expect((await call("POST", "/api/security/recovery/face/confirm", { requestId: id })).status).toBe(202);
    pass(start.body.sessionId);
    const ok = await call("POST", "/api/security/recovery/face/confirm", { requestId: id });
    expect(ok.status).toBe(200);
    expect(ok.body.recovery.nextStep).toBe("READY");
    // The BVN sent was the customer's own, decrypted server-side.
    expect(bytidState.matches[0]).toMatchObject({ kind: "bvn", idNumber: "22244444444", livenessSessionId: start.body.sessionId });
    expect((await call("POST", "/api/security/recovery/complete", { requestId: id })).status).toBe(200);
    expect(await restrictionOf()).toBeNull();
    const rec = (await client.query<any>(`SELECT face_method, liveness_session_id FROM security_recovery_requests WHERE id = $1`, [id])).rows[0];
    expect(rec).toEqual({ face_method: "bytid:LIVENESS+BVN_PHOTO", liveness_session_id: null });
  });

  it("the app cannot substitute its own session id: the stored one is used", async () => {
    const id = await lockAndProve();
    const start = await call("POST", "/api/security/recovery/face/start", { requestId: id });
    // An attacker passes some other passed session.
    const other = await (await import("../identity/providers/bytid.js")).bytid.createLivenessSession({ reference: "x" });
    pass(other.id);
    const r = await call("POST", "/api/security/recovery/face/confirm", { requestId: id, sessionId: other.id });
    expect(r.status).toBe(202); // still reading the stored, unfinished session
    expect(bytidState.matches).toHaveLength(0);
    void start;
  });

  for (const [label, next] of [
    ["a face that does not match the BVN photo", { status: "verified", face: "not_matched", score: 31, duplicate: "clear" }],
    ["a match below the score threshold", { status: "verified", face: "matched", score: 70, duplicate: "clear" }],
    ["a face already verified as someone else", { status: "verified", face: "matched", score: 95, duplicate: "flagged" }],
    ["a BVN the registry cannot find", { status: "not_found", face: "unavailable", score: 0, duplicate: "clear" }],
  ] as const) {
    it(`${label} keeps the account locked`, async () => {
      bytidState.next = next as any;
      const id = await lockAndProve();
      const start = await call("POST", "/api/security/recovery/face/start", { requestId: id });
      pass(start.body.sessionId);
      expect((await call("POST", "/api/security/recovery/face/confirm", { requestId: id })).status).toBe(401);
      expect((await call("POST", "/api/security/recovery/complete", { requestId: id })).body.code).toBe("RECOVERY_INCOMPLETE");
      expect(await restrictionOf()).toBe("EMERGENCY_LOCK");
    });
  }

  it("a failed liveness check (spoof) keeps the account locked and the session is not reused", async () => {
    const id = await lockAndProve();
    const start = await call("POST", "/api/security/recovery/face/start", { requestId: id });
    pass(start.body.sessionId, "failed");
    expect((await call("POST", "/api/security/recovery/face/confirm", { requestId: id })).status).toBe(401);
    expect(bytidState.matches).toHaveLength(0);
    const after = (await client.query<any>(`SELECT liveness_session_id FROM security_recovery_requests WHERE id = $1`, [id])).rows[0];
    expect(after.liveness_session_id).toBeNull();
  });

  it("no selfie before the email code and password", async () => {
    await restriction.activateSecurityRestriction(USER, "EMERGENCY_LOCK", { via: "test", actor: { type: "CUSTOMER", id: USER } });
    const id = (await call("POST", "/api/security/recovery/start", {})).body.recovery.id;
    expect((await call("POST", "/api/security/recovery/face/start", { requestId: id })).body.code).toBe("STEPS_OUT_OF_ORDER");
  });
});
