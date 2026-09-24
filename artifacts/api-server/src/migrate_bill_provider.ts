export const BILL_PROVIDER_COLUMN_SQL =
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bill_provider text`;

export const BILL_PROVIDER_COMMENT_SQL = `
  COMMENT ON COLUMN transactions.bill_provider IS
    'Bill provider that handled this vend (psb | vtpass | flutterwave). NULL for non-bill rows and for bills predating the column. Required because a VTpass request_id embeds its send-time date and cannot be recomputed, so a reconciler must identify its own rows by provider rather than by reference shape.'
`;

export const BILL_PROVIDER_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS transactions_bill_provider_pending_idx
    ON transactions (bill_provider, status, created_at)
    WHERE bill_provider IS NOT NULL;
`;

export async function runBillProviderMigration(): Promise<void> {
  const { pool } = await import("./db.js");
  await pool.query(BILL_PROVIDER_COLUMN_SQL);
  await pool.query(BILL_PROVIDER_INDEX_SQL);
  try {
    await pool.query(BILL_PROVIDER_COMMENT_SQL);
  } catch (err) {
    console.warn(
      `[BillProvider migration] could not comment transactions.bill_provider: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  console.log("[BillProvider] transactions.bill_provider ready.");
}
