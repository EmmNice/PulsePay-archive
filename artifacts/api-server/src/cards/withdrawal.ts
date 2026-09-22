/**
 * Moving value from a card back to the customer's main naira wallet.
 *
 * ```
 *   USD virtual card → issuer withdrawal → PulsePay FX → customer's main NGN wallet
 * ```
 *
 * There is no second wallet, no withdrawal balance and no bank transfer anywhere in this
 * flow. The proceeds land in the wallet the customer already has.
 *
 * ## Authorise, then confirm
 *
 * A withdrawal is two events, not one:
 *
 *   1. **Authorisation** — validate, take the card balance atomically (that debit IS the
 *      hold), record a PENDING withdrawal, instruct the issuer.
 *   2. **Confirmation** — the issuer tells us the funds actually moved, and only then is
 *      the naira credited to the wallet.
 *
 * The two used to be one step: the wallet was credited as soon as the issuer call
 * returned without throwing. For an issuer whose response carries
 * the updated card. For Swerv it is not: `POST /cards/{id}/withdraw` answers with
 * `{ message }` and nothing else, which cannot distinguish "settled" from "accepted". So
 * whether the credit may happen immediately is a property of the ISSUER, declared by the
 * adapter as `withdrawalSettlement` and read here as a capability — this module never
 * branches on a provider's name.
 *
 * ## Why an indeterminate failure does NOT release the hold
 *
 * Three outcomes, three different responses:
 *
 *   · the issuer **refuses** — the funds definitely did not move, so release the hold and
 *     put the card balance back.
 *   · the issuer **confirms** — credit the wallet.
 *   · the call **times out, aborts or resets** — we do not know. Releasing the hold here
 *     would hand the customer back a balance the issuer may already have taken, letting
 *     the same dollars be withdrawn twice. So the withdrawal goes to `NEEDS_REVIEW` with
 *     the hold intact, and a human or the reconciler resolves it.
 *
 * Refusing to guess in the third case is the whole point. The customer is temporarily
 * short of a balance they own, which is recoverable; the alternative creates money.
 *
 * ## One in-flight withdrawal per card, enforced by the database
 *
 * `card_withdrawals_one_pending_per_card_idx` is a partial unique index, and it is
 * load-bearing rather than hygiene.
 *
 * Its original justification was correlation: Swerv's withdraw call was believed to return no
 * reference, so the confirming webhook could only be matched by card plus amount — ambiguous
 * the instant two withdrawals on one card are in flight together. Swerv confirmed on
 * 2026-08-31 that the response DOES carry `transaction.id`, and `provider_transaction_id` now
 * stores it, so that is no longer the primary reason.
 *
 * It stays for two that remain. It makes "no conflicting pending withdrawal" a database
 * guarantee rather than a check that races two concurrent requests. And the ambiguous fallback
 * is still reachable — `provider_transaction_id` is null for the window between inserting the
 * hold and the issuer replying, for issuers that return no id, and for rows authorised before
 * the column existed.
 *
 * ## The conversion
 *
 * Quoted once at authorisation through `cards/fx.ts`, the same module the funding path and
 * the customer-facing preview use, and stored on the withdrawal row. Confirmation honours
 * the stored quote rather than re-reading the rate, so a customer who was shown a figure
 * is paid that figure even if an operator changes the rate mid-flight. The customer
 * supplies none of these numbers and cannot influence them.
 */
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { cardTransactions, cardWithdrawals, transactions, virtualCards, wallets } from "@workspace/db";

import * as cardAdapter from "../card_provider_adapter";
/*
 * Imported for use inside this module, and separately re-exported below for its existing callers.
 * `export { x } from "…"` alone would not create a local binding, and this file applies the rule
 * itself in `matchPendingWithdrawal`.
 */
import { analyseLedgerForWithdrawal, settlementAmountVerdict } from "./issuerLedgerMatch";
import { db } from "../db";
import { isSwervWithdrawalCategory } from "../payment/adapters/swerv/status";
import { recordProviderFailure } from "../providerDiag";
import { emailWalletCredit } from "../email/walletAlerts";
import { formatMoney } from "../moneyFormat";
import { notifyUser } from "../notifications/notifyUser";
import { storage } from "../storage";
import * as cardFx from "./fx";
import { getControlBool } from "../controls";
import {
  NGN_CARD_MOVEMENT_CONTROL,
  isContainedCurrency,
  ngnCardMovementRefusal,
} from "./ngnContainment";
import { raiseAndRecoverObligation } from "./obligations";

export type WithdrawFailure =
  | { code: "CARD_NOT_FOUND" }
  | { code: "CARD_TERMINATED" }
  /**
   * NGN card money movement is contained. See `cards/ngnContainment.ts` — the balance a
   * naira withdrawal pays out against was never held by the issuer.
   */
  | { code: "NGN_CARD_MOVEMENT_DISABLED"; message: string }
  | { code: "CARD_FROZEN"; message: string }
  | { code: "CURRENCY_MISMATCH"; message: string; cardCurrency: string }
  | { code: "INVALID_AMOUNT"; message: string }
  | { code: "PROCEEDS_TOO_SMALL"; message: string }
  | { code: "WITHDRAWAL_ALREADY_PENDING"; message: string }
  | { code: "INSUFFICIENT_CARD_BALANCE" }
  | { code: "ISSUER_REFUSED"; message: string }
  | { code: "ISSUER_INDETERMINATE"; message: string }
  | { code: "CREDIT_FAILED"; message: string };

export type WithdrawResult =
  | {
      ok: true;
      card: typeof virtualCards.$inferSelect;
      /** The withdrawal row, so the caller can report its state. */
      withdrawalId: number;
      /**
       * True when the money has NOT yet reached the wallet and the issuer still has to
       * confirm. The route reports this to the customer as pending rather than done.
       */
      pending: boolean;
      /** Naira credited, or that WILL be credited on confirmation. */
      amountNgn: number;
      /** The realised conversion, for USD cards — one calculation, from UI to ledger. */
      fx?: cardFx.UsdToNgnQuote;
    }
  | { ok: false; failure: WithdrawFailure };

/** Statuses a withdrawal can hold. Mirrors the column comment in the schema. */
/**
 * The statuses from which a withdrawal can still be settled, either way.
 *
 * `PENDING` is the obvious one. `NEEDS_REVIEW` is here because the 60-minute sweeper parks a row it
 * has no answer for WITHOUT releasing the hold — so a confirmation or a refusal arriving later is
 * precisely the information that resolves it, and refusing to act on it strands the money in both
 * places at once: absent from the wallet and frozen on the card.
 *
 * `CONFIRMED`, `FAILED` and `REVERSED` are terminal and deliberately absent. Every settle path claims
 * with a single conditional UPDATE against this list, which is what keeps "exactly once" true no
 * matter how many paths race.
 */
export const SETTLEABLE_STATUSES = ["PENDING", "NEEDS_REVIEW"] as const;

/** Whether a withdrawal in this status can still be confirmed or failed. */
export function isSettleable(status: string | null | undefined): boolean {
  return !!status && (SETTLEABLE_STATUSES as readonly string[]).includes(status);
}

export type WithdrawalStatus =
  | "PENDING"
  | "CONFIRMED"
  | "FAILED"
  | "REVERSED"
  | "NEEDS_REVIEW";

/**
 * An issuer error we cannot interpret as "did not happen".
 *
 * Same list `cards/lifecycle.ts` uses to decide a transition is `UNKNOWN` rather than
 * `FAILED`, for the same reason: these are transport failures, and a transport failure
 * says nothing about whether the request was executed on the far side.
 */
function isIndeterminate(err: unknown): boolean {
  const name = (err as { name?: string })?.name ?? "";
  if (name === "AbortError" || name === "TimeoutError") return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /timeout|timed out|aborted|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(
    message,
  );
}

/** A withdrawal is 1:1 and fee-free unless a currency is actually crossed. */
function nonCrossingQuote(amount: number, baseRate: number): cardFx.UsdToNgnQuote {
  return {
    amountUsd: 0,
    grossNgn: amount,
    feeNgn: 0,
    amountNgn: amount,
    baseRate,
    markupRate: 0,
    effectiveRate: 1,
  };
}

/**
 * Authorise a withdrawal: validate it, hold the card balance, instruct the issuer.
 *
 * Returns `pending: true` when the issuer settles asynchronously — in that case nothing
 * has been credited and `confirmWithdrawal` does that later.
 */
