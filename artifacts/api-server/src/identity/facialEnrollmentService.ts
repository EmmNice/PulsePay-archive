import crypto from "node:crypto";

import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";

import {
  biometricConsents,
  facialEnrollments,
  facialVerificationSessions,
  identityRecords,
  users,
} from "@workspace/db";

import { db as defaultDb } from "../db";
import { logSecurityEvent } from "../securityTelemetry";
import { BIOMETRIC_NOTICE_VERSION, identityLimits, PRODUCT_SCOPE } from "./identityConfig";
import { newProviderSubjectId } from "./identityCrypto";
import { providerDeletionCase } from "./providerDeletion";
import { hasConfirmedIdentity, recordVerificationEvent } from "./identityVault";
import {
  FacialProviderUnavailableError,
  getFaceProvider,
  type CaptureClientConfig,
  type FaceEnrollmentProvider,
  type FacialJobProduct,
} from "./providers";

type Db = typeof defaultDb;
type SessionRow = typeof facialVerificationSessions.$inferSelect;
type EnrollmentRow = typeof facialEnrollments.$inferSelect;

/**
 * Facial enrollment and selfie verification.
 *
 * ## The trust model, in one paragraph
 *
 * The client never reports a result. It reports, at most, WHICH provider job it ran — and even that
 * is optional, because the provider's callback carries the same job id. A session is decided only by
 * `settleSession`, which asks the provider over an authenticated server-to-server call and then checks
 * three things before believing the answer: the job belongs to this session's provider subject, the
 * job was created after the session was opened, and the job has not already decided another session
 * (a unique index). Anything a client sends that looks like a verdict is ignored.
 */

export type FacialErrorCode =
  | "FACIAL_ENROLLMENT_UNAVAILABLE"
  | "KYC_NOT_VERIFIED"
  | "IDENTITY_UNDER_REVIEW"
  | "ACCOUNT_RESTRICTED"
  | "CONSENT_REQUIRED"
  | "ALREADY_ENROLLED"
  | "NOT_ENROLLED"
  | "FACIAL_LOCKED"
  | "DAILY_LIMIT_REACHED"
  | "SESSION_NOT_FOUND"
  | "SESSION_EXPIRED"
  | "CAPTURE_TOKEN_INVALID"
  | "JOB_INVALID"
  | "JOB_ALREADY_USED"
  | "PROVIDER_UNAVAILABLE";

