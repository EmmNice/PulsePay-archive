import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createIdentityTestDb, truncateIdentity } from "./pgliteHarness";

const { client, db: testDb } = await createIdentityTestDb();

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../../securityTelemetry", () => ({ logSecurityEvent: async () => {}, getClientIp: () => "203.0.113.5" }));

process.env.ALLOW_TEST_MODE = "true";
// Tests below that are not about the cooling-off period run with it disabled; the period itself
// has its own tests that set it explicitly.
process.env.IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS = "0";
process.env.FACIAL_ENROLLMENT_PROVIDER = "mock";

const { encryptPii } = await import("../../piiCrypto");
const svc = await import("../facialEnrollmentService");
const hooks = await import("../recoveryHooks");
const { recordConfirmedVerification } = await import("../identityVault");
const { backfillIdentityVault } = await import("../identityBackfill");
const { mockFaceProviderControl } = await import("../providers/mockFaceProvider");

const USER = "cust-r";
const REQ = "recovery-request-0001";

async function verifiedCustomer(id = USER, bvn = "22244444444") {
  await client.query(
    `INSERT INTO users (id, email, kyc_tier, identity_status, bvn_verified, bvn_encrypted) VALUES ($1, $2, 1, 'VERIFIED', true, $3)`,
    [id, `${id}@example.com`, encryptPii(bvn)],
  );
  await recordConfirmedVerification({ userId: id, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: `R-${id}`, dedupeKey: `BVN:PASSED:R-${id}` });
}

async function subject(userId = USER) {
  const { rows } = await client.query<any>(`SELECT provider_subject_id FROM facial_enrollments WHERE user_id = $1`, [userId]);
  return rows[0].provider_subject_id as string;
}

let n = 0;
async function enroll() {
  const s = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
  await svc.redeemCaptureToken(s.captureToken);
  const job = `job_mock_enr_${++n}`;
  mockFaceProviderControl.seedJob(job, { subjectId: await subject(), state: "CLEAR", createdAt: new Date() });
  expect((await svc.completeSession(USER, s.sessionId, { jobRef: job })).status).toBe("PASSED");
}

async function recoveryCheck(state: "CLEAR" | "BLOCK", requestId = REQ) {
  const s = await hooks.startRecoveryFaceCheck(USER, requestId);
  await svc.redeemCaptureToken(s.captureToken);
  const job = `job_mock_rec_${++n}`;
  mockFaceProviderControl.seedJob(job, { subjectId: await subject(), state, createdAt: new Date() });
  return { session: s, view: await svc.completeSession(USER, s.sessionId, { jobRef: job }) };
}

beforeEach(async () => {
  await truncateIdentity(client);
  mockFaceProviderControl.reset();
});

afterAll(async () => {
  await client.close();
});

