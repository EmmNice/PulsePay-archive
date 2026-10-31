import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import {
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

  let accessLogs = 0;
  await dbh.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('identity.retention_purge', 'on', true)`);
    const res: any = await tx.execute(sql`DELETE FROM identity_access_logs WHERE created_at < ${logCutoff}`);
    accessLogs = Number(res?.rowCount ?? res?.affectedRows ?? 0);
  });

  return { sessions: sessions.length, accessLogs };
}
