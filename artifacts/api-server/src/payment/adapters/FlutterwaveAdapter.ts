/**
 * FlutterwaveAdapter — IPaymentProvider implementation backed by Flutterwave v3.
 *
 * SCOPE IS DELIBERATELY NARROW. Flutterwave is the FALLBACK provider, authorized
 * only for:
 *   initializeCardPayment  → POST /v3/payments                      (hosted link)
 *   verifyCardPayment      → GET  /v3/transactions/verify_by_reference
 *   processWebhook         → `verif-hash` header check
 *   checkProviderHealth    → GET  /v3/bill-categories               (read-only)
 *
 * Bill payments are handled by flutterwave-bills.ts through the bills.ts
 * dispatcher rather than IPaymentProvider, because the bill contract
 * (deliverBill) carries wallet-refund semantics that don't fit this interface.
 *
 * EVERY other operation throws UnsupportedOperationError by design:
 *   • Virtual accounts, BVN/NIN identity, disbursements, transaction
 *     verification, wallet statements  →  9PSB owns these.
 *   • Virtual cards, customers, merchant tokens  →  the card issuer owns these.
 * Do not "helpfully" implement them here — that would silently re-introduce a
 * second banking provider.
 */

import * as flw from "../../flutterwave.js";
import { paymentConfig } from "../config/PaymentConfig.js";
import { classifyProviderError, UnsupportedOperationError, ValidationError } from "../types/errors.js";
import type { IPaymentProvider, ProviderName } from "../types/IPaymentProvider.js";
import type {
  VirtualAccountDTO,
  BvnVerificationDTO,
  NinVerificationDTO,
  WalletTierUpgradeDTO,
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
  VerifiedKycProfile,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
} from "../types/dtos.js";

const PROVIDER: ProviderName = "flutterwave" as ProviderName;

