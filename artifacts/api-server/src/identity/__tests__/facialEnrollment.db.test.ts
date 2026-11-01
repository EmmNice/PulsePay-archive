import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createIdentityTestDb, truncateIdentity } from "./pgliteHarness";

/**
 * Facial enrollment and verification against the SIMULATED provider.
 *
 * Every biometric outcome in this file is one the test seeded into `MockFaceProvider`. Nothing
 * here measures a face: these tests prove PulsePay's decision logic, consent, replay and
 * attempt controls — not Smile ID's liveness model. Results recorded here carry
 * environment = SIMULATED, and a test below asserts that.
 */

const { client, db: testDb } = await createIdentityTestDb();

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const securityEvents: string[] = [];
vi.mock("../../securityTelemetry", () => ({
  logSecurityEvent: async (type: string) => {
    securityEvents.push(type);
  },
  getClientIp: () => "203.0.113.5",
}));

process.env.ALLOW_TEST_MODE = "true";
process.env.FACIAL_ENROLLMENT_PROVIDER = "mock";
process.env.MOCK_FACE_WEBHOOK_SECRET = "mock-secret";

const { encryptPii } = await import("../../piiCrypto");
const svc = await import("../facialEnrollmentService");
const { mockFaceProviderControl } = await import("../providers/mockFaceProvider");
const { eraseBiometricsForClosure, purgeExpiredIdentityData } = await import("../identityRetention");
const { recordConfirmedVerification } = await import("../identityVault");

const USER = "cust-1";
const OTHER = "cust-2";

async function insertUser(id: string, opts: { status?: string; bvn?: string; suspended?: boolean } = {}) {
  await client.query(
    `INSERT INTO users (id, email, kyc_tier, identity_status, bvn_verified, bvn_encrypted, is_suspended, face_template_encrypted)
     VALUES ($1, $2, 1, $3, true, $4, $5, 'legacy-cipher')`,
    [id, `${id}@example.com`, opts.status ?? "VERIFIED", encryptPii(opts.bvn ?? (id === USER ? "22211111111" : "22222222222")), opts.suspended ?? false],
  );
  // 9PSB confirmed this identity — the only way a vault record (and so facial eligibility) exists.
  if ((opts.status ?? "VERIFIED") === "VERIFIED") {
    await recordConfirmedVerification({
      userId: id, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: `PSB-${id}`, dedupeKey: `BVN:PASSED:PSB-${id}`,
    });
  }
}

