import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

import {
  facialEnrollments,
  identityVerificationSessions,
  identityAccessLogs,
  identityRecords,
  identitySubmissionSnapshots,
  identityVerificationEvents,
  users,
} from "@workspace/db";

import { db as defaultDb } from "../db";
import { decryptPii, encryptPii } from "../piiCrypto";
import { maskEmail } from "../piiMask";
import { logSecurityEvent } from "../securityTelemetry";
import { PRODUCT_SCOPE, type IdentityEnvironment } from "./identityConfig";
import { blindIndex, last4, maskIdentityNumber, normaliseIdentityNumber } from "./identityCrypto";

type Db = typeof defaultDb;

export type IdentityEventKind =
  | "BVN"
  | "NIN"
  | "FACIAL_ENROLLMENT"
  | "FACIAL_VERIFICATION"
  | "DUPLICATE_CHECK";

export type IdentityEventOutcome = "PASSED" | "FAILED" | "PENDING" | "REVIEW" | "ERROR" | "FLAGGED";

export type ConfirmationSource =
  /** 9PSB's answer to a call PulsePay's server made (Tier 1 identity/initiate, verify-otp). */
  | "PROVIDER_RESPONSE"
  /** 9PSB's authenticated account-upgrade webhook, re-confirmed with upgrade_status. */
  | "WEBHOOK"
  /** The reconciler's own upgrade_status query, for an approval whose webhook never arrived. */
  | "PROVIDER_REQUERY"
  /** Customers verified before the vault existed, written by the operator-run backfill. */
  | "LEGACY_BACKFILL";

export interface IdentityEventInput {
  userId: string;
  kind: IdentityEventKind;
  provider: string;
  providerRef?: string | null;
  outcome: IdentityEventOutcome;
  reasonCode?: string | null;
  environment: IdentityEnvironment;
  confirmationSource?: ConfirmationSource | null;
  /** Idempotency key. A repeat delivery with the same key records nothing. */
  dedupeKey?: string | null;
}

