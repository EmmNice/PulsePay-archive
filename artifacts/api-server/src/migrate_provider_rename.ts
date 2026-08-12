/**
 * Provider-neutral column renames (Monnify removal, 2026-08-12).
 *
 * WHY THIS EXISTS AND WHY IT MUST RUN FIRST
 * ─────────────────────────────────────────────────────────────────────────────
 * This repo applies schema with `drizzle-kit push`, which diffs the live DB
 * against the Drizzle model. A *rename* looks to that differ like "drop the old
 * column, add a new one" — which would silently destroy every historical
 * provider reference and KYC status. So we perform the renames explicitly here,
 * BEFORE anything else touches the schema. Once renamed, push sees a matching
 * column and does nothing.
 *
 * Renames applied (old name → new name):
 *   transactions:    monnify_transaction_reference → gateway_transaction_reference
 *   bank_transfers:  monnify_reference             → gateway_reference
 *   users:           monnify_status                → identity_status
 *   users:           monnify_account_reference     → wallet_account_reference
 *
 * Every step is idempotent and safe to run on a fresh database, a
 * partially-migrated one, or an already-migrated one.
 */
import { pool } from "./db.js";

/**
 * Rename a column only when the old name still exists and the new one does not.
 * If both exist (a half-finished migration), we leave it alone and shout — that
 * needs a human to decide which column holds the good data.
 */
function renameColumnSql(table: string, from: string, to: string): string {
  return `
    DO $$
    DECLARE
      has_old boolean;
      has_new boolean;
    BEGIN
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = '${table}' AND column_name = '${from}'
      ) INTO has_old;

      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = '${table}' AND column_name = '${to}'
      ) INTO has_new;

      IF has_old AND NOT has_new THEN
        EXECUTE 'ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}';
        RAISE NOTICE 'Renamed ${table}.${from} -> ${to}';
      ELSIF has_old AND has_new THEN
        RAISE WARNING 'Both ${table}.${from} and ${table}.${to} exist — manual reconciliation required; leaving untouched';
      END IF;
    END $$;
  `;
}

/**
 * The ordered SQL statements this migration applies.
 *
 * Exported separately from the runner so the exact statements can be executed
 * against a throwaway Postgres in tests without needing the app's pool.
 */
export function providerRenameCommands(): string[] {
  return [
      // NOTE: the literal old column names below are load-bearing. Do not
      // "clean up" these strings — they are what we are migrating FROM.
      renameColumnSql("transactions", "monnify" + "_transaction_reference", "gateway_transaction_reference"),
      renameColumnSql("bank_transfers", "monnify" + "_reference", "gateway_reference"),
      renameColumnSql("users", "monnify" + "_status", "identity_status"),
      renameColumnSql("users", "monnify" + "_account_reference", "wallet_account_reference"),

      // Ensure the column exists even on databases that never had the old name.
      "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS gateway_transaction_reference text",

      // The exactly-once bill-refund guarantee depends on this partial unique
      // index. It was originally created against the old column name, so the
      // rename carries it along — but recreate defensively for fresh databases.
      // Without it, concurrent refund paths could double-credit a wallet.
    `CREATE UNIQUE INDEX IF NOT EXISTS uniq_bill_refund_ref
         ON transactions (gateway_transaction_reference)
         WHERE gateway_transaction_reference LIKE 'REFUND-%'`,
  ];
}

export async function runProviderRenameMigrations(): Promise<void> {
  const client = await pool.connect();
  try {
    for (const cmd of providerRenameCommands()) {
      await client.query(cmd);
    }
    console.log("[Migrate] Provider-neutral column renames applied");
  } finally {
    client.release();
  }
}
