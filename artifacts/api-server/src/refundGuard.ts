/**
 * Was this insert failure the exactly-once refund guard doing its job?
 * ─────────────────────────────────────────────────────────────────────────────
 * Every bill refund carries the deterministic reference `REFUND-<txId>`, and the partial unique
 * index `uniq_bill_refund_ref` rejects a second one. So a unique violation on that path is not an
 * error — it is the guarantee working, and the correct response is "already refunded, carry on".
 *
 * ## Why this is shared code rather than four copies
 *
 * `bills.ts` worked this out once and wrote it down:
 *
 *   "Classified by the Postgres error code, not by message text: Drizzle wraps driver errors so
 *    `err.message` is only 'Failed query: insert into …' and never mentions the constraint.
 *    Matching on text made a correctly-prevented double refund log 'MANUAL ACTION REQUIRED',
 *    which is a false alarm that would wake somebody up for a system behaving exactly as designed."
 *
 * The three provider modules never got that fix. Each carried its own shallow version:
 *
 *   if (err?.code === "23505" || /duplicate key|unique constraint/i.test(msg)) return false;
 *
 * Neither half of which can ever match a Drizzle-wrapped error: `code` lives on `err.cause`, and
 * the message really is just "Failed query: insert into …". So `refundOnce` THREW on a correctly
 * prevented double refund instead of returning false — and the consequences differed by caller:
 *
 *   - in a reconciler pass, the per-row `catch` logged it as "Error reconciling bill tx N", so the
 *     safety net looked like a fault every time it worked;
 *   - in `deliverBill`, it propagated out. `runProviderChain` deliberately does not catch, so the
 *     customer would get a 500 for a top-up whose money had ALREADY been returned to them.
 *
 * One implementation, so a fix cannot land in three places out of four again.
 */

/** Postgres `unique_violation`. */
const UNIQUE_VIOLATION = "23505";

/** How far to walk the `cause` chain. Drizzle nests one level; five is slack, not a guess. */
const MAX_CAUSE_DEPTH = 5;

export const BILL_REFUND_CONSTRAINT = "uniq_bill_refund_ref";

/**
 * True when the error is a duplicate `REFUND-<txId>` being correctly refused.
 *
 * Walks `cause`, because that is where the driver's own error ends up. The message test is kept as
 * a last resort — it cannot match a wrapped error, but it does match a bare driver error, and this
 * predicate guards a money path where a false negative is louder than a false positive.
 */
export function isDuplicateRefund(err: unknown): boolean {
  let e: any = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && e != null; depth++) {
    if (e.code === UNIQUE_VIOLATION) return true;
    if (typeof e.constraint === "string" && e.constraint.includes(BILL_REFUND_CONSTRAINT)) return true;
    if (typeof e.message === "string" && /duplicate key|unique constraint|uniq_bill_refund_ref/i.test(e.message)) {
      return true;
    }
    e = e.cause;
  }
  return false;
}