async function subjectOf(userId: string): Promise<string> {
  const { rows } = await client.query<any>(`SELECT provider_subject_id FROM facial_enrollments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [userId]);
  return rows[0].provider_subject_id;
}

let jobSeq = 0;
function nextJob(): string {
  jobSeq += 1;
  return `job_mock_${jobSeq}`;
}

/** Open an enrollment and redeem its capture token, as the capture page would. */
async function openRedeemed(userId = USER) {
  const opened = await svc.initiateEnrollment(userId, { consentGranted: true, ip: null });
  await svc.redeemCaptureToken(opened.captureToken);
  return opened;
}

/** Open an enrollment, redeem the capture token, and seed the provider with a job for it. */
async function captureEnrollment(state: "CLEAR" | "BLOCK" | "ATTENTION" | "ERROR", userId = USER) {
  const opened = await svc.initiateEnrollment(userId, { consentGranted: true, ip: "203.0.113.5" });
  await svc.redeemCaptureToken(opened.captureToken);
  const job = nextJob();
  mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(userId), state, createdAt: new Date() });
  return { opened, job };
}

beforeAll(() => {
  mockFaceProviderControl.reset();
});

beforeEach(async () => {
  await truncateIdentity(client);
  mockFaceProviderControl.reset();
  securityEvents.length = 0;
  await insertUser(USER);
});

afterAll(async () => {
  await client.close();
});

describe("eligibility: a face is only linked to an identity 9PSB verified", () => {
  it("refuses a customer whose identity 9PSB has not confirmed (submission only, no vault record)", async () => {
    await client.query(`INSERT INTO users (id, identity_status, bvn_verified) VALUES ('pending-cust', 'PENDING', false)`);
    await expect(svc.initiateEnrollment("pending-cust", { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "KYC_NOT_VERIFIED" });
  });

  it("refuses a verified-looking account with no 9PSB confirmation in the vault", async () => {
    await client.query(`INSERT INTO users (id, identity_status, bvn_verified) VALUES ('flags-only', 'VERIFIED', true)`);
    await expect(svc.initiateEnrollment("flags-only", { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "KYC_NOT_VERIFIED" });
  });

  it("refuses a SIMULATED (sandbox auto-granted) identity", async () => {
    await insertUser("sim-cust", { status: "SIMULATED", bvn: "22233333333" });
    await expect(svc.initiateEnrollment("sim-cust", { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "KYC_NOT_VERIFIED" });
  });

  it("allows a Tier 1-verified customer whose Tier 2 is still pending at 9PSB", async () => {
    await client.query(`UPDATE users SET identity_status = 'PENDING' WHERE id = $1`, [USER]);
    await expect(svc.initiateEnrollment(USER, { consentGranted: true, ip: null })).resolves.toMatchObject({ kind: "ENROLLMENT" });
  });

  it("refuses a suspended account", async () => {
    await client.query(`UPDATE users SET is_suspended = true WHERE id = $1`, [USER]);
    await expect(svc.initiateEnrollment(USER, { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "ACCOUNT_RESTRICTED" });
  });

  it("refuses an identity flagged as a duplicate of another account", async () => {
    // OTHER is confirmed by 9PSB with the same BVN as USER: BOTH accounts are blocked.
    await insertUser(OTHER, { bvn: "22211111111" });
    await expect(svc.initiateEnrollment(USER, { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "IDENTITY_UNDER_REVIEW" });
    await expect(svc.initiateEnrollment(OTHER, { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "IDENTITY_UNDER_REVIEW" });
  });

  it("requires explicit consent and records it with the notice version", async () => {
    await expect(svc.initiateEnrollment(USER, { consentGranted: false, ip: null })).rejects.toMatchObject({ code: "CONSENT_REQUIRED" });
    await svc.initiateEnrollment(USER, { consentGranted: true, ip: "203.0.113.5" });
    const { rows } = await client.query<any>(`SELECT * FROM biometric_consents WHERE user_id = $1`, [USER]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ purpose: "FACIAL_ENROLLMENT", granted_ip: "203.0.113.5", withdrawn_at: null });
    expect(rows[0].notice_version).toMatch(/biometric/);
  });

  it("answers 503 when no provider is configured, without touching anything", async () => {
    process.env.FACIAL_ENROLLMENT_PROVIDER = "";
    try {
      await expect(svc.initiateEnrollment(USER, { consentGranted: true, ip: null })).rejects.toMatchObject({
        code: "FACIAL_ENROLLMENT_UNAVAILABLE",
        httpStatus: 503,
      });
    } finally {
      process.env.FACIAL_ENROLLMENT_PROVIDER = "mock";
    }
  });
});

describe("successful enrollment (SIMULATED provider)", () => {
  it("is decided from the provider's server-side status and links to the verified identity", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(result.status).toBe("PASSED");
    expect(result.environment).toBe("SIMULATED");

    const enr = await client.query<any>(`SELECT * FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0]).toMatchObject({ status: "ENROLLED", enrollment_job_ref: job, environment: "SIMULATED" });
    expect(enr.rows[0].provider_subject_id).toMatch(/^pp_[0-9a-f]{32}$/);
    expect(enr.rows[0].provider_subject_id).not.toContain(USER);

    const rec = await client.query<any>(`SELECT facial_status FROM identity_records WHERE user_id = $1`, [USER]);
    expect(rec.rows[0].facial_status).toBe("ENROLLED");
    const ev = await client.query<any>(`SELECT * FROM identity_verification_events WHERE kind = 'FACIAL_ENROLLMENT'`);
    expect(ev.rows[0]).toMatchObject({ outcome: "PASSED", environment: "SIMULATED", provider_ref: job });
  });

  it("stores no image or biometric template anywhere", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    const { rows } = await client.query<any>(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name IN ('facial_enrollments','facial_verification_sessions','identity_records')
    `);
    const cols = rows.map((r) => r.column_name).join(",");
    expect(cols).not.toMatch(/image|selfie|template|photo|embedding/);
  });
});

describe("a client cannot claim success", () => {
  it("ignores a 'success' body with no job — the session stays undecided", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: null });
    expect(result.status).toBe("CREATED");
    const enr = await client.query<any>(`SELECT status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0].status).toBe("PENDING");
  });

  it("does not pass while the provider is still processing", async () => {
    const opened = await openRedeemed();
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "PROCESSING", createdAt: new Date() });
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(result.status).toBe("SUBMITTED");
  });

  it("treats a provider 'attention' (manual review) as REVIEW, never a pass", async () => {
    const { opened, job } = await captureEnrollment("ATTENTION");
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(result.status).toBe("REVIEW");
    const enr = await client.query<any>(`SELECT status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0].status).toBe("PENDING");
  });
});

describe("failed liveness — photograph, video replay, spoof (SIMULATED verdicts)", () => {
  it("records a provider BLOCK as FAILED with LIVENESS_OR_MATCH_FAILED and raises a security event", async () => {
    const { opened, job } = await captureEnrollment("BLOCK");
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(result).toMatchObject({ status: "FAILED", resultCode: "LIVENESS_OR_MATCH_FAILED" });
    expect(securityEvents).toContain("facial_biometric_rejected");
    const rec = await client.query<any>(`SELECT facial_status FROM identity_records WHERE user_id = $1`, [USER]);
    expect(rec.rows[0].facial_status).toBe("FAILED");
  });

  it("locks facial checks after consecutive failures", async () => {
    for (let i = 0; i < 3; i++) {
      const { opened, job } = await captureEnrollment("BLOCK");
      await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    }
    await expect(svc.initiateEnrollment(USER, { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "FACIAL_LOCKED", httpStatus: 429 });
  });

  it("caps sessions per day", async () => {
    for (let i = 0; i < 6; i++) await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await expect(svc.initiateEnrollment(USER, { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "DAILY_LIMIT_REACHED" });
  });
});

describe("replay attacks", () => {
  it("rejects another subject's job (provider answers not-found for it)", async () => {
    await insertUser(OTHER);
    const other = await captureEnrollment("CLEAR", OTHER);
    const mine = await openRedeemed();
    const result = await svc.completeSession(USER, mine.sessionId, { jobRef: other.job });
    expect(result.status).toBe("SUBMITTED");
    // After the grace window the session is closed as an ERROR — not left open forever, and not a
    // FAILED that would count toward the customer's lockout (a bogus pointer must not lock anyone out).
    const later = new Date(Date.now() + 11 * 60_000);
    const settled = await svc.settleSession(mine.sessionId, testDb as any, later);
    expect(settled).toMatchObject({ status: "ERROR", resultCode: "JOB_NOT_FOUND_FOR_SUBJECT" });
    expect(securityEvents).toContain("facial_job_replay_attempt");
  });

  it("rejects a job created before the session was opened (old capture replayed)", async () => {
    const opened = await openRedeemed();
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, {
      subjectId: await subjectOf(USER),
      state: "CLEAR",
      createdAt: new Date(Date.now() - 60 * 60_000),
    });
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(result).toMatchObject({ status: "FAILED", resultCode: "JOB_PREDATES_SESSION" });
  });

  it("refuses a job that already decided another session", async () => {
    const first = await captureEnrollment("BLOCK");
    await svc.completeSession(USER, first.opened.sessionId, { jobRef: first.job });
    const second = await openRedeemed();
    await expect(svc.completeSession(USER, second.sessionId, { jobRef: first.job })).rejects.toMatchObject({ code: "JOB_ALREADY_USED" });
  });

  it("refuses swapping the job on a session that already has one", async () => {
    const { opened, job } = await captureEnrollment("PROCESSING" as any);
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    await expect(svc.completeSession(USER, opened.sessionId, { jobRef: nextJob() })).rejects.toMatchObject({ code: "JOB_ALREADY_USED" });
  });

  it("rejects malformed job ids before calling the provider", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await expect(svc.completeSession(USER, opened.sessionId, { jobRef: "'; DROP TABLE users;--" })).rejects.toMatchObject({ code: "JOB_INVALID" });
  });
});

describe("capture tokens", () => {
  it("redeem exactly once", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    const out = await svc.redeemCaptureToken(opened.captureToken);
    expect(out.providerToken).toContain("mock-token:ENROLLMENT:");
    await expect(svc.redeemCaptureToken(opened.captureToken)).rejects.toMatchObject({ code: "CAPTURE_TOKEN_INVALID" });
  });

  it("are refused after expiry", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    const later = new Date(Date.now() + 60 * 60_000);
    await expect(svc.redeemCaptureToken(opened.captureToken, testDb as any, later)).rejects.toMatchObject({ code: "CAPTURE_TOKEN_INVALID" });
  });

  it("are stored only as a hash", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    const { rows } = await client.query<any>(`SELECT capture_token_hash FROM facial_verification_sessions`);
    expect(rows[0].capture_token_hash).not.toBe(opened.captureToken);
    expect(rows[0].capture_token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a newer session supersedes an older unused one", async () => {
    const a = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await expect(svc.redeemCaptureToken(a.captureToken)).rejects.toMatchObject({ code: "CAPTURE_TOKEN_INVALID" });
  });
});

describe("duplicate enrollment", () => {
  it("refuses a second enrollment once enrolled", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    await expect(svc.initiateEnrollment(USER, { consentGranted: true, ip: null })).rejects.toMatchObject({ code: "ALREADY_ENROLLED", httpStatus: 409 });
  });

  it("concurrent starts produce one enrollment (database-enforced)", async () => {
    await Promise.allSettled([
      svc.initiateEnrollment(USER, { consentGranted: true, ip: null }),
      svc.initiateEnrollment(USER, { consentGranted: true, ip: null }),
      svc.initiateEnrollment(USER, { consentGranted: true, ip: null }),
    ]);
    const { rows } = await client.query<any>(`SELECT count(*)::int AS n FROM facial_enrollments WHERE user_id = $1 AND status IN ('PENDING','ENROLLED')`, [USER]);
    expect(rows[0].n).toBe(1);
  });

  it("the partial unique index itself refuses a second live enrollment", async () => {
    await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await expect(
      client.query(
        `INSERT INTO facial_enrollments (user_id, provider, provider_subject_id, status, consent_id, environment)
         VALUES ($1, 'mock', 'pp_x', 'ENROLLED', 'c', 'SIMULATED')`,
        [USER],
      ),
    ).rejects.toThrow();
  });
});

describe("selfie verification after enrollment", () => {
  async function enroll() {
    const { opened, job } = await captureEnrollment("CLEAR");
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
  }

  it("requires an enrollment", async () => {
    await expect(svc.initiateVerification(USER, { purpose: "ACCOUNT_RECOVERY" })).rejects.toMatchObject({ code: "NOT_ENROLLED" });
  });

  it("passes against the enrolled subject and records the event", async () => {
    await enroll();
    const v = await svc.initiateVerification(USER, { purpose: "ACCOUNT_RECOVERY" });
    const out = await svc.redeemCaptureToken(v.captureToken);
    expect(out.providerToken).toContain("mock-token:AUTHENTICATION:");
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "CLEAR", createdAt: new Date() });
    const result = await svc.completeSession(USER, v.sessionId, { jobRef: job });
    expect(result).toMatchObject({ status: "PASSED", kind: "VERIFICATION" });
    const ev = await client.query<any>(`SELECT outcome FROM identity_verification_events WHERE kind = 'FACIAL_VERIFICATION'`);
    expect(ev.rows[0].outcome).toBe("PASSED");
  });

  it("fails on a non-matching face (SIMULATED BLOCK)", async () => {
    await enroll();
    const v = await svc.initiateVerification(USER, { purpose: "STEP_UP" });
    await svc.redeemCaptureToken(v.captureToken);
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "BLOCK", createdAt: new Date() });
    expect((await svc.completeSession(USER, v.sessionId, { jobRef: job })).status).toBe("FAILED");
    const enr = await client.query<any>(`SELECT status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0].status).toBe("ENROLLED");
  });
});

