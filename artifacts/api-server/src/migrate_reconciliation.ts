/**
 * Reconciliation state for money-moving provider operations.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The bug these columns exist to fix
 *
 * Both bill reconcilers contained this, gated on the provider host being a sandbox:
 *
 *     // TERMINAL RESOLUTION — sandbox only.
 *     // The test server has had its deadline and will not say what happened.
 *     // Nothing was really vended, so the row is released back to the customer
 *     ... UPDATE transactions SET status = 'refunded' ... refundOnce(...)
 *
 * After thirty minutes, a `processing` row the provider would not confirm was **refunded with no
 * definitive failure of any kind**. The justification — "nothing was really vended" — is an
 * assumption, and it is now known to be false often enough to matter: a 9PSB vend takes 18-45
 * seconds and SUCCEEDS, so a vend that timed out at our end may well have been delivered.
 *
 * The failure it produces is the expensive one. The customer keeps the airtime AND gets their money
 * back; our float paid for it; and nothing anywhere records that the two disagree. On production the
 * same branch correctly escalates instead — but this deployment runs sandbox provider hosts, so the
 * unsafe path was the live one.
 *
 * ## Why new columns rather than a new `status`
 *
 * `transactions.status` is read by both customer apps. `statusPresentation` would render an unknown
 * value as humanised muted text, so adding `reconciliation_required` there would not crash anything —
 * it would just put an internal accounting state in front of a customer, who has no use for it and
 * cannot act on it. Their transaction is, correctly, still `processing`.
 *
 * So the money state machine keeps its existing vocabulary and these columns carry the operational
 * state alongside it. That is also the shape the admin view needs: "PulsePay status" and
 * "reconciliation status" are different questions about the same row.
 *
 * ## Idempotent, and non-fatal
 *
 * `ADD COLUMN IF NOT EXISTS` throughout. Registered outside the group that refuses to boot: if these
 * columns are missing, the reconciler's requery bookkeeping degrades to what it was before, which is
 * a loss of visibility rather than a loss of money. Refusing to boot over it would convert a
 * diagnostics gap into a total outage.
 */

/**
 * `RECONCILIATION_REQUIRED` — a human must establish what the provider actually did.
 *
 * Reached only from an UNRESOLVED state that has outlived the provider's SLA. It is deliberately not
 * reachable from a stated verdict: a provider that says SUCCESS or FAILED has told us what happened,
 * and those rows settle as `completed` or `refunded` exactly as before.
 */
export const RECONCILIATION_REQUIRED = "REQUIRED";
/** Resolved by a human or by a later requery that finally got an answer. */
export const RECONCILIATION_RESOLVED = "RESOLVED";
/** An automated check found our ledger and the provider disagree. See `reconciliationExceptions`. */
export const RECONCILIATION_EXCEPTION = "EXCEPTION";

export const RECONCILIATION_COLUMNS_SQL: readonly string[] = [
  /*
   * NULL for every row that has never needed reconciling, which is almost all of them. A partial
   * index below covers the handful that do, so this costs nothing on the busiest table in the schema.
   */
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reconciliation_status text`,
  /*
   * When the provider was last asked about this row. Distinct from `updated_at`, which moves for any
   * reason — this answers "are we still trying?", which is the first question about a stuck payment
   * and had no answer at all.
   */
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS last_requery_at timestamp`,
  /*
   * How many times. Drives backoff, and distinguishes "asked once and gave up" from "asked forty
   * times and the provider still will not say" — which need different responses from an operator.
   */
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS requery_attempts integer NOT NULL DEFAULT 0`,
  /*
   * The provider's OWN last word, stored verbatim.
   *
   * Our `status` is our interpretation; this is the evidence it was derived from. Without it, a
   * disagreement between the two can only be investigated by re-asking the provider, which for a
   * VTpass reference is time-limited — its request id embeds the send date and their records age out.
   */
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS provider_status text`,
  /*
   * Why a human is being asked to look. Free text on purpose: the point is to carry the specific
   * disagreement ("provider says delivered, we refunded") rather than a code somebody must look up.
   */
  `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reconciliation_note text`,
];

/**
 * Partial index, same shape and reasoning as `transactions_bill_provider_pending_idx`.
 *
 * The only query that needs it is "rows awaiting reconciliation", which is a tiny minority. A full
 * index on a nearly-always-NULL column would be dead weight on every ledger write.
 */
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
      // Cosmetic. Never let a comment fail the migration.
      console.warn(
        `[Reconciliation migration] could not add a column comment: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  console.log("[Reconciliation] transactions reconciliation columns ready.");
}
