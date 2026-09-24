import { and, eq, isNull, sql } from "drizzle-orm";
import { cardFailures, transactions, virtualCards, wallets } from "@workspace/db";
import { db } from "../db";
import { runningBalance } from "../money";
import * as lifecycle from "./lifecycle";
import { emailCardUnfrozen } from "./emails";

const CLEARABLE_BY_PAYMENT: readonly string[] = ["NSF", "REPEATED_FAILED_TRANSACTIONS"];

export interface RecoveryResult {
  recoveredNgn: number;
  remainingNgn: number;
  settledCount: number;
  restoredCardIds: string[];
}

const EMPTY: RecoveryResult = {
  recoveredNgn: 0,
  remainingNgn: 0,
  settledCount: 0,
  restoredCardIds: [],
};

export async function recoverOutstandingCardFees(userId: string): Promise<RecoveryResult> {
  try {
    const owed = await db
      .select()
      .from(cardFailures)
      .where(
        and(
          eq(cardFailures.userId, userId),
          isNull(cardFailures.recoveredAt),
          sql`${cardFailures.outstandingFeeNgn} > 0`,
        ),
      )
      .orderBy(cardFailures.createdAt);

    if (owed.length === 0) {
      const restored = await restoreCardsWhereDebtCleared(userId);
      return { ...EMPTY, restoredCardIds: restored };
    }

    let recovered = 0;
    let settled = 0;

    for (const row of owed) {
      const amountNgn = parseFloat(String(row.outstandingFeeNgn ?? "0"));
      if (!(amountNgn > 0)) continue;

      const took = await recoverOne({
        userId,
        failureId: row.id,
        cardId: row.cardId,
        amountNgn,
      });
      if (!took) break;
      recovered += amountNgn;
      settled += 1;
    }

    const remaining = await outstandingTotal(userId);
    const restoredCardIds = remaining === 0 ? await restoreCardsWhereDebtCleared(userId) : [];

    if (recovered > 0) {
      console.log(
        `[CardFeeRecovery] recovered ₦${recovered.toFixed(2)} across ${settled} row(s) for ` +
          `${userId}; ₦${remaining.toFixed(2)} still owed; restored ${restoredCardIds.length} card(s)`,
      );
    }

    return {
      recoveredNgn: recovered,
      remainingNgn: remaining,
      settledCount: settled,
      restoredCardIds,
    };
  } catch (err) {
    console.error(
      `[CardFeeRecovery] recovery failed for ${userId}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    return EMPTY;
  }
}

async function recoverOne(args: {
  userId: string;
  failureId: number;
  cardId: string;
  amountNgn: number;
}): Promise<boolean> {
  const { userId, failureId, cardId, amountNgn } = args;

  return db.transaction(async (tx) => {
    const claimed = await tx
      .update(cardFailures)
      .set({ recoveredAt: new Date() })
      .where(and(eq(cardFailures.id, failureId), isNull(cardFailures.recoveredAt)))
      .returning({ id: cardFailures.id });
    if (claimed.length === 0) return false;

    const [wallet] = await tx
      .select({ id: wallets.id })
      .from(wallets)
      .where(eq(wallets.userId, userId));
    if (!wallet) throw new Error("wallet not found");

    const [debited] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} - ${amountNgn.toFixed(2)}::numeric` })
      .where(
        sql`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${amountNgn.toFixed(2)}::numeric`,
      )
      .returning();

    if (!debited) {
      throw new RecoveryInsufficientFunds();
    }

    await tx.insert(transactions).values({
      fromWalletId: wallet.id,
      toWalletId: null,
      amount: amountNgn.toFixed(2),
      type: "card_fee_recovery",
      status: "completed",
      note: `Outstanding card fee recovered — card ···${cardId.slice(-4)}`,
      ...runningBalance(debited.balance, amountNgn.toFixed(2), "DEBIT"),
    });

    return true;
  }).catch((err) => {
    if (err instanceof RecoveryInsufficientFunds) return false;
    throw err;
  });
}

class RecoveryInsufficientFunds extends Error {
  constructor() {
    super("insufficient funds for recovery");
    this.name = "RecoveryInsufficientFunds";
  }
}

async function outstandingTotal(userId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`COALESCE(SUM(${cardFailures.outstandingFeeNgn}), 0)` })
    .from(cardFailures)
    .where(and(eq(cardFailures.userId, userId), isNull(cardFailures.recoveredAt)));
  return parseFloat(rows[0]?.total ?? "0") || 0;
}

async function restoreCardsWhereDebtCleared(userId: string): Promise<string[]> {
  const frozen = await db
    .select({
      cardId: virtualCards.cardId,
      freezeReason: virtualCards.freezeReason,
      nsfDay: virtualCards.nsfDay,
      frozenAt: virtualCards.frozenAt,
    })
    .from(virtualCards)
    .where(and(eq(virtualCards.userId, userId), eq(virtualCards.status, "frozen")));

  const restored: string[] = [];

  for (const card of frozen) {
    const reason = card.freezeReason ?? "";

    if (!CLEARABLE_BY_PAYMENT.includes(reason)) {
      if (reason) {
        console.log(
          `[CardFeeRecovery] leaving ${card.cardId} frozen — reason ${reason} is not ` +
            `cleared by payment`,
        );
      }
      continue;
    }

    try {
      await lifecycle.transition({
        cardId: card.cardId,
        action: "UNFREEZE",
        actorType: "SYSTEM",
        actorId: "CARD_FEE_RECOVERY",
        overridePolicy: true,
      });
      if ((card.nsfDay ?? 0) > 0) {
        await db
          .update(virtualCards)
          .set({ nsfDay: 0, updatedAt: new Date() })
          .where(eq(virtualCards.cardId, card.cardId));
      }
      restored.push(card.cardId);
      console.log(`[CardFeeRecovery] restored ${card.cardId} after arrears were settled`);

      await emailCardUnfrozen({
        userId,
        cardId: card.cardId,
        episodeKey: `frozen-at-${card.frozenAt?.getTime() ?? "unknown"}`,
        automatic: true,
      }).catch(() => {});
    } catch (err) {
      console.error(
        `[CardFeeRecovery] could not restore ${card.cardId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return restored;
}

export function isCustomerFundingType(type: string | null | undefined): boolean {
  return type === "funding" || type === "card_funding" || type === "credit" || type === "topup";
}
