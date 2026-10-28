import { eq, sql } from "drizzle-orm";
import { platformRevenue, transactions, wallets } from "@workspace/db";
import { db } from "../db";
import { assertSpendWithinLimits, balanceCapForWallet } from "../limits";
import { addKobo, koboToNumber, runningBalance, toKobo } from "../money";
import { applyP2PTransferFee, P2P_FEE_TRANSACTION_TYPE } from "../pricing";

/**
 * The money movement of a PulsePay-to-PulsePay transfer, shared by the transfer route and the
 * scheduled-transfer runner so both apply exactly the same rules.
 *
 * Runs inside the caller's transaction. In order:
 *  1. assertSpendWithinLimits: tier, daily, velocity, transfer hold, lock and PND checks, under the
 *     per-customer spend lock.
 *  2. The PulsePay transfer fee, decided after that lock so the free allowance cannot be raced.
 *  3. A conditional debit (balance must cover amount + fee), then the recipient credit, refused if
 *     it would take them past their balance cap.
 *  4. The ledger rows, and a fee row plus platform revenue when there is a fee.
 *
 * Throws LimitExceededError, an "Insufficient balance…" Error, or Error("RECIPIENT_CAP_EXCEEDED").
 * Callers map those to their own responses.
 */
export interface InternalTransferInput {
  senderId: string;
  senderWalletId: number;
  recipientWalletId: number;
  /** Naira, already validated (≥ ₦10, at most two decimal places). */
  amount: number;
  note?: string | null;
}

export interface InternalTransferResult {
  senderNewBalance: number;
  recipientNewBalance: number;
  reference: string;
  transactionId: number | null;
  fee: number;
  total: number;
  quote: Awaited<ReturnType<typeof applyP2PTransferFee>>;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function performInternalTransferTx(
  tx: Tx,
  input: InternalTransferInput,
): Promise<InternalTransferResult> {
  const { senderId, senderWalletId, recipientWalletId, amount: parsed, note } = input;

  await assertSpendWithinLimits(tx, {
    userId: senderId,
    walletId: senderWalletId,
    amount: parsed,
  });

  const quote = await applyP2PTransferFee(senderWalletId, tx);
  const fee = quote.fee;
  const total = koboToNumber(addKobo(toKobo(parsed), toKobo(fee)));

  const [senderUpdated] = await tx
    .update(wallets)
    .set({ balance: sql`${wallets.balance} - ${total.toFixed(2)}::numeric` })
    .where(sql`${wallets.id} = ${senderWalletId} AND ${wallets.balance} >= ${total.toFixed(2)}::numeric`)
    .returning();
  if (!senderUpdated) {
    const [existing] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq(wallets.id, senderWalletId));
    throw new Error(
      fee > 0
        ? `Insufficient balance. This transfer needs ₦${total.toLocaleString()} (amount + ₦${fee.toLocaleString()} PulsePay fee). Available: ₦${parseFloat(existing?.balance || "0").toLocaleString()}`
        : `Insufficient balance. Available: ₦${parseFloat(existing?.balance || "0").toLocaleString()}`,
    );
  }
  const senderNewBalance = parseFloat(senderUpdated.balance);
  // The sender's balance after the transfer leg and before the fee leg.
  const afterTransferLeg = koboToNumber(addKobo(toKobo(senderUpdated.balance), toKobo(fee))).toFixed(2);

  const recipientCap = await balanceCapForWallet(tx, recipientWalletId);
  const [recipientUpdated] = await tx
    .update(wallets)
    .set({ balance: sql`${wallets.balance} + ${parsed.toFixed(2)}::numeric` })
    .where(
      recipientCap === undefined
        ? sql`${wallets.id} = ${recipientWalletId}`
        : sql`${wallets.id} = ${recipientWalletId} AND ${wallets.balance} + ${parsed.toFixed(2)}::numeric <= ${recipientCap.toFixed(2)}::numeric`,
    )
    .returning();
  if (!recipientUpdated) throw new Error("RECIPIENT_CAP_EXCEEDED");
  const recipientNewBalance = parseFloat(recipientUpdated.balance);

  const inserted = await tx.insert(transactions).values([
    { fromWalletId: senderWalletId, toWalletId: recipientWalletId, amount: parsed.toFixed(2), type: "transfer_out", status: "completed", note: note || `Transfer to user`,
      ...runningBalance(afterTransferLeg, parsed.toFixed(2), "DEBIT") },
    { fromWalletId: senderWalletId, toWalletId: recipientWalletId, amount: parsed.toFixed(2), type: "transfer_in", status: "completed", note: note || `Transfer received`,
      ...runningBalance(recipientUpdated.balance, parsed.toFixed(2), "CREDIT") },
  ]).returning({ id: transactions.id, ref: transactions.walletTransactionReference });

  if (fee > 0) {
    // Its own ledger row, so history, statements and the journal (income:fees) show it.
    await tx.insert(transactions).values({
      fromWalletId: senderWalletId,
      toWalletId: null,
      amount: fee.toFixed(2),
      type: P2P_FEE_TRANSACTION_TYPE,
      status: "completed",
      note: "PulsePay transfer fee",
      ...runningBalance(senderUpdated.balance, fee.toFixed(2), "DEBIT"),
    });
    await tx.insert(platformRevenue).values({
      type: P2P_FEE_TRANSACTION_TYPE,
      amount: fee.toFixed(2),
      referenceId: String(inserted[0]?.id ?? ""),
      description: `PulsePay transfer fee (${quote.feeType}, ${quote.usedInWindow} sent in window)`,
    });
  }

  return {
    senderNewBalance,
    recipientNewBalance,
    reference: inserted[0]?.ref ?? "",
    transactionId: inserted[0]?.id ?? null,
    fee,
    total,
    quote,
  };
}