describe("provider timeouts and outages", () => {
  it("leaves the session open on a timeout and decides it once the provider recovers", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    mockFaceProviderControl.setUnavailable(true);
    const during = await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(during.status).toBe("SUBMITTED");
    mockFaceProviderControl.setUnavailable(false);
    const settled = await svc.reconcileFacialSessions(testDb as any, new Date(Date.now() + 2 * 60_000));
    expect(settled).toBe(1);
    const { rows } = await client.query<any>(`SELECT status FROM facial_verification_sessions WHERE id = $1`, [opened.sessionId]);
    expect(rows[0].status).toBe("PASSED");
  });

  it("returns 503 rather than a broken token when the provider is down at capture start", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    mockFaceProviderControl.setUnavailable(true);
    await expect(svc.redeemCaptureToken(opened.captureToken)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", httpStatus: 503 });
  });

  it("expires an abandoned session", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await svc.reconcileFacialSessions(testDb as any, new Date(Date.now() + 60 * 60_000));
    const { rows } = await client.query<any>(`SELECT status, result_code FROM facial_verification_sessions WHERE id = $1`, [opened.sessionId]);
    expect(rows[0]).toMatchObject({ status: "EXPIRED", result_code: "CAPTURE_NOT_COMPLETED" });
  });

  it("stops polling after the per-session budget", async () => {
    process.env.FACIAL_MAX_STATUS_POLLS = "5";
    try {
      const opened = await openRedeemed();
      const job = nextJob();
      mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "PROCESSING", createdAt: new Date() });
      await svc.completeSession(USER, opened.sessionId, { jobRef: job });
      let last: any;
      for (let i = 0; i < 6; i++) last = await svc.getSessionForUser(USER, opened.sessionId);
      expect(last).toMatchObject({ status: "ERROR", resultCode: "STATUS_POLL_BUDGET_EXHAUSTED" });
    } finally {
      delete process.env.FACIAL_MAX_STATUS_POLLS;
    }
  });
});