/** Which environment 9PSB's answers came from. Sandbox and live are different claims. */
export function psbEnvironment(identityStatus?: string | null): IdentityEnvironment {
  if (identityStatus === "SIMULATED") return "SIMULATED";
  return (process.env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live" ? "LIVE" : "SANDBOX";
}

/** Returns false when the dedupe key was already recorded (a duplicate delivery). */
export async function recordVerificationEvent(input: IdentityEventInput, dbh: Db = defaultDb): Promise<boolean> {
  const rows = await dbh
    .insert(identityVerificationEvents)
    .values({
      userId: input.userId,
      productScope: PRODUCT_SCOPE,
      kind: input.kind,
      provider: input.provider,
      providerRef: input.providerRef ?? null,
      outcome: input.outcome,
      reasonCode: input.reasonCode ?? null,
      environment: input.environment,
      confirmationSource: input.confirmationSource ?? null,
      dedupeKey: input.dedupeKey ?? null,
    })
    .onConflictDoNothing({ target: identityVerificationEvents.dedupeKey })
    .returning({ id: identityVerificationEvents.id });
  return rows.length > 0;
}

function safeDecrypt(ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null;
  try {
    return decryptPii(ciphertext);
  } catch {
    return null;
  }
}

/** Identity attributes 9PSB returned with an approval. Never includes the identity number. */
export interface ApprovedIdentityProfile {
  firstName?: string | null;
  middleName?: string | null;
  lastName?: string | null;
  dateOfBirth?: string | null;
  gender?: string | null;
  phoneNumber?: string | null;
  email?: string | null;
  address?: string | null;
}

const PROFILE_FIELDS: (keyof ApprovedIdentityProfile)[] = [
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "gender",
  "phoneNumber",
  "email",
  "address",
];

/**
 * Which returned attributes PulsePay retains. `IDENTITY_VAULT_PROFILE_FIELDS` narrows the default
 * set if the 9PSB agreement or the DPIA restricts retention; an empty value retains none.
 */
export function retainedProfileFields(): (keyof ApprovedIdentityProfile)[] {
  const raw = process.env.IDENTITY_VAULT_PROFILE_FIELDS;
  if (raw === undefined) return PROFILE_FIELDS;
  const wanted = new Set(raw.split(",").map((f) => f.trim()).filter(Boolean));
  return PROFILE_FIELDS.filter((f) => wanted.has(f));
}

function cleanProfile(profile: ApprovedIdentityProfile | null | undefined): ApprovedIdentityProfile | null {
  if (!profile) return null;
  const out: ApprovedIdentityProfile = {};
  for (const f of retainedProfileFields()) {
    const v = profile[f];
    if (typeof v === "string" && v.trim()) out[f] = v.trim().slice(0, 300);
  }
  return Object.keys(out).length ? out : null;
}

export interface ConfirmedVerificationInput {
  userId: string;
  kind: "BVN" | "NIN";
  source: ConfirmationSource;
  /** The 9PSB transaction / upgrade reference this approval belongs to. */
  providerRef: string;
  /** Unique per submission attempt; makes repeated deliveries a no-op. */
  dedupeKey: string;
  profile?: ApprovedIdentityProfile | null;
  /** Identity number as 9PSB returned it, when it does. Must match what the customer submitted. */
  providerIdentityNumber?: string | null;
  /**
   * The number PulsePay sent to 9PSB for THIS attempt (Tier 2: from identity_submission_snapshots).
   * When given it is the number recorded — never the mutable account column. Required for NIN.
   */
  submittedNumber?: string | null;
  environment?: IdentityEnvironment;
}

export type ConfirmationResult =
  | { status: "CREATED" | "UPDATED" }
  | { status: "DUPLICATE" }
  | { status: "REFUSED"; reason: "NOT_VERIFIED_ON_ACCOUNT" | "NO_NUMBER_ON_FILE" | "IDENTITY_NUMBER_MISMATCH" | "SIMULATED" | "UNKNOWN_USER" | "ERASED" };

/**
 * Write a VERIFIED identity into the vault — the only function that may.
 *
 * Called solely from points where 9PSB itself has confirmed the identity (see ConfirmationSource).
 * A customer's submission never reaches here; it stays in the onboarding tables as PENDING.
 *
 * Defence in depth on top of the caller:
 *   - the account's own KYC columns must already say verified (the onboarding path writes those
 *     only after the same 9PSB answer) — so a stray call cannot mint a verified record;
 *   - if 9PSB returned an identity number, it must equal the one the customer submitted;
 *   - a sandbox test-mode grant (SIMULATED) is refused: it is not a verification;
 *   - the dedupe key makes a repeated webhook, a webhook + reconciler pair, or a retry a no-op,
 *     and the unique user_id index means one record per customer whatever the interleaving.
 */
export async function recordConfirmedVerification(
  input: ConfirmedVerificationInput,
  dbh: Db = defaultDb,
): Promise<ConfirmationResult> {
  return dbh.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [user] = await t
      .select({
        identityStatus: users.identityStatus,
        kycTier: users.kycTier,
        bvnVerified: users.bvnVerified,
        ninVerified: users.ninVerified,
        bvnEncrypted: users.bvnEncrypted,
        ninEncrypted: users.ninEncrypted,
      })
      .from(users)
      .where(eq(users.id, input.userId));
    if (!user) return { status: "REFUSED", reason: "UNKNOWN_USER" } as const;
    if (user.identityStatus === "SIMULATED") return { status: "REFUSED", reason: "SIMULATED" } as const;

    const verifiedOnAccount = input.kind === "BVN" ? user.bvnVerified : user.ninVerified;
    if (!verifiedOnAccount) return { status: "REFUSED", reason: "NOT_VERIFIED_ON_ACCOUNT" } as const;

    // BVN: the account's BVN is written in the same commit as 9PSB's SUCCESS, so it IS the number
    // 9PSB verified. NIN: only the per-attempt snapshot is trusted (see identitySubmissionSnapshots).
    const number =
      input.kind === "BVN"
        ? normaliseIdentityNumber(input.submittedNumber ?? safeDecrypt(user.bvnEncrypted))
        : normaliseIdentityNumber(input.submittedNumber);
    // A verified record needs the number the customer submitted (to derive last-4 and the
    // duplicate index). An approval with no number on file — e.g. Tier 2 via a passport — leaves
    // the vault's NIN unverified rather than recording a NIN nobody gave us.
    if (!number) return { status: "REFUSED", reason: "NO_NUMBER_ON_FILE" } as const;
    const returned = normaliseIdentityNumber(input.providerIdentityNumber);
    const env = input.environment ?? psbEnvironment(user.identityStatus);
    const [prior] = await t
      .select({ erasedAt: identityRecords.erasedAt })
      .from(identityRecords)
      .where(eq(identityRecords.userId, input.userId));
    // Nothing — not even history — is written for a customer whose identity data was erased.
    if (prior?.erasedAt) return { status: "REFUSED", reason: "ERASED" } as const;
    if (returned && number && returned !== number) {
      await recordVerificationEvent(
        {
          userId: input.userId,
          kind: input.kind,
          provider: "9psb",
          providerRef: input.providerRef,
          outcome: "FLAGGED",
          reasonCode: "PROVIDER_NUMBER_MISMATCH",
          environment: env,
          confirmationSource: input.source,
          dedupeKey: `${input.dedupeKey}:mismatch`,
        },
        t,
      );
      logSecurityEvent("identity_number_mismatch", {
        userId: input.userId,
        severity: "high",
        details: `9PSB confirmed a ${input.kind} that differs from the one submitted. No vault record written.`,
      }).catch(() => {});
      return { status: "REFUSED", reason: "IDENTITY_NUMBER_MISMATCH" } as const;
    }

    const fresh = await recordVerificationEvent(
      {
        userId: input.userId,
        kind: input.kind,
        provider: "9psb",
        providerRef: input.providerRef,
        outcome: "PASSED",
        environment: env,
        confirmationSource: input.source,
        dedupeKey: input.dedupeKey,
      },
      t,
    );
    if (!fresh) return { status: "DUPLICATE" } as const;

    const [existing] = await t.select().from(identityRecords).where(eq(identityRecords.userId, input.userId));

    const now = new Date();
    const profile = cleanProfile(input.profile);
    const mergedProfile = profile
      ? encryptPii(JSON.stringify({ ...(safeJson(existing?.verifiedProfileEncrypted) ?? {}), ...profile }))
      : (existing?.verifiedProfileEncrypted ?? null);

    const kindValues =
      input.kind === "BVN"
        ? {
            bvnStatus: "VERIFIED",
            bvnLast4: last4(number),
            bvnIndex: blindIndex("BVN", number),
            bvnVerifiedAt: existing?.bvnVerifiedAt ?? now,
            bvnProvider: "9psb",
            bvnProviderRef: input.providerRef,
            bvnConfirmationSource: input.source,
          }
        : {
            ninStatus: "VERIFIED",
            ninLast4: last4(number),
            ninIndex: blindIndex("NIN", number),
            ninVerifiedAt: existing?.ninVerifiedAt ?? now,
            ninProvider: "9psb",
            ninProviderRef: input.providerRef,
            ninConfirmationSource: input.source,
          };
    const values = {
      ...kindValues,
      kycTier: user.kycTier ?? 0,
      kycStatus: "VERIFIED",
      verifiedProfileEncrypted: mergedProfile,
      lastSyncedAt: now,
      updatedAt: now,
    };
    await t
      .insert(identityRecords)
      .values({ userId: input.userId, productScope: PRODUCT_SCOPE, ...values })
      .onConflictDoUpdate({ target: identityRecords.userId, set: values });

    await flagDuplicates(input.userId, values.bvnIndex ?? existing?.bvnIndex ?? null, (values as any).ninIndex ?? existing?.ninIndex ?? null, env, t);
    return { status: existing ? "UPDATED" : "CREATED" } as const;
  });
}

