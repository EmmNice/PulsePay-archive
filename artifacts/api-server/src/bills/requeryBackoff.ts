/**
 * How long to wait before asking a provider about the same unresolved vend again.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why a backoff became necessary
 *
 * The reconcilers used to resolve every unconfirmed row within thirty minutes by refunding it. That
 * was wrong and it is gone — but it also meant no row was ever requeried more than a handful of
 * times, so a fixed ten-minute sweep was fine.
 *
 * Now a row the provider will not explain stays `processing` indefinitely, on purpose. On a fixed
 * interval that is six requeries an hour, for ever, per stuck row. Two things go wrong with that:
 *
 *   - It is rude to the provider and it is our own rate limit being spent. A stuck row is the least
 *     likely thing in the sweep to change, and it would consume the most calls.
 *   - It buries the signal. `requery_attempts` is meant to tell an operator whether anything is
 *     still trying; a counter climbing by six an hour tells them nothing except that a timer is
 *     running.
 *
 * ## One schedule, shared by both providers
 *
 * Deliberately in its own module rather than duplicated in `psb-bills.ts` and `vtpass-bills.ts`.
 * Two copies of a retry policy drift, and the drift is invisible until somebody compares the two
 * providers' requery counts and cannot explain the difference. It is also a pure function of the
 * attempt count, so the schedule can be asserted directly instead of inferred from timing.
 *
 * ## The shape, and why it is capped rather than terminal
 *
 * Doubling from two minutes, capped at six hours:
 *
 *     attempts  0    1    2    3    4     5     6     7      8+
 *     wait      now  2m   4m   8m   16m   32m   64m   128m   6h
 *
 * The early attempts are close together because that is when a provider that is merely slow will
 * answer — 9PSB vends settle in 18-45 seconds and its status endpoint reflects them shortly after.
 * The later ones spread out because a row still unexplained after two hours is not waiting on
 * latency.
 *
 * It never stops. A schedule that gave up would quietly convert "we do not know yet" into "we will
 * never know", and this whole area exists because that conversion was being made automatically once
 * already. A provider that corrects its records on the third day should still be heard; one requery
 * every six hours is a price worth paying to hear it.
 *
 * Note this governs REQUERYING only. It has no bearing on when a row is escalated to a human, which
 * is decided by the transaction's age against the provider's SLA, and it cannot delay that
 * escalation past one backoff interval.
 */

/** Where the doubling starts. The first retry is soon, because most stuck rows are merely slow. */
export const REQUERY_BASE_MS = 2 * 60 * 1000;

/**
 * The ceiling. Six hours, so an unexplained row is still asked about four times a day — often
 * enough to catch a provider fixing its records, rare enough not to be noise.
 */
export const REQUERY_MAX_MS = 6 * 60 * 60 * 1000;

/**
 * The wait after `attempts` requeries.
 *
 * `attempts <= 0` returns 0 so a row nobody has asked about yet is never held back: the sweep's own
 * minimum age already decides when a fresh vend is first eligible, and adding a second delay on top
 * of it would silently double the time before a customer's stuck payment is first investigated.
 *
 * Total by construction — a NaN, a negative, or a count from a column that was NULL all return 0
 * rather than throwing or producing a NaN threshold that makes every comparison false and stops the
 * reconciler dead.
 */
export function requeryBackoffMs(attempts: number | null | undefined): number {
  const n = Number(attempts);
  if (!Number.isFinite(n) || n <= 0) return 0;
  /*
   * `2 ** n` on an absurd count would overflow to Infinity before the cap could apply, and
   * `Math.min(Infinity, MAX)` happens to be right — but only by luck. Clamping the exponent first
   * makes it right on purpose.
   */
  const exponent = Math.min(Math.floor(n) - 1, 32);
  return Math.min(REQUERY_BASE_MS * 2 ** exponent, REQUERY_MAX_MS);
}

/**
 * Is this row due another requery?
 *
 * `lastRequeryAt == null` means we have never asked — always due. That is the case for every row
 * written before this bookkeeping existed, and treating those as "not due" would have frozen the
 * reconciler for the entire backlog on the deploy that shipped it.
 */
export function isRequeryDue(
  row: { lastRequeryAt: Date | string | null; requeryAttempts?: number | null },
  now: number = Date.now(),
): boolean {
  if (!row.lastRequeryAt) return true;
  const last = new Date(row.lastRequeryAt).getTime();
  // An unparseable timestamp is treated as "never asked" rather than as a reason to stop trying.
  if (!Number.isFinite(last)) return true;
  return now - last >= requeryBackoffMs(row.requeryAttempts);
}

/** One line for the log, so a skipped row explains itself instead of looking like a missed sweep. */
export function describeBackoff(row: {
  lastRequeryAt: Date | string | null;
  requeryAttempts?: number | null;
}): string {
  const waitMs = requeryBackoffMs(row.requeryAttempts);
  const mins = Math.round(waitMs / 60000);
  return `${row.requeryAttempts ?? 0} attempt(s), next in ${mins}m`;
}
