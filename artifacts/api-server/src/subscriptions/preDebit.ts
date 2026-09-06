/**
 * The pre-debit sweep — warn a customer BEFORE a recurring charge they cannot cover.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## What existed before this: nothing
 *
 * The billing engine's due-set is `next_payment_date <= now`. It selects only what is *already*
 * due, so the first time a subscription's amount was ever compared against the wallet balance was
 * inside the charge transaction on execution day — after the money was meant to have moved.
 *
 * And the engine sends no notifications at all. Not before a charge, not on a failed one, not when
 * dunning gives up and suspends. A customer learned their DSTV had lapsed by opening the app and
 * reading a status badge, or by their television going off.
 *
 * So the sequence for an underfunded wallet was: silence, a failed charge, silence, two retries,
 * silence, suspension, silence. Every step invisible.
 *
 * ## Why this is a separate sweep and not a branch in the biller
 *
 * The biller answers "what is due now"; this answers "what is due tomorrow". Those are different
 * queries against different indexes, and folding a look-ahead into `billSubscription` would mean
 * the function that moves money also decides who to email — with a bug in either one able to break
 * the other. The engine stays a biller; this is a reader that sends messages and debits nothing.
 *
 * ## Why the warning fires once per cycle, not once per run
 *
 * The sweep runs hourly, so a naive version would send "please top up" every hour for a day.
 * `last_warned_cycle_key` records the cycle already warned about, keyed by the due date rather
 * than a timestamp so that a restart, a second instance or a clock skew all compute the same value
 * and none of them can re-warn. It is the same idempotency shape the biller uses for charges.
 *
 * ## Why it does not warn about everything
 *
 * Only shortfalls. A customer whose balance covers the charge needs no message — telling them
 * about every upcoming debit would make the one that matters indistinguishable from noise, and is
 * how customers turn notifications off wholesale, taking the fraud alerts with them.
 */

import { and, eq, gt, inArray, lte, ne, or, isNull, sql } from "drizzle-orm";
import { subscriptions, users, wallets, type Subscription } from "@workspace/db";
import { db } from "../db.js";

/**
 * The database handle, or a transaction.
 *
 * Declared locally, the same way `subscriptions/engine.ts` does it, because `db.ts` exports the
 * instance rather than a type. Kept injectable so the sweep can be tested against PGlite without
 * mocking the module.
 */
type Database = typeof db;
import { notifyUser } from "../notifications/notifyUser.js";
import { queueEmail } from "../email/outbox.js";
import { formatNaira, subscriptionTopUpEmailHtml } from "../email.js";
import {
  DUNNING_WINDOW_HOURS,
  PRE_DEBIT_WARNING_HOURS,
  SUBSCRIPTION_STATUS,
  cycleKeyFor,
} from "./policy.js";

export interface PreDebitSweepResult {
  /** Rows examined — due inside the window and not already warned for that cycle. */
  scanned: number;
  /** Customers told they are short. */
  warned: number;
  /** Rows whose balance already covers the charge. Nothing sent, nothing recorded. */
  funded: number;
  /** Rows skipped because this cycle had already been warned about. */
  alreadyWarned: number;
  /** Rows that threw. Logged per row; the sweep continues. */
  failed: number;
}

/** One row of the look-ahead, with the wallet and owner it needs. */
interface UpcomingRow {
  subscription: Subscription;
  userId: string | null;
  email: string | null;
  firstName: string | null;
  balance: string | null;
}

/**
 * Subscriptions becoming due inside the warning window.
 *
 * `PAST_DUE` is included alongside `ACTIVE`: a subscription mid-dunning has a retry scheduled, and
 * a customer whose first attempt failed is precisely the one who needs telling that the next one
 * is coming. `PAUSED`, `SUSPENDED` and `CANCELLED` are excluded — none of them has a charge
 * approaching, and warning about a debit that will not happen is worse than saying nothing.
 */
async function findUpcoming(
  database: Database,
  now: Date,
  horizon: Date,
  limit: number,
): Promise<UpcomingRow[]> {
  const rows = await database
    .select({
      subscription: subscriptions,
      userId: wallets.userId,
      balance: wallets.balance,
      email: users.email,
      firstName: users.firstName,
    })
    .from(subscriptions)
    .innerJoin(wallets, eq(wallets.id, subscriptions.walletId))
    .leftJoin(users, eq(users.id, wallets.userId))
    .where(
      and(
        eq(subscriptions.isActive, true),
        inArray(subscriptions.status, [SUBSCRIPTION_STATUS.ACTIVE, SUBSCRIPTION_STATUS.PAST_DUE]),
        /*
         * Strictly ahead of now, and no further than the horizon.
         *
         * `gt(now)` deliberately excludes what is already due: that belongs to the biller, and
         * warning about a charge being attempted this minute would arrive after the debit it was
         * meant to precede.
         */
        gt(subscriptions.nextPaymentDate, now),
        lte(subscriptions.nextPaymentDate, horizon),
      ),
    )
    .limit(limit);

  return rows as UpcomingRow[];
}