export class FacialFlowError extends Error {
  constructor(
    readonly code: FacialErrorCode,
    readonly httpStatus: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const TERMINAL: ReadonlySet<string> = new Set(["PASSED", "FAILED", "REVIEW", "ERROR", "EXPIRED"]);
const OPEN_STATUSES = ["CREATED", "SUBMITTED"] as const;
/** A provider job created this long before the session opened is someone replaying an old capture. */
const JOB_CLOCK_SKEW_MS = 60_000;
/** A job the provider still cannot find after this long is treated as an error, not pending. */
const NOT_FOUND_GRACE_MS = 10 * 60_000;

function requireProvider(): FaceEnrollmentProvider {
  const provider = getFaceProvider();
  if (!provider || !provider.isConfigured()) {
    throw new FacialFlowError(
      "FACIAL_ENROLLMENT_UNAVAILABLE",
      503,
      "Face enrollment isn't available yet. Your account and payments are not affected.",
    );
  }
  return provider;
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function isUniqueViolation(err: any): boolean {
  // Drizzle wraps the driver error, so the SQLSTATE may be on `cause`.
  return err?.code === "23505" || err?.cause?.code === "23505";
}

// ── Eligibility ────────────────────────────────────────────────────────────────

/**
 * Facial enrollment is only offered to a customer whose identity 9PSB has actually verified.
 * `SIMULATED` (the old sandbox auto-grant) is refused: a face must be linked to a real KYC result.
 */
async function assertIdentityEligible(userId: string, dbh: Db): Promise<void> {
  const [user] = await dbh
    .select({ isSuspended: users.isSuspended, deletionState: users.deletionState })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new FacialFlowError("SESSION_NOT_FOUND", 404, "Not found.");
  if (user.isSuspended || (user.deletionState && user.deletionState !== "ACTIVE")) {
    throw new FacialFlowError("ACCOUNT_RESTRICTED", 403, "Face enrollment isn't available on this account.");
  }
  // The face is linked to an identity 9PSB confirmed — a vault record — not to a submission, a
  // sandbox test-mode grant, or the account's KYC flags alone.
  const confirmed = await hasConfirmedIdentity(userId, dbh);
  if (!confirmed.ok) {
    throw new FacialFlowError(
      "KYC_NOT_VERIFIED",
      403,
      "Verify your BVN first. Face enrollment is linked to your verified identity.",
    );
  }
  if (confirmed.duplicate) {
    throw new FacialFlowError(
      "IDENTITY_UNDER_REVIEW",
      403,
      "We need to review your identity before you can enroll your face. Contact support.",
    );
  }
}

export async function lockState(userId: string, dbh: Db = defaultDb, now = new Date()) {
  const limits = identityLimits();
  const recent = await dbh
    .select({ status: facialVerificationSessions.status, decidedAt: facialVerificationSessions.decidedAt })
    .from(facialVerificationSessions)
    .where(
      and(
        eq(facialVerificationSessions.userId, userId),
        inArray(facialVerificationSessions.status, ["PASSED", "FAILED"]),
      ),
    )
    .orderBy(desc(facialVerificationSessions.decidedAt))
    .limit(limits.maxConsecutiveFailures);
  const allFailed =
    recent.length >= limits.maxConsecutiveFailures && recent.every((r) => r.status === "FAILED");
  if (!allFailed || !recent[0]?.decidedAt) return { locked: false, lockedUntil: null as Date | null };
  const until = new Date(recent[0].decidedAt.getTime() + limits.lockMinutes * 60_000);
  return until > now ? { locked: true, lockedUntil: until } : { locked: false, lockedUntil: null };
}

async function sessionsOpenedToday(userId: string, dbh: Db, now: Date): Promise<number> {
  const since = new Date(now.getTime() - 24 * 60 * 60_000);
  const [row] = await dbh
    .select({ n: sql<number>`cast(count(*) as int)` })
    .from(facialVerificationSessions)
    .where(and(eq(facialVerificationSessions.userId, userId), gte(facialVerificationSessions.createdAt, since)));
  return Number(row?.n ?? 0);
}

async function assertAttemptBudget(userId: string, dbh: Db, now: Date): Promise<void> {
  const lock = await lockState(userId, dbh, now);
  if (lock.locked) {
    throw new FacialFlowError(
      "FACIAL_LOCKED",
      429,
      "Too many unsuccessful face checks. Try again later.",
      { lockedUntil: lock.lockedUntil },
    );
  }
  if ((await sessionsOpenedToday(userId, dbh, now)) >= identityLimits().sessionsPerDay) {
    throw new FacialFlowError("DAILY_LIMIT_REACHED", 429, "You've reached today's limit for face checks.");
  }
}

// ── Consent ────────────────────────────────────────────────────────────────────

export async function activeConsent(userId: string, dbh: Db = defaultDb) {
  const [row] = await dbh
    .select()
    .from(biometricConsents)
    .where(
      and(
        eq(biometricConsents.userId, userId),
        eq(biometricConsents.purpose, "FACIAL_ENROLLMENT"),
        isNull(biometricConsents.withdrawnAt),
      ),
    )
    .orderBy(desc(biometricConsents.grantedAt))
    .limit(1);
  return row ?? null;
}

async function grantConsent(userId: string, ip: string | null, dbh: Db) {
  const existing = await activeConsent(userId, dbh);
  if (existing && existing.noticeVersion === BIOMETRIC_NOTICE_VERSION) return existing;
  const [row] = await dbh
    .insert(biometricConsents)
    .values({
      userId,
      productScope: PRODUCT_SCOPE,
      purpose: "FACIAL_ENROLLMENT",
      noticeVersion: BIOMETRIC_NOTICE_VERSION,
      grantedIp: ip,
    })
    .returning();
  return row;
}

async function setFacialStatus(userId: string, status: string, dbh: Db): Promise<void> {
  await dbh
    .update(identityRecords)
    .set({ facialStatus: status, updatedAt: new Date() })
    .where(eq(identityRecords.userId, userId));
}

/**
 * Withdraw biometric consent. Revokes the enrollment, closes open sessions and marks the provider
 * reference for deletion. The consent row itself is kept (with `withdrawn_at`) as evidence.
 */
export async function withdrawConsent(
  userId: string,
  reason: string,
  dbh: Db = defaultDb,
): Promise<{ withdrawn: boolean }> {
  const now = new Date();
  const updated = await dbh
    .update(biometricConsents)
    .set({ withdrawnAt: now, withdrawnReason: reason.slice(0, 200) })
    .where(and(eq(biometricConsents.userId, userId), isNull(biometricConsents.withdrawnAt)))
    .returning({ id: biometricConsents.id });
  await revokeEnrollmentInternal(userId, "CONSENT_WITHDRAWN", dbh);
  return { withdrawn: updated.length > 0 };
}

async function revokeEnrollmentInternal(userId: string, reason: string, dbh: Db): Promise<number> {
  const now = new Date();
  const revoked = await dbh
    .update(facialEnrollments)
    .set({
      status: "REVOKED",
      revokedAt: now,
      revokedReason: reason,
      // The provider may hold a reference image once ANY capture was submitted, not only after a
      // pass — so deletion there is pending whenever a job exists.
      providerDeletionStatus: providerDeletionCase(),
      updatedAt: now,
    })
    .where(and(eq(facialEnrollments.userId, userId), inArray(facialEnrollments.status, ["PENDING", "ENROLLED"])))
    .returning({ id: facialEnrollments.id });
  await dbh
    .update(facialVerificationSessions)
    .set({ status: "EXPIRED", resultCode: reason, decidedAt: now, captureTokenHash: null })
    .where(
      and(eq(facialVerificationSessions.userId, userId), inArray(facialVerificationSessions.status, [...OPEN_STATUSES])),
    );
  if (revoked.length > 0) await setFacialStatus(userId, "REVOKED", dbh);
  return revoked.length;
}

export async function revokeEnrollment(userId: string, reason: string, dbh: Db = defaultDb): Promise<number> {
  const n = await revokeEnrollmentInternal(userId, `STAFF_REVOKED:${reason.slice(0, 120)}`, dbh);
  if (n > 0) {
    await recordVerificationEvent(
      {
        userId,
        kind: "FACIAL_ENROLLMENT",
        provider: "pulsepay",
        outcome: "FAILED",
        reasonCode: "REVOKED_BY_STAFF",
        environment: getFaceProvider()?.environment() ?? "SANDBOX",
      },
      dbh,
    );
  }
  return n;
}

// ── Sessions ───────────────────────────────────────────────────────────────────

export interface OpenedSession {
  sessionId: string;
  kind: "ENROLLMENT" | "VERIFICATION";
  /** Single-use; given to the capture page only. Never logged. */
  captureToken: string;
  expiresAt: Date;
  environment: string;
}

async function openSession(
  input: { userId: string; enrollment: EnrollmentRow; kind: "ENROLLMENT" | "VERIFICATION"; purpose: string; recoveryRequestId?: string | null },
  provider: FaceEnrollmentProvider,
  dbh: Db,
  now: Date,
): Promise<OpenedSession> {
  const captureToken = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + identityLimits().sessionTtlMinutes * 60_000);
  // Any earlier open session for this customer is superseded — including one already submitted —
  // so only the newest capture can ever count.
  await dbh
    .update(facialVerificationSessions)
    .set({ status: "EXPIRED", resultCode: "SUPERSEDED", decidedAt: now, captureTokenHash: null })
    .where(
      and(
        eq(facialVerificationSessions.userId, input.userId),
        inArray(facialVerificationSessions.status, [...OPEN_STATUSES]),
      ),
    );
  const [session] = await dbh
    .insert(facialVerificationSessions)
    .values({
      userId: input.userId,
      enrollmentId: input.enrollment.id,
      kind: input.kind,
      purpose: input.purpose,
      provider: provider.name,
      status: "CREATED",
      environment: provider.environment(),
      captureTokenHash: hashToken(captureToken),
      recoveryRequestId: input.recoveryRequestId ?? null,
      expiresAt,
      createdAt: now,
    })
    .returning();
  return { sessionId: session.id, kind: input.kind, captureToken, expiresAt, environment: session.environment };
}

export async function initiateEnrollment(
  userId: string,
  input: { consentGranted: boolean; ip: string | null },
  dbh: Db = defaultDb,
  now = new Date(),
): Promise<OpenedSession> {
  const provider = requireProvider();
  await assertIdentityEligible(userId, dbh);
  if (input.consentGranted !== true) {
    throw new FacialFlowError("CONSENT_REQUIRED", 400, "Please agree to the biometric notice to continue.", {
      noticeVersion: BIOMETRIC_NOTICE_VERSION,
    });
  }
  await assertAttemptBudget(userId, dbh, now);

  const [live] = await dbh
    .select()
    .from(facialEnrollments)
    .where(and(eq(facialEnrollments.userId, userId), inArray(facialEnrollments.status, ["PENDING", "ENROLLED"])));
  if (live?.status === "ENROLLED") {
    throw new FacialFlowError("ALREADY_ENROLLED", 409, "Your face is already enrolled.");
  }

  const consent = await grantConsent(userId, input.ip, dbh);
  let enrollment = live;
  if (!enrollment) {
    try {
      [enrollment] = await dbh
        .insert(facialEnrollments)
        .values({
          userId,
          productScope: PRODUCT_SCOPE,
          provider: provider.name,
          providerSubjectId: newProviderSubjectId(),
          status: "PENDING",
          consentId: consent.id,
          environment: provider.environment(),
        })
        .returning();
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A concurrent request created it first; continue with that one.
      [enrollment] = await dbh
        .select()
        .from(facialEnrollments)
        .where(and(eq(facialEnrollments.userId, userId), inArray(facialEnrollments.status, ["PENDING", "ENROLLED"])));
      if (!enrollment) throw err;
      if (enrollment.status === "ENROLLED") {
        throw new FacialFlowError("ALREADY_ENROLLED", 409, "Your face is already enrolled.");
      }
    }
    await setFacialStatus(userId, "PENDING", dbh);
  }
  return openSession({ userId, enrollment, kind: "ENROLLMENT", purpose: "ENROLLMENT" }, provider, dbh, now);
}

export async function initiateVerification(
  userId: string,
  input: { purpose: "ACCOUNT_RECOVERY" | "STEP_UP"; recoveryRequestId?: string | null },
  dbh: Db = defaultDb,
  now = new Date(),
): Promise<OpenedSession> {
  const provider = requireProvider();
  await assertIdentityEligible(userId, dbh);
  const [enrollment] = await dbh
    .select()
    .from(facialEnrollments)
    .where(and(eq(facialEnrollments.userId, userId), eq(facialEnrollments.status, "ENROLLED")));
  if (!enrollment || enrollment.provider !== provider.name) {
    throw new FacialFlowError("NOT_ENROLLED", 409, "Enroll your face first.");
  }
  if (!(await activeConsent(userId, dbh))) {
    throw new FacialFlowError("CONSENT_REQUIRED", 400, "Biometric consent has been withdrawn.");
  }
  await assertAttemptBudget(userId, dbh, now);
  return openSession(
    { userId, enrollment, kind: "VERIFICATION", purpose: input.purpose, recoveryRequestId: input.recoveryRequestId ?? null },
    provider,
    dbh,
    now,
  );
}

/**
 * Exchange the single-use capture token for a provider SDK token.
 *
 * The capture page has no PulsePay session (on mobile it runs in the system browser), so this
 * token is its only credential. It is consumed atomically: a second redemption, or one after
 * expiry, gets nothing.
 */
export async function redeemCaptureToken(
  captureToken: string,
  dbh: Db = defaultDb,
  now = new Date(),
): Promise<{ sessionId: string; kind: string; providerToken: string; client: CaptureClientConfig }> {
  const provider = requireProvider();
  if (typeof captureToken !== "string" || captureToken.length < 32 || captureToken.length > 128) {
    throw new FacialFlowError("CAPTURE_TOKEN_INVALID", 401, "This link is no longer valid. Start again in the app.");
  }
  const [session] = await dbh
    .update(facialVerificationSessions)
    .set({ captureTokenRedeemedAt: now, captureTokenHash: null })
    .where(
      and(
        eq(facialVerificationSessions.captureTokenHash, hashToken(captureToken)),
        eq(facialVerificationSessions.status, "CREATED"),
        isNull(facialVerificationSessions.captureTokenRedeemedAt),
        gte(facialVerificationSessions.expiresAt, now),
      ),
    )
    .returning();
  if (!session) {
    throw new FacialFlowError("CAPTURE_TOKEN_INVALID", 401, "This link is no longer valid. Start again in the app.");
  }
  const [enrollment] = await dbh.select().from(facialEnrollments).where(eq(facialEnrollments.id, session.enrollmentId));
  const product: FacialJobProduct = session.kind === "ENROLLMENT" ? "ENROLLMENT" : "AUTHENTICATION";
  try {
    const providerToken = await provider.createCaptureToken({ subjectId: enrollment.providerSubjectId, product });
    return { sessionId: session.id, kind: session.kind, providerToken, client: provider.clientConfig(product) };
  } catch (err) {
    // Give the token back so a provider outage does not burn one of the customer's daily sessions.
    await dbh
      .update(facialVerificationSessions)
      .set({ captureTokenRedeemedAt: null, captureTokenHash: hashToken(captureToken) })
      .where(and(eq(facialVerificationSessions.id, session.id), eq(facialVerificationSessions.status, "CREATED")))
      .catch(() => {});
    if (err instanceof FacialProviderUnavailableError) {
      throw new FacialFlowError("PROVIDER_UNAVAILABLE", 503, "Face check is temporarily unavailable. Try again shortly.");
    }
    throw err;
  }
}

async function loadOwnedSession(sessionId: string, userId: string, dbh: Db): Promise<SessionRow> {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new FacialFlowError("SESSION_NOT_FOUND", 404, "Not found.");
  const [session] = await dbh
    .select()
    .from(facialVerificationSessions)
    .where(and(eq(facialVerificationSessions.id, sessionId), eq(facialVerificationSessions.userId, userId)));
  // Another customer's session and a missing one are indistinguishable.
  if (!session) throw new FacialFlowError("SESSION_NOT_FOUND", 404, "Not found.");
  return session;
}

/**
 * Record which provider job the client says it ran. This is a pointer, not a result: the job is
 * only ever believed after `settleSession` confirms it with the provider.
 */
async function attachJob(session: SessionRow, jobRef: string, provider: FaceEnrollmentProvider, dbh: Db, now: Date) {
  if (!provider.isValidJobRef(jobRef)) throw new FacialFlowError("JOB_INVALID", 400, "That capture could not be found.");
  // A job can only come from a capture this session started: its token must have been redeemed
  // (that is when the capture page got a provider token), and the session must still be live.
  if (!session.captureTokenRedeemedAt) {
    throw new FacialFlowError("JOB_INVALID", 400, "That capture can't be used for this check.");
  }
  if (!session.providerJobRef && session.expiresAt < now) {
    throw new FacialFlowError("SESSION_EXPIRED", 410, "This check has expired. Start again.");
  }
  if (session.providerJobRef) {
    if (session.providerJobRef !== jobRef) {
      logSecurityEvent("facial_job_replay_attempt", {
        userId: session.userId,
        details: "A different provider job was presented for a facial session that already has one.",
      }).catch(() => {});
      throw new FacialFlowError("JOB_ALREADY_USED", 409, "That capture can't be used for this check.");
    }
    return;
  }
  try {
    await dbh
      .update(facialVerificationSessions)
      .set({ providerJobRef: jobRef, status: "SUBMITTED", submittedAt: now })
      .where(
        and(
          eq(facialVerificationSessions.id, session.id),
          isNull(facialVerificationSessions.providerJobRef),
          inArray(facialVerificationSessions.status, [...OPEN_STATUSES]),
        ),
      );
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    logSecurityEvent("facial_job_replay_attempt", {
      userId: session.userId,
      details: "A provider job that already decided one facial session was presented for another.",
    }).catch(() => {});
    throw new FacialFlowError("JOB_ALREADY_USED", 409, "That capture can't be used for this check.");
  }
}

export interface SessionView {
  sessionId: string;
  kind: string;
  status: string;
  resultCode: string | null;
  environment: string;
  decidedAt: Date | null;
  expiresAt: Date;
}

function view(s: SessionRow): SessionView {
  return {
    sessionId: s.id,
    kind: s.kind,
    status: s.status,
    resultCode: s.resultCode,
    environment: s.environment,
    decidedAt: s.decidedAt,
    expiresAt: s.expiresAt,
  };
}

/**
 * Decide a session from the provider's server-side status. Idempotent and race-safe: the final
 * write is conditional on the session still being open, so a webhook and a client poll arriving
 * together produce one decision.
 */
export async function settleSession(sessionId: string, dbh: Db = defaultDb, now = new Date()): Promise<SessionView> {
  const [session] = await dbh.select().from(facialVerificationSessions).where(eq(facialVerificationSessions.id, sessionId));
  if (!session) throw new FacialFlowError("SESSION_NOT_FOUND", 404, "Not found.");
  if (TERMINAL.has(session.status)) return view(session);

  if (!session.providerJobRef) {
    if (session.expiresAt < now) {
      return decide(session, "EXPIRED", "CAPTURE_NOT_COMPLETED", dbh, now);
    }
    return view(session);
  }

  const provider = getFaceProvider();
  if (!provider || provider.name !== session.provider || !provider.isConfigured()) return view(session);

  if (session.statusPolls >= identityLimits().maxStatusPollsPerSession) {
    return decide(session, "ERROR", "STATUS_POLL_BUDGET_EXHAUSTED", dbh, now);
  }
  await dbh
    .update(facialVerificationSessions)
    .set({ statusPolls: sql`${facialVerificationSessions.statusPolls} + 1`, lastPolledAt: now })
    .where(eq(facialVerificationSessions.id, session.id));

  const [enrollment] = await dbh.select().from(facialEnrollments).where(eq(facialEnrollments.id, session.enrollmentId));
  if (!enrollment) return decide(session, "ERROR", "ENROLLMENT_MISSING", dbh, now);

  let status;
  try {
    status = await provider.getJobStatus({ subjectId: enrollment.providerSubjectId, jobRef: session.providerJobRef });
  } catch (err) {
    if (err instanceof FacialProviderUnavailableError) {
      // Timeout or outage: the session stays open and is retried by the reconciler. Never guessed.
      return view(session);
    }
    throw err;
  }

  if (status.state === "PROCESSING") return view(session);
  if (status.state === "NOT_FOUND") {
    const since = (session.submittedAt ?? session.createdAt ?? now).getTime();
    if (now.getTime() - since > NOT_FOUND_GRACE_MS) {
      logSecurityEvent("facial_job_replay_attempt", {
        userId: session.userId,
        details: "A facial session referenced a provider job that does not exist for its subject.",
      }).catch(() => {});
      // ERROR, not FAILED: a bogus job pointer must not count toward the customer's lockout, or
      // anyone able to inject one could lock another customer out.
      return decide(session, "ERROR", "JOB_NOT_FOUND_FOR_SUBJECT", dbh, now);
    }
    return view(session);
  }

  // The provider confirmed the job — now confirm it is THIS session's job.
  if (status.subjectId && status.subjectId !== enrollment.providerSubjectId) {
    logSecurityEvent("facial_job_replay_attempt", {
      userId: session.userId,
      details: "Provider reported a different subject for the job presented to this facial session.",
    }).catch(() => {});
    return decide(session, "FAILED", "JOB_SUBJECT_MISMATCH", dbh, now);
  }
  // The job must have been created after THIS session's capture page received its provider token.
  // Without a creation time the binding cannot be checked, so a pass is not accepted.
  const boundAt = session.captureTokenRedeemedAt ?? session.createdAt;
  if (!status.createdAt || !boundAt) {
    return decide(session, status.state === "CLEAR" ? "REVIEW" : "ERROR", "JOB_TIME_UNVERIFIABLE", dbh, now);
  }
  if (status.createdAt.getTime() < boundAt.getTime() - JOB_CLOCK_SKEW_MS) {
    logSecurityEvent("facial_job_replay_attempt", {
      userId: session.userId,
      details: "A provider job created before this facial session opened was presented — replayed capture.",
    }).catch(() => {});
    return decide(session, "FAILED", "JOB_PREDATES_SESSION", dbh, now);
  }

  switch (status.state) {
    case "CLEAR":
      return decide(session, "PASSED", null, dbh, now);
    case "BLOCK":
      return decide(session, "FAILED", "LIVENESS_OR_MATCH_FAILED", dbh, now);
    case "ATTENTION":
      return decide(session, "REVIEW", "PROVIDER_REVIEW_REQUIRED", dbh, now);
    default:
      return decide(session, "ERROR", "PROVIDER_ERROR", dbh, now);
  }
}

async function stillEligibleToEnroll(userId: string, tx: Db): Promise<boolean> {
  try {
    await assertIdentityEligible(userId, tx);
    return true;
  } catch (err) {
    if (err instanceof FacialFlowError) return false;
    throw err;
  }
}

/**
 * Write a decision and its consequences in ONE transaction, so a revoke or a failed event insert
 * cannot leave a PASSED session beside a PENDING enrollment, or the vault saying ENROLLED beside a
 * revoked enrollment.
 */
async function decide(
  session: SessionRow,
  requested: "PASSED" | "FAILED" | "REVIEW" | "ERROR" | "EXPIRED",
  requestedCode: string | null,
  dbh: Db,
  now: Date,
): Promise<SessionView> {
  const kind = session.kind === "ENROLLMENT" ? "FACIAL_ENROLLMENT" : "FACIAL_VERIFICATION";

  const outcome = await dbh.transaction(async (tx) => {
    let status = requested;
    let resultCode = requestedCode;
    // Eligibility can change during a capture (suspension, duplicate flag, closure). A pass is only
    // turned into an enrollment if the customer is still eligible at the moment of decision.
    if (status === "PASSED" && session.kind === "ENROLLMENT" && !(await stillEligibleToEnroll(session.userId, tx as any))) {
      status = "REVIEW";
      resultCode = "ELIGIBILITY_CHANGED";
    }

    const [updated] = await tx
      .update(facialVerificationSessions)
      .set({ status, resultCode, decidedAt: now, captureTokenHash: null })
      .where(
        and(
          eq(facialVerificationSessions.id, session.id),
          inArray(facialVerificationSessions.status, [...OPEN_STATUSES]),
        ),
      )
      .returning();
    if (!updated) return { updated: null as SessionRow | null, status };
    if (status === "EXPIRED") return { updated, status };

    if (session.kind === "ENROLLMENT") {
      if (status === "PASSED") {
        const moved = await tx
          .update(facialEnrollments)
          .set({ status: "ENROLLED", enrolledAt: now, enrollmentJobRef: session.providerJobRef, updatedAt: now })
          .where(and(eq(facialEnrollments.id, session.enrollmentId), eq(facialEnrollments.status, "PENDING")))
          .returning({ id: facialEnrollments.id });
        if (moved.length === 0) {
          // The enrollment was revoked while the capture was in flight: the pass does not stand.
          status = "ERROR";
          resultCode = "ENROLLMENT_NO_LONGER_PENDING";
          const [again] = await tx
            .update(facialVerificationSessions)
            .set({ status, resultCode })
            .where(eq(facialVerificationSessions.id, session.id))
            .returning();
          await recordVerificationEvent(
            { userId: session.userId, kind, provider: session.provider, providerRef: session.providerJobRef, outcome: status, reasonCode: resultCode, environment: session.environment as any },
            tx as any,
          );
          return { updated: again, status };
        }
        await setFacialStatus(session.userId, "ENROLLED", tx as any);
      } else {
        await setFacialStatus(session.userId, status === "REVIEW" ? "PENDING" : "FAILED", tx as any);
      }
    }

    await recordVerificationEvent(
      {
        userId: session.userId,
        kind,
        provider: session.provider,
        providerRef: session.providerJobRef,
        outcome: status,
        reasonCode: resultCode,
        environment: session.environment as any,
      },
      tx as any,
    );
    return { updated, status, resultCode };
  });

  if (!outcome.updated) {
    // Somebody else decided it first; report what they decided.
    const [current] = await dbh.select().from(facialVerificationSessions).where(eq(facialVerificationSessions.id, session.id));
    return view(current);
  }

  if (outcome.status === "PASSED" && session.kind === "ENROLLMENT") {
    await notifyFaceEnrolled(session.userId, session.id, dbh).catch(() => {});
  }

  if (outcome.status === "FAILED") {
    const lock = await lockState(session.userId, dbh, now);
    logSecurityEvent("facial_biometric_rejected", {
      userId: session.userId,
      severity: lock.locked ? "high" : "medium",
      details: `${kind} rejected (${outcome.updated.resultCode})${lock.locked ? " — facial checks locked" : ""}`,
    }).catch(() => {});
  }
  return view(outcome.updated);
}

/**
 * Tell the customer, out of band, that a face was enrolled on their account. A face enrolled from
 * a hijacked session is the attack recovery must not trust, so the real owner is told at once —
 * and the enrollment cannot be used for recovery until the cooling-off period has passed.
 */
async function notifyFaceEnrolled(userId: string, sessionId: string, dbh: Db): Promise<void> {
  logSecurityEvent("facial_enrollment_completed", {
    userId,
    details: "A face was enrolled for this account. Usable for account recovery after the cooling-off period.",
  }).catch(() => {});
  const [user] = await dbh.select({ email: users.email, firstName: users.firstName }).from(users).where(eq(users.id, userId));
  if (!user?.email) return;
  const { enqueueEmail } = await import("../email/outbox");
  const name = (user.firstName ?? "").replace(/[<>&"]/g, "") || "there";
  enqueueEmail({
    dedupeKey: `facial-enrolled:${sessionId}`,
    to: user.email,
    userId,
    category: "account_security",
    subject: "Face enrollment added to your PulsePay account",
    html:
      `<p>Hi ${name},</p><p>A face was just enrolled on your PulsePay account for identity checks. ` +
      `If this was you, there is nothing to do.</p><p>If it wasn't you, open PulsePay, go to Security → ` +
      `Face enrollment and remove it, then contact support immediately.</p>`,
    text:
      `Hi ${name}, a face was just enrolled on your PulsePay account for identity checks. If this wasn't you, ` +
      `remove it in Security → Face enrollment and contact support immediately.`,
  });
}

/** Client-driven completion: optional job pointer, then a server-side decision. */
export async function completeSession(
  userId: string,
  sessionId: string,
  input: { jobRef?: string | null },
  dbh: Db = defaultDb,
  now = new Date(),
): Promise<SessionView> {
  let session = await loadOwnedSession(sessionId, userId, dbh);
  if (TERMINAL.has(session.status)) return view(session);
  if (input.jobRef) {
    const provider = requireProvider();
    await attachJob(session, String(input.jobRef), provider, dbh, now);
    session = await loadOwnedSession(sessionId, userId, dbh);
  }
  return settleSession(session.id, dbh, now);
}

export async function getSessionForUser(userId: string, sessionId: string, dbh: Db = defaultDb, now = new Date()) {
  const session = await loadOwnedSession(sessionId, userId, dbh);
  if (TERMINAL.has(session.status)) return view(session);
  return settleSession(session.id, dbh, now);
}

/**
 * A provider callback. Authenticated first; then used only to locate the session, which is decided
 * by re-querying the provider exactly as a client poll would.
 */
export async function handleProviderWebhook(
  headers: Record<string, string | string[] | undefined>,
  dbh: Db = defaultDb,
  now = new Date(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const provider = getFaceProvider();
  if (!provider || !provider.isConfigured()) return { status: 503, body: { received: false } };
  const auth = provider.verifyWebhook(headers, now);
  if (!auth.ok) {
    logSecurityEvent("facial_webhook_rejected", { details: `Biometric callback rejected: ${auth.reason}` }).catch(() => {});
    return { status: 401, body: { received: false } };
  }
  if (!auth.jobRef || !provider.isValidJobRef(auth.jobRef)) return { status: 200, body: { received: true } };

  let [session] = await dbh
    .select()
    .from(facialVerificationSessions)
    .where(and(eq(facialVerificationSessions.provider, provider.name), eq(facialVerificationSessions.providerJobRef, auth.jobRef)));

  if (!session && auth.subjectId) {
    const [enrollment] = await dbh
      .select()
      .from(facialEnrollments)
      .where(and(eq(facialEnrollments.provider, provider.name), eq(facialEnrollments.providerSubjectId, auth.subjectId)));
    if (enrollment) {
      const [open] = await dbh
        .select()
        .from(facialVerificationSessions)
        .where(
          and(
            eq(facialVerificationSessions.enrollmentId, enrollment.id),
            eq(facialVerificationSessions.status, "CREATED"),
            isNull(facialVerificationSessions.providerJobRef),
            // Only a session whose capture page actually received a provider token can have
            // produced this job, and only while it is live.
            sql`${facialVerificationSessions.captureTokenRedeemedAt} IS NOT NULL`,
            gte(facialVerificationSessions.expiresAt, now),
          ),
        )
        .orderBy(desc(facialVerificationSessions.createdAt))
        .limit(1);
      if (open) {
        try {
          await attachJob(open, auth.jobRef, provider, dbh, now);
        } catch (err) {
          if (!(err instanceof FacialFlowError)) throw err;
        }
        [session] = await dbh.select().from(facialVerificationSessions).where(eq(facialVerificationSessions.id, open.id));
      }
    }
  }
  if (session && !TERMINAL.has(session.status)) await settleSession(session.id, dbh, now);
  return { status: 200, body: { received: true } };
}

export async function getFacialStatus(userId: string, dbh: Db = defaultDb, now = new Date()) {
  const provider = getFaceProvider();
  const [enrollment] = await dbh
    .select({ status: facialEnrollments.status, enrolledAt: facialEnrollments.enrolledAt, environment: facialEnrollments.environment })
    .from(facialEnrollments)
    .where(eq(facialEnrollments.userId, userId))
    .orderBy(desc(facialEnrollments.createdAt))
    .limit(1);
  const consent = await activeConsent(userId, dbh);
  const lock = await lockState(userId, dbh, now);
  return {
    available: !!provider && provider.isConfigured(),
    environment: provider?.environment() ?? null,
    enrollment: enrollment ?? null,
    consent: consent
      ? { granted: true, grantedAt: consent.grantedAt, noticeVersion: consent.noticeVersion }
      : { granted: false, noticeVersion: BIOMETRIC_NOTICE_VERSION },
    lockedUntil: lock.lockedUntil,
  };
}

/** Background pass: decide sessions whose callback never came, expire abandoned ones. */
export async function reconcileFacialSessions(dbh: Db = defaultDb, now = new Date()): Promise<number> {
  const open = await dbh
    .select({ id: facialVerificationSessions.id })
    .from(facialVerificationSessions)
    .where(
      and(
        inArray(facialVerificationSessions.status, [...OPEN_STATUSES]),
        lt(facialVerificationSessions.createdAt, new Date(now.getTime() - 60_000)),
      ),
    )
    .limit(100);
  let settled = 0;
  for (const row of open) {
    try {
      const v = await settleSession(row.id, dbh, now);
      if (TERMINAL.has(v.status)) settled++;
    } catch (err: any) {
      console.error(`[FacialReconcile] session ${row.id}: ${err?.message ?? err}`);
    }
  }
  return settled;
}
