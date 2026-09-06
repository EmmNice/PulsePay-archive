/**
 * `transactions.bill_provider` — which provider vended a given bill.
 *
 * ── WHY THIS COLUMN, AND WHY NOW ─────────────────────────────────────────────
 *
 * `psb-bills.ts` has carried a note asking for it since Flutterwave was added:
 *
 *   "transactions.status is provider-agnostic — it doesn't record WHICH provider handled a
 *    given bill… A cleaner long-term fix is a `bill_provider` column on transactions — add it
 *    at actual cutover time."
 *
 * Two providers got away without it because both references are pure functions of
 * `(kind, transactionId)` — `9PA000…042` and `FWA42`. A reconciler could recompute its own
 * reference for any row and simply learn nothing useful about rows that were not its own.
 *
 * VTpass makes that impossible. Its `request_id` must start with today's date in Africa/Lagos,
 * so the reference minted at send time cannot be reconstructed later: the stored string is the
 * only copy that exists. A VTpass reconciler therefore has to know which pending rows are its
 * own BEFORE it can requery them, and it cannot tell from the reference shape alone.
 *
 * ── WHY NON-FATAL ────────────────────────────────────────────────────────────
 *
 * Registered outside the group that refuses to boot. If the column is missing, the VTpass
 * adapter's write-ahead claim fails, `deliverBill` throws before any HTTP call is made, and
 * `runProviderChain` does NOT fall back on a thrown error — so the vend simply does not happen
 * through VTpass. 9PSB is unaffected because nothing in its path reads this column.
 *
 * That fails CLOSED: no money moves through an unproven path. Refusing to boot would convert a
 * fallback-provider outage into a total outage, which is strictly worse.
 *
 * Idempotent — safe on a fresh database or one already migrated.
 */

export const BILL_PROVIDER_COLUMN_SQL =
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bill_provider text`;

export const BILL_PROVIDER_COMMENT_SQL = `
  COMMENT ON COLUMN transactions.bill_provider IS
    'Bill provider that handled this vend (psb | vtpass | flutterwave). NULL for non-bill rows and for bills predating the column. Required because a VTpass request_id embeds its send-time date and cannot be recomputed, so a reconciler must identify its own rows by provider rather than by reference shape.'
`;

/**
 * Partial index, matching the shape used for `users.pnd_restricted_at`.
 *
 * The only query that needs it is the reconciler's "pending bills that are MINE", so it covers
 * exactly the rows a reconciler sweeps and skips the overwhelming majority of the ledger, which
 * is not bills at all. A full index on a nearly-always-NULL column would be mostly dead weight
 * on every write to the busiest table in the schema.
 */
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
    // A missing comment is cosmetic. Never let it fail the migration.
    console.warn(
      `[BillProvider migration] could not comment transactions.bill_provider: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  console.log("[BillProvider] transactions.bill_provider ready.");
}