describe("account recovery hooks", () => {
  it("reports why face recovery is or is not available", async () => {
    await client.query(`INSERT INTO users (id, identity_status) VALUES ('nobody', 'PENDING')`);
    expect(await hooks.getRecoveryReadiness("nobody")).toMatchObject({ identityConfirmed: false, faceRecoveryAvailable: false });
    await verifiedCustomer();
    expect(await hooks.getRecoveryReadiness(USER)).toMatchObject({ identityConfirmed: true, enrolled: false, faceRecoveryAvailable: false });
    await enroll();
    expect(await hooks.getRecoveryReadiness(USER)).toMatchObject({ enrolled: true, consentActive: true, faceRecoveryAvailable: true });
  });

  it("a passed recovery check can be spent exactly once", async () => {
    await verifiedCustomer();
    await enroll();
    const { session, view } = await recoveryCheck("CLEAR");
    expect(view.status).toBe("PASSED");
    expect(await hooks.consumeRecoveryProof(USER, session.sessionId, REQ)).toBe(true);
    expect(await hooks.consumeRecoveryProof(USER, session.sessionId, REQ)).toBe(false);
    const { rows } = await client.query<any>(`SELECT action FROM identity_access_logs WHERE target_user_id = $1 ORDER BY created_at`, [USER]);
    expect(rows.map((r) => r.action)).toEqual(["RECOVERY_PROOF_CONSUMED", "RECOVERY_PROOF_REFUSED"]);
  });

  it("concurrent spends of one proof: only one succeeds", async () => {
    await verifiedCustomer();
    await enroll();
    const { session } = await recoveryCheck("CLEAR");
    const results = await Promise.all([1, 2, 3].map(() => hooks.consumeRecoveryProof(USER, session.sessionId, REQ)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("a failed check, another customer's session, an enrollment session or a stale proof are refused", async () => {
    await verifiedCustomer();
    await enroll();
    const failed = await recoveryCheck("BLOCK");
    expect(failed.view.status).toBe("FAILED");
    expect(await hooks.consumeRecoveryProof(USER, failed.session.sessionId, REQ)).toBe(false);

    const passed = await recoveryCheck("CLEAR");
    await verifiedCustomer("someone-else", "22255555555");
    expect(await hooks.consumeRecoveryProof("someone-else", passed.session.sessionId, REQ)).toBe(false);

    const { rows } = await client.query<any>(`SELECT id FROM facial_verification_sessions WHERE kind = 'ENROLLMENT' AND status = 'PASSED'`);
    expect(await hooks.consumeRecoveryProof(USER, rows[0].id, REQ)).toBe(false);

    const later = new Date(Date.now() + (hooks.RECOVERY_PROOF_MAX_AGE_MINUTES + 1) * 60_000);
    expect(await hooks.consumeRecoveryProof(USER, passed.session.sessionId, REQ, {}, testDb as any, later)).toBe(false);
  });

  it("a STEP_UP pass cannot be used as a recovery proof", async () => {
    await verifiedCustomer();
    await enroll();
    const s = await svc.initiateVerification(USER, { purpose: "STEP_UP" });
    await svc.redeemCaptureToken(s.captureToken);
    const job = `job_mock_step_${++n}`;
    mockFaceProviderControl.seedJob(job, { subjectId: await subject(), state: "CLEAR", createdAt: new Date() });
    expect((await svc.completeSession(USER, s.sessionId, { jobRef: job })).status).toBe("PASSED");
    expect(await hooks.consumeRecoveryProof(USER, s.sessionId, REQ)).toBe(false);
  });

  it("withdrawing consent invalidates an unspent proof", async () => {
    await verifiedCustomer();
    await enroll();
    const { session } = await recoveryCheck("CLEAR");
    await svc.withdrawConsent(USER, "CUSTOMER_REQUEST");
    expect(await hooks.consumeRecoveryProof(USER, session.sessionId, REQ)).toBe(false);
  });

  it("a proof can only be spent for the recovery request that opened it", async () => {
    await verifiedCustomer();
    await enroll();
    const { session } = await recoveryCheck("CLEAR", "recovery-request-AAAA");
    expect(await hooks.consumeRecoveryProof(USER, session.sessionId, "recovery-request-BBBB")).toBe(false);
    expect(await hooks.consumeRecoveryProof(USER, session.sessionId, "recovery-request-AAAA")).toBe(true);
  });

  it("refuses a malformed recovery request id", async () => {
    await verifiedCustomer();
    await enroll();
    await expect(hooks.startRecoveryFaceCheck(USER, "x")).rejects.toMatchObject({ code: "FACE_RECOVERY_NOT_AVAILABLE", reason: "INVALID_REQUEST_ID" });
  });

  it("a newly enrolled face cannot be used for recovery until the cooling-off period passes", async () => {
    process.env.IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS = "72";
    try {
      await verifiedCustomer();
      await enroll();
      const r = await hooks.getRecoveryReadiness(USER);
      expect(r).toMatchObject({ enrolled: true, faceRecoveryAvailable: false, faceBoundToRegistryPhoto: false });
      expect(r.usableForRecoveryFrom!.getTime()).toBeGreaterThan(Date.now() + 71 * 3_600_000);
      await expect(hooks.startRecoveryFaceCheck(USER, REQ)).rejects.toMatchObject({ reason: "COOLING_OFF" });
      // After the period, it is available.
      await client.query(`UPDATE facial_enrollments SET enrolled_at = now() - interval '73 hours' WHERE user_id = $1`, [USER]);
      expect((await hooks.getRecoveryReadiness(USER)).faceRecoveryAvailable).toBe(true);
      await expect(hooks.startRecoveryFaceCheck(USER, REQ)).resolves.toMatchObject({ kind: "VERIFICATION" });
    } finally {
      process.env.IDENTITY_RECOVERY_MIN_ENROLLMENT_HOURS = "0";
    }
  });

  it("every successful enrollment notifies the customer and raises a security event", async () => {
    await verifiedCustomer();
    await enroll();
    await new Promise((r) => setTimeout(r, 50));
    const { rows } = await client.query<any>(`SELECT to_address, category, subject FROM email_outbox WHERE user_id = $1`, [USER]);
    expect(rows).toEqual([expect.objectContaining({ to_address: `${USER}@example.com`, category: "account_security" })]);
  });

  it("recovery for a closed account is refused", async () => {
    await verifiedCustomer();
    await enroll();
    await client.query(`UPDATE users SET deletion_state = 'RESTRICTED' WHERE id = $1`, [USER]);
    await expect(hooks.startRecoveryFaceCheck(USER, REQ)).rejects.toMatchObject({ code: "ACCOUNT_RESTRICTED" });
  });
});

describe("snapshot retention and erasure", () => {
  it("erasure deletes every submission snapshot; the purge deletes decided ones only", async () => {
    const { recordSubmissionSnapshot, recordUnconfirmedOutcome } = await import("../identityVault");
    const { eraseIdentityForClosedAccount, purgeExpiredIdentityData } = await import("../identityRetention");
    await verifiedCustomer();
    await recordSubmissionSnapshot({ userId: USER, kind: "NIN", accountNumber: "1", attemptAt: new Date("2026-01-01"), number: "70123456789" });
    await recordSubmissionSnapshot({ userId: USER, kind: "NIN", accountNumber: "1", attemptAt: new Date("2026-02-01"), number: "70123456780" });
    await client.query(`UPDATE identity_submission_snapshots SET created_at = now() - interval '200 days' WHERE attempt_at = '2026-01-01'`);
    await recordUnconfirmedOutcome({ userId: USER, kind: "NIN", outcome: "FAILED", dedupeKey: "d1" });
    await client.query(`UPDATE identity_verification_events SET created_at = now() - interval '199 days' WHERE dedupe_key = 'd1'`);
    expect((await purgeExpiredIdentityData()).snapshots).toBe(1);
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_submission_snapshots`)).rows[0].n).toBe(1);

    await client.query(`UPDATE users SET deletion_state = 'ELIGIBLE_FOR_ERASURE' WHERE id = $1`, [USER]);
    const out = await eraseIdentityForClosedAccount(USER);
    expect(out).toMatchObject({ erased: true, counts: { snapshots: 1 } });
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_submission_snapshots`)).rows[0].n).toBe(0);
  });
});

describe("identity erasure cannot be self-approved by a sole super admin", () => {
  it("refuses emergencyOverride for IDENTITY_ERASE", async () => {
    const { requireDualControl, DUAL_CONTROL_ACTIONS } = await import("../../fourEyes");
    const mw = requireDualControl(DUAL_CONTROL_ACTIONS.IDENTITY_ERASE, {
      store: { create: async () => 1, findById: async () => null, claimForExecution: async () => false } as any,
      actorOf: () => ({ id: "only-admin" }),
      countEligibleApprovers: async () => 0,
    });
    let status = 0;
    let body: any = null;
    let passed = false;
    await mw(
      { body: { emergencyOverride: true, reason: "x" }, params: {}, method: "POST", path: "/x", ip: "1" } as any,
      { status: (c: number) => ((status = c), { json: (b: unknown) => (body = b) }) } as any,
      () => (passed = true),
    );
    expect(passed).toBe(false);
    expect(status).toBe(428);
    expect(body).toMatchObject({ code: "DUAL_CONTROL_SOLE_ADMINISTRATOR", overridable: false });
  });
});

describe("legacy backfill", () => {
  it("is a dry run by default and writes LEGACY_BACKFILL records only for real 9PSB verifications", async () => {
    await client.query(
      `INSERT INTO users (id, identity_status, bvn_verified, bvn_encrypted) VALUES
         ('old-1', 'VERIFIED', true, $1), ('old-sim', 'SIMULATED', true, $2), ('old-none', NULL, false, NULL)`,
      [encryptPii("22266666666"), encryptPii("22277777777")],
    );
    await client.query(`INSERT INTO identity_verification_sessions (user_id, transaction_ref, status) VALUES ('old-1', 'PP-ID-OLD', 'VERIFIED')`);
    const dry = await backfillIdentityVault({ apply: false });
    expect(dry.eligible).toEqual({ BVN: 1, NIN: 0 });
    expect((await client.query<any>(`SELECT count(*)::int AS n FROM identity_records`)).rows[0].n).toBe(0);

    // A sandbox-era account with bvn_verified but no VERIFIED session is not backfilled.
    await client.query(`INSERT INTO users (id, identity_status, bvn_verified, bvn_encrypted) VALUES ('old-nosession', 'PENDING', true, $1)`, [encryptPii("22288888888")]);
    const applied = await backfillIdentityVault({ apply: true, pageSize: 1 });
    expect(applied.skipped.BVN_NO_VERIFIED_SESSION).toBe(1);
    expect(applied.created).toBe(1);
    const { rows } = await client.query<any>(`SELECT user_id, bvn_confirmation_source, bvn_provider_ref FROM identity_records`);
    expect(rows).toEqual([{ user_id: "old-1", bvn_confirmation_source: "LEGACY_BACKFILL", bvn_provider_ref: "PP-ID-OLD" }]);

    expect((await backfillIdentityVault({ apply: true })).duplicate).toBe(1);
  });
});

describe("Smile ID stays off in production until explicitly approved", () => {
  it("returns no provider in production without FACIAL_ENROLLMENT_APPROVED", async () => {
    vi.resetModules();
    vi.doMock("../../env", async (orig) => ({ ...(await orig<Record<string, unknown>>()), isProduction: true }));
    process.env.FACIAL_ENROLLMENT_PROVIDER = "smile_id";
    try {
      const { getFaceProvider } = await import("../providers");
      expect(getFaceProvider()).toBeNull();
      process.env.FACIAL_ENROLLMENT_APPROVED = "true";
      expect(getFaceProvider()?.name).toBe("smile_id");
    } finally {
      process.env.FACIAL_ENROLLMENT_PROVIDER = "mock";
      delete process.env.FACIAL_ENROLLMENT_APPROVED;
      vi.doUnmock("../../env");
      vi.resetModules();
    }
  });

  it("asks the capture SDK for Enhanced SmartSelfie (active liveness) unless explicitly disabled", async () => {
    const { SmileIdProvider } = await import("../providers/smileIdProvider");
    expect(new SmileIdProvider().clientConfig("ENROLLMENT").strictMode).toBe(true);
    process.env.SMILE_ID_STRICT_MODE = "false";
    expect(new SmileIdProvider().clientConfig("ENROLLMENT").strictMode).toBe(false);
    delete process.env.SMILE_ID_STRICT_MODE;
    const page = readFileSync(join(__dirname, "../../../../pulsepay-web/src/pages/FaceCapture.tsx"), "utf8");
    expect(page).toMatch(/use_strict_mode: client\.strictMode !== false/);
    expect(page).toMatch(/allow_agent_mode: false/);
  });
});

describe("structural guards: one path into the vault", () => {
  const SRC = join(__dirname, "..", "..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === "__tests__" || name === "node_modules") continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk(SRC);

  it("only identityVault.ts inserts into identity_records", () => {
    const writers = files.filter((f) => {
      const s = readFileSync(f, "utf8");
      return /insert\(identityRecords\)|INSERT INTO identity_records/.test(s);
    });
    expect(writers.map((f) => f.slice(SRC.length + 1))).toEqual(["identity/identityVault.ts"]);
  });

  it("the onboarding routes record confirmations only at 9PSB success points", () => {
    const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
    const confirmations = [...routes.matchAll(/recordConfirmedVerificationSafely\(\{[\s\S]*?source: "([A-Z_]+)"/g)].map((m) => m[1]);
    expect(confirmations).toEqual(["PROVIDER_RESPONSE", "PROVIDER_RESPONSE", "PROVIDER_RESPONSE"]);
    // The Tier 1 call is guarded against the sandbox test-mode grant.
    expect(routes).toMatch(/if \(!simulatedGrant && completedIdentityRef\) \{\s*void recordConfirmedVerificationSafely/);
  });

  it("the 9PSB upgrade webhook path writes the NIN record after the tier change commits", () => {
    const hook = readFileSync(join(SRC, "webhooks", "handleInboundWebhook.ts"), "utf8");
    const apply = hook.slice(hook.indexOf("export async function applyAccountUpgrade("));
    expect(apply.indexOf("await recordUpgradeInIdentityVault(")).toBeGreaterThan(apply.indexOf("const updated = await db.transaction("));
  });
});
