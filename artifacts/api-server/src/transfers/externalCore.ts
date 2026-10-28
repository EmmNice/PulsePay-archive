import { eq, sql } from "drizzle-orm";
import { bankTransfers, platformRevenue, transactions, wallets } from "@workspace/db";
import { db } from "../db";
import { isProduction as isProductionEnv } from "../env";
import { assertSpendWithinLimits } from "../limits";
import { addKobo, koboToNumber, runningBalance, toKobo } from "../money";
import { applyTransferFee } from "../pricing";
import { recordProviderFailure } from "../providerDiag";
import { storage, transferLedgerReference } from "../storage";
import * as transfers from "../transfers";
import { generatePublicReference, transferProviderReference } from "./publicReference";

/**
 * A transfer to another bank, from the debit to the provider's answer. Shared by the
 * /api/transfers/external route and the scheduled-transfer runner, so a scheduled bank payment is
 * charged, limited, dispatched and (when the provider refuses it) reversed exactly like one made
 * by hand.
 *
 * The caller has already done the checks that need a request or a person: KYC tier, PIN,
 * "this is a PulsePay account" redirection, minimum amount and recipient name lookup.
 *
 * Throws LimitExceededError or an "Insufficient balance…" Error before any money moves.
 */
export interface ExternalTransferInput {
  userId: string;
  walletId: number;
  amount: number;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  narration?: string | null;
}

export interface ExternalTransferDeps {
  /** Tells staff a confirmed-failed transfer could not be returned automatically. */
  notifyAdminsTransferNeedsRefund: (t: {
    id: number;
    amount: string;
    recipientAccountName: string;
    recipientAccountNumber: string;
  }) => Promise<unknown>;
}

export interface ExternalTransferResult {
  transfer: typeof bankTransfers.$inferSelect;
  settled: "completed" | "pending" | "failed";
  fee: number;
  feeType: string;
  total: number;
  ledgerTxId: number | null;
  ledgerRowReference: string | null;
}