/**
 * Record a non-approval (rejected, pending, error) in the verification history. Never creates or
 * changes a vault record: a rejected or pending submission is not a verified identity.
 */
export async function recordUnconfirmedOutcome(
  input: Omit<IdentityEventInput, "provider" | "environment"> & { provider?: string; environment?: IdentityEnvironment },
  dbh: Db = defaultDb,
): Promise<boolean> {
  // Nothing is written for a customer whose identity data was erased.
  const [prior] = await dbh
    .select({ erasedAt: identityRecords.erasedAt })
    .from(identityRecords)
    .where(eq(identityRecords.userId, input.userId));
  if (prior?.erasedAt) return false;
  return recordVerificationEvent(
    { provider: "9psb", environment: input.environment ?? psbEnvironment(), ...input } as IdentityEventInput,
    dbh,
  );
}

function safeJson(ciphertext: string | null | undefined): ApprovedIdentityProfile | null {
  const raw = safeDecrypt(ciphertext);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Record what PulsePay is sending to 9PSB for a Tier 2 attempt, BEFORE the call. The webhook or
 * reconciler that later reports 9PSB's decision reads it back with `submissionSnapshot`.
 */
export async function recordSubmissionSnapshot(
  input: { userId: string; kind: "NIN"; accountNumber: string; attemptAt: Date; number: string; idType?: string | null },
  dbh: Db = defaultDb,
): Promise<void> {
  const digits = normaliseIdentityNumber(input.number);
  if (!digits) return;
  await dbh
    .insert(identitySubmissionSnapshots)
    .values({
      userId: input.userId,
      kind: input.kind,
      accountNumber: input.accountNumber,
      attemptAt: input.attemptAt,
      numberEncrypted: encryptPii(digits),
      idType: input.idType ?? null,
    })
    .onConflictDoNothing();
}

export async function submissionSnapshot(
  input: { userId: string; kind: "NIN"; attemptAt: Date | null },
  dbh: Db = defaultDb,
): Promise<{ number: string | null; idType: string | null } | null> {
  if (!input.attemptAt) return null;
  const [row] = await dbh
    .select()
    .from(identitySubmissionSnapshots)
    .where(
      and(
        eq(identitySubmissionSnapshots.userId, input.userId),
        eq(identitySubmissionSnapshots.kind, input.kind),
        eq(identitySubmissionSnapshots.attemptAt, input.attemptAt),
      ),
    );
  if (!row) return null;
  return { number: normaliseIdentityNumber(safeDecrypt(row.numberEncrypted)), idType: row.idType };
}

/**
 * Durability for Tier 1. BVN has no webhook, so if the vault write after 9PSB's SUCCESS is lost
 * (a pool error, a restart between commit and write) nothing would ever repeat it. A VERIFIED
 * identity_verification_sessions row is durable evidence of that SUCCESS — it is written in the
 * same transaction as `users.bvn_verified` — so this replays the confirmation with the same
 * idempotency key the route uses. The returned profile is not recoverable this way (the session
 * row holds none); the record is otherwise identical.
 */
export async function sweepMissingBvnConfirmations(dbh: Db = defaultDb, now = new Date()): Promise<number> {
  const quietFor = new Date(now.getTime() - 2 * 60_000);
  const rows = await dbh
    .select({ userId: identityVerificationSessions.userId, ref: identityVerificationSessions.transactionRef })
    .from(identityVerificationSessions)
    .innerJoin(users, eq(users.id, identityVerificationSessions.userId))
    .where(
      and(
        eq(identityVerificationSessions.status, "VERIFIED"),
        sql`${identityVerificationSessions.updatedAt} < ${quietFor}`,
        // Vault era only: earlier verifications belong to the operator backfill.
        sql`${identityVerificationSessions.updatedAt} >= (SELECT value FROM identity_vault_meta WHERE key = 'installed_at')`,
        eq(users.bvnVerified, true),
        sql`coalesce(${users.identityStatus}, '') <> 'SIMULATED'`,
        // Nothing at all recorded for THIS attempt — a PASSED, a mismatch FLAG, or a previous
        // sweep refusal. Anything already decided about it is never re-decided here.
        sql`NOT EXISTS (SELECT 1 FROM identity_verification_events e
                         WHERE e.user_id = ${identityVerificationSessions.userId}
                           AND e.kind = 'BVN'
                           AND (e.dedupe_key LIKE 'BVN:%:' || ${identityVerificationSessions.transactionRef} || '%'
                                OR (e.outcome = 'PASSED')))`,
        sql`NOT EXISTS (SELECT 1 FROM identity_records r
                         WHERE r.user_id = ${identityVerificationSessions.userId} AND r.erased_at IS NOT NULL)`,
      ),
    )
    .orderBy(desc(identityVerificationSessions.updatedAt))
    .limit(200);
  let written = 0;
  for (const r of rows) {
    const out = await recordConfirmedVerification(
      { userId: r.userId, kind: "BVN", source: "PROVIDER_RESPONSE", providerRef: r.ref, dedupeKey: `BVN:PASSED:${r.ref}` },
      dbh,
    ).catch(() => null);
    if (out && (out.status === "CREATED" || out.status === "UPDATED")) {
      written++;
    } else if (out?.status === "REFUSED") {
      // Record the refusal so this attempt is not re-picked every run, and staff can see it.
      await recordUnconfirmedOutcome(
        { userId: r.userId, kind: "BVN", providerRef: r.ref, outcome: "REVIEW", reasonCode: `SWEEP_REFUSED_${out.reason}`, dedupeKey: `BVN:SWEEP_REFUSED:${r.ref}` },
        dbh,
      ).catch(() => {});
    }
  }
  return written;
}

/**
 * 9PSB returned a full identity number that is not the one the customer submitted — it verified
 * somebody else's BVN/NIN. Only decides when both are complete 11-digit numbers (a masked or
 * absent value cannot be compared and is not treated as a mismatch).
 */
export function identityNumberMismatch(submitted: string | null | undefined, returned: string | null | undefined): boolean {
  const a = normaliseIdentityNumber(submitted);
  const b = normaliseIdentityNumber(returned);
  return !!a && !!b && a !== b;
}

/** One key format for a Tier 2 decision, whichever way 9PSB delivered it. */
export function upgradeDedupeKey(outcome: "PASSED" | "FAILED", accountNumber: string, attemptAt: Date | null): string {
  return `NIN:${outcome}:${accountNumber}:${attemptAt ? attemptAt.getTime() : "unknown"}`;
}

export function decryptVerifiedProfile(ciphertext: string | null | undefined): ApprovedIdentityProfile | null {
  return safeJson(ciphertext);
}

/**
 * Keep an EXISTING record's tier and KYC status current (a Tier 3 grant, a later decline). Never
 * creates a record: only `recordConfirmedVerification` does that.
 */
export async function refreshIdentityRecord(userId: string, dbh: Db = defaultDb): Promise<void> {
  const [user] = await dbh
    .select({ kycTier: users.kycTier, identityStatus: users.identityStatus })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) return;
  await dbh
    .update(identityRecords)
    .set({ kycTier: user.kycTier ?? 0, kycStatus: user.identityStatus ?? "NONE", lastSyncedAt: new Date() })
    .where(and(eq(identityRecords.userId, userId), isNull(identityRecords.erasedAt)));
}

