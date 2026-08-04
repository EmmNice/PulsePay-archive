/**
 * 9PSB WAAS-backed bank transfer (disbursement) adapter.
 *
 * Safety gate: 9PSB's wallet_other_banks disbursement call debits a 9PSB
 * WAAS wallet (opened via open_wallet), NOT a Monnify virtual account. Per
 * standing instruction, we have NOT replaced virtual-account functionality
 * yet — no PulsePay user currently has a 9PSB wallet/accountNumber. Throws
 * "9PSB wallet not provisioned" if called without sourceAccountNumber.
 *
 * PSB_BASE_URL2 is NOT needed — 9PSB confirmed (2026-08-04) that
 * wallet_other_banks uses the same base URL (PSB_BASE_URL) as every other
 * WAAS endpoint. That URL stays env-configurable since 9PSB will supply a
 * different one for production go-live.
 *
 * IMPORTANT (9PSB sandbox limitation, confirmed 2026-08-04): the sandbox can
 * only simulate transfers to 9PSB test accounts. Transfers to OTHER Nigerian
 * banks only work in production. So even once wallets are provisioned,
 * expect other-bank transfers to fail/be unsimulatable in sandbox — that's
 * expected, not a bug.
 *
 * Becomes fully usable for real inter-bank transfers once 9PSB answers the
 * VA/NIBSS-routing question, we provision wallets, and we're on production
 * credentials.
 */
import * as waas from "./psb-waas";

// Mirrors monnify.monnifyEnabled — true once WAAS creds exist.
export const transferProviderEnabled = waas.psbWaasEnabled;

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
