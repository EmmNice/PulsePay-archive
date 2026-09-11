/**
 * 9PSB WAAS-backed bank transfer (disbursement) adapter.
 *
 * 9PSB confirmed (2026-08-04) that the accountNumber returned by open_wallet
 * IS NIBSS/NIP-routable — the VA question is no longer a blocker. 9PSB
 * wallet provisioning (open_wallet) can now proceed for real users.
 *
 * This still debits a 9PSB WAAS wallet (opened via open_wallet), NOT a
 * provisioned 9PSB wallet, so a real transfer requires the user to actually
 * have a 9PSB wallet/accountNumber on file. The sourceAccountNumber !== null
 * check below is just a defensive guard (no user has a wallet wired up in
 * routes.ts yet, pending the production wallet-provisioning rollout) — not a
 * standing blocker anymore.
 *
 * PSB_BASE_URL2 is NOT needed — 9PSB confirmed (2026-08-04) that
 * wallet_other_banks uses the same base URL (PSB_BASE_URL) as every other
 * WAAS endpoint. That URL stays env-configurable since 9PSB will supply a
 * different one for production go-live (production base URL and IP
 * whitelisting are the only remaining external items, and neither blocks
 * sandbox testing).
 *
 * IMPORTANT (9PSB sandbox limitation, confirmed 2026-08-04): the sandbox can
 * only simulate transfers to 9PSB test accounts (bank code 120001, i.e.
 * wallet-to-wallet within 9PSB). Transfers to OTHER Nigerian banks only work
 * in production — that's expected, not a bug.
 */
import * as waas from "./psb-waas";

// True once the 9PSB WAAS credentials exist.
export const transferProviderEnabled = waas.psbWaasEnabled;

export interface DisbursementResult {
  /**
   * PROCESSING/PENDING both mean "not yet terminal — requery later".
   * Only FAILED authorises a reversal; only SUCCESS authorises completion.
   */
  status: "SUCCESS" | "PENDING" | "PROCESSING" | "FAILED";
  transactionReference: string | null;
  /**
   * The provider's own code and words, carried through unchanged.
   *
   * Not decoration: `status` is our interpretation, and the person approving a
   * refund is entitled to see the evidence it was interpreted from. "Provider
   * reported the transfer failed" and "9PSB responseCode 43: Transaction not
   * found" support very different decisions.
   */
  providerResponseCode?: string;
  providerMessage?: string;
}

/**
 * Re-exported so the transfer route can ask "is it provable that nothing moved?"
 * without importing the 9PSB module directly. See psb-waas.isRefusedBeforeDispatch.
 */
export const isRefusedBeforeDispatch = waas.isRefusedBeforeDispatch;

export async function getBanks() {
  const banks = await waas.getBanks();
  // Normalize to the shape routes.ts expects from transfers.getBanks()
  return banks.map((b: any) => ({ code: b.bankCode ?? b.code, name: b.bankName ?? b.name }));
}

export async function verifyBankAccount(
  accountNumber: string,
  bankCode: string,
): Promise<{ accountName: string; accountNumber: string; bankCode: string }> {
  /*
   * `resolveBankAccountName`, not `verifyOtherBankAccount`: it sends 9PSB's own account
   * numbers (bank code 120001) to `wallet_enquiry` rather than out over NIBSS. That is
   * both correct in production and the only name enquiry that can be exercised in
   * sandbox, which 9PSB have confirmed simulates 9PSB-to-9PSB only.
   */
  const result = await waas.resolveBankAccountName(accountNumber, bankCode);
  const accountName = String(result.accountName ?? "").trim();
  /*
   * The provider call already throws when there is no name, so
   * this is belt-and-braces — but it used to be the second place that coalesced a
   * missing name to "", and re-adding a `?? ""` here would quietly restore the
   * "green tick, no name, Continue enabled" bug. An empty name is never a result.
   */
  if (!accountName) {
    const err: any = new Error(
      "The bank did not return an account name for this number. " +
      "Check the account number and the bank, then try again.",
    );
    err.code = "NAME_ENQUIRY_EMPTY";
    throw err;
  }
  return {
    accountName,
    accountNumber: result.accountNumber ?? accountNumber,
    bankCode: result.bankCode ?? bankCode,
  };
}