/**
 * Another live PulsePay record with the same BVN or NIN index.
 *
 * Detection, not a hard stop: 9PSB already refuses a second wallet for one BVN, and blocking
 * onboarding here on top of that would turn a vault bug into a customer outage. What it does block
 * is facial enrollment (see `facialEnrollmentService.ts`), and it raises a security event so a person
 * reviews it.
 */
async function flagDuplicates(
  userId: string,
  bvnIndex: string | null,
  ninIndex: string | null,
  env: IdentityEnvironment,
  dbh: Db,
): Promise<void> {
  const matchers = [
    bvnIndex ? eq(identityRecords.bvnIndex, bvnIndex) : null,
    ninIndex ? eq(identityRecords.ninIndex, ninIndex) : null,
  ].filter(Boolean) as any[];
  if (matchers.length === 0) return;

  const [self] = await dbh
    .select({ flagged: identityRecords.duplicateFlaggedAt, reviewed: identityRecords.duplicateReviewedUserId })
    .from(identityRecords)
    .where(eq(identityRecords.userId, userId));
  if (self?.flagged) return;

  // Only LIVE accounts count: a closed account keeps its record for KYC retention, and a customer
  // who closes and re-onboards with the same BVN is not a duplicate. A pair staff already reviewed
  // and cleared is not raised again.
  const others = await dbh
    .select({ userId: identityRecords.userId })
    .from(identityRecords)
    .innerJoin(users, eq(users.id, identityRecords.userId))
    .where(
      and(
        ne(identityRecords.userId, userId),
        isNull(identityRecords.erasedAt),
        eq(users.deletionState, "ACTIVE"),
        or(...matchers),
        self?.reviewed ? ne(identityRecords.userId, self.reviewed) : undefined,
      ),
    )
    .orderBy(identityRecords.createdAt)
    .limit(20);

  if (others.length === 0) return;

  // EVERY holder is flagged: any of them may be the impostor, and an unflagged earlier holder could
  // still enroll a face and use it for recovery. An earlier holder already flagged keeps its first
  // pairing; one that staff cleared against THIS account is not re-flagged.
  const now = new Date();
  await dbh
    .update(identityRecords)
    .set({ duplicateFlaggedAt: now, duplicateOfUserId: others[0].userId, updatedAt: now })
    .where(eq(identityRecords.userId, userId));
  await dbh
    .update(identityRecords)
    .set({ duplicateFlaggedAt: now, duplicateOfUserId: userId, updatedAt: now })
    .where(
      and(
        inArray(identityRecords.userId, others.map((o) => o.userId)),
        isNull(identityRecords.duplicateFlaggedAt),
        or(isNull(identityRecords.duplicateReviewedUserId), ne(identityRecords.duplicateReviewedUserId, userId)),
      ),
    );
  await recordVerificationEvent(
    {
      userId,
      kind: "DUPLICATE_CHECK",
      provider: "pulsepay",
      outcome: "FLAGGED",
      reasonCode: "IDENTITY_NUMBER_REUSED",
      environment: env,
    },
    dbh,
  );
  logSecurityEvent("identity_duplicate_detected", {
    userId,
    severity: "high",
    details: "A verified BVN/NIN on this account matches another PulsePay account. Review in Identity.",
  }).catch(() => {});
}

