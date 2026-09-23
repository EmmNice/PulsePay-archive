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
 *   Virtual Cards / Customers / Tokens                      →  the card issuer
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
/*
 * Eight card/customer/merchant/webhook DTO imports were removed from the list above.
 *
 * Seven of them were orphaned when the sixteen card methods were deleted; the eighth,
 * `WebhookEventDTO`, was orphaned by deleting `processFlutterwaveWebhook` below. They are dropped
 * together rather than leaving one fresh piece of litter beside seven old ones — `tsc` proves none
 * of them was load-bearing, and the DTOs themselves still exist in `types/dtos.js` for the adapters
 * that genuinely return them.
 */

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

/**
 * The provider that serves card funding, resolved from the capability registry.
 *
 * ## Why this exists rather than the literal `"flutterwave"`
 *
 * It was that literal, twice per method — once as the retry/telemetry label and once inside
 * `getProvider(...)` — and the note further down this file argued the case: *"the banking and
 * card-funding methods above stay hardcoded to `"psb"` and `"flutterwave"` deliberately: those
 * capabilities have one provider each, and `ProviderCapabilities` is where that would change if it
 * ever stopped being true."*
 *
 * `ProviderCapabilities` was already where it would change. `card_funding` has been a first-class
 * capability there for some time, with its own env var (`PROVIDER_CARD_FUNDING`), an ordered
 * provider list, a `providerConfigured` case and a line in `logCapabilityRouting()` printed at every
 * boot. What it did not have was a single runtime consumer.
 *
 * That is a worse failure than a plain hardcode, because it reads as configured. Setting
 * `PROVIDER_CARD_FUNDING=paystack,flutterwave` changed one line of the startup log and nothing
 * else — every card charge still went to Flutterwave. An operator switching card providers would
 * have had every reason to believe they had done so.
 *
 * Card issuing is the pattern being copied: `cards/provider-routing.ts` resolves the name through
 * `primaryProviderFor` and `cards/issuer.ts` hands it to the factory.
 *
 * ## Resolved per call, not once at module load
 *
 * A module-level constant would freeze the routing at import time: an operator's change would need
 * a process restart, and a test could not vary the env var it is meant to be testing. `bills.ts`
 * reads `providersFor("bills")` inside `dispatchBill` for the same reason.
 *
 * ## Why the primary and not the whole chain
 *
 * `providersFor("card_funding")` returns `[primary, ...fallbacks]` and `runProviderChain` would
 * consume it — but a card charge is not safely retryable against a DIFFERENT provider. The
 * customer authorised one gateway, the hosted-checkout URL and the saved-card token belong to that
 * gateway, and a reference initialised at one provider cannot be verified at another. Falling over
 * mid-funding would strand money in a place we would not then look for it. Bills can fail over
 * because a vend is ours to re-attempt anywhere; a card charge is not.
 *
 * A configured fallback list is therefore still meaningful (it is the ordered preference an
 * operator declares, and `[0]` is what serves), but the failover itself is deliberately absent.
 */
