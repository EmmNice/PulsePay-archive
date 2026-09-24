import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { cardTransactions, cardWithdrawals, transactions, virtualCards, wallets } from "@workspace/db";

import * as cardAdapter from "../card_provider_adapter";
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
      withdrawalId: number;
      pending: boolean;
      amountNgn: number;
      fx?: cardFx.UsdToNgnQuote;
    }
  | { ok: false; failure: WithdrawFailure };

export const SETTLEABLE_STATUSES = ["PENDING", "NEEDS_REVIEW"] as const;

export function isSettleable(status: string | null | undefined): boolean {
  return !!status && (SETTLEABLE_STATUSES as readonly string[]).includes(status);
}

export type WithdrawalStatus =
  | "PENDING"
  | "CONFIRMED"
  | "FAILED"
  | "REVERSED"
  | "NEEDS_REVIEW";

function isIndeterminate(err: unknown): boolean {
  const name = (err as { name?: string })?.name ?? "";
  if (name === "AbortError" || name === "TimeoutError") return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /timeout|timed out|aborted|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(
    message,
  );
}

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

export async function withdrawFromCard(params: {
  userId: string;
  cardId: string;
  amount: number;
  declaredCurrency?: "USD" | "NGN";
}): Promise<WithdrawResult> {
  const { userId, cardId, amount, declaredCurrency } = params;

  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      ok: false,
      failure: { code: "INVALID_AMOUNT", message: "Enter an amount greater than zero." },
    };
  }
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

  const inFlight = await unresolvedWithdrawalForCard(cardId);
  if (inFlight) {
    return {
      ok: false,
      failure: {
        code: "WITHDRAWAL_ALREADY_PENDING",
        message:
          inFlight.status === "PENDING"
            ? "A withdrawal from this card is still being confirmed. Wait for it to complete before starting another."
            :
              `An earlier withdrawal of ${inFlight.currency} ${inFlight.amount} from this card has not ` +
              `settled yet. Those funds are still held on the card — they will either reach your wallet ` +
              `or be returned to the card once the issuer answers, and we re-check every 15 minutes. ` +
              `You can start another withdrawal once it resolves.`,
      },
    };
  }

  const fxConfig = await cardFx.getFxConfig(db);
  const quote =
    currency === "USD"
      ? cardFx.quoteUsdToNgn(fxConfig, amount)
      : nonCrossingQuote(amount, fxConfig.baseRate);

  if (!(quote.amountNgn > 0)) {
    return {
      ok: false,
      failure: {
        code: "PROCEEDS_TOO_SMALL",
        message: "This amount is too small to withdraw — the conversion fee would consume it.",
      },
    };
  }

  let authorised: { card: typeof virtualCards.$inferSelect; cardTxnId: number | null; withdrawalId: number } | null;
  try {
    authorised = await db.transaction(async (tx) => {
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

  let outcome: cardAdapter.CardWithdrawalOutcome;
  try {
    outcome = await cardAdapter.withdrawFromCard({
      cardId,
      currency,
      amount,
      issuedBy: (card as { provider?: string | null }).provider ?? null,
    });
  } catch (issuerErr: any) {
    if (isIndeterminate(issuerErr)) {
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

  await recordAuthorisationReceipt(withdrawalId, outcome);

  if (outcome.settlement !== "CONFIRMED") {
    const settledNow = await confirmWithdrawalFromLedger({
      withdrawalId,
      cardId,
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

export let WITHDRAW_CONFIRM_DELAYS_MS: readonly number[] = [600, 1100, 1800];

export function __setWithdrawConfirmDelays(delays: readonly number[]): void {
  WITHDRAW_CONFIRM_DELAYS_MS = delays;
}

async function confirmWithdrawalFromLedger(args: {
  withdrawalId: number;
  cardId: string;
  currency: "USD" | "NGN";
  provider: string | null;
  amount: number;
  providerTransactionId: string | null;
  providerAuthReference: string | null;
}): Promise<{ providerRef: string } | null> {
  if (!args.providerTransactionId && !args.providerAuthReference) return null;

  const authorisedAt = new Date();
  for (const waitMs of WITHDRAW_CONFIRM_DELAYS_MS) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));

    let ledger: Awaited<ReturnType<typeof cardAdapter.getCardTransactions>>;
    try {
      ledger = await cardAdapter.getCardTransactions(args.cardId, args.currency, args.provider);
    } catch {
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

    if (!analysis.match || analysis.matchedBy !== "id") continue;

    const entry = analysis.match as { status?: string; category?: string | null; amount?: number };
    const status = String(entry.status ?? "").trim().toUpperCase();
    if (status !== "SUCCESS") continue;

    if (!isSwervWithdrawalCategory(entry.category)) continue;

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

export async function confirmWithdrawal(args: {
  withdrawalId: number;
  providerRef?: string | null;
  providerSettledAmount?: number | null;
}): Promise<{ ok: boolean; alreadyConfirmed?: boolean; amountNgn?: number }> {
  try {
    const [target] = await db
      .select({ userId: cardWithdrawals.userId, status: cardWithdrawals.status })
      .from(cardWithdrawals)
      .where(eq(cardWithdrawals.id, args.withdrawalId));
    if (!target) return { ok: true, alreadyConfirmed: true };
    if (!isSettleable(target.status)) return { ok: true, alreadyConfirmed: true };

    let wallet = await storage.getWallet(target.userId);
    if (!wallet) wallet = await storage.createWallet(target.userId);
    const walletId = wallet.id;

    const result = await db.transaction(async (tx) => {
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

      const cardLabel = await statementLast4(claimed.cardId, tx);

      const credited = await storage.creditWallet(
        walletId,
        netNgn,
        `Withdraw from ${claimed.currency} card ···${cardLabel}`,
        "card_withdrawal",
        { tx, gatewayReference: args.providerRef ?? undefined },
      );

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

      return {
        claimed: true as const,
        row: claimed,
        netNgn,
        newWalletBalanceNgn: parseFloat(String(credited.wallet.balance)),
      };
    });

    if (!result.claimed) return { ok: true, alreadyConfirmed: true };

    void emailWalletCredit({
      userId: result.row.userId,
      amountNgn: result.netNgn,
      description: `Withdrawal from ${result.row.currency} card ···${String(result.row.cardId).slice(-4)}`,
      newBalanceNgn: result.newWalletBalanceNgn,
      dedupeKey: `card-withdrawal:${result.row.id}`,
    });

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
      }
    }

    console.log(
      `[CardWithdraw] withdrawal ${result.row.id} confirmed — credited ₦${result.netNgn} to ` +
        `${result.row.userId}${args.providerRef ? ` (ref ${args.providerRef})` : ""}`,
    );
    return { ok: true, amountNgn: result.netNgn };
  } catch (err) {
    console.error(
      `[CardWithdraw] CRITICAL: could not credit the wallet for confirmed withdrawal ` +
        `${args.withdrawalId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    recordProviderFailure("card-withdraw", "confirmWithdrawal", err);
    return { ok: false };
  }
}

export async function failWithdrawal(args: {
  withdrawalId: number;
  reason: string;
}): Promise<boolean> {
  return releaseHold(args.withdrawalId, args.reason);
}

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

    const obligation = await raiseAndRecoverObligation({
      userId: claimed.userId,
      source: "WITHDRAWAL_REVERSAL",
      sourceRef: String(claimed.id),
      reason: `Card withdrawal reversed by issuer — card ···${await statementLast4(claimed.cardId)}: ${args.reason}`,
      amountNgn: netNgn,
      amountUsd: parseFloat(String(claimed.amount)),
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

export async function pendingWithdrawalForCard(cardId: string) {
  const [row] = await db
    .select()
    .from(cardWithdrawals)
    .where(and(eq(cardWithdrawals.cardId, cardId), eq(cardWithdrawals.status, "PENDING")))
    .orderBy(asc(cardWithdrawals.createdAt))
    .limit(1);
  return row ?? null;
}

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

export async function withdrawalById(id: number) {
  const [row] = await db.select().from(cardWithdrawals).where(eq(cardWithdrawals.id, id)).limit(1);
  return row ?? null;
}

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

export type WithdrawalMatch =
  | { matched: true; row: NonNullable<Awaited<ReturnType<typeof pendingWithdrawalForCard>>>; providerFeeNgnEquivalent: number }
  | {
      matched: false;
      reason: "NO_PENDING" | "AMOUNT_EXCEEDS_EXPECTED" | "PROVIDER_TRANSACTION_MISMATCH";
    };

export async function matchPendingWithdrawal(args: {
  cardId: string;
  amount: number;
  providerTransactionId?: string | null;
  tolerance?: number;
}): Promise<WithdrawalMatch> {
  const eventTxnId = args.providerTransactionId?.trim() || null;

  let row = eventTxnId ? await pendingWithdrawalByProviderTransaction(eventTxnId) : null;

  if (!row) {
    const byCard = await pendingWithdrawalForCard(args.cardId);
    if (!byCard) return { matched: false, reason: "NO_PENDING" };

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

export { settlementAmountVerdict } from "./issuerLedgerMatch";

export const PENDING_WITHDRAWAL_REVIEW_AFTER_MINUTES = 60;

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

export async function withdrawalsNeedingReview(limit = 100) {
  return db
    .select()
    .from(cardWithdrawals)
    .where(eq(cardWithdrawals.status, "NEEDS_REVIEW"))
    .orderBy(asc(cardWithdrawals.createdAt))
    .limit(limit);
}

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
      if (!claimed) return true;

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

async function recordAuthorisationReceipt(
  withdrawalId: number,
  outcome: cardAdapter.CardWithdrawalOutcome,
): Promise<void> {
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

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
  return code === "23505" || causeCode === "23505";
}

async function statementLast4(
  cardId: string,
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