export async function withdrawFromCard(params: {
  userId: string;
  cardId: string;
  amount: number;
  /**
   * The currency the CALLER believes it named, when it used a currency-specific field
   * (`amountUsd` / `amountNgn`) rather than a bare `amount`.
   *
   * The amount is debited against the card's own balance in the card's own currency, so
   * `{ "amountNgn": 50 }` sent to a USD card debited FIFTY DOLLARS and credited about
   * ₦82,000 for a request that said fifty naira. Which field name the client happened to
   * use silently chose the unit. Naming the currency lets us refuse the mismatch instead
   * of guessing; a bare `amount` still means the card's currency.
   */
  declaredCurrency?: "USD" | "NGN";
}): Promise<WithdrawResult> {
  const { userId, cardId, amount, declaredCurrency } = params;

  // ── Validation, all of it server-side ────────────────────────────────────
  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      ok: false,
      failure: { code: "INVALID_AMOUNT", message: "Enter an amount greater than zero." },
    };
  }
  /*
   * More than two decimal places is refused, not rounded.
   *
   * Swerv is instructed in minor units, so $1.005 has no representation on the wire and
   * would silently become $1.00 or $1.01 — a discrepancy between what the card was
   * debited locally and what the issuer was told, which is exactly the kind of drift
   * that only surfaces at reconciliation.
   */
  if (Math.round(amount * 100) !== parseFloat((amount * 100).toFixed(6))) {
    return {
      ok: false,
      failure: {
        code: "INVALID_AMOUNT",
        message: "Amounts can have at most two decimal places.",
      },
    };
  }

  const [card] = await db
    .select()
    .from(virtualCards)
    .where(and(eq(virtualCards.cardId, cardId), eq(virtualCards.userId, userId)));
  if (!card) return { ok: false, failure: { code: "CARD_NOT_FOUND" } };
  if (card.status === "terminated") return { ok: false, failure: { code: "CARD_TERMINATED" } };

  /*
   * A frozen card cannot be withdrawn from.
   *
   * The funding path already refuses a frozen card and this did not, which meant a card
   * frozen for suspected fraud — or for unpaid fees, where a withdrawal is precisely how
   * somebody would move the balance out of reach of recovery — could still be emptied.
   * The pending states are included: a freeze we have asked the issuer for but not yet
   * confirmed is not permission to move money.
   */
  if (card.status !== "active") {
    return {
      ok: false,
      failure: {
        code: "CARD_FROZEN",
        message:
          card.status === "frozen"
            ? "This card is frozen. Unfreeze it before withdrawing."
            : "This card is being updated. Try again in a moment.",
      },
    };
  }

  const currency = card.currency ?? "USD";

  /*
   * CONTAINMENT — refused before the balance hold, and before any row is written.
   *
   * A naira withdrawal makes no provider call either: `cardAdapter.withdrawFromCard`
   * returns `CONFIRMED` immediately for any non-USD card. That is what let a card whose
   * issuer holds ₦1 pay ₦2,002 back into a wallet — self-consistent inside PulsePay and
   * unrelated to anything the issuer knows.
   *
   * Enforced in the SERVICE, not only in the route, so every caller is covered: the route,
   * any future worker, and any admin path. `ngnCardMovementRefusal` is currency-driven and
   * reads the card's own currency, so USD withdrawals are untouched.
   */
  if (isContainedCurrency(currency)) {
    const ngnRefusal = ngnCardMovementRefusal({
      currency,
      enabled: await getControlBool(NGN_CARD_MOVEMENT_CONTROL),
    });
    if (ngnRefusal) {
      return { ok: false, failure: { code: ngnRefusal.code, message: ngnRefusal.message } };
    }
  }

  if (declaredCurrency && declaredCurrency !== currency) {
    return {
      ok: false,
      failure: {
        code: "CURRENCY_MISMATCH",
        message: `This card is held in ${currency}. Send amount${currency === "USD" ? "Usd" : "Ngn"} rather than amount${declaredCurrency === "USD" ? "Usd" : "Ngn"}.`,
        cardCurrency: currency,
      },
    };
  }

  /*
   * Refuse a second withdrawal while one is in flight.
   *
   * Checked here to give a clear error, and enforced again by a partial unique index
   * inside the transaction below — because this read races and the index does not. See
   * the module docblock for why concurrent withdrawals on one card cannot be correlated.
   */
  /*
   * Any UNRESOLVED withdrawal blocks, not just a `PENDING` one — see
   * `unresolvedWithdrawalForCard`. A row parked in `NEEDS_REVIEW` still holds the customer's
   * dollars, so allowing another withdrawal on top of it takes a second dollar for the same
   * unanswered question. That is how a $1 withdrawal became $2.
   */
  const inFlight = await unresolvedWithdrawalForCard(cardId);
  if (inFlight) {
    return {
      ok: false,
      failure: {
        code: "WITHDRAWAL_ALREADY_PENDING",
        message:
          inFlight.status === "PENDING"
            ? "A withdrawal from this card is still being confirmed. Wait for it to complete before starting another."
            : /*
               * Says where the money IS, because the previous behaviour taught customers to retry.
               * Someone told "it didn't go through" with no further detail will try again, and before
               * this change every retry silently took another dollar.
               */
              `An earlier withdrawal of ${inFlight.currency} ${inFlight.amount} from this card has not ` +
              `settled yet. Those funds are still held on the card — they will either reach your wallet ` +
              `or be returned to the card once the issuer answers, and we re-check every 15 minutes. ` +
              `You can start another withdrawal once it resolves.`,
      },
    };
  }

  // ── The conversion, quoted once ──────────────────────────────────────────
  const fxConfig = await cardFx.getFxConfig(db);
  const quote =
    currency === "USD"
      ? cardFx.quoteUsdToNgn(fxConfig, amount)
      : nonCrossingQuote(amount, fxConfig.baseRate);

  /*
   * Refuse a withdrawal whose fee would consume the whole proceeds.
   *
   * `quoteUsdToNgn` floors the payout at zero rather than returning a negative, so
   * without this check a tiny withdrawal would take the card balance and credit ₦0 —
   * technically consistent and indefensible to the customer.
   */
  if (!(quote.amountNgn > 0)) {
    return {
      ok: false,
      failure: {
        code: "PROCEEDS_TOO_SMALL",
        message: "This amount is too small to withdraw — the conversion fee would consume it.",
      },
    };
  }

  // ── Authorise: hold the card balance and record the intent, atomically ───
  let authorised: { card: typeof virtualCards.$inferSelect; cardTxnId: number | null; withdrawalId: number } | null;
  try {
    authorised = await db.transaction(async (tx) => {
      /*
       * The guarded debit. The balance check and the debit are one statement, so two
       * withdrawals racing a card that can only cover one cannot both pass — and this
       * debit is the hold: the balance is unavailable for anything else from here until
       * the withdrawal resolves. There is no separate `pending_balance` concept in this
       * schema, and inventing one would put the authority for "how much may be spent" in
       * two places.
       */
      const [held] = await tx
        .update(virtualCards)
        .set({
          balance: sql`${virtualCards.balance} - ${amount.toFixed(2)}::numeric`,
          updatedAt: new Date(),
        })
        .where(
          sql`${virtualCards.cardId} = ${cardId} AND ${virtualCards.balance} >= ${amount.toFixed(2)}::numeric`,
        )
        .returning();
      if (!held) return null;

      /*
       * The card-side ledger row, PENDING.
       *
       * `card_transactions.status` already permitted PENDING and nothing used it; a
       * withdrawal awaiting settlement is exactly what it is for. The FX snapshot goes on
       * at authorisation rather than afterwards, so the row is never briefly missing the
       * rate it was created under.
       */
      const [cardTxn] = await tx
        .insert(cardTransactions)
        .values({
          cardId: card.cardId,
          userId,
          amount: String(amount),
          currency,
          type: "DEBIT",
          status: "PENDING",
          description: "Withdraw to wallet",
          sourceAmountNgn: quote.amountNgn.toFixed(2),
          fxRate: quote.effectiveRate.toFixed(4),
          fxBaseRate: quote.baseRate.toFixed(4),
          fxMarkupRate: quote.markupRate.toFixed(6),
          fxSpreadNgn: quote.feeNgn.toFixed(2),
        })
        .returning({ id: cardTransactions.id });

      const [withdrawal] = await tx
        .insert(cardWithdrawals)
        .values({
          cardId: card.cardId,
          userId,
          provider: (card as { provider?: string | null }).provider ?? null,
          amount: String(amount),
          currency,
          status: "PENDING",
          fxBaseRate: quote.baseRate.toFixed(4),
          fxMarkupRate: quote.markupRate.toFixed(6),
          grossNgn: quote.grossNgn.toFixed(2),
          feeNgn: quote.feeNgn.toFixed(2),
          netNgn: quote.amountNgn.toFixed(2),
          cardTransactionId: cardTxn?.id ?? null,
        })
        .returning({ id: cardWithdrawals.id });

      return { card: held, cardTxnId: cardTxn?.id ?? null, withdrawalId: withdrawal.id };
    });
  } catch (err) {
    // The partial unique index is the authority on "one at a time"; the read above is
    // only a courtesy. Postgres wraps as 23505 and Drizzle nests the driver error.
    if (isUniqueViolation(err)) {
      return {
        ok: false,
        failure: {
          code: "WITHDRAWAL_ALREADY_PENDING",
          message:
            "A withdrawal from this card is still being confirmed. Wait for it to complete before starting another.",
        },
      };
    }
    throw err;
  }
  if (!authorised) return { ok: false, failure: { code: "INSUFFICIENT_CARD_BALANCE" } };

  const { withdrawalId } = authorised;
  let heldCard = authorised.card;

  // ── Instruct the issuer ──────────────────────────────────────────────────
  let outcome: cardAdapter.CardWithdrawalOutcome;
  try {
    outcome = await cardAdapter.withdrawFromCard({
      cardId,
      currency,
      amount,
      // The issuer that holds THIS card. Resolving by currency instead would send a
      // legacy card's id to whichever provider the currency routes to today.
      issuedBy: (card as { provider?: string | null }).provider ?? null,
    });
  } catch (issuerErr: any) {
    if (isIndeterminate(issuerErr)) {
      /*
       * We do not know whether the issuer executed this. Keep the hold.
       *
       * See the module docblock: releasing it could let the same balance be withdrawn
       * twice. The customer is short of a balance they own until this is resolved, which
       * is recoverable; the alternative is not.
       */
      await markNeedsReview(withdrawalId, issuerErr?.message ?? "indeterminate issuer error");
      recordProviderFailure("card-withdraw", "withdrawFromCard.indeterminate", issuerErr);
      console.error(
        `[CardWithdraw] INDETERMINATE for user ${userId}, card ${cardId}, ${currency} ${amount} ` +
          `(withdrawal ${withdrawalId}): ${issuerErr?.message}. Hold retained pending review.`,
      );
      return {
        ok: false,
        failure: {
          code: "ISSUER_INDETERMINATE",
          message:
            "We could not confirm this withdrawal yet. It is under review and your balance will be corrected automatically — please do not retry.",
        },
      };
    }

    // A definite refusal: the funds did not move, so give the balance back.
    const released = await releaseHold(withdrawalId, issuerErr?.message ?? "issuer refused");
    recordProviderFailure(
      (card as { provider?: string | null }).provider ?? "card-withdraw",
      "withdrawFromVirtualCard",
      issuerErr,
    );
    if (!released) {
      console.error(
        `[CardWithdraw] CRITICAL: issuer refused AND the hold could not be released for ` +
          `user ${userId}, card ${cardId}, ${currency} ${amount} (withdrawal ${withdrawalId}).`,
      );
      return {
        ok: false,
        failure: {
          code: "ISSUER_INDETERMINATE",
          message:
            "Your withdrawal could not complete and your card balance could not be restored automatically. Our team has been alerted — please contact support.",
        },
      };
    }
    return {
      ok: false,
      failure: {
        code: "ISSUER_REFUSED",
        message: "This withdrawal could not be completed. Your card balance is unaffected.",
      },
    };
  }

  /*
   * Record the issuer's identifiers for this instruction, before anything else.
   *
   * This is what lets the settling webhook find THIS withdrawal rather than inferring it
   * from card plus amount. Written here, after the issuer replied, because it cannot be
   * known at insert time — the row and its hold have to exist before we instruct anybody.
   *
   * That ordering leaves a real gap: between the insert and this update the row is PENDING
   * with no id, and Swerv's webhook can arrive inside that window. `matchPendingWithdrawal`
   * therefore treats the id as a preference, not a requirement.
   */
  await recordAuthorisationReceipt(withdrawalId, outcome);

  /*
   * ── "WHY IS IT ALWAYS PROCESSING WHEN IT'S SUCCESSFUL?" ─────────────────────
   *
   * Because nothing ever asked. `settlement` is decided purely from the adapter's capability
   * constant — Swerv declares `withdrawalSettlement = "CONFIRMED_BY_WEBHOOK"`, so
   * `card_provider_adapter` returns `PENDING_CONFIRMATION` for every withdrawal, and the withdraw
   * response's own status is not even read. The route then returns `pending: true`, always, and the
   * mobile dialog says "Withdrawal Processing" — on every withdrawal this platform has ever done.
   *
   * The "Withdrawal complete" branch has been written and correct in the client the whole time. It
   * has never once executed.
   *
   * And the customer is right that it is usually already done: the money is theirs, moving from their
   * own card to their own wallet, and the issuer settles it in seconds. So the dialog was telling
   * them to wait for something that had already happened, and then — because a settled withdrawal
   * sends only an email and no push — nothing ever told them otherwise.
   *
   * ## The fix, and why it is the same shape as the funding one
   *
   * Ask the card's own ledger whether the withdrawal has landed, in a bounded window, before giving up
   * and returning `pending`. Exactly `confirmFundingInLedger`'s argument: the capability constant is
   * right that the RESPONSE is not proof, and that does not mean the outcome is unknowable — it means
   * it has to be read rather than assumed.
   *
   * Four rules make this safe, and the last is the important one:
   *
   *   1. **An identifier match is mandatory.** Only tier 1 of `analyseLedgerForWithdrawal` — the
   *      recorded transaction id, or its auth reference when no id came back. Tier 2 (category plus
   *      amount plus a time window) is deliberately NOT used here: it is a reasonable heuristic for a
   *      ten-minute-old row under a reconciler with an operator watching, and it is not something to
   *      credit a wallet on inside a request.
   *   2. **The category must be a withdrawal.** A DEBIT of the same amount could be a purchase, and
   *      crediting the customer for money they SPENT is the one mistake here that creates money.
   *   3. **The amount must reconcile**, via the same `settlementAmountVerdict` both other paths use.
   *   4. **This can only ever turn pending into settled.** A `DECLINED` or `FAILED` row seen here is
   *      NOT escalated to a failure — releasing the hold is `failWithdrawal`'s decision, made by the
   *      webhook or the reconciler, and a refusal read inside a request would take that decision away
   *      from the paths designed to make it.
   *
   * Racing the webhook is safe by construction: `confirmWithdrawal` claims the row with a conditional
   * UPDATE off the settleable statuses, so whichever arrives second finds nothing to claim.
   */
  if (outcome.settlement !== "CONFIRMED") {
    const settledNow = await confirmWithdrawalFromLedger({
      withdrawalId,
      cardId,
      // Narrowed the same way the adapter call above narrows it: the ledger read is per-currency.
      currency: currency === "NGN" ? "NGN" : "USD",
      provider: (heldCard as { provider?: string | null }).provider ?? null,
      amount,
      providerTransactionId: outcome.providerTransactionId ?? null,
      providerAuthReference: outcome.providerRef ?? null,
    });
    if (settledNow) {
      outcome = { ...outcome, settlement: "CONFIRMED", providerRef: settledNow.providerRef };
    }
  }

  // ── Settled synchronously? Then confirm now. Otherwise wait. ─────────────
  if (outcome.settlement === "CONFIRMED") {
    const confirmed = await confirmWithdrawal({
      withdrawalId,
      providerRef: outcome.providerRef,
    });
    if (!confirmed.ok) {
      return {
        ok: false,
        failure: {
          code: "CREDIT_FAILED",
          message:
            "Your card was debited but the wallet credit did not complete. Our team has been alerted — please contact support.",
        },
      };
    }
    const [fresh] = await db
      .select()
      .from(virtualCards)
      .where(eq(virtualCards.cardId, cardId));
    heldCard = fresh ?? heldCard;
    return {
      ok: true,
      card: heldCard,
      withdrawalId,
      pending: false,
      amountNgn: quote.amountNgn,
      fx: currency === "USD" ? quote : undefined,
    };
  }

  console.log(
    `[CardWithdraw] withdrawal ${withdrawalId} authorised for user ${userId}, card ${cardId}, ` +
      `${currency} ${amount} — awaiting issuer confirmation before crediting ₦${quote.amountNgn}`,
  );
  return {
    ok: true,
    card: heldCard,
    withdrawalId,
    pending: true,
    amountNgn: quote.amountNgn,
    fx: currency === "USD" ? quote : undefined,
  };
}