export class FlutterwaveAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = PROVIDER;

  /**
   * Declared false rather than left undefined. Flutterwave never issues virtual cards here — it
   * funds wallets from a customer's own ATM card — so there is nothing to tokenise. Stated
   * explicitly for the same reason as on every other adapter: an undeclared capability is
   * discovered by attempting it, and the customer sees the failure.
   */
  readonly supportsMerchantTokens = false;

  // ── Card / ATM funding ─────────────────────────────────────────────────────

  /**
   * Create a hosted card-checkout link. The caller MUST have already persisted
   * `reference` as a pending funding attempt before calling this.
   */
  async initializeCardPayment(params: {
    email: string;
    amountNgn: number;
    reference: string;
    callbackUrl: string;
    customerName?: string;
    metadata?: Record<string, unknown>;
  }): Promise<CardPaymentInitDTO> {
    if (!flw.flutterwaveEnabled) {
      // Test mode — no key configured. Mirrors the shape the routes expect so
      // local development still works without live credentials.
      return {
        reference: params.reference,
        authorizationUrl: undefined,
        publicKey: paymentConfig.flutterwave.publicKey || undefined,
        testMode: true,
        amount: params.amountNgn,
      };
    }

    if (!(params.amountNgn > 0)) {
      throw new ValidationError(PROVIDER, "Funding amount must be greater than zero");
    }

    try {
      const result = await flw.initCardFunding({
        txRef: params.reference,
        amountNgn: params.amountNgn,
        email: params.email,
        // So the provider's own receipt reads "Hello <customer>" and not the merchant name.
        customerName: params.customerName,
        redirectUrl: params.callbackUrl,
        meta: params.metadata,
      });

      return {
        reference: result.txRef,
        authorizationUrl: result.paymentLink,
        publicKey: paymentConfig.flutterwave.publicKey || undefined,
        testMode: false,
        amount: params.amountNgn,
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "initializeCardPayment");
    }
  }

  /**
   * Authoritative server-to-server verification of a card charge.
   *
   * Zero-trust: this is the ONLY thing that may authorize a wallet credit. The
   * caller must additionally compare the returned `amount` against the expected
   * amount in integer minor units before crediting.
   */
  async verifyCardPayment(reference: string): Promise<CardPaymentVerifyDTO> {
    try {
      const s = await flw.verifyTransactionByReference(reference);

      return {
        reference: s.txRef || reference,
        status:
          s.status === "SUCCESSFUL" ? "success" : s.status === "PENDING" ? "pending" : "failed",
        // Provider reports naira; keep the numeric conversion at the boundary and
        // let the caller re-derive kobo for exact comparison.
        amount: Number(s.amount),
        currency: s.currency,
        email: s.customerEmail ?? "",
        metadata: s.meta,
        channel: "card",
        /*
         * Only surfaced when there is a token to go with it. Without the token the other
         * fields cannot be used for anything — they exist to describe a card the customer
         * can charge again — so a `savedCard` without one would be a shape the caller has
         * to defend against for no benefit.
         */
        ...(s.cardToken
          ? {
              savedCard: {
                token: s.cardToken,
                last4: s.cardLast4,
                brand: s.cardType,
                issuer: s.cardIssuer,
                expMonth: s.cardExpiryMonth,
                expYear: s.cardExpiryYear,
              },
            }
          : {}),
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyCardPayment");
    }
  }

  // ── Webhooks ───────────────────────────────────────────────────────────────

  /**
   * Authenticate and normalize an inbound Flutterwave webhook.
   *
   * `signature` is the raw `verif-hash` header value. Flutterwave does not HMAC
   * the body — it echoes the dashboard-configured secret hash — so this is a
   * constant-time equality check. Fails closed.
   *
   * NOTE: a valid signature only proves authenticity, NOT settlement. The caller
   * must still call verifyCardPayment() before crediting any wallet.
   */
  async processWebhook(
    rawPayload: Record<string, unknown>,
    signature: string,
  ): Promise<WebhookEventDTO> {
    if (!flw.verifyWebhookSignature(signature)) {
      throw new ValidationError(PROVIDER, "Invalid or missing verif-hash header");
    }

    const evt = flw.parseWebhookEvent(rawPayload as Record<string, any>);

    return {
      provider: "flutterwave",
      eventType: evt.event,
      reference: evt.txRef ?? evt.providerTxId ?? "",
      amount: evt.amount !== undefined ? Number(evt.amount) : undefined,
      currency: evt.currency,
      status: evt.rawStatus,
      metadata: { providerTxId: evt.providerTxId, flwRef: evt.flwRef },
      rawPayload,
    };
  }

  // ── Health ─────────────────────────────────────────────────────────────────

  async checkProviderHealth(): Promise<HealthCheckDTO> {
    const start = Date.now();
    const probe = await flw.testConnection();
    return {
      provider: "flutterwave",
      healthy: probe.ok,
      latencyMs: Date.now() - start,
      message: probe.message,
    };
  }

  // ── Unsupported: 9PSB owns all banking/identity operations ─────────────────

  async createVirtualAccount(): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createVirtualAccount");
  }
  async getVirtualAccount(): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getVirtualAccount");
  }
  async verifyBvn(): Promise<BvnVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBvn");
  }
  async verifyNin(): Promise<NinVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyNin");
  }

  /** Identity verification is a banking-provider concern (9PSB owns it). */
  async completeIdentityOtp(): Promise<{ verified: boolean; message: string }> {
    throw new UnsupportedOperationError(PROVIDER, "completeIdentityOtp");
  }

  /** Tier upgrades are a banking-provider concern (9PSB owns them). */
  async upgradeWalletTier(): Promise<WalletTierUpgradeDTO> {
    throw new UnsupportedOperationError(PROVIDER, "upgradeWalletTier");
  }
  async getBanks(): Promise<BankDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getBanks");
  }
  async verifyBankAccount(): Promise<BankAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBankAccount");
  }
  async disburseFunds(): Promise<DisbursementDTO> {
    throw new UnsupportedOperationError(PROVIDER, "disburseFunds");
  }
  async getDisbursementStatus(): Promise<DisbursementDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getDisbursementStatus");
  }
  async verifyTransaction(): Promise<TransactionStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyTransaction");
  }

  // ── Unsupported: the card issuer owns all virtual-card operations ──────────────────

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
  async fundVirtualCard(): Promise<CardFundingReceipt> {
    throw new UnsupportedOperationError(PROVIDER, "fundVirtualCard");
  }
  async withdrawFromVirtualCard(): Promise<CardWithdrawalReceipt> {
    throw new UnsupportedOperationError(PROVIDER, "withdrawFromVirtualCard");
  }
  async getCardTransactions(): Promise<CardTransactionDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getCardTransactions");
  }
  async createCustomer(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createCustomer");
  }
  async verifyCustomerAddress(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCustomerAddress");
  }
  async getCustomer(): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getCustomer");
  }

  /**
   * Not applicable: this provider issues no cards, so it holds no card customer
   * to attach KYC to. Throwing rather than no-op'ing keeps the sync's "nothing to
   * do here" distinct from "submitted successfully".
   */
  async submitCustomerKyc(_params: {
    customerId: string;
    profile: VerifiedKycProfile;
  }): Promise<CustomerDTO> {
    throw new UnsupportedOperationError(PROVIDER, "submitCustomerKyc");
  }
  async terminateCustomerCards(): Promise<void> {
    throw new UnsupportedOperationError(PROVIDER, "terminateCustomerCards");
  }
  async listMerchantTokens(): Promise<MerchantTokenDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "listMerchantTokens");
  }
  async revokeMerchantToken(): Promise<{ success: boolean; merchantName: string }> {
    throw new UnsupportedOperationError(PROVIDER, "revokeMerchantToken");
  }
}
