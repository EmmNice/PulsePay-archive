/**
 * Ask the issuer what actually happened to a withdrawal, instead of only waiting to be told.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The report
 *
 * > "I try to withdraw from my card to my wallet and it didn't go through"
 *
 * $1.00 off a USD card. The app said *"Withdrawal on its way … ₦1,379.00 will land in your wallet …
 * Your card balance already reflects it."* The card was debited. The naira never arrived.
 *
 * ## Why it could never arrive
 *
 * Withdrawal is two phases: **authorise** (debit the card, insert a `PENDING` row) then **confirm**
 * (credit the naira wallet). `confirmWithdrawal` is the only function that credits, and for a Swerv
 * USD card it was reachable from exactly one place — the inbound `card.transaction` webhook.
 *
 * That single dependency was the whole defect, and it is worth being precise about how completely
 * it failed:
 *
 *   1. **Settlement is pending by construction.** `card_provider_adapter` decides from the adapter's
 *      `withdrawalSettlement = "CONFIRMED_BY_WEBHOOK"` capability, so every Swerv USD withdrawal is
 *      `PENDING_CONFIRMATION` *regardless of what the withdraw response actually reported*. The
 *      response's own status field is never read. If Swerv returned `COMPLETED`, we still waited.
 *   2. **No second opinion existed.** No poller, no reconciler, no admin settle action. Worse,
 *      `getCardTransactions` — the issuer's own ledger — was already on the adapter with **zero
 *      non-test callers**. The ability to check was built and never wired.
 *   3. **The safety net did not catch money.** The 15-minute sweeper flips a stale row to
 *      `NEEDS_REVIEW` after an hour and deliberately does not credit and does not release the hold.
 *      Correct in itself — it genuinely does not know — but it was the END of the road.
 *   4. **Nobody could see it.** `withdrawalsNeedingReview()` was exported with no route and no admin
 *      caller; its only caller was a test. A stuck withdrawal was invisible to operators too.
 *
 * So if the webhook did not arrive, did not authenticate (an unset `SWERV_WEBHOOK_SECRET` answers
 * every delivery 401), or did not carry `category: WITHDRAW`, the customer's dollars were gone from
 * the card, the naira was never paid, and nothing automated or human ever resolved it.
 *
 * **Depending on a single inbound webhook for a completed money movement, with no independent
 * reconciliation, is the actual bug.** A webhook is an optimisation for latency. It cannot be the
 * only source of truth about money that has already moved.
 *
 * ## What this does
 *
 * For each unsettled withdrawal, reads the issuer's transaction list for that card, finds OUR
 * transaction, and applies its status through the same `confirmWithdrawal` / `failWithdrawal`
 * functions the webhook uses — so the exactly-once claim, the KYC balance cap, the FX quote locked
 * at authorisation and the customer email are all unchanged. This adds a second way to LEARN the
 * outcome, not a second way to pay it.
 *
 * ## Matching is by the issuer's transaction id, never by amount
 *
 * `recordAuthorisationReceipt` stores `provider_transaction_id` at authorisation precisely so the two
 * ends of one withdrawal can be joined exactly. That matters more here than in the webhook path,
 * because of a detail of the DTO: `CardTransactionDTO` has no `category` field — the adapter folds
 * Swerv's category into `type`, so a withdrawal and an ordinary purchase both arrive as `"DEBIT"`.
 *
 * A reconciler that matched a `DEBIT` by amount would therefore pay a customer for money they SPENT
 * at a merchant. So a row with no recorded transaction id is deliberately left alone and counted,
 * rather than guessed at. The asymmetry is the same one `isSwervWithdrawalCategory` documents: a
 * false negative costs a delay, a false positive creates money.
 */
import { and, asc, eq, inArray, lt, or } from "drizzle-orm";

import { db } from "../db";
import { cardWithdrawals } from "@workspace/db";
import * as cardAdapter from "../card_provider_adapter";
import {
  SETTLEABLE_STATUSES,
  confirmWithdrawal,
  failWithdrawal,
  settlementAmountVerdict,
} from "./withdrawal";