function logVaultFailure(userId: string, err: any): void {
  // SQLSTATE only: a Drizzle error message embeds the query parameters, which here include the
  // blind index, last four digits and encrypted profile.
  const code = err?.cause?.code ?? err?.code ?? "unknown";
  console.error(`[IdentityVault] write failed for ${userId} (code ${code})`);
}

/**
 * Best-effort wrappers for the onboarding and webhook paths. The vault must never fail a KYC step
 * 9PSB has already approved, nor make a webhook return non-200, so errors are caught and logged.
 * The promise is returned so tests and callers that want to can await it.
 */
export function recordConfirmedVerificationSafely(input: ConfirmedVerificationInput): Promise<ConfirmationResult | null> {
  return recordConfirmedVerification(input).catch((err) => {
    logVaultFailure(input.userId, err);
    return null;
  });
}

export function recordUnconfirmedOutcomeSafely(
  input: Parameters<typeof recordUnconfirmedOutcome>[0],
): Promise<boolean> {
  return recordUnconfirmedOutcome(input).catch((err) => {
    logVaultFailure(input.userId, err);
    return false;
  });
}

// ── Customer view ──────────────────────────────────────────────────────────────

export type SubmissionState = "NONE" | "PENDING" | "REJECTED" | "VERIFIED";

