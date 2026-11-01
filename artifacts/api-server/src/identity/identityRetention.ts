import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import {
  identityCorrectionRequests,
  identityVerificationEvents,
  biometricConsents,
  facialEnrollments,
  facialVerificationSessions,
  identityRecords,
  users,
} from "@workspace/db";

import { db as defaultDb } from "../db";
import { identityRetention } from "./identityConfig";
import { providerDeletionCase } from "./providerDeletion";

type Db = typeof defaultDb;

/**
 * Biometric erasure at account closure.
 *
 * Biometric data is held on consent and has no use once the account cannot be signed into, so it
 * goes at restriction time — unlike BVN/NIN evidence, which AML rules keep for the KYC retention
 * period. Runs inside the closure transaction (`accountLifecycle.applyRestriction`), so a closed
 * account never keeps a face reference.
 *
 * Covers both the new provider enrollment and the legacy encrypted selfie on `users`
 * (`face_template_*`, written by Tier 1 baseline capture), which the closure path previously left
 * in place.
 */
export async function eraseBiometricsForClosure(tx: Db, userId: string, now = new Date()): Promise<void> {
  await tx
    .update(users)
    .set({
      faceTemplateEncrypted: null,
      faceTemplateObjectKey: null,
      faceTemplateSource: null,
      faceTemplateCapturedAt: null,
    })
    .where(eq(users.id, userId));

  // The vault tables are created by a non-fatal boot migration. If they are absent there is no
  // enrollment to erase, and account closure must not fail because of it — so they run in a
  // savepoint and ONLY a missing-table error is tolerated.
  try {
    await tx.transaction(async (sp) => {
      await eraseVaultBiometrics(sp as unknown as Db, userId, now);
    });
  } catch (err: any) {
    const missingTable = err?.code === "42P01" || err?.cause?.code === "42P01";
    if (!missingTable) throw err;
    console.warn("[IdentityVault] vault tables absent at closure; legacy face template cleared only");
  }
}

async function eraseVaultBiometrics(tx: Db, userId: string, now: Date): Promise<void> {
  await tx
    .update(facialEnrollments)
    .set({
      status: "REVOKED",
      revokedAt: now,
      revokedReason: "ACCOUNT_CLOSED",
      providerDeletionStatus: providerDeletionCase(),
      updatedAt: now,
    })
    .where(and(eq(facialEnrollments.userId, userId), inArray(facialEnrollments.status, ["PENDING", "ENROLLED"])));
  await tx
    .update(facialVerificationSessions)
    .set({ status: "EXPIRED", resultCode: "ACCOUNT_CLOSED", decidedAt: now, captureTokenHash: null })
    .where(
      and(
        eq(facialVerificationSessions.userId, userId),
        inArray(facialVerificationSessions.status, ["CREATED", "SUBMITTED"]),
      ),
    );
  await tx
    .update(biometricConsents)
    .set({ withdrawnAt: now, withdrawnReason: "ACCOUNT_CLOSED" })
    .where(and(eq(biometricConsents.userId, userId), isNull(biometricConsents.withdrawnAt)));
  await tx
    .update(identityRecords)
    .set({ facialStatus: "REVOKED", updatedAt: now })
    .where(eq(identityRecords.userId, userId));
}

/**
 * Erase a closed customer's identity data once their retention has expired.
 *
 * Only for `deletion_state = ELIGIBLE_FOR_ERASURE`, which the account lifecycle sets when every
 * retained category's period has run out. The vault record is kept as a tombstone (erased_at set,
 * every identifying value nulled) so duplicate detection and audits can see an identity existed and
 * was erased; history, consents, sessions and corrections are deleted. Facial enrollments keep
 * their provider-deletion marker so the provider-side deletion is still tracked.
 */
export async function eraseIdentityForClosedAccount(userId: string, dbh: Db = defaultDb, now = new Date()) {
  return dbh.transaction(async (tx) => {
    const t = tx as unknown as Db;
    // Checked under a row lock, inside the erasing transaction, so a concurrent reactivation or
    // state change cannot slip between the check and the erasure.
    const res: any = await t.execute(sql`SELECT deletion_state FROM users WHERE id = ${userId} FOR UPDATE`);
    const state = (res?.rows ?? res)?.[0]?.deletion_state as string | undefined;
    if (!state) return { erased: false as const, reason: "UNKNOWN_USER" as const };
    if (state !== "ELIGIBLE_FOR_ERASURE") return { erased: false as const, reason: "NOT_ELIGIBLE_FOR_ERASURE" as const };

    const rec = await t
      .update(identityRecords)
      .set({
        erasedAt: now,
        bvnLast4: null,
        bvnIndex: null,
        bvnProviderRef: null,
        ninLast4: null,
        ninIndex: null,
        ninProviderRef: null,
        verifiedProfileEncrypted: null,
        duplicateOfUserId: null,
        duplicateReviewedUserId: null,
        updatedAt: now,
      })
      .where(eq(identityRecords.userId, userId))
      .returning({ id: identityRecords.id });
    const events = await t.delete(identityVerificationEvents).where(eq(identityVerificationEvents.userId, userId)).returning({ id: identityVerificationEvents.id });
    const consents = await t.delete(biometricConsents).where(eq(biometricConsents.userId, userId)).returning({ id: biometricConsents.id });
    const sessions = await t.delete(facialVerificationSessions).where(eq(facialVerificationSessions.userId, userId)).returning({ id: facialVerificationSessions.id });
    const corrections = await t.delete(identityCorrectionRequests).where(eq(identityCorrectionRequests.userId, userId)).returning({ id: identityCorrectionRequests.id });
    // The full NINs sent to 9PSB for each Tier 2 attempt.
    const snapshotsRes: any = await t.execute(sql`DELETE FROM identity_submission_snapshots WHERE user_id = ${userId}`);
    const snapshots = Number(snapshotsRes?.rowCount ?? snapshotsRes?.affectedRows ?? 0);
    // A provider subject id is the only handle for deleting the face at the provider, so it is
    // kept while that deletion is outstanding and scrubbed once it is done (or never needed).
    await t
      .update(facialEnrollments)
      .set({ providerSubjectId: sql`'erased_' || ${facialEnrollments.id}`, enrollmentJobRef: null, consentId: "erased", updatedAt: now })
      .where(and(eq(facialEnrollments.userId, userId), sql`${facialEnrollments.providerDeletionStatus} <> 'PENDING'`));
    const pending = await t
      .select({ id: facialEnrollments.id })
      .from(facialEnrollments)
      .where(and(eq(facialEnrollments.userId, userId), eq(facialEnrollments.providerDeletionStatus, "PENDING")));
    return {
      erased: true as const,
      providerDeletionPending: pending.length,
      counts: { record: rec.length, events: events.length, consents: consents.length, sessions: sessions.length, corrections: corrections.length, snapshots },
    };
  });
}

