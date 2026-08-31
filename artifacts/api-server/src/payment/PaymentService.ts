/**
 * PaymentService — The single source of truth for all payment routing.
 *
 * Responsibilities:
 *   - Route each operation to the correct provider via PaymentProviderFactory
 *   - Centralized structured logging for every request/response
 *   - Exponential backoff retry for retryable errors (uses p-retry)
 *   - Request timeouts enforced per-call
 *   - Health check aggregation across all providers
 *
 * Routing map (single banking provider by design):
 *   Wallets / NUBANs / Disbursements / Banks / Name enquiry  →  9PSB WAAS
 *   BVN + NIN identity verification                         →  9PSB WAAS
 *   Transaction verification (TSQ)                          →  9PSB WAAS
 *   Card (ATM/Debit) wallet funding                         →  Flutterwave *
 *   Virtual Cards / Customers / Tokens                      →  Allawee
 *
 *   * Flutterwave is a deliberately-scoped FALLBACK. It is authorized ONLY for
 *     card/ATM funding and bill payments. Never route virtual accounts,
 *     identity, or outbound transfers to it.
 *
 * Monnify and Paystack were removed entirely on 2026-08-12.
 *
 * Adding a new operation:
 *   1. Add the method signature to IPaymentProvider.
 *   2. Implement it in the relevant adapter (throw UnsupportedOperationError in others).
 *   3. Add the routing entry here. Done — no endpoint changes needed.
 */

import pRetry, { AbortError } from "p-retry";
import { PaymentProviderFactory } from "./PaymentProviderFactory.js";
import { paymentConfig } from "./config/PaymentConfig.js";
import {
  PaymentError,
  AuthenticationError,
  ValidationError,
  DuplicateTransactionError,
  UnsupportedOperationError,
  InsufficientFundsError,
} from "./types/errors.js";
import type { ProviderName } from "./types/IPaymentProvider.js";
import type {
  VirtualAccountDTO,
  BvnVerificationDTO,
  NinVerificationDTO,
  VerifiedIdentityDTO,
  WalletTierUpgradeDTO,
  WalletTierUpgradeDocuments,
  BankDTO,
  BankAccountDTO,
  DisbursementDTO,
  TransactionStatusDTO,
  CardPaymentInitDTO,
  CardPaymentVerifyDTO,
  VirtualCardDTO,
  CardFundingReceipt,
  CardWithdrawalReceipt,
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
} from "./types/dtos.js";

// ── Logging ───────────────────────────────────────────────────────────────────

interface LogEntry {
  provider: string;
  operation: string;
  durationMs: number;
  success: boolean;
  errorCode?: string;
  attempt?: number;
}

function logOperation(entry: LogEntry): void {
  const icon = entry.success ? "✅" : "❌";
  const attemptInfo = (entry.attempt ?? 1) > 1 ? ` (attempt ${entry.attempt})` : "";
  const msg = `[PaymentService] ${icon} ${entry.provider}.${entry.operation}${attemptInfo} — ${entry.durationMs}ms`;
  if (entry.success) {
    console.log(msg);
  } else {
    console.error(`${msg} error=${entry.errorCode ?? "UNKNOWN"}`);
  }
}

// ── Non-retryable error predicate ─────────────────────────────────────────────

function isNonRetryable(err: unknown): boolean {
  if (!(err instanceof PaymentError)) return false;
  return !err.retryable;
}

// ── Core call wrapper with retry + logging ────────────────────────────────────

async function callWithRetry<T>(
  provider: ProviderName,
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  let lastAttempt = 0;

  try {
    const result = await pRetry(
      async (attempt) => {
        lastAttempt = attempt;
        try {
          return await fn();
        } catch (err) {
          if (isNonRetryable(err)) {
            // Signal pRetry to stop — non-retryable errors bail immediately
            throw new AbortError(err instanceof Error ? err : new Error(String(err)));
          }
          throw err;
        }
      },
      {
        retries: paymentConfig.shared.maxRetries - 1, // pRetry counts retries after first attempt
        minTimeout: 1_000,
        factor: 2, // exponential: 1s → 2s → 4s
        onFailedAttempt: (err: any) => {
          console.warn(
            `[PaymentService] ${provider}.${operation} attempt ${err.attemptNumber} failed: ` +
              `${err.message ?? String(err)} — retrying (${err.retriesLeft} left)`,
          );
        },
      },
    );

    logOperation({ provider, operation, durationMs: Date.now() - start, success: true, attempt: lastAttempt });
    return result;
  } catch (err) {
    // pRetry wraps non-retryable AbortError — unwrap the original cause
    const finalErr = (err instanceof AbortError ? err.originalError : err) ?? err;
    logOperation({
      provider,
      operation,
      durationMs: Date.now() - start,
      success: false,
      errorCode: finalErr instanceof PaymentError ? finalErr.code : "UNKNOWN",
      attempt: lastAttempt,
    });
    throw finalErr;
  }
}