export async function sendMoney(params: {
  amount: number;
  reference: string;
  narration: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  /**
   * The beneficiary's name from the name enquiry. REQUIRED — 9PSB refuse a
   * disbursement without it, and the customer has already been debited by the time
   * this is called, so a missing name is not a recoverable condition here. It is
   * required rather than optional so the compiler, not production, catches a caller
   * that does not have one.
   */
  destinationAccountName: string;
  sourceAccountNumber?: string; // 9PSB wallet accountNumber for this user, if provisioned
}): Promise<DisbursementResult> {
  if (!params.sourceAccountNumber) {
    throw new Error(
      "9PSB wallet not provisioned for this user — TRANSFER_PROVIDER=9psb requires a psbWalletAccountNumber. " +
      "Waiting on 9PSB's answer about VA/NIBSS routing before wallets are provisioned.",
    );
  }

  const result = await waas.walletToOtherBank({
    reference: params.reference,
    amount: params.amount,
    narration: params.narration,
    destinationAccountNumber: params.destinationAccountNumber,
    destinationAccountName: params.destinationAccountName,
    destinationBankCode: params.destinationBankCode,
    senderAccountNumber: params.sourceAccountNumber,
    senderName: "PulsePay",
  });

  /*
   * Map through mapDisbursementStatus — do NOT re-derive the mapping here.
   *
   * This line used to be its own two-branch guess: 00 → SUCCESS, 09 → PENDING,
   * EVERYTHING ELSE → FAILED. That was a double-spend. Per the WAAS §1
   * response-code table, 96/97/98/99 do not mean the payout failed; they mean
   * the outcome is unknown and a TSQ is REQUIRED, and that TSQ can come back
   * 00. So the beneficiary could be paid while we recorded FAILED.
   *
   * FAILED is not a neutral label here: it is the only status that authorises a
   * reversal. The caller in routes.ts turns FAILED into
   * flagTransferForRefund("confirmed FAILED response"), so a mis-mapped
   * ambiguous code paid the beneficiary AND refunded the customer — the same
   * naira out of the float twice, with the refund approver being told the
   * failure was "confirmed".
   *
   * PENDING/PROCESSING are the safe verdicts: they resolve to the truth on the
   * next requery. Only a code the table lists as definitively failed may map to
   * FAILED. getDisbursementStatus already went through this helper; sendMoney
   * disagreeing with it was the entire defect.
   */
  const status = waas.mapDisbursementStatus(result.responseCode);
  return {
    status,
    // 9PSB's dispatch envelope does not return a separate reference field. Do not relabel the
    // PulsePay value we submitted as a provider-minted response; it is persisted by the caller.
    transactionReference: null,
    providerResponseCode: result.responseCode,
    providerMessage: result.message,
  };
}

/**
 * Resolve a transfer's real outcome via TSQ.
 *
 * Fixed here: the result mapping used to collapse everything that wasn't
 * SUCCESS into PENDING, so a CONFIRMED FAILURE was indistinguishable from
 * "still processing". Failed transfers were therefore never flagged for refund
 * and sat in `pending` forever with the user's money debited. It now honours the
 * full §1 response-code table via mapDisbursementStatus:
 *   00                 → SUCCESS
 *   09                 → PROCESSING (requery later)
 *   96, 97, 98, 99, 68 → PENDING    (ambiguous, requery later)
 *   everything else    → FAILED     (reversal expected)
 *
 * `ctx` is optional: the Postman collection proves a bare transactionId is a
 * valid TSQ, so callers holding only a reference still work. When ctx IS
 * supplied we pass the PDF's extra §8 fields along.
 */
export async function getDisbursementStatus(
  reference: string,
  ctx?: { amount?: number; accountNumber?: string; transactionDate?: Date | string },
): Promise<DisbursementResult> {
  const result = await waas.walletRequery({
    transactionId: reference,
    ...(ctx?.amount !== undefined && ctx.amount !== null ? { amount: ctx.amount } : {}),
    ...(ctx?.accountNumber ? { accountNo: ctx.accountNumber } : {}),
    ...(ctx?.transactionDate ? { transactionDate: waas.toPsbApiDate(ctx.transactionDate) } : {}),
    ...(ctx?.accountNumber || ctx?.amount !== undefined
      ? { transactionType: waas.PSB_TXN_TYPE_OTHER_BANKS }
      : {}),
  });

  /*
   * No response code is not a verdict.
   *
   * `mapDisbursementStatus` classifies anything it does not recognise as FAILED,
   * which is right for a code the §1 table lists and wrong for the absence of a
   * code: an empty string would become FAILED, and FAILED is the only status that
   * authorises returning the customer's money. A TSQ that answered without a code
   * has told us nothing, so it must resolve to PENDING and be asked again — the
   * same treatment as 96/97/98/99.
   *
   * This became reachable when `walletRequery` stopped throwing on 9PSB's FAILED
   * envelope (which is what makes "Transaction not found", responseCode 43, usable
   * as the definitive answer it is). Without this guard, that change would have
   * turned a shapeless failure envelope into an authorised reversal.
   */
  const responseCode = String(result.responseCode ?? "").trim();
  return {
    status: responseCode ? waas.mapDisbursementStatus(responseCode) : "PENDING",
    transactionReference: result.reference || reference,
    providerResponseCode: responseCode,
    providerMessage: result.responseMessage,
  };
}

export async function queryTransaction(
  transactionReference: string,
  ctx?: { amount?: number; accountNumber?: string; transactionDate?: Date | string },
) {
  return getDisbursementStatus(transactionReference, ctx);
}
