/**
 * The expiry sweep.
 *
 * A scheduled job, deliberately separate from request handling. It is the one caller
 * whose evidence is `expiry_sweep`, which migration 0005 permits to write ONLY
 * `expired` — so if this file is ever extended to conclude an outcome, the database
 * refuses it rather than a reviewer having to notice.
 *
 * WHY EXPIRY EXISTS AT ALL, GIVEN `expired` IS NOT TERMINAL
 *
 *   It is a bookkeeping state, not a verdict. A payment left `pending` forever is
 *   indistinguishable from one still being paid, so the merchant's dashboard cannot
 *   show a useful outstanding list and the reconciliation sweep cannot bound its work.
 *
 *   And it is reversible on purpose: bank transfers arrive late. A payer who initiates
 *   at 14:59 against a 15:00 window may settle at 15:04, and `expired → succeeded` on
 *   provider-verified evidence is what lets that inflow reach the payment it belongs to
 *   instead of sitting unattributed while the payer holds a debit and no receipt.
 *
 * WHY IT DOES NOT CANCEL THE VIRTUAL ACCOUNT
 *
 *   Tempting, and wrong for now. Closing the account at expiry would reject a late
 *   transfer at the bank — which sounds tidy until the payer has already sent it, at
 *   which point the money is in limbo at their bank rather than attributable here.
 *   Whether Flutterwave's dynamic accounts can be closed early, and what happens to an
 *   in-flight transfer when they are, is not documented for our account
 *   (`FLW-VA-STATIC-IDENTITY` covers the account-lifecycle questions). Until it is
 *   confirmed, we expire our own record and keep accepting the money.
 */
import type { CollectDatabase } from "../db/client.js";
import type { DataEnvironment } from "../config/env.js";
import { expirePayments } from "../payments/store.js";

export interface SweepResult {
  readonly environment: DataEnvironment;
  readonly expired: readonly string[];
  readonly startedAt: Date;
  readonly finishedAt: Date;
}

/**
 * Run one pass.
 *
 * Returns what it did rather than logging and swallowing, so the caller decides how to
 * report and a test can assert on the outcome.
 */
export async function runExpirySweep(
  db: CollectDatabase,
  environment: DataEnvironment,
  now: () => Date = () => new Date(),
): Promise<SweepResult> {
  const startedAt = now();
  const expired = await expirePayments(db, environment, startedAt);
  return { environment, expired, startedAt, finishedAt: now() };
}

/**
 * Run repeatedly until stopped.
 *
 * `setTimeout` chained after each pass rather than `setInterval`, so a pass that takes
 * longer than the interval cannot overlap itself. Two concurrent sweeps would contend
 * on the same rows and, worse, would each see the other's pre-transition state.
 *
 * The returned function stops the loop; a caller wiring this into a process should call
 * it on SIGTERM so a deploy does not kill a pass halfway through.
 */
export function startExpirySweep(
  db: CollectDatabase,
  environment: DataEnvironment,
  options: {
    readonly intervalMs?: number;
    readonly onResult?: (result: SweepResult) => void;
    readonly onError?: (error: unknown) => void;
  } = {},
): () => void {
  const intervalMs = options.intervalMs ?? 60_000;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const result = await runExpirySweep(db, environment);
      options.onResult?.(result);
    } catch (error) {
      /*
       * A failed pass must not stop the loop.
       *
       * The sweep is idempotent — it re-selects the due payments every pass — so the
       * correct response to a transient database error is to try again next interval.
       * Letting the rejection escape would silently end expiry for the lifetime of the
       * process, and nothing downstream would notice for hours.
       */
      options.onError?.(error);
    } finally {
      if (!stopped) timer = setTimeout(() => void tick(), intervalMs);
    }
  };

  timer = setTimeout(() => void tick(), intervalMs);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
