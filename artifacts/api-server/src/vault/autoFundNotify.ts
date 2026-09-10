import { notifyUser } from "../notifications/notifyUser.js";
import { formatKobo } from "../money.js";
import { autoFundDedupeKey } from "./autoFundPolicy.js";
import type { AutoFundOutcome } from "./autoFund.js";

/**
 * Tell the customer what an auto-fund occurrence did, or did not do.
 *
 * ## Why this is a separate module from the engine
 *
 * `notifyUser`'s own docblock is explicit that it must not run inside the caller's money
 * transaction: it performs two independent writes and neither is worth rolling a debit back for. So
 * the engine returns outcomes and this runs over them afterwards, which is the arrangement
 * `settleDuePayouts` uses — it returns `outcome.settled` and the cron loop sends the mail.
 *
 * It also means a notification outage cannot look like a funding failure. A push that fails is a
 * customer who has to open the app; a debit that rolls back because a push failed is a budget that
 * silently stopped working.
 *
 * ## Why insufficient funds is notified at all
 *
 * Because silence is indistinguishable from success here. The customer set up a contribution they
 * expect to see; if it does not happen and nothing says so, the first they know is a vault balance
 * lower than they were counting on, weeks later, with no way to find out which occurrences were
 * missed. This is a budgeting tool and a missed contribution is exactly the event it exists to make
 * visible.
 *
 * ## Why funded is notified too, and quietly
 *
 * There is a real argument for staying silent on success: a daily schedule would produce a
 * notification every day, and a notification that arrives every day stops being read — which then
 * costs the insufficient-funds one its audience. The compromise is the channel, not the silence:
 * both go to `transactions`, both write the in-app feed row that is the durable record, and neither
 * sends email. Email is a shared quota with a customer-facing budget, and a routine internal move
 * between two of the customer's own accounts does not earn a place in it.
 *
 * That is a change of posture from the vault's other paths, which send email synchronously from the
 * settlement cron. Those are payouts — money leaving for a bank account — and worth an email. This
 * is not.
 *
 * ## Never throws
 *
 * Matching `notifyUser`'s contract and `notifyFailure` in `subscriptions/engine.ts`. A failure here
 * is logged and swallowed, because the caller is a loop over other customers' outcomes and one
 * broken notification must not end the pass.
 */
export async function notifyAutoFundOutcome(outcome: AutoFundOutcome): Promise<void> {
  try {
    const amount = formatKobo(outcome.amountKobo);
    const vaultName = outcome.vaultName ?? "your vault";

    if (outcome.status === "funded") {
      await notifyUser({
        userId: outcome.userId,
        title: "Vault funded",
        body: `${amount} moved from your wallet into ${vaultName}.`,
        type: "success",
        channelId: "transactions",
        data: { url: "/vault" },
        /*
         * Keyed on the OCCURRENCE, not on the moment of sending. A worker retry that re-runs the
         * notification step — or a second replica handling the same outcome list — collides on
         * `UNIQUE (dedupe_key)` and writes nothing. The engine's idempotency stops the money moving
         * twice; this stops the customer being told twice about the once it did.
         */
        dedupeKey: autoFundDedupeKey(outcome.scheduleId, outcome.occurrenceKey, "funded"),
      });
      return;
    }

    if (outcome.status === "insufficient_funds") {
      const available = formatKobo(outcome.walletBalanceKobo ?? 0);
      await notifyUser({
        userId: outcome.userId,
        title: "Vault funding skipped",
        body:
          `${amount} could not move into ${vaultName} — your wallet had ${available}. ` +
          /*
           * Says what happens next, and says it precisely. "Failed" with no follow-up reads as
           * something the customer must fix; the truth is that the schedule is untouched and will
           * try again on its own cadence. Naming the shortfall matters too — `preDebit.ts` learned
           * the same lesson, that an amount due without the balance beside it makes the customer go
           * and look it up.
           */
          "Nothing was taken. Your schedule is still on and will try again next time.",
        type: "warning",
        channelId: "transactions",
        data: { url: "/vault" },
        dedupeKey: autoFundDedupeKey(
          outcome.scheduleId,
          outcome.occurrenceKey,
          "insufficient",
        ),
      });
      return;
    }

    /*
     * `skipped`. Only the terminal reasons are worth an interruption, and only because they mean the
     * schedule has STOPPED — a customer who is not told that keeps expecting contributions that will
     * never arrive.
     *
     * `schedule_inactive` is deliberately silent: the customer paused it themselves seconds ago and
     * does not need telling what they just did.
     */
    if (outcome.skipReason === "vault_completed") {
      await notifyUser({
        userId: outcome.userId,
        title: "Vault target reached",
        body:
          `${vaultName} has reached its target, so automatic funding has stopped. ` +
          "Raise the target if you want to keep going.",
        type: "success",
        channelId: "transactions",
        data: { url: "/vault" },
        dedupeKey: autoFundDedupeKey(outcome.scheduleId, outcome.occurrenceKey, "completed"),
      });
      return;
    }

    if (outcome.skipReason === "past_end_date") {
      await notifyUser({
        userId: outcome.userId,
        title: "Vault funding finished",
        body: `Automatic funding for ${vaultName} has reached its end date and has stopped.`,
        type: "info",
        channelId: "transactions",
        data: { url: "/vault" },
        dedupeKey: autoFundDedupeKey(outcome.scheduleId, outcome.occurrenceKey, "ended"),
      });
      return;
    }

    /*
     * `vault_cancelled` is not notified. The customer closed the vault themselves and already got
     * the withdrawal confirmation; telling them their funding schedule also stopped is telling them
     * a consequence they would assume anyway, on the one path where an extra alert reads as
     * something having gone wrong.
     */
  } catch (err) {
    console.error(
      `[VaultAutoFund] notify failed for schedule ${outcome.scheduleId} ` +
        `occurrence ${outcome.occurrenceKey}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/** Notify a whole pass, one outcome at a time. Never throws — see the module docblock. */
export async function notifyAutoFundOutcomes(outcomes: AutoFundOutcome[]): Promise<void> {
  for (const outcome of outcomes) {
    await notifyAutoFundOutcome(outcome);
  }
}