/**
 * Customer-facing explanation of a rejection. The stored reason is 9PSB's own text (or our
 * fallback naming 9PSB); it is for staff. Customers get plain copy without provider names.
 */
export const CUSTOMER_REJECTION_MESSAGE =
  "Your details couldn't be verified by our banking partner. Check that they match your BVN/NIN records and submit again.";

export interface CustomerIdentityStatus {
  kycTier: number;
  /** Where the customer's latest submission stands in onboarding (not the vault). */
  submission: { status: SubmissionState; rejectionReason: string | null };
  /** True only once 9PSB has confirmed an identity and the vault holds a record. */
  vaultVerified: boolean;
  bvn: { status: string; verifiedAt: Date | null; maskedNumber: string | null };
  nin: { status: string; verifiedAt: Date | null; maskedNumber: string | null };
  facial: { status: string };
}

function submissionState(identityStatus: string | null | undefined): SubmissionState {
  switch (identityStatus) {
    case "PENDING":
      return "PENDING";
    case "FAILED":
      return "REJECTED";
    case "VERIFIED":
      return "VERIFIED";
    default:
      return "NONE";
  }
}

export async function getCustomerIdentityStatus(userId: string, dbh: Db = defaultDb): Promise<CustomerIdentityStatus> {
  await refreshIdentityRecord(userId, dbh).catch(() => {});
  const [user] = await dbh
    .select({ kycTier: users.kycTier, identityStatus: users.identityStatus, kycRejectionReason: users.kycRejectionReason })
    .from(users)
    .where(eq(users.id, userId));
  const [rec] = await dbh.select().from(identityRecords).where(eq(identityRecords.userId, userId));
  return {
    kycTier: user?.kycTier ?? 0,
    submission: {
      status: submissionState(user?.identityStatus),
      rejectionReason: user?.identityStatus === "FAILED" ? CUSTOMER_REJECTION_MESSAGE : null,
    },
    vaultVerified: !!rec && !rec.erasedAt && (rec.bvnStatus === "VERIFIED" || rec.ninStatus === "VERIFIED"),
    bvn: {
      status: rec?.bvnStatus ?? "NONE",
      verifiedAt: rec?.bvnVerifiedAt ?? null,
      maskedNumber: maskIdentityNumber(rec?.bvnLast4),
    },
    nin: {
      status: rec?.ninStatus ?? "NONE",
      verifiedAt: rec?.ninVerifiedAt ?? null,
      maskedNumber: maskIdentityNumber(rec?.ninLast4),
    },
    facial: { status: rec?.facialStatus ?? "NONE" },
  };
}

/**
 * Is there a 9PSB-confirmed identity this customer's face may be linked to? Used by facial
 * enrollment and by the recovery hooks. A vault record with a verified BVN or NIN, from 9PSB,
 * not erased and not flagged as a duplicate.
 */
