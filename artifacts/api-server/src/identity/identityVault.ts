import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

import {
  facialEnrollments,
  identityAccessLogs,
  identityRecords,
  identityVerificationEvents,
  users,
} from "@workspace/db";

import { db as defaultDb } from "../db";
import { decryptPii } from "../piiCrypto";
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

export interface IdentityEventInput {
  userId: string;
  kind: IdentityEventKind;
  provider: string;
  providerRef?: string | null;
  outcome: IdentityEventOutcome;
  reasonCode?: string | null;
  environment: IdentityEnvironment;
}

/** Which environment 9PSB's answers came from. Sandbox and live are different claims. */
export function psbEnvironment(identityStatus?: string | null): IdentityEnvironment {
  if (identityStatus === "SIMULATED") return "SIMULATED";
  return (process.env.PROVIDER_ENV ?? "").trim().toLowerCase() === "live" ? "LIVE" : "SANDBOX";
}

export async function recordVerificationEvent(input: IdentityEventInput, dbh: Db = defaultDb): Promise<void> {
  await dbh.insert(identityVerificationEvents).values({
    userId: input.userId,
    productScope: PRODUCT_SCOPE,
    kind: input.kind,
    provider: input.provider,
    providerRef: input.providerRef ?? null,
    outcome: input.outcome,
    reasonCode: input.reasonCode ?? null,
    environment: input.environment,
  });
}

function safeDecrypt(ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null;
  try {
    return decryptPii(ciphertext);
  } catch {
    return null;
  }
}

export interface SyncOptions {
  bvnProviderRef?: string | null;
  ninProviderRef?: string | null;
  event?: Omit<IdentityEventInput, "userId" | "environment"> & { environment?: IdentityEnvironment };
}

/**
 * Bring a customer's vault record in line with the authoritative KYC columns on `users`.
 *
 * Called after each successful onboarding step, and lazily before any vault read, so a tier change
 * made by a path that does not call it (the Tier 2 reconciler, the 9PSB upgrade webhook, an admin
 * tier change) is still reflected the next time anyone looks.
 *
 * The identity numbers are decrypted in memory only to derive the last four digits and the blind
 * index. They are not written here, not returned, and not logged.
 */
export async function syncIdentityRecordFromUser(
  userId: string,
  opts: SyncOptions = {},
  dbh: Db = defaultDb,
): Promise<void> {
  const [user] = await dbh
    .select({
      id: users.id,
      kycTier: users.kycTier,
      identityStatus: users.identityStatus,
      bvnVerified: users.bvnVerified,
      ninVerified: users.ninVerified,
      bvnEncrypted: users.bvnEncrypted,
      ninEncrypted: users.ninEncrypted,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) return;

  const [existing] = await dbh.select().from(identityRecords).where(eq(identityRecords.userId, userId));
  if (existing?.erasedAt) return;

  const verifier = user.identityStatus === "SIMULATED" ? "simulated" : "9psb";
  const bvn = user.bvnVerified ? normaliseIdentityNumber(safeDecrypt(user.bvnEncrypted)) : null;
  const nin = user.ninVerified ? normaliseIdentityNumber(safeDecrypt(user.ninEncrypted)) : null;
  const now = new Date();
  const env = psbEnvironment(user.identityStatus);

  const values = {
    kycTier: user.kycTier ?? 0,
    kycStatus: user.identityStatus ?? "NONE",
    bvnStatus: user.bvnVerified ? "VERIFIED" : "NONE",
    bvnLast4: last4(bvn),
    bvnIndex: blindIndex("BVN", bvn),
    bvnVerifiedAt: user.bvnVerified ? (existing?.bvnVerifiedAt ?? now) : null,
    bvnProvider: user.bvnVerified ? verifier : null,
    bvnProviderRef: opts.bvnProviderRef ?? existing?.bvnProviderRef ?? null,
    ninStatus: user.ninVerified ? "VERIFIED" : "NONE",
    ninLast4: last4(nin),
    ninIndex: blindIndex("NIN", nin),
    ninVerifiedAt: user.ninVerified ? (existing?.ninVerifiedAt ?? now) : null,
    ninProvider: user.ninVerified ? verifier : null,
    ninProviderRef: opts.ninProviderRef ?? existing?.ninProviderRef ?? null,
    lastSyncedAt: now,
    updatedAt: now,
  };

  await dbh
    .insert(identityRecords)
    .values({ userId, productScope: PRODUCT_SCOPE, ...values })
    .onConflictDoUpdate({ target: identityRecords.userId, set: values });

  if (opts.event) {
    await recordVerificationEvent({ userId, environment: opts.event.environment ?? env, ...opts.event }, dbh);
  }

  await flagDuplicates(userId, values.bvnIndex, values.ninIndex, env, dbh);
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
  const [other] = await dbh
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
    .limit(1);

  if (!other) return;

  await dbh
    .update(identityRecords)
    .set({ duplicateFlaggedAt: new Date(), duplicateOfUserId: other.userId, updatedAt: new Date() })
    .where(eq(identityRecords.userId, userId));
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

/**
 * Best-effort wrapper for the onboarding path. The vault must never fail a KYC step that 9PSB has
 * already approved, so every error is caught and logged without identity values.
 */
export function syncIdentityRecordSafely(userId: string, opts: SyncOptions = {}): void {
  syncIdentityRecordFromUser(userId, opts).catch((err: any) => {
    // SQLSTATE only: a Drizzle error message embeds the query parameters, which here include the
    // blind index and last four digits.
    const code = err?.cause?.code ?? err?.code ?? "unknown";
    console.error(`[IdentityVault] sync failed for ${userId} (code ${code})`);
  });
}

// ── Customer view ──────────────────────────────────────────────────────────────

export interface CustomerIdentityStatus {
  kycTier: number;
  kycStatus: string;
  bvn: { status: string; verifiedAt: Date | null; maskedNumber: string | null };
  nin: { status: string; verifiedAt: Date | null; maskedNumber: string | null };
  facial: { status: string };
}

export async function getCustomerIdentityStatus(userId: string, dbh: Db = defaultDb): Promise<CustomerIdentityStatus> {
  await syncIdentityRecordFromUser(userId, {}, dbh).catch(() => {});
  const [rec] = await dbh.select().from(identityRecords).where(eq(identityRecords.userId, userId));
  return {
    kycTier: rec?.kycTier ?? 0,
    kycStatus: rec?.kycStatus ?? "NONE",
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
  await syncIdentityRecordFromUser(userId, {}, dbh).catch(() => {});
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