/**
 * Record that the face reference was deleted at the provider (done by an operator in the Smile ID
 * portal / API until an automated deletion call is confirmed). Scrubs the subject id if the
 * account has already been erased.
 */
export async function markProviderDeletionDone(enrollmentId: string, dbh: Db = defaultDb, now = new Date()) {
  const [row] = await dbh
    .update(facialEnrollments)
    .set({ providerDeletionStatus: "DONE", updatedAt: now })
    .where(and(eq(facialEnrollments.id, enrollmentId), eq(facialEnrollments.providerDeletionStatus, "PENDING")))
    .returning({ userId: facialEnrollments.userId });
  if (!row) return { done: false as const };
  const [rec] = await dbh.select({ erasedAt: identityRecords.erasedAt }).from(identityRecords).where(eq(identityRecords.userId, row.userId));
  if (rec?.erasedAt) {
    await dbh
      .update(facialEnrollments)
      .set({ providerSubjectId: sql`'erased_' || ${facialEnrollments.id}`, enrollmentJobRef: null })
      .where(eq(facialEnrollments.id, enrollmentId));
  }
  return { done: true as const, userId: row.userId };
}

/** Enrollments whose face reference still has to be deleted at the provider. */
export async function listPendingProviderDeletions(dbh: Db = defaultDb) {
  return dbh
    .select({
      enrollmentId: facialEnrollments.id,
      userId: facialEnrollments.userId,
      provider: facialEnrollments.provider,
      providerSubjectId: facialEnrollments.providerSubjectId,
      environment: facialEnrollments.environment,
      revokedAt: facialEnrollments.revokedAt,
      revokedReason: facialEnrollments.revokedReason,
    })
    .from(facialEnrollments)
    .where(eq(facialEnrollments.providerDeletionStatus, "PENDING"))
    .limit(200);
}

/**
 * Periodic purge.
 *
 *   - Capture sessions are operational: after `IDENTITY_SESSION_RETENTION_DAYS` only the
 *     verification EVENT (kept with KYC evidence) is needed.
 *   - The staff access log is evidence and append-only; the trigger allows deletion only inside a
 *     transaction that sets `identity.retention_purge`, which this is the only caller of.
 */
export async function purgeExpiredIdentityData(dbh: Db = defaultDb, now = new Date()) {
  const r = identityRetention();
  const sessionCutoff = new Date(now.getTime() - r.sessionDays * 86_400_000);
  const logCutoff = new Date(now.getTime() - r.accessLogDays * 86_400_000);

  const sessions = await dbh
    .delete(facialVerificationSessions)
    .where(
      and(
        lt(facialVerificationSessions.createdAt, sessionCutoff),
        inArray(facialVerificationSessions.status, ["PASSED", "FAILED", "REVIEW", "ERROR", "EXPIRED"]),
      ),
    )
    .returning({ id: facialVerificationSessions.id });

  // A Tier 2 snapshot is needed only until 9PSB decides that attempt. Once a later NIN decision is
  // recorded and the retention window has passed, the full NIN it holds is deleted.
  const snapRes: any = await dbh.execute(sql`
    DELETE FROM identity_submission_snapshots s
     WHERE s.created_at < ${sessionCutoff}
       AND EXISTS (SELECT 1 FROM identity_verification_events e
                    WHERE e.user_id = s.user_id AND e.kind = 'NIN'
                      AND e.outcome IN ('PASSED', 'FAILED', 'REVIEW')
                      AND e.created_at >= s.created_at)
  `);
  const snapshots = Number(snapRes?.rowCount ?? snapRes?.affectedRows ?? 0);

  let accessLogs = 0;
  await dbh.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('identity.retention_purge', 'on', true)`);
    const res: any = await tx.execute(sql`DELETE FROM identity_access_logs WHERE created_at < ${logCutoff}`);
    accessLogs = Number(res?.rowCount ?? res?.affectedRows ?? 0);
  });

  return { sessions: sessions.length, accessLogs, snapshots };
}
