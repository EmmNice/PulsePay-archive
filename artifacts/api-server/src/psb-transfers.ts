import * as waas from "./psb-waas";

export const transferProviderEnabled = waas.psbWaasEnabled;

export interface DisbursementResult {
  status: "SUCCESS" | "PENDING" | "PROCESSING" | "FAILED";
  transactionReference: string | null;
  providerResponseCode?: string;
  providerMessage?: string;
}

export const isRefusedBeforeDispatch = waas.isRefusedBeforeDispatch;

export async function getBanks() {
  const banks = await waas.getBanks();
  return banks.map((b: any) => ({ code: b.bankCode ?? b.code, name: b.bankName ?? b.name }));
}

export async function verifyBankAccount(
  accountNumber: string,
  bankCode: string,
): Promise<{ accountName: string; accountNumber: string; bankCode: string }> {
  const result = await waas.resolveBankAccountName(accountNumber, bankCode);
  const accountName = String(result.accountName ?? "").trim();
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
  destinationAccountName: string;
  sourceAccountNumber?: string;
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

  const status = waas.mapDisbursementStatus(result.responseCode);
  return {
    status,
    transactionReference: null,
    providerResponseCode: result.responseCode,
    providerMessage: result.message,
  };
}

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
