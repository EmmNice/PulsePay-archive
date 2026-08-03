/**
 * 9PSB WAAS-backed bank transfer (disbursement) adapter.
 *
 * TWO safety gates keep this fully inert until both conditions are lifted:
 *
 * 1. 9PSB's wallet_other_banks disbursement call debits a 9PSB WAAS wallet
 *    (opened via open_wallet), NOT a Monnify virtual account. Per standing
 *    instruction, we have NOT replaced virtual-account functionality yet —
 *    no PulsePay user currently has a 9PSB wallet/accountNumber. Throws
 *    "9PSB wallet not provisioned" if called without sourceAccountNumber.
 *
 * 2. walletToOtherBank (see psb-waas.ts) uses PSB_BASE_URL2, a separate host
 *    per the Postman collection's {{baseUrl2}} — and per standing instruction
 *    we must NOT use PSB_BASE_URL2 until 9PSB explicitly confirms it. Throws
 *    if PSB_BASE_URL2 isn't set as its own env var (won't silently fall back
 *    to guessing PSB_BASE_URL for this call).
 *
 * Becomes fully usable once 9PSB answers the VA/NIBSS-routing question and
 * confirms PSB_BASE_URL2.
 */
import * as waas from "./psb-waas";

// Mirrors monnify.monnifyEnabled — true once WAAS creds exist AND PSB_BASE_URL2 is set.
export const transferProviderEnabled = waas.psbWaasEnabled && !!process.env.PSB_BASE_URL2;

export interface DisbursementResult {
  status: "SUCCESS" | "PENDING" | "FAILED";
  transactionReference: string | null;
}

export async function getBanks() {
  const banks = await waas.getBanks();
  // Normalize to the same shape routes.ts expects from monnify.getBanks()
  return banks.map((b: any) => ({ code: b.bankCode ?? b.code, name: b.bankName ?? b.name }));
}

export async function verifyBankAccount(
  accountNumber: string,
  bankCode: string,
): Promise<{ accountName: string; accountNumber: string; bankCode: string }> {
  const result = await waas.verifyOtherBankAccount(accountNumber, bankCode);
  return {
    accountName: result.accountName ?? "",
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
  sourceAccountNumber?: string; // 9PSB wallet accountNumber for this user, if provisioned
  idempotencyKey: string;
}): Promise<DisbursementResult> {
  if (!params.sourceAccountNumber) {
    throw new Error(
      "9PSB wallet not provisioned for this user — TRANSFER_PROVIDER=9psb requires a psbWalletAccountNumber. " +
      "Waiting on 9PSB's answer about VA/NIBSS routing before wallets are provisioned.",
    );
  }
  if (!process.env.PSB_BASE_URL2) {
    throw new Error(
      "PSB_BASE_URL2 is not set. Standing instruction: do not use PSB_BASE_URL2 until explicitly confirmed by 9PSB. " +
      "wallet_other_banks (disbursement) requires it — refusing to guess.",
    );
  }

  const result = await waas.walletToOtherBank({
    reference: params.idempotencyKey,
    amount: params.amount,
    narration: params.narration,
    destinationAccountNumber: params.destinationAccountNumber,
    destinationBankCode: params.destinationBankCode,
    senderAccountNumber: params.sourceAccountNumber,
    senderName: "PulsePay",
  });

  const status = result.responseCode === "00" ? "SUCCESS" : result.responseCode === "09" ? "PENDING" : "FAILED";
  return { status, transactionReference: params.idempotencyKey };
}

export async function getDisbursementStatus(reference: string): Promise<DisbursementResult> {
  const result = await waas.walletRequery(reference);
  const anyResult = result as any;
  const status = anyResult.status === "00" || anyResult.status === "SUCCESS" ? "SUCCESS" : "PENDING";
  return { status, transactionReference: reference };
}

export async function queryTransaction(transactionReference: string) {
  return getDisbursementStatus(transactionReference);
}