/**
 * How long to spend asking the card's ledger whether a withdrawal has landed, before returning
 * `pending` and leaving it to the webhook.
 *
 * ~3.5s worst case, spent while the customer is watching a spinner they expect. Deliberately the same
 * budget as `SwervAdapter.FUND_CONFIRM_DELAYS_MS`, because it is the same trade: the fallback is not a
 * failure, it is the "processing" answer that already worked plus a webhook that usually lands within
 * seconds and a reconciler behind that. A longer wait would buy a slightly better message at the cost
 * of holding a money request open, which is the wrong way round.
 *
 * Public and mutable so tests can zero it, rather than branching on `NODE_ENV` inside the loop —
 * production and tests must execute the same code, and the only thing a test needs to change is how
 * long it waits.
 */
export let WITHDRAW_CONFIRM_DELAYS_MS: readonly number[] = [600, 1100, 1800];

/** Test seam. See `WITHDRAW_CONFIRM_DELAYS_MS`. */
export function __setWithdrawConfirmDelays(delays: readonly number[]): void {
  WITHDRAW_CONFIRM_DELAYS_MS = delays;
}

/**
 * Ask the card's own ledger whether a just-authorised withdrawal has already settled.
 *
 * Returns the confirming provider reference, or `null` for "could not prove it" — which covers a
 * genuine not-yet, a refusal (rule 4: a refusal here is NOT escalated to a failure), an ambiguous
 * ledger, and every kind of failure to ask.
 *
 * See the call site in `withdrawFromCard` for the four rules and why each one is load-bearing.
 */
