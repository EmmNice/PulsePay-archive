export const RECONCILIATION_REQUIRED = "REQUIRED";
export const RECONCILIATION_RESOLVED = "RESOLVED";
export const RECONCILIATION_EXCEPTION = "EXCEPTION";

export const RECONCILIATION_COLUMNS_SQL: readonly string[] = [
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reconciliation_status text`,
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS last_requery_at timestamp`,
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS requery_attempts integer NOT NULL DEFAULT 0`,
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS provider_status text`,
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reconciliation_note text`,
];

export const RECONCILIATION_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS transactions_reconciliation_idx
    ON transactions (reconciliation_status, created_at)
    WHERE reconciliation_status IS NOT NULL;
`;

export const RECONCILIATION_COMMENTS_SQL: readonly string[] = [
  `COMMENT ON COLUMN transactions.reconciliation_status IS
     'REQUIRED | RESOLVED | EXCEPTION. Set when a money-moving provider call outlived its SLA without a definitive verdict, so a human must establish what the provider did. NULL for rows that never needed it. Deliberately separate from status, which stays in the vocabulary both customer apps render.'`,
  `COMMENT ON COLUMN transactions.provider_status IS
     'The provider''s own last reported status, verbatim. status is our interpretation; this is the evidence behind it, and it is what makes a ledger-versus-provider disagreement investigable after the provider''s records age out.'`,
];

export async function runReconciliationMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  for (const sql of RECONCILIATION_COLUMNS_SQL) await pool.query(sql);
  await pool.query(RECONCILIATION_INDEX_SQL);
  for (const sql of RECONCILIATION_COMMENTS_SQL) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.warn(
        `[Reconciliation migration] could not add a column comment: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  console.log("[Reconciliation] transactions reconciliation columns ready.");
}