describe("ownership and enumeration", () => {
  it("another customer's session is indistinguishable from a missing one", async () => {
    await insertUser(OTHER);
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await expect(svc.getSessionForUser(OTHER, opened.sessionId)).rejects.toMatchObject({ code: "SESSION_NOT_FOUND", httpStatus: 404 });
    await expect(svc.getSessionForUser(OTHER, "00000000-0000-0000-0000-000000000000")).rejects.toMatchObject({ code: "SESSION_NOT_FOUND", httpStatus: 404 });
    await expect(svc.getSessionForUser(OTHER, "not-a-uuid")).rejects.toMatchObject({ code: "SESSION_NOT_FOUND", httpStatus: 404 });
  });
});

describe("provider callbacks", () => {
  it("rejects an unauthenticated callback", async () => {
    const out = await svc.handleProviderWebhook({ "x-mock-signature": "wrong", "smileid-job-id": "job_mock_1" });
    expect(out.status).toBe(401);
    expect(securityEvents).toContain("facial_webhook_rejected");
  });

  it("binds the job by subject and decides via the status query, not the callback", async () => {
    const opened = await openRedeemed();
    const job = nextJob();
    const subject = await subjectOf(USER);
    mockFaceProviderControl.seedJob(job, { subjectId: subject, state: "CLEAR", createdAt: new Date() });
    const out = await svc.handleProviderWebhook({ "x-mock-signature": "mock-secret", "smileid-job-id": job, "user-id": subject });
    expect(out.status).toBe(200);
    const { rows } = await client.query<any>(`SELECT status, provider_job_ref FROM facial_verification_sessions WHERE id = $1`, [opened.sessionId]);
    expect(rows[0]).toMatchObject({ status: "PASSED", provider_job_ref: job });
  });

  it("a duplicated callback is a no-op", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    const subject = await subjectOf(USER);
    const headers = { "x-mock-signature": "mock-secret", "smileid-job-id": job, "user-id": subject };
    await svc.handleProviderWebhook(headers);
    await svc.handleProviderWebhook(headers);
    const ev = await client.query<any>(`SELECT count(*)::int AS n FROM identity_verification_events WHERE kind = 'FACIAL_ENROLLMENT'`);
    expect(ev.rows[0].n).toBe(1);
    const { rows } = await client.query<any>(`SELECT status FROM facial_verification_sessions WHERE id = $1`, [opened.sessionId]);
    expect(rows[0].status).toBe("PASSED");
  });
});