async function confirmWithdrawalFromLedger(args: {
  withdrawalId: number;
  cardId: string;
  currency: "USD" | "NGN";
  provider: string | null;
  amount: number;
  providerTransactionId: string | null;
  providerAuthReference: string | null;
}): Promise<{ providerRef: string } | null> {
  /*
   * Rule 1, enforced before anything else: no identifier, no attempt. Matching a withdrawal by amount
   * and time inside a request would credit a wallet on a heuristic, and two withdrawals of the same
   * amount minutes apart are indistinguishable that way. Returning early also saves three pointless
   * round trips on the one shape of response that can never be confirmed.
   */
  if (!args.providerTransactionId && !args.providerAuthReference) return null;

  const authorisedAt = new Date();
  for (const waitMs of WITHDRAW_CONFIRM_DELAYS_MS) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));

    let ledger: Awaited<ReturnType<typeof cardAdapter.getCardTransactions>>;
    try {
      ledger = await cardAdapter.getCardTransactions(args.cardId, args.currency, args.provider);
    } catch {
      /*
       * We failed to ASK. That is not a statement about the money, and it must never become one — the
       * fallback is the `pending` response, which is correct and already handled. Same reasoning as
       * the funding confirmation's swallowed read and the reconciler's NETWORK_ERROR verdict.
       */
      continue;
    }

    const analysis = analyseLedgerForWithdrawal(
      {
        amount: args.amount,
        createdAt: authorisedAt,
        providerTransactionId: args.providerTransactionId,
        providerReference: args.providerAuthReference,
      },
      (ledger ?? []) as never,
    );

    /*
     * Tier 1 only. `matchedBy === "id"` is returned by both identifier tiers and by nothing else, so
     * this single check enforces rule 1 for the match itself: a tier-2 category-and-amount candidate
     * reports `matchedBy: "category"` and is refused here even though the reconciler would accept it
     * ten minutes later with an operator watching.
     */
    if (!analysis.match || analysis.matchedBy !== "id") continue;

    const entry = analysis.match as { status?: string; category?: string | null; amount?: number };
    const status = String(entry.status ?? "").trim().toUpperCase();
    if (status !== "SUCCESS") continue; // Rule 4: PROCESSING waits; DECLINED/FAILED is not ours to act on.

    // Rule 2. A DEBIT of the same amount could be a purchase, and paying a customer for money they
    // SPENT is the one mistake on this path that creates money out of nothing.
    if (!isSwervWithdrawalCategory(entry.category)) continue;

    // Rule 3, via the same arithmetic the webhook and the reconciler use.
    const verdict = settlementAmountVerdict({ expected: args.amount, reported: Number(entry.amount) });
    if (!verdict.consistent) continue;

    const providerRef =
      args.providerTransactionId ?? args.providerAuthReference ?? String((entry as { id?: string }).id ?? "");
    console.log(
      `[CardWithdraw] withdrawal ${args.withdrawalId} confirmed from the card ledger inside the ` +
        `request (ref ${providerRef}) — settling now instead of reporting it as processing`,
    );
    return { providerRef };
  }

  return null;
}

/**
 * Credit the customer, because the issuer has confirmed the funds moved.
 *
 * The claim is the conditional UPDATE from `PENDING`: exactly one caller can win it, so a
 * redelivered webhook, a reconciler and a synchronous confirmation racing each other
 * produce one credit. The naira comes from the row's stored quote, not from a fresh rate
 * read — the customer is paid what they were told.
 *
 * Idempotent, and safe to call for a withdrawal that has already been confirmed.
 */