export async function hasConfirmedIdentity(userId: string, dbh: Db = defaultDb): Promise<{ ok: boolean; duplicate: boolean }> {
  const [rec] = await dbh.select().from(identityRecords).where(eq(identityRecords.userId, userId));
  if (!rec || rec.erasedAt) return { ok: false, duplicate: false };
  const verified =
    (rec.bvnStatus === "VERIFIED" && rec.bvnProvider === "9psb") ||
    (rec.ninStatus === "VERIFIED" && rec.ninProvider === "9psb");
  return { ok: verified, duplicate: !!rec.duplicateFlaggedAt };
}

// ── Staff view ─────────────────────────────────────────────────────────────────

export interface StaffActor {
  id: string;
  email: string | null;
  ip: string | null;
}

export async function recordIdentityAccess(
  actor: StaffActor | { type: "customer" | "system"; id: string; ip?: string | null },
  entry: { action: string; targetUserId?: string | null; reason?: string | null; fields?: string[] },
  dbh: Db = defaultDb,
): Promise<void> {
  const isStaff = !("type" in actor);
  await dbh.insert(identityAccessLogs).values({
    actorType: isStaff ? "staff" : (actor as any).type,
    actorId: actor.id,
    actorEmail: isStaff ? (actor as StaffActor).email : null,
    action: entry.action,
    targetUserId: entry.targetUserId ?? null,
    reason: entry.reason ?? null,
    fields: entry.fields ?? null,
    ipAddress: (actor as any).ip ?? null,
  });
}

/**
 * What staff see of the 9PSB-returned profile: the name (they need it to talk to the customer),
 * gender, birth YEAR only, and the last four digits of the phone. Address and email are not shown.
 */
export function maskProfile(p: ApprovedIdentityProfile | null) {
  if (!p) return null;
  const year = p.dateOfBirth?.match(/(19|20)\d{2}/)?.[0] ?? null;
  const phone = p.phoneNumber?.replace(/\D/g, "") ?? "";
  return {
    name: [p.firstName, p.middleName, p.lastName].filter(Boolean).join(" ") || null,
    gender: p.gender ?? null,
    birthYear: year,
    phone: phone.length >= 4 ? `•••••••${phone.slice(-4)}` : null,
    hasAddress: !!p.address,
  };
}

/** The masked shape every staff screen receives. There is no unmasked variant of this function. */
export function maskedRecord(rec: typeof identityRecords.$inferSelect, user?: { email: string | null; firstName: string | null; lastName: string | null } | null) {
  return {
    userId: rec.userId,
    name: user ? [user.firstName, user.lastName].filter(Boolean).join(" ") || null : null,
    email: maskEmail(user?.email ?? null),
    kycTier: rec.kycTier,
    kycStatus: rec.kycStatus,
    bvn: {
      status: rec.bvnStatus,
      maskedNumber: maskIdentityNumber(rec.bvnLast4),
      verifiedAt: rec.bvnVerifiedAt,
      provider: rec.bvnProvider,
      providerRef: rec.bvnProviderRef,
    },
    nin: {
      status: rec.ninStatus,
      maskedNumber: maskIdentityNumber(rec.ninLast4),
      verifiedAt: rec.ninVerifiedAt,
      provider: rec.ninProvider,
      providerRef: rec.ninProviderRef,
    },
    bvnConfirmationSource: rec.bvnConfirmationSource,
    ninConfirmationSource: rec.ninConfirmationSource,
    verifiedProfile: maskProfile(decryptVerifiedProfile(rec.verifiedProfileEncrypted)),
    facialStatus: rec.facialStatus,
    duplicate: rec.duplicateFlaggedAt
      ? { flaggedAt: rec.duplicateFlaggedAt, otherUserId: rec.duplicateOfUserId }
      : null,
    erasedAt: rec.erasedAt,
    lastSyncedAt: rec.lastSyncedAt,
  };
}

export interface IdentitySearch {
  userId?: string;
  email?: string;
  /** Full BVN/NIN typed by staff. Matched through the blind index; never stored or echoed. */
  identityNumber?: string;
  status?: string;
  duplicatesOnly?: boolean;
  limit?: number;
}