/**
 * How long to let the webhook do its job before polling.
 *
 * Not zero. The webhook is the fast path and usually wins within seconds; reconciling immediately
 * would mean every withdrawal costs an extra provider API call to discover something that was about
 * to arrive for free. Ten minutes is far inside the sweeper's 60-minute escalation, so the ordinary
 * late confirmation is now resolved by this long before anything is parked for review.
 */
export const RECONCILE_PENDING_AFTER_MINUTES = 10;

/** Statuses in the issuer's ledger that mean the money genuinely left the card and settled. */
const SETTLED = new Set(["SUCCESS"]);
/** Statuses that mean it definitively did not happen, so the hold must go back on the card. */
const REFUSED = new Set(["DECLINED", "FAILED", "REVERSED"]);

export interface ReconcileOutcome {
  examined: number;
  confirmed: number;
  released: number;
  /** Still in flight at the issuer — the correct answer is to wait. */
  stillPending: number;
  /** No `provider_transaction_id` recorded, so there is nothing safe to match on. */
  unmatchable: number;
  /** We asked and the issuer's ledger did not contain our transaction at all. */
  notFound: number;
  /** The provider call failed. Distinguished from every other outcome on purpose. */
  errors: number;
}

/**
 * Reconcile unsettled card withdrawals against the issuer's own ledger.
 *
 * Safe to run repeatedly and safe to run concurrently with the webhook: every terminal action goes
 * through a conditional claim, so whichever path gets there first wins and the other is a no-op.
 */