export async function confirmWithdrawal(args: {
  withdrawalId: number;
  providerRef?: string | null;
  /**
   * What the provider's settling event reported, when it differs from what left the card.
   *
   * Swerv settles net of its own withdrawal fee, so this is recorded for reconciliation.
   * It deliberately does NOT change what the customer is paid: they are paid the quote
   * locked against the amount that left their card.
   */
  providerSettledAmount?: number | null;
}): Promise<{ ok: boolean; alreadyConfirmed?: boolean; amountNgn?: number }> {
  try {
    /*
     * Resolve the wallet BEFORE opening the transaction.
     *
     * `getWallet`/`createWallet` use the module-level `db`, not the transaction handle, so
     * calling them from inside the transaction below issues a query on a different
     * connection while this one holds locks — which works by luck on a pool and deadlocks
     * outright on a single connection. The wallet is needed either way, and reading it
     * first costs nothing: the claim inside the transaction is still the only thing that
     * decides whether the credit happens.
     */
    const [target] = await db
      .select({ userId: cardWithdrawals.userId, status: cardWithdrawals.status })
      .from(cardWithdrawals)
      .where(eq(cardWithdrawals.id, args.withdrawalId));
    if (!target) return { ok: true, alreadyConfirmed: true };
    /*
     * `NEEDS_REVIEW` is settleable, not terminal.
     *
     * This read `!== "PENDING"`, which made the sweeper's 60-minute escalation a POINT OF NO RETURN:
     * once a row was parked, the only function that credits a wallet refused it for ever. Combined
     * with the fact that nothing else credited — no poller, no reconciler, no admin action — a
     * withdrawal whose confirmation was late by an hour could never be paid at all, and the customer's
     * card stayed debited. That is the reported "I try to withdraw from my card to my wallet and it
     * didn't go through".
     *
     * A late confirmation is the ordinary case for this, not an exotic one: the sweeper deliberately
     * keeps the hold precisely because it does NOT know the withdrawal failed. Refusing to act on the
     * answer when it finally arrives throws away the only information that could resolve the row.
     *
     * The claim below is still the real idempotency guard, and it is still a single conditional
     * UPDATE — so two settlements racing for a `NEEDS_REVIEW` row behave exactly as two racing for a
     * `PENDING` one. `CONFIRMED`, `FAILED` and `REVERSED` remain terminal.
     */
    if (!isSettleable(target.status)) return { ok: true, alreadyConfirmed: true };

    let wallet = await storage.getWallet(target.userId);
    if (!wallet) wallet = await storage.createWallet(target.userId);
    const walletId = wallet.id;

    const result = await db.transaction(async (tx) => {
      // 1. Claim it. Also the idempotency guard — a second delivery sees no row.
      const [claimed] = await tx
        .update(cardWithdrawals)
        .set({
          status: "CONFIRMED",
          providerRef: args.providerRef ?? undefined,
          providerSettledAmount:
            args.providerSettledAmount === null || args.providerSettledAmount === undefined
              ? undefined
              : String(args.providerSettledAmount),
          confirmedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(cardWithdrawals.id, args.withdrawalId),
            inArray(cardWithdrawals.status, [...SETTLEABLE_STATUSES]),
          ),
        )
        .returning();
      if (!claimed) return { claimed: false as const };

      const netNgn = parseFloat(String(claimed.netNgn));
      if (!(netNgn > 0)) throw new Error(`withdrawal ${claimed.id} has no payable amount`);

      /*
       * ── THE CARD THE CUSTOMER RECOGNISES, NOT THE ONE WE STORE ─────────────────
       *
       * This line read `claimed.cardId.slice(-4)`, which is the tail of the INTERNAL identifier —
       * `card_19LrkAY4mmCYwPAJ6qzz` yields "6qzz". The card funding note, built in `routes.ts`, uses
       * the masked PAN and yields "6637". Same card, two identities, side by side in one transaction
       * list:
       *
       *     Fund USD card ···6637 — $1.41 at ₦1421.00/$
       *     Withdraw from USD card ···6qzz
       *
       * Reported as "I am still getting debited 2 dollars when I only withdraw 1 dollar". The ledgers
       * reconcile to the cent against the issuer, so nothing was debited twice — but a customer who
       * funds 6637 and then sees a withdrawal from 6qzz has every reason to read it as a second card,
       * and money leaving somewhere they did not authorise. A statement that names the same card two
       * different ways is not a cosmetic problem; it is the statement failing at its only job.
       *
       * `cardId` is kept as the fallback for the case that motivated it — a row whose masked number
       * was never stored — but it is no longer the first choice.
       */
      const cardLabel = await statementLast4(claimed.cardId, tx);

      // 2. The wallet credit. Enlisted in this transaction so the confirmation and the
      //    money are one atomic fact — never a row marked CONFIRMED without the credit.
      const credited = await storage.creditWallet(
        walletId,
        netNgn,
        `Withdraw from ${claimed.currency} card ···${cardLabel}`,
        "card_withdrawal",
        { tx, gatewayReference: args.providerRef ?? undefined },
      );

      // 3. Settle the card-side row and link the wallet transaction both ways.
      if (claimed.cardTransactionId !== null) {
        await tx
          .update(cardTransactions)
          .set({ status: "SUCCESS", providerRef: args.providerRef ?? undefined })
          .where(eq(cardTransactions.id, claimed.cardTransactionId));
      }
      await tx
        .update(cardWithdrawals)
        .set({ walletTransactionId: credited.transaction.id })
        .where(eq(cardWithdrawals.id, claimed.id));

      // The post-credit balance is carried out so the email can state it without a
      // second read, which could observe a later movement and report a balance that was
      // never true at the moment of this credit.
      return {
        claimed: true as const,
        row: claimed,
        netNgn,
        newWalletBalanceNgn: parseFloat(String(credited.wallet.balance)),
      };
    });

    if (!result.claimed) return { ok: true, alreadyConfirmed: true };

    /*
     * The platform earned the conversion fee. Recorded through the same revenue path the
     * funding spread uses, so both directions of one conversion reconcile together, and
     * outside the transaction because revenue recording must never fail a completed
     * withdrawal.
     */
    /*
     * The inflow alert. This credit was previously silent.
     *
     * A card withdrawal is the one money movement in PulsePay the customer cannot watch
     * happen: `POST /cards/:id/withdraw` answers `{ message }` because the issuer's response
     * cannot confirm the funds moved, so the naira arrives whenever the settlement webhook
     * does — minutes or hours later, with the customer having long since closed the screen.
     * They were told "we're processing it" and then nothing.
     *
     * `creditAlertEmailHtml` existed for exactly this and had never been called.
     *
     * Keyed on the withdrawal row id, which is claimed by the conditional UPDATE above — so
     * a redelivered settlement webhook takes the `alreadyConfirmed` branch and never reaches
     * here, and the key is a second guard behind that rather than the only one.
     */
    void emailWalletCredit({
      userId: result.row.userId,
      amountNgn: result.netNgn,
      description: `Withdrawal from ${result.row.currency} card ···${String(result.row.cardId).slice(-4)}`,
      newBalanceNgn: result.newWalletBalanceNgn,
      dedupeKey: `card-withdrawal:${result.row.id}`,
    });

    /*
     * ── AND A PUSH, WHICH THE DIALOG PROMISED AND NOTHING SENT ────────────────
     *
     * The withdrawal dialog says, in as many words, "You will receive a notification once the
     * transfer completes". Nothing sent one. This function fired an email and returned; there was no
     * `notifyUser` anywhere in this file, and `creditWallet` does not push either.
     *
     * So a customer whose withdrawal settled minutes after they closed the dialog had no way to learn
     * it except opening the app and checking their balance — which is exactly the "where is my money"
     * the thirty-minute-hold work was done to prevent, arrived at from the other direction.
     *
     * It matters less now that most withdrawals confirm inside the request and say so immediately,
     * and that is the reason to add it rather than a reason to skip it: what is left on this path is
     * the MINORITY that genuinely took a while, which is precisely the case where the customer has
     * stopped looking and needs telling.
     *
     * Keyed on the withdrawal row id, which the conditional UPDATE above has already claimed — so a
     * redelivered webhook takes the `alreadyConfirmed` branch and never reaches here, and `dedupeKey`
     * is a second guard behind that rather than the only one.
     *
     * `void`, after the credit has committed: a push queue must never be able to fail a settled
     * withdrawal or make the issuer redeliver a money event.
     */
    void notifyUser({
      userId: result.row.userId,
      title: "Card withdrawal completed",
      body:
        `${formatMoney(result.netNgn, "NGN")} has been credited to your PulsePay wallet from your card.`,
      type: "success",
      category: "MONEY",
      iconType: "wallet",
      channelId: "transactions",
      data: { url: "/(tabs)" },
      dedupeKey: `card-withdrawal-settled:${result.row.id}`,
    });

    const feeNgn = parseFloat(String(result.row.feeNgn ?? "0"));
    if (feeNgn > 0) {
      try {
        await storage.recordRevenue(
          "card_fx_spread",
          feeNgn,
          String(result.row.cardId),
          `USD card withdrawal FX fee — $${result.row.amount} at ₦${result.row.fxBaseRate} for user ${result.row.userId}`,
        );
      } catch {
        /* Best effort. */
      }
    }

    console.log(
      `[CardWithdraw] withdrawal ${result.row.id} confirmed — credited ₦${result.netNgn} to ` +
        `${result.row.userId}${args.providerRef ? ` (ref ${args.providerRef})` : ""}`,
    );
    return { ok: true, amountNgn: result.netNgn };
  } catch (err) {
    /*
     * The issuer has released the funds but we could not credit the wallet. The row stays
     * PENDING because the transaction rolled the claim back with it, so the reconciler
     * and a redelivered webhook will both try again — which is the correct outcome for a
     * transient database failure, and the reason the claim is inside the transaction
     * rather than before it.
     */
    console.error(
      `[CardWithdraw] CRITICAL: could not credit the wallet for confirmed withdrawal ` +
        `${args.withdrawalId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    recordProviderFailure("card-withdraw", "confirmWithdrawal", err);
    return { ok: false };
  }
}

/**
 * The issuer refused a pending withdrawal. Release the hold.
 *
 * Only ever called where the failure is definite. An indeterminate outcome goes to
 * `markNeedsReview` instead — see the module docblock.
 */
export async function failWithdrawal(args: {
  withdrawalId: number;
  reason: string;
}): Promise<boolean> {
  return releaseHold(args.withdrawalId, args.reason);
}

/**
 * Undo a withdrawal the issuer previously confirmed and has now reversed.
 *
 * A compensating entry, never an edit: the original confirmation stays exactly as it was
 * recorded, and this adds the movement that cancels it. The card gets its balance back and
 * the wallet is debited by the naira that was credited — at the ORIGINAL stored rate, so a
 * rate change between the credit and the reversal cannot leave the customer up or down.
 *
 * When the wallet can no longer cover it the reversal is still recorded and the shortfall
 * is escalated rather than silently written off or forced into an overdraft. There is
 * deliberately no automatic clawback from a future credit here: that is a real decision
 * about customer money and it needs an explicit policy rather than an inference from this
 * module.
 */
export async function reverseConfirmedWithdrawal(args: {
  withdrawalId: number;
  reason: string;
  providerRef?: string | null;
}): Promise<{ ok: boolean; shortfallNgn?: number }> {
  try {
    const reversed = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(cardWithdrawals)
        .set({
          status: "REVERSED",
          failureReason: args.reason.slice(0, 500),
          updatedAt: new Date(),
        })
        .where(
          and(eq(cardWithdrawals.id, args.withdrawalId), eq(cardWithdrawals.status, "CONFIRMED")),
        )
        .returning();
      if (!claimed) return { ok: true as const, claimed: null };

      const amount = parseFloat(String(claimed.amount));
      const netNgn = parseFloat(String(claimed.netNgn));

      // The card gets its value back.
      await tx
        .update(virtualCards)
        .set({
          balance: sql`${virtualCards.balance} + ${amount.toFixed(2)}::numeric`,
          updatedAt: new Date(),
        })
        .where(eq(virtualCards.cardId, claimed.cardId));

      await tx.insert(cardTransactions).values({
        cardId: claimed.cardId,
        userId: claimed.userId,
        amount: String(amount),
        currency: claimed.currency,
        type: "REVERSAL",
        status: "SUCCESS",
        description: `Withdrawal reversed by issuer — ${args.reason}`.slice(0, 255),
        providerRef: args.providerRef ?? claimed.providerRef,
      });

      return { ok: true, claimed, amount, netNgn };
    });

    if (!("claimed" in reversed) || !reversed.claimed) return { ok: true };
    const { claimed, netNgn } = reversed;

    /*
     * The naira is recovered through the obligation ledger, not by a best-effort debit
     * here.
     *
     * A reversal can land days after the credit, by which time the money may be spent. An
     * unguarded clawback would either fail silently — leaving PulsePay short with nothing
     * recording the debt — or need an overdraft nobody designed. So the reversal raises an
     * explicit, recoverable obligation: recovered in full now if the funds are there,
     * partially if not, and the remainder stays visible and recoverable against future
     * credits while the recovery restriction stops the balance walking away.
     *
     * Raised OUTSIDE the transaction above, and after it commits, because recovery takes
     * its own locks on the same wallet — the same reason `storage.creditWallet` defers its
     * recovery hook.
     */
    const obligation = await raiseAndRecoverObligation({
      userId: claimed.userId,
      source: "WITHDRAWAL_REVERSAL",
      sourceRef: String(claimed.id),
      /*
       * The masked PAN, for the same reason as the credit note above — and it matters more here.
       * This reason is shown to a customer who is being asked to give money BACK, and identifying
       * the card by a fragment of an internal database key ("6qzz") in that message invites exactly
       * the "which card is this, and did I authorise it?" reaction the credit note already caused.
       */
      reason: `Card withdrawal reversed by issuer — card ···${await statementLast4(claimed.cardId)}: ${args.reason}`,
      amountNgn: netNgn,
      amountUsd: parseFloat(String(claimed.amount)),
      // The rate the original credit used. Recovery honours it rather than today's rate,
      // so a provider's reversal cannot become an FX trade against the customer.
      fxBaseRate: claimed.fxBaseRate ? parseFloat(String(claimed.fxBaseRate)) : null,
      cardId: claimed.cardId,
      provider: claimed.provider,
      providerRef: args.providerRef ?? claimed.providerRef,
    });

    if (obligation.outstandingNgn > 0) {
      console.error(
        `[CardWithdraw] withdrawal ${claimed.id} reversed; ₦${obligation.recoveredNgn.toFixed(2)} ` +
          `recovered and ₦${obligation.outstandingNgn.toFixed(2)} outstanding as obligation ` +
          `#${obligation.obligationId}. ${claimed.userId} is under the recovery restriction.`,
      );
      recordProviderFailure("card-withdraw", "reverseConfirmedWithdrawal.outstanding", {
        message: `withdrawal ${claimed.id}: ₦${obligation.outstandingNgn} outstanding`,
      });
      return { ok: true, shortfallNgn: obligation.outstandingNgn };
    }

    console.warn(
      `[CardWithdraw] withdrawal ${claimed.id} reversed — ₦${netNgn} recovered in full and ` +
        `${claimed.currency} ${reversed.amount} returned to card ${claimed.cardId}`,
    );
    return { ok: true };
  } catch (err) {
    console.error(
      `[CardWithdraw] could not reverse withdrawal ${args.withdrawalId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false };
  }
}

// ── Correlation, for the webhook ─────────────────────────────────────────────

/**
 * The in-flight withdrawal the issuer created under this transaction id, if any.
 *
 * Not scoped by card, deliberately: the id is the issuer's own and a unique index makes it
 * unique per provider, so the card would be redundant. Leaving it out also means a
 * settlement whose card field disagreed with ours would still find the right withdrawal
 * rather than silently missing — the id is the stronger claim of the two.
 */
async function pendingWithdrawalByProviderTransaction(providerTransactionId: string) {
  const [row] = await db
    .select()
    .from(cardWithdrawals)
    .where(
      and(
        eq(cardWithdrawals.providerTransactionId, providerTransactionId),
        eq(cardWithdrawals.status, "PENDING"),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** The single in-flight withdrawal for a card, if there is one. */
export async function pendingWithdrawalForCard(cardId: string) {
  const [row] = await db
    .select()
    .from(cardWithdrawals)
    .where(and(eq(cardWithdrawals.cardId, cardId), eq(cardWithdrawals.status, "PENDING")))
    .orderBy(asc(cardWithdrawals.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * The oldest withdrawal on this card that has NOT resolved — pending or parked for review.
 *
 * ## Why this exists, and why `pendingWithdrawalForCard` was not enough
 *
 * Because a customer lost two dollars to a one-dollar withdrawal, and it was this file's fault.
 *
 * The hold IS the card debit: `withdrawFromCard` decrements `virtual_cards.balance` at authorisation
 * and there is no separate pending-balance column. Escalation to `NEEDS_REVIEW` deliberately KEEPS
 * that hold — silence from the issuer is not evidence the money stayed put, so releasing it could let
 * the same dollars be withdrawn twice.
 *
 * But the guard against starting a second withdrawal, and the partial unique index behind it, both
 * looked only at `status = 'PENDING'`. So the moment the 60-minute sweeper moved a stuck row to
 * `NEEDS_REVIEW`, the card was free to start another one — while the first one's dollars were still
 * held. A customer who retries because "it didn't go through" loses another dollar per attempt, with
 * no cap and no way to tell, because each attempt looks like the first.
 *
 * Reported as "I withdraw 1 dollar and 2 dollars was taken again". That was two unresolved holds,
 * not an issuer double-charge.
 *
 * So an unresolved withdrawal now blocks a new one. The cost is real and accepted: a card with a row
 * parked for review cannot withdraw again until it resolves. That is the correct trade — the
 * reconciler retries every 15 minutes and `NEEDS_REVIEW` is settleable, so the normal case clears
 * itself, and the abnormal case is one frozen dollar the customer can see rather than an unbounded
 * series of them they cannot.
 *
 * Deliberately NOT enforced by widening the unique index in the same change: a card that already has
 * both a `PENDING` and a `NEEDS_REVIEW` row — exactly the reported situation — would make
 * `CREATE UNIQUE INDEX` fail on live data, and a migration that cannot run is worse than one that is
 * narrower than its guard. The existing `PENDING`-only index still makes the genuine race
 * (two taps at once) impossible; this read closes the retry-minutes-later case, where there is no
 * race to lose.
 */
export async function unresolvedWithdrawalForCard(cardId: string) {
  const [row] = await db
    .select()
    .from(cardWithdrawals)
    .where(
      and(
        eq(cardWithdrawals.cardId, cardId),
        inArray(cardWithdrawals.status, [...SETTLEABLE_STATUSES]),
      ),
    )
    .orderBy(asc(cardWithdrawals.createdAt))
    .limit(1);
  return row ?? null;
}

/** Every unresolved withdrawal on a card, so an operator can see the total actually held. */
export async function unresolvedWithdrawalsForCard(cardId: string) {
  return db
    .select()
    .from(cardWithdrawals)
    .where(
      and(
        eq(cardWithdrawals.cardId, cardId),
        inArray(cardWithdrawals.status, [...SETTLEABLE_STATUSES]),
      ),
    )
    .orderBy(asc(cardWithdrawals.createdAt));
}

/** One withdrawal, by id — for the issuer-view diagnostic. */
export async function withdrawalById(id: number) {
  const [row] = await db.select().from(cardWithdrawals).where(eq(cardWithdrawals.id, id)).limit(1);
  return row ?? null;
}

/**
 * The confirmed withdrawal a provider reference belongs to, for a reversal.
 *
 * Keyed on the reference rather than the card, because a reversal arrives after the
 * withdrawal has been confirmed and there is no longer a pending row to match against.
 */
export async function findConfirmedWithdrawalByProviderRef(provider: string, providerRef: string) {
  const [row] = await db
    .select()
    .from(cardWithdrawals)
    .where(
      and(
        eq(cardWithdrawals.provider, provider),
        eq(cardWithdrawals.providerRef, providerRef),
        eq(cardWithdrawals.status, "CONFIRMED"),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** The outcome of trying to line a settling provider event up with a pending withdrawal. */
export type WithdrawalMatch =
  | { matched: true; row: NonNullable<Awaited<ReturnType<typeof pendingWithdrawalForCard>>>; providerFeeNgnEquivalent: number }
  | {
      matched: false;
      /**
       * `PROVIDER_TRANSACTION_MISMATCH` — the settling event named one issuer transaction and
       * the card's pending withdrawal was authorised under a different one. Distinct from
       * `NO_PENDING` because it means the opposite thing: there IS something pending, and
       * that is exactly why this settlement must not be applied to it.
       */
      reason: "NO_PENDING" | "AMOUNT_EXCEEDS_EXPECTED" | "PROVIDER_TRANSACTION_MISMATCH";
    };

/**
 * Match a settling provider event to the withdrawal it settles.
 *
 * ## What identifies the withdrawal
 *
 * The **issuer's transaction id**, when we have one. Swerv confirmed on 2026-08-31 that the
 * withdraw response carries `transaction.id` and that the settling `card.transaction`
 * webhook repeats it in `transaction_id`, so the two ends of one withdrawal can be joined
 * exactly. `providerTransactionId` is captured at authorisation for precisely this.
 *
 * When there is no id to match on, the fallback is the **event's category** and the
 * **card** — which is what this function did exclusively before Swerv answered. That path
 * is still reachable and still needed, for three reasons:
 *
 *   1. The withdrawal row and its hold are inserted BEFORE the issuer is called, so there
 *      is a window in which a row is PENDING with a null id. Swerv's webhook can win that
 *      race.
 *   2. Not every issuer returns an id.
 *   3. Rows authorised before this column existed have null forever.
 *
 * What makes card-plus-category sufficient as a fallback is that only one withdrawal per
 * card may be in flight at once, which a partial unique index enforces. The caller has
 * already established the category is `WITHDRAW`, which is what distinguishes a settlement
 * from ordinary card spend — an unrelated purchase is also a DEBIT of an arbitrary amount.
 *
 * ## Why an id mismatch is not silently ignored
 *
 * If the event names a transaction id, and the card's pending withdrawal has a DIFFERENT
 * id, that is not a miss to fall back from — it is a contradiction. Falling back to the
 * card match there would confirm one withdrawal using another's settlement. It refuses
 * instead.
 *
 * ## Why the amount is corroboration and not the key
 *
 * Swerv confirmed (2026-08-31) that withdrawn funds reach the business balance **net of
 * any configured withdrawal fee**. So the settling event's amount can legitimately be
 * SMALLER than the amount that left the card, and a strict equality check would reject
 * every real settlement the moment Swerv configures a withdrawal fee — leaving every
 * withdrawal to time out into `NEEDS_REVIEW`. That failure would be total and would look
 * like a Swerv outage rather than an arithmetic assumption.
 *
 * So the amount is read as evidence, and the two directions are treated differently:
 *
 *   · reported ≤ expected — consistent with a provider fee deducted en route. Confirmed,
 *     and the shortfall is recorded as the provider's fee so the spread is reconcilable.
 *   · reported > expected — inexplicable. More money came back than left the card, which
 *     means this event is not what we think it is. NOT confirmed; it escalates instead.
 *
 * The customer is paid the quote locked against what left THEIR card, in both cases.
 * Swerv's withdrawal fee is our cost of doing business, exactly like their decline fee.
 */
export async function matchPendingWithdrawal(args: {
  cardId: string;
  amount: number;
  /**
   * The issuer's transaction id from the settling event, when it carried one.
   *
   * For Swerv this is `card.transaction`'s `transaction_id`, which they confirmed matches
   * the `transaction.id` returned by the withdraw call.
   */
  providerTransactionId?: string | null;
  /** Rounding tolerance in the card's currency. */
  tolerance?: number;
}): Promise<WithdrawalMatch> {
  const eventTxnId = args.providerTransactionId?.trim() || null;

  /*
   * Exact match first. Scoped to PENDING so a redelivered settlement cannot re-confirm an
   * already-confirmed withdrawal — `confirmWithdrawal`'s conditional UPDATE is the real
   * guard there, but there is no reason to hand it a row it will refuse.
   */
  let row = eventTxnId ? await pendingWithdrawalByProviderTransaction(eventTxnId) : null;

  if (!row) {
    const byCard = await pendingWithdrawalForCard(args.cardId);
    if (!byCard) return { matched: false, reason: "NO_PENDING" };

    /*
     * The card has a pending withdrawal, and it names a DIFFERENT issuer transaction than
     * the one settling. These cannot be the same movement.
     *
     * Refusing rather than falling back is the whole point of capturing the id. The
     * card-and-amount fallback exists for when we know nothing; it must not be used to
     * override something we do know. Confirming here would credit this withdrawal's quote
     * against a settlement that belongs to another transaction.
     */
    if (eventTxnId && byCard.providerTransactionId && byCard.providerTransactionId !== eventTxnId) {
      console.error(
        `[CardWithdraw] a WITHDRAW settlement for card ${args.cardId} named issuer ` +
          `transaction ${eventTxnId}, but the pending withdrawal ${byCard.id} on that card was ` +
          `authorised as ${byCard.providerTransactionId}. Refusing to confirm one withdrawal ` +
          `with another's settlement.`,
      );
      return { matched: false, reason: "PROVIDER_TRANSACTION_MISMATCH" };
    }
    row = byCard;
  }

  const verdict = settlementAmountVerdict({
    expected: parseFloat(String(row.amount)),
    reported: args.amount,
    tolerance: args.tolerance,
  });

  if (!verdict.consistent) {
    console.error(
      `[CardWithdraw] a WITHDRAW settlement for card ${args.cardId} reported ${verdict.reported} ` +
        `but the pending withdrawal only took ${verdict.expected} from the card. More cannot come ` +
        `back than went out — not confirming, leaving withdrawal ${row.id} for review.`,
    );
    return { matched: false, reason: "AMOUNT_EXCEEDS_EXPECTED" };
  }

  if (verdict.providerFee > (args.tolerance ?? 0.01)) {
    console.log(
      `[CardWithdraw] withdrawal ${row.id}: card was debited ${verdict.expected} and the provider ` +
        `settled ${verdict.reported} — a provider withdrawal fee of ${verdict.providerFee}. The ` +
        `customer is paid the quote for ${verdict.expected}, as authorised.`,
    );
  }
  return { matched: true, row, providerFeeNgnEquivalent: verdict.providerFee };
}

