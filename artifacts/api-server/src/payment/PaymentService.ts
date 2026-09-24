import pRetry, { AbortError } from "p-retry";
import { PaymentProviderFactory } from "./PaymentProviderFactory.js";
import { paymentConfig } from "./config/PaymentConfig.js";
import { primaryProviderFor } from "./config/ProviderCapabilities.js";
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
  HealthCheckDTO,
} from "./types/dtos.js";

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

function isNonRetryable(err: unknown): boolean {
  if (!(err instanceof PaymentError)) return false;
  return !err.retryable;
}

function cardFundingProvider(): ProviderName {
  return primaryProviderFor("card_funding");
}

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
            throw new AbortError(err instanceof Error ? err : new Error(String(err)));
          }
          throw err;
        }
      },
      {
        retries: paymentConfig.shared.maxRetries - 1,
        minTimeout: 1_000,
        factor: 2,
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

export const PaymentService = Object.freeze({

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

  verifyBvn(params: {
    bvn: string;
    name: string;
    dateOfBirth: string;
    mobileNo: string;
    image?: string;
    transactionRef?: string;
  }): Promise<BvnVerificationDTO> {
    return callWithRetry("psb", "verifyBvn", () =>
      PaymentProviderFactory.getProvider("psb").verifyBvn(params),
    );
  },

  verifyNin(
    nin: string,
    opts?: { phoneNo?: string; transactionRef?: string; image?: string },
  ): Promise<NinVerificationDTO> {
    return callWithRetry("psb", "verifyNin", () =>
      PaymentProviderFactory.getProvider("psb").verifyNin(nin, opts),
    );
  },

  completeIdentityOtp(
    transactionRef: string,
    otp: string,
  ): Promise<{ verified: boolean; message: string; responseCode?: string; identity?: VerifiedIdentityDTO }> {
    return callWithRetry("psb", "completeIdentityOtp", () =>
      PaymentProviderFactory.getProvider("psb").completeIdentityOtp(transactionRef, otp),
    );
  },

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

  upgradeWalletToTier3(params: {
    accountNumber: string;
    bvn: string;
    nin: string;
    proofOfAddressVerification: string;
  }): Promise<WalletTierUpgradeDTO> {
    return callWithRetry("psb", "upgradeWalletToTier3", () => {
      const provider = PaymentProviderFactory.getProvider("psb");
      if (typeof provider.upgradeWalletToTier3 !== "function") {
        throw new Error("The active provider does not support a dedicated tier 3 upgrade.");
      }
      return provider.upgradeWalletToTier3(params);
    });
  },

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

  disburseFunds(params: {
    amount: number;
    reference: string;
    narration: string;
    destinationBankCode: string;
    destinationAccountNumber: string;
    currency?: string;
    sourceAccountNumber: string;
    destinationAccountName: string;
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

  verifyTransaction(transactionReference: string): Promise<TransactionStatusDTO> {
    return callWithRetry("psb", "verifyTransaction", () =>
      PaymentProviderFactory.getProvider("psb").verifyTransaction(transactionReference),
    );
  },

  initializeCardPayment(params: {
    email: string;
    amountNgn: number;
    reference: string;
    callbackUrl: string;
    customerName?: string;
    metadata?: Record<string, unknown>;
  }): Promise<CardPaymentInitDTO> {
    const provider = cardFundingProvider();
    return callWithRetry(provider, "initializeCardPayment", () =>
      PaymentProviderFactory.getProvider(provider).initializeCardPayment(params),
    );
  },

  verifyCardPayment(reference: string): Promise<CardPaymentVerifyDTO> {
    const provider = cardFundingProvider();
    return callWithRetry(provider, "verifyCardPayment", () =>
      PaymentProviderFactory.getProvider(provider).verifyCardPayment(reference),
    );
  },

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

export {
  PaymentError,
  AuthenticationError,
  ValidationError,
  DuplicateTransactionError,
  UnsupportedOperationError,
  InsufficientFundsError,
} from "./types/errors.js";

export type { ProviderName } from "./types/IPaymentProvider.js";
