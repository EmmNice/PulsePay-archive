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
  const s3 = new S3Adapter();

  for (const row of withDocs) {
    const storedValue = row.kycDocPath.trim();

    if (!isLegacyStoredValue(storedValue)) {
      outcomes.push({ userId: row.id, storedValue, status: "already-migrated" });
      continue;
    }

    const key = resolveStoredKey(storedValue);
    const diskPath = path.join(legacyKycUploadDir(), path.basename(storedValue));

    try {
      if (await s3.exists(key)) {
        if (apply) {
          await db.update(users).set({ kycDocPath: key }).where(eq(users.id, row.id));
        }
        outcomes.push({ userId: row.id, storedValue, status: "already-in-bucket", newKey: key });
        continue;
      }

      if (!fs.existsSync(diskPath)) {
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

export { StorageService as documentStorage };
