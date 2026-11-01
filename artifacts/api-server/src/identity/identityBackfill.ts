import { and, asc, eq, gt, ne, or, sql } from "drizzle-orm";

import { identityVerificationSessions, users } from "@workspace/db";

import { db as defaultDb } from "../db";
import { decryptPii } from "../piiCrypto";
import { recordConfirmedVerification } from "./identityVault";

type Db = typeof defaultDb;

/**
 * One-off backfill for customers 9PSB verified BEFORE the vault existed.
 *
 * Evidence required, not just flags:
 *   - BVN: a VERIFIED identity_verification_sessions row — written in the same transaction as
 *     `bvn_verified` after 9PSB's SUCCESS — and an account that is not SIMULATED. Its
 *     transaction reference becomes the vault's provider reference. No session row → not backfilled
 *     (a sandbox test-mode grant that later moved through Tier 2 has none).
 *   - NIN: `nin_verified`, a NIN-type ID on file (`kyc_id_type = '1'`) and the NIN itself. There is
 *     no per-attempt snapshot for pre-vault upgrades, so this is the best evidence that exists; the
 *     record is tagged LEGACY_BACKFILL so it stays distinguishable.
 *
 * Dry run by default; reports what WOULD be written and why others are skipped. Idempotent.
 * Pages through every account by id, not just the first N.
 */
export async function backfillIdentityVault(opts: { apply: boolean; pageSize?: number }, dbh: Db = defaultDb) {
  const pageSize = Math.min(Math.max(opts.pageSize ?? 500, 1), 2000);
  const summary = {
    mode: opts.apply ? "apply" : "dry-run",
    scanned: 0,
    eligible: { BVN: 0, NIN: 0 },
    skipped: {} as Record<string, number>,
    created: 0,
    updated: 0,
    duplicate: 0,
    refused: {} as Record<string, number>,
  };
  const skip = (reason: string) => (summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1);

  let cursor = "";
  for (;;) {
    const page = await dbh
      .select({
        id: users.id,
        bvnVerified: users.bvnVerified,
        ninVerified: users.ninVerified,
        ninEncrypted: users.ninEncrypted,
        kycIdType: users.kycIdType,
        sessionRef: identityVerificationSessions.transactionRef,
        sessionStatus: identityVerificationSessions.status,
      })
      .from(users)
      // One row per user: identity_verification_sessions is keyed by user_id (primary key), so the
      // join cannot duplicate a user across pages or count one twice.
      .leftJoin(identityVerificationSessions, eq(identityVerificationSessions.userId, users.id))
      .where(
        and(
          gt(users.id, cursor),
          or(eq(users.bvnVerified, true), eq(users.ninVerified, true)),
          ne(sql`coalesce(${users.identityStatus}, '')`, "SIMULATED"),
          eq(users.deletionState, "ACTIVE"),
        ),
      )
      .orderBy(asc(users.id))
      .limit(pageSize);
    if (page.length === 0) break;
    cursor = page[page.length - 1].id;

    for (const u of page) {
      summary.scanned++;
      const work: Array<{ kind: "BVN" | "NIN"; providerRef: string; submittedNumber?: string }> = [];

      if (u.bvnVerified) {
        if (u.sessionStatus === "VERIFIED" && u.sessionRef) work.push({ kind: "BVN", providerRef: u.sessionRef });
        else skip("BVN_NO_VERIFIED_SESSION");
      }
      if (u.ninVerified) {
        let nin: string | null = null;
        try {
          nin = u.ninEncrypted ? decryptPii(u.ninEncrypted) : null;
        } catch {
          nin = null;
        }
        if (String(u.kycIdType ?? "") === "1" && nin) work.push({ kind: "NIN", providerRef: "legacy", submittedNumber: nin });
        else skip("NIN_NOT_ON_FILE_OR_ALTERNATIVE_ID");
      }

      for (const w of work) {
        summary.eligible[w.kind]++;
        if (!opts.apply) continue;
        const r = await recordConfirmedVerification(
          {
            userId: u.id,
            kind: w.kind,
            source: "LEGACY_BACKFILL",
            providerRef: w.providerRef,
            dedupeKey: `${w.kind}:BACKFILL:${u.id}`,
            submittedNumber: w.submittedNumber,
          },
          dbh,
        );
        if (r.status === "CREATED") summary.created++;
        else if (r.status === "UPDATED") summary.updated++;
        else if (r.status === "DUPLICATE") summary.duplicate++;
        else if (r.status === "REFUSED") summary.refused[r.reason] = (summary.refused[r.reason] ?? 0) + 1;
      }
    }
  }
  return summary;
}
