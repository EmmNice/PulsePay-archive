/**
 * Backfill: move KYC documents from the container filesystem into S3.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `users.kyc_doc_path` used to hold a bare multer filename (`<uuid>.jpg`) naming
 * a file under `uploads/kyc-docs/`. On Railway that directory is ephemeral, so
 * the documents it names are destroyed on every deploy. Uploads now go to S3
 * under `kyc-docs/<userId>/<uuid>.<ext>`, and `StorageService.getDocument()`
 * reads BOTH shapes — a legacy bare filename is resolved to `kyc-docs/<filename>`
 * and, when S3 does not have it, read through to local disk.
 *
 * That read-through is what makes the switch safe to deploy without sequencing.
 * It is not a fix: it only works for as long as the old volume survives. This
 * script copies whatever is still on disk into the bucket and rewrites the column
 * to the new key, so the read-through stops being load-bearing.
 *
 * WHY IT IS NOT RUN AT BOOT
 * ─────────────────────────────────────────────────────────────────────────────
 * Unlike migrate_provider_rename.ts, this is not a schema change and it is not
 * idempotent-cheap: it reads and writes object storage. Running it on every boot
 * would re-scan every KYC row on every deploy, and a bucket misconfiguration
 * would then fail the boot of a platform whose wallets and transfers are fine.
 *
 * HOW TO RUN
 * ─────────────────────────────────────────────────────────────────────────────
 *   Dry run (default — reports what it WOULD do, writes nothing):
 *     node dist/migrate_kyc_docs_to_s3.mjs
 *   Apply:
 *     node dist/migrate_kyc_docs_to_s3.mjs --apply
 *
 * Safe to run repeatedly. Rows already holding a new-style key are skipped, and a
 * row whose file is missing from disk is reported rather than modified — losing
 * the reference would destroy the only record that a document ever existed.
 */
import fs from "fs";
import path from "path";
import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db, pool } from "./db.js";
import {
  StorageService,
  storageConfig,
  isLegacyStoredValue,
  resolveStoredKey,
  legacyKycUploadDir,
  contentTypeForKey,
  S3Adapter,
} from "./documentStorage/index.js";

interface Outcome {
  userId: string;
  storedValue: string;
  status: "migrated" | "already-migrated" | "already-in-bucket" | "file-missing" | "failed";
  newKey?: string;
  bytes?: number;
  error?: string;
}