export async function executeExternalTransfer(
  input: ExternalTransferInput,
  deps: ExternalTransferDeps,
): Promise<ExternalTransferResult> {
  const { userId, amount: parsed, bankCode, bankName, accountNumber, accountName, narration } = input;
  const wallet = { id: input.walletId };
  const notifyAdminsTransferNeedsRefund = deps.notifyAdminsTransferNeedsRefund;

  let TRANSFER_FEE = 0;
  let feeType = "standard";
  let total = parsed;
  let ledgerTxId: number | null = null;
  let ledgerRowReference: string | null = null;
  const transferReference = generatePublicReference();
  const transfer = await db.transaction(async (tx) => {
    await assertSpendWithinLimits(tx, {
      userId,
      walletId: wallet.id,
      amount: parsed,
    });

    const feeResult = await applyTransferFee(userId, parsed, tx);
    TRANSFER_FEE = feeResult.fee;
    feeType = feeResult.feeType;
    total = koboToNumber(addKobo(toKobo(parsed), toKobo(TRANSFER_FEE)));

    const [updated] = await tx
      .update(wallets)
      .set({ balance: sql`${wallets.balance} - ${total.toFixed(2)}::numeric` })
      .where(sql`${wallets.id} = ${wallet.id} AND ${wallets.balance} >= ${total.toFixed(2)}::numeric`)
      .returning();
    if (!updated) throw new Error(`Insufficient balance. You need ₦${total.toLocaleString()} (amount + ₦${TRANSFER_FEE} fee)`);

    const [t] = await tx.insert(bankTransfers).values({
      userId,
      walletId: wallet.id,
      amount: parsed.toFixed(2),
      fee: TRANSFER_FEE.toFixed(2),
      recipientBankCode: bankCode,
      recipientBankName: bankName,
      recipientAccountNumber: accountNumber,
      recipientAccountName: accountName,
      narration: narration || "PulsePay Transfer",
      status: "pending",
      publicReference: transferReference,
      gatewayReference: transferReference,
    }).returning();

    await tx.insert(platformRevenue).values({
      type: "transfer_margin",
      amount: TRANSFER_FEE.toFixed(2),
      wholesaleCost: feeResult.wholesaleCost.toFixed(2),
      netMargin: feeResult.netMargin.toFixed(2),
      referenceId: String(t.id),
      description: `Transfer fee (${feeType}, tier: ${feeResult.tierLabel}) from user ${userId}`,
    });

    const [ledgerRow] = await tx.insert(transactions).values({
      fromWalletId: wallet.id,
      toWalletId: null,
      amount: total.toFixed(2),
      type: "bank_transfer",
      status: "pending",
      gatewayTransactionReference: transferLedgerReference(t.id),
      note: `Bank transfer to ${accountName} (${accountNumber}) — ${narration || ""}`,
      ...runningBalance(updated.balance, total, "DEBIT"),
    }).returning({ id: transactions.id, ref: transactions.walletTransactionReference });
    ledgerTxId = ledgerRow?.id ?? null;
    ledgerRowReference = ledgerRow?.ref ? String(ledgerRow.ref) : null;

    return t;
  });

  let settled: "completed" | "pending" | "failed" = "pending";
  if (transfers.transferProviderEnabled) {
    try {
      const va = await storage.getVirtualAccount(userId);
      const sourceAccount: string | undefined = va?.accountNumber;

      if (sourceAccount) {
        const result = await transfers.sendMoney({
          amount: parsed,
          reference: transferReference,
          narration: narration || "PulsePay Transfer",
          destinationBankCode: bankCode,
          destinationAccountNumber: accountNumber,
          destinationAccountName: accountName,
          sourceAccountNumber: sourceAccount,
        });
        if (result.status === "FAILED") {
          settled = "failed";
          await storage.autoReverseFailedTransfer(
            transfer.id,
            "The provider rejected the payout at dispatch with a confirmed FAILED response, " +
              "so no money left PulsePay. Returned automatically.",
          );
        } else {
          settled = result.status === "SUCCESS" ? "completed" : "pending";
          await storage.updateBankTransferStatus(transfer.id, settled, transferReference);
        }
      } else {
        settled = "failed";
        recordProviderFailure("transfers", "sendMoney", {
          message:
            "No provisioned payout account at dispatch — the payout was not attempted. " +
            "The pre-flight check passed, so this is a race, not a mis-provisioned user.",
        });
        await storage.autoReverseFailedTransfer(
          transfer.id,
          "PulsePay had no provisioned payout account for this customer at the moment of " +
            "dispatch, so no request was ever sent to the provider and no money left " +
            "PulsePay. Returned automatically.",
        );
        console.error(
          `[Transfer] Transfer ${transfer.id} had no source account at dispatch — no payout ` +
            `was attempted and the debit was returned automatically.`,
        );
      }
    } catch (mErr: any) {
      console.error("[Transfer] Disbursement error:", mErr.message);
      if (transfers.isRefusedBeforeDispatch(mErr)) {
        let verdict: Awaited<ReturnType<typeof transfers.getDisbursementStatus>> | null = null;
        try {
          verdict = await transfers.getDisbursementStatus(transferProviderReference(transfer));
        } catch (qErr: any) {
          console.error(`[Transfer] Post-refusal TSQ failed for transfer ${transfer.id}:`, qErr?.message);
        }
        if (verdict?.status === "FAILED") {
          settled = "failed";
          const evidence = verdict.providerResponseCode
            ? `9PSB responseCode ${verdict.providerResponseCode}: ${verdict.providerMessage || "no message"}`
            : "the provider has no record of it";
          const outcome = await storage.autoReverseFailedTransfer(
            transfer.id,
            `The provider refused the request before it created a transaction (${mErr?.message ?? "no message"}). ` +
            `Confirmed by a status query: ${evidence}. No money left PulsePay. Returned automatically.`,
          );
          if (outcome && "returned" in outcome) {
            console.error(
              `[Transfer] Transfer ${transfer.id} was refused before dispatch and confirmed absent at the ` +
              `provider → \u20A6${outcome.returned} returned to the customer automatically`,
            );
          } else if (outcome) {
            console.error(
              `[Transfer] Transfer ${transfer.id} was confirmed failed but the automatic return ` +
              `did not apply → left in the admin refund queue`,
            );
            notifyAdminsTransferNeedsRefund({
              id: transfer.id,
              amount: transfer.amount,
              recipientAccountName: accountName,
              recipientAccountNumber: accountNumber,
            }).catch(() => {});
          }
        }
      }
    }
  } else if (!isProductionEnv) {
    settled = "completed";
    await storage.updateBankTransferStatus(transfer.id, "completed");
  } else {
    settled = "failed";
    recordProviderFailure("transfers", "sendMoney", {
      message: "No transfer provider is configured in production — payout was not attempted.",
    });
    await storage.autoReverseFailedTransfer(
      transfer.id,
      "No transfer provider is configured, so the payout was never attempted and no money " +
        "left PulsePay. Returned automatically.",
    );
  }

  if (ledgerTxId !== null) {
    await db
      .update(transactions)
      .set({ status: settled })
      .where(eq(transactions.id, ledgerTxId))
      .catch((e) => console.error("[Transfer] Ledger status update failed:", e?.message));
  }


  return {
    transfer,
    settled,
    fee: TRANSFER_FEE,
    feeType,
    total,
    ledgerTxId,
    ledgerRowReference,
  };
}
