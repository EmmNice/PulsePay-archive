import { and, eq, sql } from "drizzle-orm";
import { cardTransactions, transactions, wallets } from "@workspace/db";

import { db } from "../db";
import { runningBalance } from "../money";
import { storage } from "../storage";
import * as cardFx from "./fx";

export type ReversalFailure =
  | { code: "NOT_FOUND" }
  | { code: "ALREADY_REVERSAL" }
  | { code: "NOT_REVERSIBLE" }
  | { code: "ALREADY_REVERSED" };

export type ReversalResult =
  | { ok: true; amountNgn: number; userId: string }
  | { ok: false; failure: ReversalFailure };

export async function reverseCardTransaction(params: {
  txId: number;
  adminId: string;
  reason: string;
}): Promise<ReversalResult> {
  const { txId, adminId, reason } = params;

  const [tx] = await db.select().from(cardTransactions).where(eq(cardTransactions.id, txId));
  if (!tx) return { ok: false, failure: { code: "NOT_FOUND" } };
  if (tx.type === "REVERSAL") return { ok: false, failure: { code: "ALREADY_REVERSAL" } };
  if (tx.type !== "DEBIT" && tx.type !== "FEE") return { ok: false, failure: { code: "NOT_REVERSIBLE" } };
  if (tx.reversedAt) return { ok: false, failure: { code: "ALREADY_REVERSED" } };

  const historicalRate = tx.fxBaseRate ? parseFloat(tx.fxBaseRate) : null;
  const reversalRate = historicalRate ?? (await cardFx.getFxConfig(db)).baseRate;
  const amountNgn =
    tx.currency === "USD"
      ? parseFloat((parseFloat(tx.amount) * reversalRate).toFixed(2))
      : parseFloat(tx.amount);

  let wallet = await storage.getWallet(tx.userId);
  if (!wallet) wallet = await storage.createWallet(tx.userId);

  const claimed = await db.transaction(async (dtx) => {
    const [claim] = await dtx
      .update(cardTransactions)
      .set({ reversedAt: new Date(), reversedBy: adminId })
      .where(and(eq(cardTransactions.id, txId), sql`${cardTransactions.reversedAt} IS NULL`))
      .returning({ id: cardTransactions.id });
    if (!claim) return false;

    await dtx.execute(sql`SELECT id FROM wallets WHERE id = ${wallet!.id} FOR UPDATE`);
    const [updatedWallet] = await dtx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} + ${amountNgn.toFixed(2)}::numeric` })
      .where(eq(wallets.id, wallet!.id))
      .returning();
    if (!updatedWallet) throw new Error("Wallet not found");

    await dtx.insert(transactions).values({
      fromWalletId: null,
      toWalletId: wallet!.id,
      amount: amountNgn.toFixed(2),
      type: "reversal",
      status: "completed",
      note: `Manual reversal: ${reason}`,
      ...runningBalance(updatedWallet.balance, amountNgn.toFixed(2), "CREDIT"),
    });

    await dtx.insert(cardTransactions).values({
      cardId: tx.cardId,
      userId: tx.userId,
      amount: tx.amount,
      currency: tx.currency,
      type: "REVERSAL",
      status: "SUCCESS",
      description: `Reversal of tx #${tx.id}: ${reason}`,
      providerRef: tx.providerRef,
    });

    return true;
  });

  if (!claimed) return { ok: false, failure: { code: "ALREADY_REVERSED" } };
  return { ok: true, amountNgn, userId: tx.userId };
}