export async function searchIdentityRecords(q: IdentitySearch, dbh: Db = defaultDb) {
  const limit = Math.min(Math.max(q.limit ?? 25, 1), 50);
  const where: any[] = [];

  if (q.userId) where.push(eq(identityRecords.userId, q.userId.trim()));
  if (q.status) where.push(eq(identityRecords.kycStatus, q.status.trim().toUpperCase()));
  if (q.duplicatesOnly) where.push(sql`${identityRecords.duplicateFlaggedAt} IS NOT NULL`);
  if (q.identityNumber) {
    const bvnIdx = blindIndex("BVN", q.identityNumber);
    const ninIdx = blindIndex("NIN", q.identityNumber);
    if (!bvnIdx || !ninIdx) return [];
    where.push(or(eq(identityRecords.bvnIndex, bvnIdx), eq(identityRecords.ninIndex, ninIdx)));
  }
  if (q.email) {
    const email = q.email.trim().toLowerCase();
    // Exact, case-insensitive equality — never LIKE/ILIKE, whose % and _ wildcards would let staff
    // walk the customer base one pattern at a time.
    const matched = await dbh.select({ id: users.id }).from(users).where(eq(sql`lower(${users.email})`, email)).limit(5);
    if (matched.length === 0) return [];
    where.push(inArray(identityRecords.userId, matched.map((m) => m.id)));
  }
  if (where.length === 0) return [];

  const rows = await dbh
    .select({ rec: identityRecords, email: users.email, firstName: users.firstName, lastName: users.lastName })
    .from(identityRecords)
    .leftJoin(users, eq(users.id, identityRecords.userId))
    .where(and(...where))
    .orderBy(desc(identityRecords.updatedAt))
    .limit(limit);
  return rows.map((r) => maskedRecord(r.rec, r));
}

/**
 * Staff decision that a duplicate flag was reviewed and is not a problem (e.g. a legitimate second
 * profile 9PSB itself accepted). Remembers which account was reviewed so the same pair is not raised
 * again; a match against any OTHER account still flags.
 */
export async function clearDuplicateFlag(userId: string, dbh: Db = defaultDb): Promise<boolean> {
  const rows = await dbh
    .update(identityRecords)
    .set({
      duplicateReviewedUserId: sql`${identityRecords.duplicateOfUserId}`,
      duplicateFlaggedAt: null,
      duplicateOfUserId: null,
      updatedAt: new Date(),
    })
    .where(and(eq(identityRecords.userId, userId), sql`${identityRecords.duplicateFlaggedAt} IS NOT NULL`))
    .returning({ id: identityRecords.id });
  return rows.length > 0;
}

export async function getIdentityRecordDetail(userId: string, dbh: Db = defaultDb) {
  await refreshIdentityRecord(userId, dbh).catch(() => {});
  const [row] = await dbh
    .select({ rec: identityRecords, email: users.email, firstName: users.firstName, lastName: users.lastName })
    .from(identityRecords)
    .leftJoin(users, eq(users.id, identityRecords.userId))
    .where(eq(identityRecords.userId, userId));
  if (!row) return null;

  const events = await dbh
    .select()
    .from(identityVerificationEvents)
    .where(eq(identityVerificationEvents.userId, userId))
    .orderBy(desc(identityVerificationEvents.createdAt))
    .limit(50);
  const enrollments = await dbh
    .select({
      id: facialEnrollments.id,
      provider: facialEnrollments.provider,
      status: facialEnrollments.status,
      environment: facialEnrollments.environment,
      enrollmentJobRef: facialEnrollments.enrollmentJobRef,
      enrolledAt: facialEnrollments.enrolledAt,
      revokedAt: facialEnrollments.revokedAt,
      revokedReason: facialEnrollments.revokedReason,
      providerDeletionStatus: facialEnrollments.providerDeletionStatus,
      createdAt: facialEnrollments.createdAt,
    })
    .from(facialEnrollments)
    .where(eq(facialEnrollments.userId, userId))
    .orderBy(desc(facialEnrollments.createdAt))
    .limit(10);

  return { record: maskedRecord(row.rec, row), events, enrollments };
}

export async function listVerificationFailures(opts: { limit?: number; kind?: string } = {}, dbh: Db = defaultDb) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const where = [inArray(identityVerificationEvents.outcome, ["FAILED", "REVIEW", "ERROR", "FLAGGED"])];
  if (opts.kind) where.push(eq(identityVerificationEvents.kind, opts.kind.toUpperCase()));
  return dbh
    .select()
    .from(identityVerificationEvents)
    .where(and(...where))
    .orderBy(desc(identityVerificationEvents.createdAt))
    .limit(limit);
}

export async function listIdentityAccessLogs(opts: { targetUserId?: string; limit?: number } = {}, dbh: Db = defaultDb) {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const q = dbh.select().from(identityAccessLogs);
  const rows = opts.targetUserId
    ? await q.where(eq(identityAccessLogs.targetUserId, opts.targetUserId)).orderBy(desc(identityAccessLogs.createdAt)).limit(limit)
    : await q.orderBy(desc(identityAccessLogs.createdAt)).limit(limit);
  return rows;
}
