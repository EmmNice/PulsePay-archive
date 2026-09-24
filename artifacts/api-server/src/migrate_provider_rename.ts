import { pool } from "./db.js";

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

export function providerRenameCommands(): string[] {
  return [
      renameColumnSql("transactions", "monnify" + "_transaction_reference", "gateway_transaction_reference"),
      renameColumnSql("bank_transfers", "monnify" + "_reference", "gateway_reference"),
      renameColumnSql("users", "monnify" + "_status", "identity_status"),
      renameColumnSql("users", "monnify" + "_account_reference", "wallet_account_reference"),

      "ALTER TABLE transactions ADD COLUMN IF NOT EXISTS gateway_transaction_reference text",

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