describe("job-to-session binding (review findings)", () => {
  it("a session whose capture page never received a provider token cannot take a job", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "CLEAR", createdAt: new Date() });
    await expect(svc.completeSession(USER, opened.sessionId, { jobRef: job })).rejects.toMatchObject({ code: "JOB_INVALID" });
  });

  it("the webhook will not bind a job to an unredeemed session", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    const job = nextJob();
    const subject = await subjectOf(USER);
    mockFaceProviderControl.seedJob(job, { subjectId: subject, state: "CLEAR", createdAt: new Date() });
    await svc.handleProviderWebhook({ "x-mock-signature": "mock-secret", "smileid-job-id": job, "user-id": subject });
    const { rows } = await client.query<any>(`SELECT status, provider_job_ref FROM facial_verification_sessions WHERE id = $1`, [opened.sessionId]);
    expect(rows[0]).toMatchObject({ status: "CREATED", provider_job_ref: null });
  });

  it("a CLEAR without a creation time is not accepted as a pass", async () => {
    const opened = await openRedeemed();
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "CLEAR", createdAt: null });
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(result).toMatchObject({ status: "REVIEW", resultCode: "JOB_TIME_UNVERIFIABLE" });
    const enr = await client.query<any>(`SELECT status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0].status).toBe("PENDING");
  });

  it("a job created before THIS capture page got its token is rejected, even if after session creation", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "CLEAR", createdAt: new Date() });
    // Token redeemed 10 minutes later than the job was created.
    await svc.redeemCaptureToken(opened.captureToken, testDb as any, new Date(Date.now() + 10 * 60_000));
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: job }, testDb as any, new Date(Date.now() + 10 * 60_000));
    expect(result).toMatchObject({ status: "FAILED", resultCode: "JOB_PREDATES_SESSION" });
  });

  it("refuses to attach a job after the session expired", async () => {
    const opened = await openRedeemed();
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "CLEAR", createdAt: new Date() });
    await expect(
      svc.completeSession(USER, opened.sessionId, { jobRef: job }, testDb as any, new Date(Date.now() + 60 * 60_000)),
    ).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
  });

  it("a newer session supersedes an older SUBMITTED one, so only the newest capture can count", async () => {
    const first = await openRedeemed();
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "PROCESSING", createdAt: new Date() });
    await svc.completeSession(USER, first.sessionId, { jobRef: job });
    await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "CLEAR", createdAt: new Date() });
    const later = await svc.getSessionForUser(USER, first.sessionId);
    expect(later).toMatchObject({ status: "EXPIRED", resultCode: "SUPERSEDED" });
  });

  it("a pass is not turned into an enrollment if the customer was suspended mid-capture", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    await client.query(`UPDATE users SET is_suspended = true WHERE id = $1`, [USER]);
    const result = await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(result).toMatchObject({ status: "REVIEW", resultCode: "ELIGIBILITY_CHANGED" });
    const enr = await client.query<any>(`SELECT status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0].status).toBe("PENDING");
  });

  it("a pass does not stand if the enrollment was revoked while the capture was in flight", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    await svc.completeSession(USER, opened.sessionId, { jobRef: null });
    await client.query(`UPDATE facial_verification_sessions SET provider_job_ref = $1, status = 'SUBMITTED' WHERE id = $2`, [job, opened.sessionId]);
    await client.query(`UPDATE facial_enrollments SET status = 'REVOKED' WHERE user_id = $1`, [USER]);
    const result = await svc.settleSession(opened.sessionId);
    expect(result).toMatchObject({ status: "ERROR", resultCode: "ENROLLMENT_NO_LONGER_PENDING" });
    const rec = await client.query<any>(`SELECT facial_status FROM identity_records WHERE user_id = $1`, [USER]);
    expect(rec.rows[0].facial_status).not.toBe("ENROLLED");
  });

  it("a provider outage at capture start gives the token back", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    mockFaceProviderControl.setUnavailable(true);
    await expect(svc.redeemCaptureToken(opened.captureToken)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    mockFaceProviderControl.setUnavailable(false);
    const out = await svc.redeemCaptureToken(opened.captureToken);
    expect(out.sessionId).toBe(opened.sessionId);
  });
});