export async function reconcileUnsettledWithdrawals(opts?: {
  /** Override the age threshold. Admin-triggered runs pass 0 to sweep everything now. */
  olderThanMinutes?: number;
  limit?: number;
}): Promise<ReconcileOutcome> {
  const olderThan = opts?.olderThanMinutes ?? RECONCILE_PENDING_AFTER_MINUTES;
  const limit = opts?.limit ?? 50;
  const cutoff = new Date(Date.now() - olderThan * 60_000);

  const out: ReconcileOutcome = {
    examined: 0,
    confirmed: 0,
    released: 0,
    stillPending: 0,
    unmatchable: 0,
    notFound: 0,
    errors: 0,
  };

  /*
   * `PENDING` older than the threshold, plus EVERY `NEEDS_REVIEW` row regardless of age.
   *
   * The age filter exists to leave the webhook its head start, and a parked row has by definition
   * already waited an hour for it — so applying the cutoff to those as well would only delay the
   * rows that have been stuck longest. This is also what lets a backlog that accumulated while no
   * reconciler existed drain on the first run.
   */
  const rows = await db
    .select({
      id: cardWithdrawals.id,
      cardId: cardWithdrawals.cardId,
      status: cardWithdrawals.status,
      amount: cardWithdrawals.amount,
      currency: cardWithdrawals.currency,
      providerTransactionId: cardWithdrawals.providerTransactionId,
      /*
       * The issuer that took THIS instruction, recorded on the withdrawal row at authorisation.
       *
       * Read from the withdrawal rather than re-derived from the card or from currency routing. Same
       * principle `card_provider_adapter` documents for card actions — "prefer the card's recorded
       * issuer" — one step more precise: if card issuing is re-pointed at a new provider while this
       * withdrawal is in flight, currency routing would send our transaction id to a provider that
       * never saw it, and that id could collide with something real over there.
       */
      provider: cardWithdrawals.provider,
      createdAt: cardWithdrawals.createdAt,
    })
    .from(cardWithdrawals)
    .where(
      and(
        inArray(cardWithdrawals.status, [...SETTLEABLE_STATUSES]),
        or(
          eq(cardWithdrawals.status, "NEEDS_REVIEW"),
          lt(cardWithdrawals.createdAt, cutoff),
        ),
      ),
    )
    .orderBy(asc(cardWithdrawals.createdAt))
    .limit(limit);

  for (const row of rows) {
    out.examined += 1;

    if (!row.providerTransactionId) {
      /*
       * Nothing safe to match on. Logged loudly rather than guessed: with no category on the DTO, the
       * only alternative is matching a DEBIT by amount, which would pay a customer for a purchase.
       *
       * This is reachable for real — the withdrawal row is inserted BEFORE the issuer is called, so
       * a crash in that window leaves a row with no id — and it is exactly the case that needs a
       * human, because only the issuer's records can say whether the instruction was ever sent.
       */
      out.unmatchable += 1;
      console.error(
        `[CardWithdrawRecon] withdrawal ${row.id} on card ${row.cardId} has no ` +
          `provider_transaction_id, so it cannot be matched against the issuer's ledger safely. ` +
          `Needs a human: matching a DEBIT by amount could credit a customer for card spend.`,
      );
      continue;
    }

    const currency = ((row.currency ?? "USD").toUpperCase() === "NGN" ? "NGN" : "USD") as
      | "USD"
      | "NGN";

    let ledger: Array<{ id?: string; status?: string; amount?: number }> = [];
    try {
      ledger = await cardAdapter.getCardTransactions(row.cardId, currency, row.provider ?? null);
    } catch (err) {
      /*
       * An unreachable issuer is NOT evidence of anything. Counted as an error and left exactly as
       * it was — the same rule the synchronous path follows for an indeterminate failure, and for
       * the same reason: an indeterminate result must never pay out and must never take money back.
       */
      out.errors += 1;
      console.error(
        `[CardWithdrawRecon] could not read the issuer ledger for card ${row.cardId} ` +
          `(withdrawal ${row.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    const match = ledger.find((t) => (t?.id ?? "") === row.providerTransactionId);
    if (!match) {
      out.notFound += 1;
      console.warn(
        `[CardWithdrawRecon] withdrawal ${row.id}: issuer transaction ` +
          `${row.providerTransactionId} is not in the last page of card ${row.cardId}'s ledger. ` +
          `Leaving it as ${row.status}.`,
      );
      continue;
    }

    const status = String(match.status ?? "").toUpperCase();

    if (SETTLED.has(status)) {
      /*
       * The same corroboration the webhook applies, through the same function. A settled amount
       * LARGER than what left the card means this is not the movement we think it is, even though
       * the id matched — so it is escalated rather than credited.
       */
      const verdict = settlementAmountVerdict({
        expected: parseFloat(String(row.amount)),
        reported: Number(match.amount),
      });
      if (!verdict.consistent) {
        out.errors += 1;
        console.error(
          `[CardWithdrawRecon] withdrawal ${row.id}: issuer reports a settled amount of ` +
            `${verdict.reported} but only ${verdict.expected} left the card. Not crediting.`,
        );
        continue;
      }

      const res = await confirmWithdrawal({
        withdrawalId: row.id,
        providerRef: row.providerTransactionId,
        providerSettledAmount: verdict.reported,
      });
      if (res.ok && !res.alreadyConfirmed) {
        out.confirmed += 1;
        console.log(
          `[CardWithdrawRecon] withdrawal ${row.id} confirmed from the issuer ledger — ` +
            `credited ₦${res.amountNgn ?? "?"}. It was ${row.status}; the webhook never settled it.`,
        );
      }
      continue;
    }

    if (REFUSED.has(status)) {
      const ok = await failWithdrawal({
        withdrawalId: row.id,
        reason: `Issuer ledger reports ${status}`,
      });
      if (ok) {
        out.released += 1;
        console.log(
          `[CardWithdrawRecon] withdrawal ${row.id} released — the issuer ledger reports ` +
            `${status}, so the hold went back on card ${row.cardId}.`,
        );
      }
      continue;
    }

    /*
     * `PENDING`, or `UNKNOWN` for a status string the mapper does not recognise. Both mean "no
     * answer", and the correct action for no answer is none.
     */
    out.stillPending += 1;
  }

  if (out.examined > 0) {
    console.log(
      `[CardWithdrawRecon] examined ${out.examined}: confirmed ${out.confirmed}, ` +
        `released ${out.released}, still pending ${out.stillPending}, ` +
        `unmatchable ${out.unmatchable}, not found ${out.notFound}, errors ${out.errors}.`,
    );
  }
  return out;
}
