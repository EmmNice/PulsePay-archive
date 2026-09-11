/**
 * Ask the customer whether their issue was actually resolved, and record the answer.
 *
 * WHY
 * ─────────────────────────────────────────────────────────────────────────────
 * Nothing in this product has ever asked. A case went RESOLVED when an agent said so, and the only
 * signal that the customer agreed was `resolution_confirmed_at` — set by a button labelled "This is
 * resolved", which a customer presses to make a screen stop nagging them. That is a dismissal, not
 * satisfaction, and it was the closest thing to a quality measurement support had.
 *
 * So: "Was your issue resolved? [Yes / No]", on the case, at the moment it is marked resolved.
 *
 * WHY A YES/NO AND NOT FIVE STARS
 * ─────────────────────────────────────────────────────────────────────────────
 * Because the answer has to DO something, and only a binary maps onto the state machine this case is
 * already in. "Yes" is the confirmation the `confirm` endpoint already models. "No" is a reopen — the
 * case is not finished and the customer has just said so, which is exactly the signal the reopen flow
 * exists to carry.
 *
 * A five-star rating would have measured a feeling and changed nothing: a two-star resolved case would
 * sit closed in the queue with a sad number attached to it. One question that both records the outcome
 * and routes the case is worth more than a score nobody can act on.
 *
 * The column is nonetheless stored as its own fact rather than inferred from
 * `resolution_confirmed_at`, because the two are genuinely different: a customer can confirm a case to
 * clear it from their list while telling us it was not resolved, and support needs to be able to count
 * the second thing.
 *
 * WHY NULLABLE, WITH NO DEFAULT
 * ─────────────────────────────────────────────────────────────────────────────
 * `NULL` means "not asked, or not answered" and must stay distinguishable from both answers. A default
 * of `false` would silently record every historical case — and every case a customer simply ignored —
 * as a dissatisfied one, which is a worse lie than having no data.
 *
 * Additive and idempotent, so it is safe on every boot and needs no guard row.
 */
import { pool } from "./db.js";

export function supportCsatCommands(): string[] {
  return [
    /*
     * The answer itself. Named for the question rather than for the metric ("csat_score"), because
     * what is stored is literally whether the customer said their issue was resolved — and a column
     * named after a KPI invites somebody to start writing a derived number into it.
     */
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS satisfaction_resolved boolean;`,
    /*
     * When they answered. Separate from `resolution_confirmed_at`: a customer can confirm a case and
     * answer the question at different moments, and "answered" needs its own timestamp for anyone
     * measuring how long after resolution people respond.
     */
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS satisfaction_at timestamp;`,
    /*
     * Optional free text, only offered when the answer is "No".
     *
     * A "No" with no explanation tells support that something is wrong and nothing about what, which
     * is the least actionable possible outcome of asking. Capped in the route rather than here so the
     * limit is enforced where the input arrives.
     */
    `ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS satisfaction_comment text;`,
    /*
     * Partial index on the dissatisfied rows only.
     *
     * The query support will actually run is "which resolved cases did the customer say were not
     * resolved" — a small slice of a large table, and the one worth having an index for. Indexing all
     * three values would mostly index NULLs.
     */
    `CREATE INDEX IF NOT EXISTS support_tickets_unresolved_csat_idx
       ON support_tickets (satisfaction_at)
       WHERE satisfaction_resolved = FALSE;`,
  ];
}

export async function runSupportCsatMigration(): Promise<void> {
  for (const sql of supportCsatCommands()) {
    await pool.query(sql);
  }
}