/**
 * The settlement-amount rule now lives in `./issuerLedgerMatch`, and is re-exported here.
 *
 * It moved because it is pure arithmetic that two paths depend on, and this module imports `../db` —
 * which throws at import time without `DATABASE_URL`. That made a money rule untestable without
 * standing up Postgres, and it kept company with the ledger-matching decision that has the same
 * property. Re-exported rather than relocated in name, so every existing importer and call site is
 * unaffected.
 */
export { settlementAmountVerdict } from "./issuerLedgerMatch";

// ── Reconciliation ───────────────────────────────────────────────────────────

/**
 * How long a withdrawal may stay pending before it is escalated.
 *
 * Not a release: the sweeper never decides on its own that a withdrawal failed, because it
 * cannot know that and the cost of being wrong is money created or destroyed. It moves the
 * row to `NEEDS_REVIEW` so it stops looking like something still expected to settle, and
 * so it appears in the operator's queue.
 */
export const PENDING_WITHDRAWAL_REVIEW_AFTER_MINUTES = 60;

/** Escalate withdrawals the issuer never confirmed. Returns the rows escalated. */
export async function sweepStalePendingWithdrawals(): Promise<number[]> {
  const cutoff = new Date(Date.now() - PENDING_WITHDRAWAL_REVIEW_AFTER_MINUTES * 60_000);
  const stale = await db
    .update(cardWithdrawals)
    .set({
      status: "NEEDS_REVIEW",
      failureReason: `No issuer confirmation within ${PENDING_WITHDRAWAL_REVIEW_AFTER_MINUTES} minutes`,
      updatedAt: new Date(),
    })
    .where(and(eq(cardWithdrawals.status, "PENDING"), lt(cardWithdrawals.createdAt, cutoff)))
    .returning({ id: cardWithdrawals.id, cardId: cardWithdrawals.cardId });

  for (const row of stale) {
    console.error(
      `[CardWithdraw] withdrawal ${row.id} on card ${row.cardId} was never confirmed by the ` +
        `issuer and needs review. The card hold is deliberately retained.`,
    );
  }
  return stale.map((r) => r.id);
}

