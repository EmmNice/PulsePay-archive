/**
 * PsbAdapter — IPaymentProvider implementation backed by 9PSB WAAS.
 *
 * SCOPE (explicitly confirmed with 9PSB — do not expand without re-confirming):
 *   - 9PSB Virtual Accounts are a SEPARATE product from WAAS. This adapter
 *     does NOT create/manage virtual accounts — createVirtualAccount and
 *     getVirtualAccount throw UnsupportedOperationError. That stays on
 *     Monnify until 9PSB's dedicated VA solution is integrated.
 *   - Supported here: bank list, other-bank account name lookup, wallet-to-
 *     other-bank transfer (disbursement), transaction status query (TSQ).
 *
 * CONFIRMATION STATUS (source: 9PSB WAAS API Doc v3, Dec 2024):
 *   - getBanks, verifyTransaction (TSQ), checkProviderHealth → endpoint +
 *     payload CONFIRMED from official doc.
 *   - verifyBankAccount, disburseFunds → endpoint URLs confirmed, but the
 *     doc references nested JSON shapes ("customer"/"order"/"merchant"
 *     objects) it doesn't fully spell out ("see Postman collection" — not
 *     provided). Implemented on a best-effort basis. DO NOT route
 *     production traffic to these two until verified against a live
 *     sandbox call (see psb-waas.ts for details).
 *
 * All other operations (VA, card payments, virtual cards, customers,
 * merchant tokens, NIN, webhooks) throw UnsupportedOperationError.
 */

import * as psb from "../../psb-waas.js";
import { classifyProviderError, UnsupportedOperationError, ProviderUnavailableError } from "../types/errors.js";
import type { IPaymentProvider, ProviderName } from "../types/IPaymentProvider.js";
import type {
  VirtualAccountDTO,
  BvnVerificationDTO,
  NinVerificationDTO,
  BankDTO,
  BankAccountDTO,
  DisbursementDTO,
  TransactionStatusDTO,
  CardPaymentInitDTO,
  CardPaymentVerifyDTO,
  VirtualCardDTO,
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
} from "../types/dtos.js";

const PROVIDER: ProviderName = "psb" as ProviderName;

// Maps 9PSB WAAS "Wallet to Other Bank" response codes to our DisbursementStatus.
// Source: WAAS doc §1 overview table (response codes 00, 09, etc.)
function mapDisbursementStatus(responseCode: string): "SUCCESS" | "PENDING" | "FAILED" | "PROCESSING" {
  if (responseCode === "00") return "SUCCESS";
  if (responseCode === "09") return "PROCESSING"; // "Request Processing In Progress" — TSQ required
  if (["96", "97", "98", "99", "68"].includes(responseCode)) return "PENDING"; // ambiguous/timeout — needs TSQ
  return "FAILED";
}