export async function migrateKycDocsToS3(apply: boolean): Promise<Outcome[]> {
  if (!storageConfig.s3.configured) {
    throw new Error(
      "S3 is not configured — set KYC_S3_BUCKET with credentials before running this backfill. " +
        `Missing: ${storageConfig.credentialDiagnostics.missing.join(", ") || "(nothing named, check DOCUMENT_STORAGE)"}`,
    );
  }

  const rows = await db
    .select({ id: users.id, kycDocPath: users.kycDocPath })
    .from(users);

  const withDocs = rows.filter(
    (r): r is { id: string; kycDocPath: string } => !!r.kycDocPath && r.kycDocPath.trim() !== "",
  );

  const outcomes: Outcome[] = [];
  // Write through the adapter directly rather than StorageService.putKycDocument:
  // that helper mints a NEW uuid key, which would be wrong here. The whole point
  // is to preserve the existing filename so the migration is traceable and
  // re-runnable.
  const s3 = new S3Adapter();

  for (const row of withDocs) {
    const storedValue = row.kycDocPath.trim();

    if (!isLegacyStoredValue(storedValue)) {
      outcomes.push({ userId: row.id, storedValue, status: "already-migrated" });
      continue;
    }

    /*
     * The legacy key is where a legacy filename maps to, and it is intentionally
     * NOT `kyc-docs/<userId>/<uuid>`.
     *
     * Re-keying under the customer id would be tidier, but it would mean the
     * value in the column changes shape twice for the same document, and any
     * external record of the old name (an audit line, an admin's screenshot)
     * would no longer resolve. The prefix is enough to make it a valid key.
     */
    const key = resolveStoredKey(storedValue);
    const diskPath = path.join(legacyKycUploadDir(), path.basename(storedValue));

    try {
      // Already uploaded by a previous run that died before the column update.
      if (await s3.exists(key)) {
        if (apply) {
          await db.update(users).set({ kycDocPath: key }).where(eq(users.id, row.id));
        }
        outcomes.push({ userId: row.id, storedValue, status: "already-in-bucket", newKey: key });
        continue;
      }

      if (!fs.existsSync(diskPath)) {
        /*
         * The file is gone — this is the data loss the S3 work exists to stop,
         * and it has already happened for these rows.
         *
         * The column is left untouched on purpose. Rewriting it to a key with no
         * object behind it would make an unrecoverable document look like a
         * recoverable one, and clearing it would erase the only evidence that the
         * customer ever submitted anything. An operator needs to see this list and
         * ask those customers to re-upload.
         */
        outcomes.push({ userId: row.id, storedValue, status: "file-missing" });
        continue;
      }

      const body = await fs.promises.readFile(diskPath);
      if (apply) {
        await s3.put({ key, body, contentType: contentTypeForKey(key) });
        await db.update(users).set({ kycDocPath: key }).where(eq(users.id, row.id));
      }
      outcomes.push({
        userId: row.id,
        storedValue,
        status: "migrated",
        newKey: key,
        bytes: body.length,
      });
    } catch (err) {
      outcomes.push({
        userId: row.id,
        storedValue,
        status: "failed",
        error: (err as Error).message,
      });
    }
  }

  return outcomes;
}

function summarise(outcomes: Outcome[], apply: boolean): void {
  const by = (s: Outcome["status"]) => outcomes.filter((o) => o.status === s);
  const migrated = by("migrated");
  const missing = by("file-missing");
  const failed = by("failed");

  console.log(`\n[KYC S3 backfill] ${apply ? "APPLIED" : "DRY RUN — nothing was written"}`);
  console.log(`  bucket:            ${storageConfig.s3.bucket}`);
  console.log(`  region:            ${storageConfig.s3.region}`);
  console.log(`  rows with a doc:   ${outcomes.length}`);
  console.log(`  ${apply ? "migrated" : "would migrate"}:   ${migrated.length}`);
  console.log(`  already migrated:  ${by("already-migrated").length}`);
  console.log(`  already in bucket: ${by("already-in-bucket").length}`);
  console.log(`  file missing:      ${missing.length}`);
  console.log(`  failed:            ${failed.length}`);

  if (missing.length) {
    console.log(
      `\n  ⚠️  ${missing.length} document(s) are referenced by the database but no longer exist on disk.\n` +
        "     These were destroyed by an earlier redeploy and cannot be recovered.\n" +
        "     Those customers must be asked to re-upload:",
    );
    for (const o of missing) console.log(`       user ${o.userId} → ${o.storedValue}`);
  }
  if (failed.length) {
    console.log("\n  ❌ failures:");
    for (const o of failed) console.log(`       user ${o.userId}: ${o.error}`);
  }
  if (!apply && migrated.length) {
    console.log("\n  Re-run with --apply to perform the migration.");
  }
}

// Entry point when executed directly.
const invokedDirectly =
  process.argv[1] && /migrate_kyc_docs_to_s3\.(mjs|js|ts)$/.test(process.argv[1]);

if (invokedDirectly) {
  const apply = process.argv.includes("--apply");
  migrateKycDocsToS3(apply)
    .then(async (outcomes) => {
      summarise(outcomes, apply);
      const failed = outcomes.filter((o) => o.status === "failed").length;
      await pool.end();
      process.exit(failed > 0 ? 1 : 0);
    })
    .catch(async (err) => {
      console.error(`[KYC S3 backfill] ${err.message}`);
      await pool.end().catch(() => {});
      process.exit(1);
    });
}

/** Exported for the admin endpoint and tests. */
export { StorageService as documentStorage };
