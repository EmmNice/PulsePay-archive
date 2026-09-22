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
    /*
     * Reads correctly whether or not the vault is named, and is only ever used mid-sentence.
     *
     * A naive `your ${vaultName} vault` produces "your your vault vault" on the unnamed
     * fallback, and putting the label first produces a sentence that opens in lower case
     * because vault names are whatever the customer typed. Both were visible on a real
     * device: "₦2,000.00 moved from your wallet into rent."
     */
    const vaultLabel = outcome.vaultName ? `your ${outcome.vaultName} vault` : "your vault";

    if (outcome.status === "funded") {
      await notifyUser({
        userId: outcome.userId,
        title: "Vault deposit successful",
        body: `${amount} has been transferred from your wallet to ${vaultLabel}.`,
        type: "success",
        /*
         * `category` and `iconType` are set on every money notification below.
         *
         * Without them the row rendered a generic PERSON icon in the feed. `type` here is a
         * severity word — "success" — and the clients derive the feed category from it, so
         * "success" resolved to ACCOUNT and ACCOUNT's icon is a person. Every transactional
         * row in the app looked identical, and the "Money" filter tab was permanently empty
         * because nothing ever wrote a MONEY category.
         */
        category: "MONEY",
        iconType: "trending-up",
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
        title: "Vault deposit not completed",
        body:
          `${amount} could not be transferred to ${vaultLabel} because your wallet balance was ${available}. ` +
          /*
           * Says what happens next, and says it precisely. "Failed" with no follow-up reads as
           * something the customer must fix; the truth is that the schedule is untouched and will
           * try again on its own cadence. Naming the shortfall matters too — `preDebit.ts` learned
           * the same lesson, that an amount due without the balance beside it makes the customer go
           * and look it up.
           */
          "No funds were debited. Your schedule remains active and will attempt the next transfer as usual.",
        type: "warning",
        category: "MONEY",
        iconType: "wallet",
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
          `Scheduled transfers to ${vaultLabel} have stopped because it has reached its target. ` +
          "Increase the target to resume them.",
        type: "success",
        category: "MONEY",
        iconType: "trending-up",
        channelId: "transactions",
        data: { url: "/vault" },
        dedupeKey: autoFundDedupeKey(outcome.scheduleId, outcome.occurrenceKey, "completed"),
      });
      return;
    }

    if (outcome.skipReason === "past_end_date") {
      await notifyUser({
        userId: outcome.userId,
        title: "Scheduled vault transfers ended",
        body: `Scheduled transfers to ${vaultLabel} have reached their end date and have stopped.`,
        type: "info",
        category: "MONEY",
        iconType: "info",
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

/**
 * Tell the customer their automatic saving has stopped.
 *
 * ## Why this exists
 *
 * Because it did not, and that is the reported bug: *"my vault auto save canceled."*
 *
 * `deactivateSchedulesForVault` was silent on every channel. It writes no occurrence row and returns
 * no `AutoFundOutcome`, so `autoFundNotify` — which is driven entirely by outcomes — could never see
 * it. And the GET route filters cancelled schedules out of its response, so the vault screen fell back
 * to its empty state: "Move a set amount into this vault on a schedule". It did not look stopped. It
 * looked as though a schedule had never existed.
 *
 * `autoFundNotify` documents the reasoning for the silence: *"the customer closed the vault themselves
 * and already got the withdrawal confirmation; telling them their funding schedule also stopped is
 * telling them a consequence they would assume anyway."* Both halves of that are wrong here:
 *
 *   · A withdrawal confirmation says nothing about automatic saving. It names an amount and a wallet.
 *     Nobody reads "₦2,000 is on its way to your wallet" and concludes their monthly saving has ended.
 *   · The customer had NOT always chosen it. Until it was blocked, a ₦0.00 withdrawal — a live button
 *     on an empty vault, tappable by accident — took this exact path. That is how the reporter lost
 *     theirs, and after the payout settled thirty minutes later even the one reinstatement path was
 *     closed. Their schedule was unrecoverable and nothing had ever mentioned it.
 *
 * Cancelling somebody's automatic saving is a change to their financial habits. It is not a detail of
 * another operation, and it is told.
 *
 * ## Deliberately after the transaction, and deliberately best-effort
 *
 * The caller passes the count this returned, once its transaction has committed. Notifying inside the
 * transaction would hold a row lock open across a queue write, and notifying before the commit could
 * announce a cancellation that then rolled back.
 *
 * `dedupeKey` is the vault, not the schedule, so a withdrawal that stops both an active and a paused
 * schedule on the same vault produces one message rather than two.
 */
export async function notifySchedulesStopped(args: {
  userId: string;
  vaultId: number;
  vaultName: string;
  stopped: number;
}): Promise<void> {
  if (args.stopped <= 0) return;
  try {
    await notifyUser({
      userId: args.userId,
      title: "Scheduled vault transfers stopped",
      body:
        `Scheduled transfers to your ${args.vaultName} vault have been stopped because the vault was closed. ` +
        `Funds already deposited are not affected.`,
      type: "warning",
      category: "MONEY",
      iconType: "wallet",
      channelId: "transactions",
      data: { url: "/vault" },
      dedupeKey: `vault-autofund-stopped:${args.vaultId}`,
    });
  } catch (err) {
    console.error(
      `[VaultAutoFund] could not tell user ${args.userId} that vault ${args.vaultId} funding stopped: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