function cardFundingProvider(): ProviderName {
  return primaryProviderFor("card_funding");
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

  /**
   * The dedicated tier-2 → tier-3 upgrade (9PSB `walletUpgrade-tier3-base64`).
   *
   * Routed to 9PSB explicitly, like every other WaaS call here. The method is optional on the
   * provider interface — only 9PSB has a tier ladder — so its absence is turned into a clear
   * error rather than a `TypeError`, which is what a caller on a mis-selected provider would
   * otherwise get.
   */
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
    /** Mandatory at 9PSB — see IPaymentProvider.disburseFunds and walletToOtherBank. */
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

  // ── Transaction Verification (→ 9PSB WAAS) ────────────────────────────────

  verifyTransaction(transactionReference: string): Promise<TransactionStatusDTO> {
    return callWithRetry("psb", "verifyTransaction", () =>
      PaymentProviderFactory.getProvider("psb").verifyTransaction(transactionReference),
    );
  },

  // ── Card / ATM Wallet Funding (→ the `card_funding` capability) ───────────
  //
  // Both methods resolve the vendor through `cardFundingProvider()` — see its docblock for why
  // the literal that used to be here made `PROVIDER_CARD_FUNDING` a setting that did nothing.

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

  /**
   * Authoritative server-to-server verification of a card charge.
   * Zero-trust: callers MUST also compare the returned amount against the
   * expected amount in integer minor units before crediting a wallet.
   */
  verifyCardPayment(reference: string): Promise<CardPaymentVerifyDTO> {
    /*
     * Resolved from the registry, like /initialize — but note the constraint this creates and does
     * not solve: a reference initialised at one provider can only be verified at that provider. If
     * `PROVIDER_CARD_FUNDING` is changed while fundings are in flight, those references become
     * unverifiable, because this resolves the CURRENT primary rather than the provider the charge
     * was actually started at.
     *
     * Not fixed here because fixing it properly means persisting the provider against the reference
     * at /initialize and reading it back — which is what `card_provider_adapter.ts` does for virtual
     * cards ("resolve the card's OWN recorded issuer first"). That is the right shape and it is a
     * schema change, so it is called out rather than quietly approximated. Until then, a provider
     * switch wants a quiet window; the webhook remains the safety net, since it arrives addressed to
     * the provider that actually took the money.
     */
    const provider = cardFundingProvider();
    return callWithRetry(provider, "verifyCardPayment", () =>
      PaymentProviderFactory.getProvider(provider).verifyCardPayment(reference),
    );
  },

  /*
   * ── Virtual cards, customers and merchant tokens are NOT here ───────────────
   *
   * Deleted, not moved. This facade carried sixteen card/customer/merchant-token methods,
   * each naming one vendor twice — once as the retry/telemetry label and once in
   * `getProvider(...)` — for thirty-two hardcoded vendor literals routing card work at
   * a provider that is now in `RETIRED_PROVIDERS`.
   *
   * Every one of them had ZERO callers outside `PaymentService.test.ts`. The real card path
   * goes through `card_provider_adapter.getCardProvider(currency, issuedBy)`, which resolves
   * the provider from the CARD'S OWN recorded issuer first and falls back to
   * `cardProviderNameFor(currency)` — so a card held at a previous issuer stays addressable after USD
   * issuance moves to Swerv, which a hardcoded facade could never do.
   *
   * Three reasons deleting beat rewiring:
   *
   * 1. Most of these took only a `cardId`, with no currency and no stored issuer, so there
   *    was no correct provider for them to resolve. The signature could not express the
   *    routing the feature actually needs. That is why the adapter exists and why every call
   *    site already used it.
   * 2. They bypassed `providerConfigured`, so they would have called a retired vendor rather
   *    than refusing. Live dead code that reaches a decommissioned provider is worse than
   *    absent code.
   * 3. Keeping them "for symmetry" is what made the vendor's name look load-bearing
   *    throughout the payment layer.
   *
   * The banking methods above stay hardcoded to `"psb"`: `bank_credit`, `disbursement` and
   * `verifyTransaction` have one provider each, and `ProviderCapabilities` is where that would
   * change if it ever stopped being true.
   *
   * The card-funding methods used to be named in that sentence too. They no longer are — they
   * resolve through `cardFundingProvider()`, because the claim was self-refuting: the capability
   * registry already declared `card_funding` with its own env var, and the literals here meant that
   * env var configured nothing. See that function's docblock.
   */

  /*
   * ── `processFlutterwaveWebhook` is gone, not rewired ────────────────────────
   *
   * It authenticated and normalised a webhook through the adapter, and it named the vendor three
   * times: in its own method name, as the retry label, and in `getProvider(...)`. It had ZERO
   * callers — not in `src/`, not in `PaymentService.test.ts`.
   *
   * Deleted for the same three reasons the sixteen card methods above it were deleted, and the
   * second one is what decides it: inbound webhooks do not come through this facade at all. They
   * arrive at `POST /api/webhooks/:provider` (`routes.ts`), which resolves the slug through
   * `webhooks/registry.ts` and hands off to an `InboundWebhookProvider` —
   * `FlutterwaveInboundWebhook` for cards. That path already authenticates (`verif-hash` against
   * `FLW_SECRET_HASH`, compared with `timingSafeEqual`) and independently re-verifies with the
   * provider before a single kobo moves, which is the guarantee this method's docstring only
   * asked callers to remember.
   *
   * So rewiring it to `cardFundingProvider()` would have produced a second, provider-agnostic-
   * looking webhook entry point that nothing calls and that no longer matches how webhooks are
   * actually authenticated. A vendor-named dead method is what makes a vendor look load-bearing;
   * a vendor-neutral dead method is worse, because it looks like the supported way in.
   */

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