// ── PaymentService ────────────────────────────────────────────────────────────

export const PaymentService = Object.freeze({

  // ── Virtual Accounts / Wallet provisioning (→ 9PSB open_wallet) ────────────

  createVirtualAccount(params: {
    accountReference: string;
    accountName: string;
    customerEmail: string;
    customerName: string;
    bvn?: string;
  }): Promise<VirtualAccountDTO> {
    return callWithRetry("psb", "createVirtualAccount", () =>
      PaymentProviderFactory.getProvider("psb").createVirtualAccount(params),
    );
  },

  getVirtualAccount(accountReference: string): Promise<VirtualAccountDTO> {
    return callWithRetry("psb", "getVirtualAccount", () =>
      PaymentProviderFactory.getProvider("psb").getVirtualAccount(accountReference),
    );
  },

  // ── Identity Verification (→ 9PSB identity endpoints) ─────────────────────

  /**
   * BVN pre-check — 9PSB POST /api/v1/get_wallet (§16).
   *
   * Reports whether a wallet already exists for the BVN; it is NOT a standalone
   * identity verification (9PSB has no such endpoint). Authoritative BVN
   * validation happens inside createVirtualAccount/open_wallet.
   */
  verifyBvn(params: {
    bvn: string;
    name: string;
    dateOfBirth: string;
    mobileNo: string;
    /** Base64 selfie — selects the synchronous FACIAL path when supported. */
    image?: string;
    transactionRef?: string;
  }): Promise<BvnVerificationDTO> {
    return callWithRetry("psb", "verifyBvn", () =>
      PaymentProviderFactory.getProvider("psb").verifyBvn(params),
    );
  },

  /**
   * NIN verification — 9PSB POST /api/v1/identity/initiate with the `nin` field.
   *
   * Returns PENDING when an OTP was dispatched; identity is NOT proven until
   * completeIdentityOtp() returns verified.
   */
  verifyNin(
    nin: string,
    opts?: { phoneNo?: string; transactionRef?: string; image?: string },
  ): Promise<NinVerificationDTO> {
    return callWithRetry("psb", "verifyNin", () =>
      PaymentProviderFactory.getProvider("psb").verifyNin(nin, opts),
    );
  },

  /**
   * Complete a pending OTP identity verification —
   * 9PSB POST /api/v1/identity/verify-otp.
   *
   * This is the ONLY thing that converts a PENDING identity check into proven
   * identity. Never grant a KYC tier without a `verified: true` from here.
   */
  completeIdentityOtp(
    transactionRef: string,
    otp: string,
  ): Promise<{ verified: boolean; message: string; responseCode?: string; identity?: VerifiedIdentityDTO }> {
    return callWithRetry("psb", "completeIdentityOtp", () =>
      PaymentProviderFactory.getProvider("psb").completeIdentityOtp(transactionRef, otp),
    );
  },

  /**
   * Request a KYC tier upgrade (→ 9PSB wallet_upgrade).
   * Only a SUCCESS result may raise a user's tier; PENDING means "under review,
   * outcome arrives by webhook".
   */
  upgradeWalletTier(params: {
    accountNumber: string;
    bvn: string;
    nin: string;
    accountName: string;
    phoneNumber: string;
    tier: "2" | "3";
    email: string;
    documents?: WalletTierUpgradeDocuments;
  }): Promise<WalletTierUpgradeDTO> {
    return callWithRetry("psb", "upgradeWalletTier", () =>
      PaymentProviderFactory.getProvider("psb").upgradeWalletTier(params),
    );
  },

  // ── Banks (→ 9PSB WAAS) ───────────────────────────────────────────────────

  getBanks(forceRefresh?: boolean): Promise<BankDTO[]> {
    return callWithRetry("psb", "getBanks", () =>
      PaymentProviderFactory.getProvider("psb").getBanks(forceRefresh),
    );
  },

  verifyBankAccount(accountNumber: string, bankCode: string): Promise<BankAccountDTO> {
    return callWithRetry("psb", "verifyBankAccount", () =>
      PaymentProviderFactory.getProvider("psb").verifyBankAccount(accountNumber, bankCode),
    );
  },

  // ── Disbursements (→ 9PSB WAAS) ───────────────────────────────────────────

  disburseFunds(params: {
    amount: number;
    reference: string;
    narration: string;
    destinationBankCode: string;
    destinationAccountNumber: string;
    currency?: string;
    sourceAccountNumber: string;
    destinationAccountName?: string;
    idempotencyKey?: string;
  }): Promise<DisbursementDTO> {
    return callWithRetry("psb", "disburseFunds", () =>
      PaymentProviderFactory.getProvider("psb").disburseFunds(params),
    );
  },

  getDisbursementStatus(reference: string): Promise<DisbursementDTO> {
    return callWithRetry("psb", "getDisbursementStatus", () =>
      PaymentProviderFactory.getProvider("psb").getDisbursementStatus(reference),
    );
  },

  // ── Transaction Verification (→ 9PSB WAAS) ────────────────────────────────

  verifyTransaction(transactionReference: string): Promise<TransactionStatusDTO> {
    return callWithRetry("psb", "verifyTransaction", () =>
      PaymentProviderFactory.getProvider("psb").verifyTransaction(transactionReference),
    );
  },

  // ── Card / ATM Wallet Funding (→ Flutterwave, fallback provider) ──────────

  initializeCardPayment(params: {
    email: string;
    amountNgn: number;
    reference: string;
    callbackUrl: string;
    metadata?: Record<string, unknown>;
  }): Promise<CardPaymentInitDTO> {
    return callWithRetry("flutterwave", "initializeCardPayment", () =>
      PaymentProviderFactory.getProvider("flutterwave").initializeCardPayment(params),
    );
  },

  /**
   * Authoritative server-to-server verification of a card charge.
   * Zero-trust: callers MUST also compare the returned amount against the
   * expected amount in integer minor units before crediting a wallet.
   */
  verifyCardPayment(reference: string): Promise<CardPaymentVerifyDTO> {
    return callWithRetry("flutterwave", "verifyCardPayment", () =>
      PaymentProviderFactory.getProvider("flutterwave").verifyCardPayment(reference),
    );
  },

  // ── Virtual Cards (→ Allawee) ──────────────────────────────────────────────

  createVirtualCard(params: {
    userId: string;
    currency: string;
    nameOnCard: string;
    fundingAmountUsd?: number;
  }): Promise<VirtualCardDTO> {
    return callWithRetry("allawee", "createVirtualCard", () =>
      PaymentProviderFactory.getProvider("allawee").createVirtualCard(params),
    );
  },

  getVirtualCard(cardId: string): Promise<VirtualCardDTO> {
    return callWithRetry("allawee", "getVirtualCard", () =>
      PaymentProviderFactory.getProvider("allawee").getVirtualCard(cardId),
    );
  },

  listVirtualCards(userId: string): Promise<VirtualCardDTO[]> {
    return callWithRetry("allawee", "listVirtualCards", () =>
      PaymentProviderFactory.getProvider("allawee").listVirtualCards(userId),
    );
  },

  freezeVirtualCard(cardId: string): Promise<CardStatusDTO> {
    return callWithRetry("allawee", "freezeVirtualCard", () =>
      PaymentProviderFactory.getProvider("allawee").freezeVirtualCard(cardId),
    );
  },

  unfreezeVirtualCard(cardId: string): Promise<CardStatusDTO> {
    return callWithRetry("allawee", "unfreezeVirtualCard", () =>
      PaymentProviderFactory.getProvider("allawee").unfreezeVirtualCard(cardId),
    );
  },

  terminateVirtualCard(cardId: string): Promise<void> {
    return callWithRetry("allawee", "terminateVirtualCard", () =>
      PaymentProviderFactory.getProvider("allawee").terminateVirtualCard(cardId),
    );
  },

  fundVirtualCard(cardId: string, amountUsd: number): Promise<CardFundingReceipt> {
    return callWithRetry("allawee", "fundVirtualCard", () =>
      PaymentProviderFactory.getProvider("allawee").fundVirtualCard(cardId, amountUsd),
    );
  },

  withdrawFromVirtualCard(cardId: string, amountUsd: number): Promise<CardWithdrawalReceipt> {
    return callWithRetry("allawee", "withdrawFromVirtualCard", () =>
      PaymentProviderFactory.getProvider("allawee").withdrawFromVirtualCard(cardId, amountUsd),
    );
  },

  getCardTransactions(cardId: string): Promise<CardTransactionDTO[]> {
    return callWithRetry("allawee", "getCardTransactions", () =>
      PaymentProviderFactory.getProvider("allawee").getCardTransactions(cardId),
    );
  },

  // ── Customer Management (→ Allawee) ───────────────────────────────────────

  createCustomer(params: {
    firstName: string;
    lastName: string;
    email: string;
    bvn: string;
    dateOfBirth: string;
    phone: string;
  }): Promise<CustomerDTO> {
    return callWithRetry("allawee", "createCustomer", () =>
      PaymentProviderFactory.getProvider("allawee").createCustomer(params),
    );
  },

  verifyCustomerAddress(params: {
    customerId: string;
    address: string;
    city: string;
    state: string;
    country?: string;
    documentType?: string;
    documentUrl?: string;
  }): Promise<CustomerDTO> {
    return callWithRetry("allawee", "verifyCustomerAddress", () =>
      PaymentProviderFactory.getProvider("allawee").verifyCustomerAddress(params),
    );
  },

  getCustomer(customerId: string): Promise<CustomerDTO> {
    return callWithRetry("allawee", "getCustomer", () =>
      PaymentProviderFactory.getProvider("allawee").getCustomer(customerId),
    );
  },

  terminateCustomerCards(customerId: string): Promise<void> {
    return callWithRetry("allawee", "terminateCustomerCards", () =>
      PaymentProviderFactory.getProvider("allawee").terminateCustomerCards(customerId),
    );
  },

  // ── Merchant Tokens (→ Allawee) ────────────────────────────────────────────

  listMerchantTokens(cardId: string): Promise<MerchantTokenDTO[]> {
    return callWithRetry("allawee", "listMerchantTokens", () =>
      PaymentProviderFactory.getProvider("allawee").listMerchantTokens(cardId),
    );
  },

  revokeMerchantToken(
    cardId: string,
    tokenId: string,
  ): Promise<{ success: boolean; merchantName: string }> {
    return callWithRetry("allawee", "revokeMerchantToken", () =>
      PaymentProviderFactory.getProvider("allawee").revokeMerchantToken(cardId, tokenId),
    );
  },

  // ── Webhook Processing ─────────────────────────────────────────────────────

  /**
   * Authenticate + normalize a Flutterwave webhook (`verif-hash` header).
   *
   * A valid signature proves authenticity only — NOT settlement. Callers must
   * still call verifyCardPayment() before crediting any wallet.
   */
  processFlutterwaveWebhook(
    rawPayload: Record<string, unknown>,
    signature: string,
  ): Promise<WebhookEventDTO> {
    return callWithRetry("flutterwave", "processWebhook", () =>
      PaymentProviderFactory.getProvider("flutterwave").processWebhook(rawPayload, signature),
    );
  },

  // ── Health Checks ──────────────────────────────────────────────────────────

  /** Run health checks for all registered providers in parallel. */
  async checkAllProviders(): Promise<HealthCheckDTO[]> {
    const providers = PaymentProviderFactory.listProviders();
    const results = await Promise.allSettled(
      providers.map((name) =>
        PaymentProviderFactory.getProvider(name).checkProviderHealth(),
      ),
    );

    return results.map((result, i) => {
      if (result.status === "fulfilled") return result.value;
      return {
        provider: providers[i],
        healthy: false,
        latencyMs: 0,
        message: result.reason instanceof Error ? result.reason.message : "Health check failed",
      };
    });
  },

  async checkProvider(name: ProviderName): Promise<HealthCheckDTO> {
    return PaymentProviderFactory.getProvider(name).checkProviderHealth();
  },
});

// Re-export error types so consumers have a single import point
export {
  PaymentError,
  AuthenticationError,
  ValidationError,
  DuplicateTransactionError,
  UnsupportedOperationError,
  InsufficientFundsError,
} from "./types/errors.js";

export type { ProviderName } from "./types/IPaymentProvider.js";