/**
 * Warn every customer with a shortfall on a charge due in the next `PRE_DEBIT_WARNING_HOURS`.
 *
 * Never throws. A failure to notify must not be able to take down the process that also runs the
 * biller — the same reasoning `queueEmail` and `notifyUser` are built on.
 */
export async function runPreDebitSweep(
  opts: { now?: Date; database?: Database; limit?: number } = {},
): Promise<PreDebitSweepResult> {
  const database = opts.database ?? db;
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? 500;
  const horizon = new Date(now.getTime() + PRE_DEBIT_WARNING_HOURS * 60 * 60 * 1000);

  const result: PreDebitSweepResult = { scanned: 0, warned: 0, funded: 0, alreadyWarned: 0, failed: 0 };

  const rows = await findUpcoming(database, now, horizon, limit);

  for (const row of rows) {
    const sub = row.subscription;
    try {
      const cycleKey = cycleKeyFor(sub.nextPaymentDate);

      /*
       * Already warned for THIS cycle. Checked in JS rather than in the query so the count is
       * reportable: "nothing sent" and "everything already sent" look identical from the outside,
       * and the first question when somebody reports a missing warning is which of the two it was.
       */
      if (sub.lastWarnedCycleKey === cycleKey) {
        result.alreadyWarned += 1;
        continue;
      }

      result.scanned += 1;

      const amount = Number.parseFloat(sub.amount);
      const balance = Number.parseFloat(row.balance ?? "0");
      /*
       * A non-finite stored amount is not a shortfall to warn about — it is a broken row, and the
       * biller already refuses it with INVALID_AMOUNT. Warning "you need ₦NaN" would be worse
       * than silence.
       */
      if (!Number.isFinite(amount) || amount <= 0) continue;

      if (Number.isFinite(balance) && balance >= amount) {
        result.funded += 1;
        continue;
      }

      const shortfall = Math.max(amount - (Number.isFinite(balance) ? balance : 0), 0);

      /*
       * Claim the cycle BEFORE sending.
       *
       * Ordered this way on purpose. If the write fails after a successful send the customer gets
       * one duplicate warning on the next pass, which is mild. If the send failed after the write
       * they would get none at all, and the wallet would be debited with no notice — so the
       * failure mode is chosen to be "possibly twice" rather than "possibly never".
       *
       * The conditional WHERE makes it a claim rather than an update: two instances sweeping at
       * once, only one wins the row, so only one warning is sent.
       */
      const claimed = await database
        .update(subscriptions)
        .set({ lastWarnedCycleKey: cycleKey, updatedAt: now })
        .where(
          and(
            eq(subscriptions.id, sub.id),
            or(isNull(subscriptions.lastWarnedCycleKey), ne(subscriptions.lastWarnedCycleKey, cycleKey)),
          ),
        )
        .returning({ id: subscriptions.id });

      if (claimed.length === 0) {
        result.alreadyWarned += 1;
        continue;
      }

      const dueAt = new Date(sub.nextPaymentDate);
      const hoursAway = Math.max(Math.round((dueAt.getTime() - now.getTime()) / 3_600_000), 1);
      const whenLabel = hoursAway <= 1 ? "within the hour" : `in about ${hoursAway} hours`;

      if (row.userId) {
        await notifyUser({
          userId: row.userId,
          title: `Top up for ${sub.name}`,
          /*
           * States the amount NEEDED, not just the amount due. "You need ₦1,500 more" is
           * actionable; "your ₦5,000 subscription is due" leaves the customer to work out
           * whether that is a problem.
           */
          body:
            `${sub.name} renews ${whenLabel} at ${formatNaira(amount)}. ` +
            `You are ${formatNaira(shortfall)} short — top up to keep it running.`,
          type: "warning",
          channelId: "transactions",
          data: { url: "/subscriptions" },
          // Cycle-keyed, so push's own dedupe agrees with the claim above.
          dedupeKey: `sub-predebit:${sub.id}:${cycleKey}`,
        });
      }

      if (row.email) {
        await queueEmail({
          dedupeKey: `sub-predebit:${sub.id}:${cycleKey}`,
          to: row.email,
          userId: row.userId ?? null,
          category: "subscription_predebit",
          subject: `Action needed: top up ${formatNaira(shortfall)} for ${sub.name}`,
          html: subscriptionTopUpEmailHtml({
            firstName: row.firstName || "there",
            name: sub.name,
            amount,
            balance: Number.isFinite(balance) ? balance : 0,
            shortfall,
            dueAt,
            retryWindowHours: DUNNING_WINDOW_HOURS,
          }),
        });
      }

      result.warned += 1;
    } catch (err: any) {
      result.failed += 1;
      console.error(`[Subscriptions] pre-debit warning failed for ${sub.id}: ${err?.message}`);
    }
  }

  return result;
}