/** Withdrawals an operator needs to look at. */
export async function withdrawalsNeedingReview(limit = 100) {
  return db
    .select()
    .from(cardWithdrawals)
    .where(eq(cardWithdrawals.status, "NEEDS_REVIEW"))
    .orderBy(asc(cardWithdrawals.createdAt))
    .limit(limit);
}

// ── Internals ────────────────────────────────────────────────────────────────

/**
 * Put the card balance back and mark the withdrawal failed, atomically.
 *
 * The conditional claim is what makes this safe to call from more than one place: a
 * webhook-reported failure, a synchronous refusal and a reconciler that polled the issuer's ledger
 * release the hold once between them.
 *
 * `NEEDS_REVIEW` is claimable for the same reason it is claimable in `confirmWithdrawal` — an escalated
 * row is one we have no answer for yet, so learning that the issuer refused it must be actionable.
 * Before this, a parked row could never have its hold released either, so the dollars sat frozen on
 * the card as well as absent from the wallet.
 */
async function releaseHold(withdrawalId: number, reason: string): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(cardWithdrawals)
        .set({
          status: "FAILED",
          failureReason: reason.slice(0, 500),
          failedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(cardWithdrawals.id, withdrawalId),
            inArray(cardWithdrawals.status, [...SETTLEABLE_STATUSES]),
          ),
        )
        .returning();
      if (!claimed) return true; // Already resolved; nothing to release.

      const amount = parseFloat(String(claimed.amount));
      await tx
        .update(virtualCards)
        .set({
          balance: sql`${virtualCards.balance} + ${amount.toFixed(2)}::numeric`,
          updatedAt: new Date(),
        })
        .where(eq(virtualCards.cardId, claimed.cardId));

      if (claimed.cardTransactionId !== null) {
        await tx
          .update(cardTransactions)
          .set({ status: "FAILED", description: `Withdrawal failed — ${reason}`.slice(0, 255) })
          .where(eq(cardTransactions.id, claimed.cardTransactionId));
      }
      return true;
    });
  } catch (err) {
    console.error(
      `[CardWithdraw] could not release the hold for withdrawal ${withdrawalId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    recordProviderFailure("card-withdraw", "releaseHold", err);
    return false;
  }
}

/** Park a withdrawal we cannot resolve. The hold stays. */
async function markNeedsReview(withdrawalId: number, reason: string): Promise<void> {
  try {
    await db
      .update(cardWithdrawals)
      .set({
        status: "NEEDS_REVIEW",
        failureReason: reason.slice(0, 500),
        updatedAt: new Date(),
      })
      .where(and(eq(cardWithdrawals.id, withdrawalId), eq(cardWithdrawals.status, "PENDING")));
  } catch (err) {
    console.error(
      `[CardWithdraw] could not park withdrawal ${withdrawalId} for review: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Store the issuer's identifiers for an authorised withdrawal.
 *
 * ## Why this never throws
 *
 * By the time it runs, the card has been debited and the issuer has accepted the
 * instruction. The money has moved. Failing the customer's request at this point — over a
 * bookkeeping column — would be reporting a failure for a withdrawal that actually
 * succeeded, which is the worst of both outcomes: they would likely retry.
 *
 * So a failure here degrades rather than aborts. `provider_transaction_id` stays null, and
 * `matchPendingWithdrawal` falls back to the card-and-amount match that was the only
 * mechanism before this column existed. The withdrawal still settles.
 *
 * ## Why a unique violation is treated as serious but still not fatal
 *
 * A 23505 on `card_withdrawals_provider_txn_idx` means the issuer returned a transaction id
 * it had already given to a different withdrawal. That is a provider-side integrity problem
 * and exactly the kind that loses money, so it is logged loudly and recorded as a provider
 * failure. It is not fatal because the index has already done the protective work: the id is
 * not stored twice, so no settlement can be matched to the wrong row.
 */
async function recordAuthorisationReceipt(
  withdrawalId: number,
  outcome: cardAdapter.CardWithdrawalOutcome,
): Promise<void> {
  // Nothing to store. Common and expected: NGN cards make no provider call, and some issuers
  // returns no id.
  if (!outcome.providerTransactionId && !outcome.providerRef) return;

  try {
    await db
      .update(cardWithdrawals)
      .set({
        providerTransactionId: outcome.providerTransactionId,
        providerAuthReference: outcome.providerRef,
        updatedAt: new Date(),
      })
      .where(eq(cardWithdrawals.id, withdrawalId));
  } catch (err) {
    if (isUniqueViolation(err)) {
      console.error(
        `[CardWithdraw] CRITICAL: the issuer returned transaction id ` +
          `${outcome.providerTransactionId} for withdrawal ${withdrawalId}, but that id is ` +
          `already recorded against a different withdrawal. Not stored — the settlement for ` +
          `this withdrawal will be matched by card and amount instead. This needs a human: ` +
          `one issuer transaction cannot belong to two withdrawals.`,
      );
      recordProviderFailure("card-withdraw", "recordAuthorisationReceipt.duplicateTxnId", {
        message: `withdrawal ${withdrawalId}: duplicate provider transaction id`,
      });
      return;
    }
    console.error(
      `[CardWithdraw] could not record the issuer receipt for withdrawal ${withdrawalId}: ` +
        `${err instanceof Error ? err.message : String(err)}. Settlement will fall back to ` +
        `matching by card and amount.`,
    );
  }
}

/** Drizzle wraps driver errors, so the pg code is on the cause rather than the error. */
function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
  return code === "23505" || causeCode === "23505";
}


/**
 * The last four digits a customer would recognise for a card, for use in statement text.
 *
 * ## Why this is a function rather than an inline expression
 *
 * Because it was an inline expression twice, and both were wrong in the same way:
 * `claimed.cardId.slice(-4)` returns the tail of the INTERNAL identifier, so
 * `card_19LrkAY4mmCYwPAJ6qzz` printed as "6qzz" on a bank statement. Card funding, built in a
 * different file, used the masked PAN and printed "6637" for the same card — so a customer's
 * transaction list read:
 *
 *     Fund USD card ···6637 — $1.41 at ₦1421.00/$
 *     Withdraw from USD card ···6qzz
 *
 * That was reported twice as money being taken from somewhere unexpected. The ledgers reconciled to
 * the cent against the issuer both times; what was wrong was the statement.
 *
 * One function now, so a third statement string cannot reintroduce it, and so the fallback rule lives
 * in one place: the internal id is used ONLY when no masked number was ever stored, because an empty
 * label ("card ···") is worse than an odd one.
 *
 * Takes an optional transaction handle so it can run inside `confirmWithdrawal`'s claim without
 * opening a second connection — the reversal path calls it outside one.
 */
async function statementLast4(
  cardId: string,
  /*
   * Typed structurally — only `select` is used. A `typeof db` annotation does not accept a
   * transaction handle: Drizzle's `PgTransaction` deliberately lacks `$client`, so naming the
   * concrete type would force a cast at the one call site that has a real transaction.
   */
  tx?: { select: typeof db.select },
): Promise<string> {
  const runner = tx ?? db;
  const [row] = await runner
    .select({ maskedNumber: virtualCards.maskedNumber })
    .from(virtualCards)
    .where(eq(virtualCards.cardId, cardId))
    .limit(1);
  const digits = (row?.maskedNumber ?? "").replace(/\D/g, "").slice(-4);
  return digits || cardId.slice(-4);
}