export class PsbAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = PROVIDER;

  // ── Virtual Accounts — UNSUPPORTED (separate 9PSB product, stays on Monnify) ─
  async createVirtualAccount(): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createVirtualAccount");
  }
  async getVirtualAccount(): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getVirtualAccount");
  }

  // ── Identity Verification — UNSUPPORTED on this adapter ───────────────────────
  async verifyBvn(): Promise<BvnVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBvn");
  }
  async verifyNin(): Promise<NinVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyNin");
  }

  // ── Banks — CONFIRMED ──────────────────────────────────────────────────────
  async getBanks(forceRefresh?: boolean): Promise<BankDTO[]> {
    try {
      const banks = await psb.getBanks(forceRefresh);
      return banks.map((b) => ({ name: b.name, code: b.code }));
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getBanks");
    }
  }

  // Best-effort — see file header. Verify against sandbox before production use.
  async verifyBankAccount(accountNumber: string, bankCode: string): Promise<BankAccountDTO> {
    try {
      const r = await psb.verifyOtherBankAccount(accountNumber, bankCode);
      return { accountNumber: r.accountNumber, accountName: r.accountName, bankCode: r.bankCode };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyBankAccount");
    }
  }

  // ── Disbursements — best-effort, see file header ───────────────────────────
  async disburseFunds(params: {
    amount: number;
    reference: string;
    narration: string;
    destinationBankCode: string;
    destinationAccountNumber: string;
    currency?: string;
    sourceAccountNumber: string;
    idempotencyKey?: string;
  }): Promise<DisbursementDTO> {
    try {
      const r = await psb.walletToOtherBank({
        reference: params.reference,
        amount: params.amount,
        narration: params.narration,
        destinationAccountNumber: params.destinationAccountNumber,
        destinationBankCode: params.destinationBankCode,
        sourceAccountNumber: params.sourceAccountNumber,
      });
      return {
        reference: params.reference,
        paymentReference: params.reference,
        status: mapDisbursementStatus(r.responseCode),
        amount: params.amount,
        fee: 0,
        narration: params.narration,
        destinationBankCode: params.destinationBankCode,
        destinationAccountNumber: params.destinationAccountNumber,
        currency: params.currency ?? "NGN",
        createdAt: new Date().toISOString(),
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "disburseFunds");
    }
  }

  async getDisbursementStatus(reference: string): Promise<DisbursementDTO> {
    // 9PSB TSQ (wallet_requery) needs amount/type/date/accountNo which aren't
    // available from a bare reference — callers must use verifyTransaction
    // with full params for this provider. Kept here only to satisfy the
    // interface; real status checks should go through verifyTransaction.
    throw new UnsupportedOperationError(PROVIDER, "getDisbursementStatus (use verifyTransaction with full TSQ params)");
  }

  // ── Transaction Verification — CONFIRMED (TSQ / wallet_requery) ──────────────
  async verifyTransaction(transactionReference: string): Promise<TransactionStatusDTO> {
    // NOTE: 9PSB's TSQ requires amount/transactionType/transactionDate/accountNo,
    // not just a reference. This generic-interface method can't supply those,
    // so business logic needing PSB TSQ should call psb-waas.ts#walletRequery
    // directly with full params rather than through this generic method.
    throw new UnsupportedOperationError(PROVIDER, "verifyTransaction (use psb-waas.walletRequery with full TSQ params)");
  }

  // ── Card Payments — UNSUPPORTED ────────────────────────────────────────────
  async initializeCardPayment(): Promise<CardPaymentInitDTO> {
    throw new UnsupportedOperationError(PROVIDER, "initializeCardPayment");
  }
  async verifyCardPayment(): Promise<CardPaymentVerifyDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCardPayment");
  }

  // ── Virtual Cards — UNSUPPORTED ─────────────────────────────────────────────
  async createVirtualCard(): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createVirtualCard");
  }
  async getVirtualCard(): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getVirtualCard");
  }
  async listVirtualCards(): Promise<VirtualCardDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listVirtualCards");
  }
  async freezeVirtualCard(): Promise<CardStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "freezeVirtualCard");
  }
  async unfreezeVirtualCard(): Promise<CardStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "unfreezeVirtualCard");
  }
  async terminateVirtualCard(): Promise<void> {
    throw new UnsupportedOperationError(PROVIDER, "terminateVirtualCard");
  }
  async fundVirtualCard(): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "fundVirtualCard");
  }
  async withdrawFromVirtualCard(): Promise<VirtualCardDTO> {
    throw new UnsupportedOperationError(PROVIDER, "withdrawFromVirtualCard");
  }
  async getCardTransactions(): Promise<CardTransactionDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getCardTransactions");
  }

  // ── Customer Management — UNSUPPORTED ──────────────────────────────────────
  async createCustomer(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createCustomer");
  }
  async verifyCustomerAddress(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCustomerAddress");
  }
  async getCustomer(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getCustomer");
  }
  async terminateCustomerCards(): Promise<void> {
    throw new UnsupportedOperationError(PROVIDER, "terminateCustomerCards");
  }

  // ── Merchant Tokens — UNSUPPORTED ───────────────────────────────────────────
  async listMerchantTokens(): Promise<MerchantTokenDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listMerchantTokens");
  }
  async revokeMerchantToken(): Promise<{ success: boolean; merchantName: string }> {
    throw new UnsupportedOperationError(PROVIDER, "revokeMerchantToken");
  }

  // ── Webhooks — UNSUPPORTED for now (inflow/upgrade webhooks not wired yet) ──
  async processWebhook(): Promise<WebhookEventDTO> {
    throw new UnsupportedOperationError(PROVIDER, "processWebhook");
  }

  // ── Health ─────────────────────────────────────────────────────────────────
  async checkProviderHealth(): Promise<HealthCheckDTO> {
    if (!psb.psbWaasEnabled) {
      return { provider: PROVIDER, healthy: false, latencyMs: 0, message: "9PSB WAAS not configured" };
    }
    const start = Date.now();
    try {
      const r = await psb.testConnection();
      return { provider: PROVIDER, healthy: r.ok, latencyMs: Date.now() - start, message: r.message };
    } catch (err) {
      return {
        provider: PROVIDER,
        healthy: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
