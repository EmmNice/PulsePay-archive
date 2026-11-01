/**
 * Write Identity Vault records for customers 9PSB verified before the vault existed.
 *
 * Dry run by default — prints how many accounts qualify and writes nothing.
 *
 *   pnpm --filter @workspace/api-server run identity:backfill            # dry run
 *   pnpm --filter @workspace/api-server run identity:backfill -- --apply # write
 *
 * Run once per environment (Lab/Dev first) after the identity migration has booted. Idempotent.
 */
import { pool } from "../src/db.js";
import { backfillIdentityVault } from "../src/identity/identityBackfill.js";

const apply = process.argv.includes("--apply");
backfillIdentityVault({ apply })
  .then((summary) => {
    console.log(JSON.stringify(summary, null, 2));
  })
  .catch((err) => {
    console.error(`backfill failed: ${err?.cause?.code ?? err?.code ?? err?.message ?? err}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