describe("consent withdrawal and erasure", () => {
  it("withdrawing while a capture is in flight still marks provider deletion pending", async () => {
    const opened = await openRedeemed();
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "PROCESSING", createdAt: new Date() });
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    await svc.withdrawConsent(USER, "CUSTOMER_REQUEST");
    const enr = await client.query<any>(`SELECT status, provider_deletion_status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0]).toMatchObject({ status: "REVOKED", provider_deletion_status: "PENDING" });
  });

  it("revoking an enrollment that never reached the provider needs no provider deletion", async () => {
    await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await svc.withdrawConsent(USER, "CUSTOMER_REQUEST");
    const enr = await client.query<any>(`SELECT provider_deletion_status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0].provider_deletion_status).toBe("NOT_REQUIRED");
  });

  it("closure while a capture is in flight marks provider deletion pending", async () => {
    const opened = await openRedeemed();
    const job = nextJob();
    mockFaceProviderControl.seedJob(job, { subjectId: await subjectOf(USER), state: "PROCESSING", createdAt: new Date() });
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    await testDb.transaction(async (tx) => eraseBiometricsForClosure(tx as any, USER));
    const enr = await client.query<any>(`SELECT provider_deletion_status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0].provider_deletion_status).toBe("PENDING");
  });

  it("withdrawing consent revokes the enrollment and marks provider deletion pending", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    const out = await svc.withdrawConsent(USER, "CUSTOMER_REQUEST");
    expect(out.withdrawn).toBe(true);
    const enr = await client.query<any>(`SELECT status, provider_deletion_status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0]).toMatchObject({ status: "REVOKED", provider_deletion_status: "PENDING" });
    await expect(svc.initiateVerification(USER, { purpose: "STEP_UP" })).rejects.toMatchObject({ code: "NOT_ENROLLED" });
    const consent = await client.query<any>(`SELECT withdrawn_at FROM biometric_consents WHERE user_id = $1`, [USER]);
    expect(consent.rows[0].withdrawn_at).not.toBeNull();
  });

  it("staff revocation needs no consent change and records an event", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    expect(await svc.revokeEnrollment(USER, "suspected account takeover")).toBe(1);
    const ev = await client.query<any>(`SELECT reason_code FROM identity_verification_events WHERE reason_code = 'REVOKED_BY_STAFF'`);
    expect(ev.rows).toHaveLength(1);
  });

  it("account closure erases biometrics, including the legacy face template", async () => {
    const { opened, job } = await captureEnrollment("CLEAR");
    await svc.completeSession(USER, opened.sessionId, { jobRef: job });
    await testDb.transaction(async (tx) => eraseBiometricsForClosure(tx as any, USER));
    const u = await client.query<any>(`SELECT face_template_encrypted FROM users WHERE id = $1`, [USER]);
    expect(u.rows[0].face_template_encrypted).toBeNull();
    const enr = await client.query<any>(`SELECT status, revoked_reason, provider_deletion_status FROM facial_enrollments WHERE user_id = $1`, [USER]);
    expect(enr.rows[0]).toMatchObject({ status: "REVOKED", revoked_reason: "ACCOUNT_CLOSED", provider_deletion_status: "PENDING" });
  });
});

describe("retention purge", () => {
  it("deletes old decided sessions and old access logs, keeps recent ones", async () => {
    const opened = await svc.initiateEnrollment(USER, { consentGranted: true, ip: null });
    await client.query(`UPDATE facial_verification_sessions SET status = 'EXPIRED', created_at = now() - interval '200 days'`);
    await client.query(`INSERT INTO identity_access_logs (actor_type, actor_id, action, created_at) VALUES ('staff','s','OLD', now() - interval '8 years'), ('staff','s','NEW', now())`);
    const out = await purgeExpiredIdentityData();
    expect(out.sessions).toBe(1);
    const logs = await client.query<any>(`SELECT action FROM identity_access_logs`);
    expect(logs.rows.map((r) => r.action)).toEqual(["NEW"]);
    expect(opened.sessionId).toBeTruthy();
  });
});
