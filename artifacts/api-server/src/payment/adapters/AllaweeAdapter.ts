/**
 * AllaweeAdapter — IPaymentProvider implementation backed by Allawee.
 *
 * Supported operations:
 *   - createVirtualCard / getVirtualCard / listVirtualCards
 *   - freezeVirtualCard / unfreezeVirtualCard / terminateVirtualCard
 *   - fundVirtualCard / withdrawFromVirtualCard / getCardTransactions
 *   - createCustomer / verifyCustomerAddress / getCustomer / terminateCustomerCards
 *   - listMerchantTokens / revokeMerchantToken
 *   - checkProviderHealth
 *
 * Safe-mock mode: automatically activated when ALLAWEE_API_KEY is missing
 * or is a test/sandbox key (not starting with "live_"). Mock cards allow
 * full UI testing without any real card issuance.
 */

import * as allawee from "../../allawee.js";
import { paymentConfig } from "../config/PaymentConfig.js";
import { recordProviderFailure } from "../../providerDiag.js";
import { classifyProviderError, UnsupportedOperationError } from "../types/errors.js";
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
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
  VirtualCardStatus,
  MerchantTokenStatus,
  CustomerStatus,
} from "../types/dtos.js";

const PROVIDER = "allawee";

// ── Mock card generation ──────────────────────────────────────────────────────

function generateMockCardNumber(currency: string): string {
  const prefix = currency === "NGN" ? "5061" : "5412";
  const middle = Array.from({ length: 12 }, () => Math.floor(Math.random() * 10)).join("");
  return prefix + middle;
}

function makeMockCard(params: {
  currency: string;
  nameOnCard: string;
}): VirtualCardDTO {
  const mockId = `MOCK-${params.currency}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const fullCardNumber = generateMockCardNumber(params.currency);
  const last4 = fullCardNumber.slice(-4);
  const cvv = Math.floor(100 + Math.random() * 900).toString();
  return {
    cardId: mockId,
    maskedNumber: `•••• •••• •••• ${last4}`,
    fullCardNumber,
    cvv,
    expiryMonth: "12",
    expiryYear: "2028",
    cardType: params.currency === "NGN" ? "VERVE" : "MASTERCARD",
    currency: params.currency,
    balance: 0,
    status: "active",
    nameOnCard: params.nameOnCard,
    providerRef: mockId,
    isMock: true,
  };
}

// ── Mappers ───────────────────────────────────────────────────────────────────

function toVirtualCardDTO(
  raw: allawee.AllaweeCard,
  nameOnCard: string,
): VirtualCardDTO {
  return {
    cardId: raw.id,
    maskedNumber: raw.cardNumber,
    expiryMonth: raw.expiryMonth,
    expiryYear: raw.expiryYear,
    cvv: raw.cvv,
    cardType: raw.cardType,
    currency: raw.currency,
    balance: raw.balance,
    status: raw.status as VirtualCardStatus,
    nameOnCard,
    providerRef: raw.id,
    isMock: false,
  };
}

function toCustomerDTO(raw: allawee.AllaweeCustomer): CustomerDTO {
  return {
    customerId: raw.id,
    firstName: raw.firstName,
    lastName: raw.lastName,
    email: raw.email,
    status: raw.status as CustomerStatus,
  };
}

function toMerchantTokenDTO(raw: allawee.MerchantToken): MerchantTokenDTO {
  return {
    id: raw.id,
    merchantName: raw.merchantName,
    merchantId: raw.merchantId,
    category: raw.category,
    lastChargeDate: raw.lastChargeDate,
    lastChargeAmount: raw.lastChargeAmount,
    currency: raw.currency,
    status: raw.status as MerchantTokenStatus,
    createdAt: raw.createdAt,
  };
}

// ── Mock merchant tokens ──────────────────────────────────────────────────────

const MOCK_MERCHANT_TOKENS: allawee.MerchantToken[] = [
  {
    id: "tok_netflix_001",
    merchantName: "Netflix",
    merchantId: "netflix.com",
    category: "Entertainment",
    lastChargeDate: new Date(Date.now() - 5 * 86400_000).toISOString(),
    lastChargeAmount: 7.99,
    currency: "USD",
    status: "active",
    createdAt: new Date(Date.now() - 90 * 86400_000).toISOString(),
  },
  {
    id: "tok_spotify_002",
    merchantName: "Spotify",
    merchantId: "spotify.com",
    category: "Music",
    lastChargeDate: new Date(Date.now() - 12 * 86400_000).toISOString(),
    lastChargeAmount: 9.99,
    currency: "USD",
    status: "active",
    createdAt: new Date(Date.now() - 180 * 86400_000).toISOString(),
  },
  {
    id: "tok_openai_003",
    merchantName: "ChatGPT Plus",
    merchantId: "openai.com",
    category: "AI & Productivity",
    lastChargeDate: new Date(Date.now() - 2 * 86400_000).toISOString(),
    lastChargeAmount: 20.0,
    currency: "USD",
    status: "active",
    createdAt: new Date(Date.now() - 45 * 86400_000).toISOString(),
  },
];

// In-memory set of revoked mock tokens (cleared on restart — fine for dev/test)
const revokedMockTokens = new Set<string>();

// ── Adapter ───────────────────────────────────────────────────────────────────

export class AllaweeAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = "allawee";

  private get effectiveMock(): boolean {
    return paymentConfig.allawee.effectiveMock;
  }

  private isMockCard(cardId: string): boolean {
    return this.effectiveMock || cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-");
  }

  // ── Virtual Cards ──────────────────────────────────────────────────────────

  async createVirtualCard(params: {
    userId: string;
    currency: string;
    nameOnCard: string;
    fundingAmountUsd?: number;
  }): Promise<VirtualCardDTO> {
    // Mock issuance only when explicitly opted in. The old condition also mocked
    // ANY NGN card unconditionally, so NGN virtual cards have never been real —
    // see the note on mockCardsAllowed in PaymentConfig.
    if (this.effectiveMock) {
      console.warn(
        `[AllaweeAdapter] ALLOW_MOCK_CARDS=true — issuing a MOCK ${params.currency} card. ` +
        "This card does not exist at the issuer and cannot transact.",
      );
      return makeMockCard(params);
    }
    if (!paymentConfig.allawee.enabled) {
      throw new Error(
        "Virtual cards are unavailable: ALLAWEE_API_KEY is not configured. " +
        "Refusing to issue a card that does not exist at the issuer.",
      );
    }
    try {
      const raw = await allawee.createCard({
        userId: params.userId,
        currency: params.currency,
        nameOnCard: params.nameOnCard,
        fundingAmount: params.fundingAmountUsd ?? 0,
      });
      return toVirtualCardDTO(raw, params.nameOnCard);
    } catch (err) {
      // NEVER silently substitute a fabricated card for a failed issuance. The
      // customer would be shown a PAN and CVV that belong to no card, and every
      // payment attempt would fail with no explanation. Surface the real error.
      const msg = (err as Error).message;
      console.error(`[AllaweeAdapter] createVirtualCard FAILED for ${params.currency}: ${msg}`);
      /*
       * Recorded here, at the boundary, rather than in the route.
       *
       * Wrapping discards the provider's status, code and field-level detail —
       * the route sees only this sentence — so a refusal recorded upstream of
       * the wrap is the only place the diagnosis survives. `cause` keeps the
       * original for anything that wants to inspect it.
       */
      recordProviderFailure("allawee", (err as any)?.operation ?? "POST /cards", err);
      throw new Error(`Card issuance failed at the provider: ${msg}`, { cause: err });
    }
  }

  async getVirtualCard(cardId: string): Promise<VirtualCardDTO> {
    if (this.isMockCard(cardId)) {
      // Return a synthetic card for mock IDs — callers persist real fields in DB
      return {
        cardId,
        maskedNumber: "•••• •••• •••• 0000",
        expiryMonth: "12",
        expiryYear: "2028",
        cardType: "MASTERCARD",
        currency: "USD",
        balance: 0,
        status: "active",
        nameOnCard: "MOCK CARD",
        providerRef: cardId,
        isMock: true,
      };
    }
    try {
      const raw = await allawee.getCard(cardId);
      return toVirtualCardDTO(raw, "");
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getVirtualCard");
    }
  }

  async listVirtualCards(userId: string): Promise<VirtualCardDTO[]> {
    if (this.effectiveMock) return [];
    try {
      const cards = await allawee.listCards(userId);
      return cards.map((c) => toVirtualCardDTO(c, ""));
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "listVirtualCards");
    }
  }

  async freezeVirtualCard(cardId: string): Promise<CardStatusDTO> {
    if (this.isMockCard(cardId)) return { cardId, status: "frozen" };
    try {
      await allawee.freezeCard(cardId);
      return { cardId, status: "frozen" };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "freezeVirtualCard");
    }
  }

  async unfreezeVirtualCard(cardId: string): Promise<CardStatusDTO> {
    if (this.isMockCard(cardId)) return { cardId, status: "active" };
    try {
      await allawee.unfreezeCard(cardId);
      return { cardId, status: "active" };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "unfreezeVirtualCard");
    }
  }

  async terminateVirtualCard(cardId: string): Promise<void> {
    if (this.isMockCard(cardId)) return;
    try {
      await allawee.terminateCard(cardId);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "terminateVirtualCard");
    }
  }

  async fundVirtualCard(cardId: string, amountUsd: number): Promise<VirtualCardDTO> {
    if (this.isMockCard(cardId)) {
      return {
        cardId,
        maskedNumber: "•••• •••• •••• 0000",
        expiryMonth: "12",
        expiryYear: "2028",
        cardType: "MASTERCARD",
        currency: "USD",
        balance: amountUsd,
        status: "active",
        nameOnCard: "MOCK CARD",
        providerRef: cardId,
        isMock: true,
      };
    }
    try {
      const raw = await allawee.fundCard(cardId, amountUsd);
      return toVirtualCardDTO(raw, "");
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "fundVirtualCard");
    }
  }

  async withdrawFromVirtualCard(cardId: string, amountUsd: number): Promise<VirtualCardDTO> {
    if (this.isMockCard(cardId)) {
      return {
        cardId,
        maskedNumber: "•••• •••• •••• 0000",
        expiryMonth: "12",
        expiryYear: "2028",
        cardType: "MASTERCARD",
        currency: "USD",
        balance: 0,
        status: "active",
        nameOnCard: "MOCK CARD",
        providerRef: cardId,
        isMock: true,
      };
    }
    try {
      const raw = await allawee.withdrawFromCard(cardId, amountUsd);
      return toVirtualCardDTO(raw, "");
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "withdrawFromVirtualCard");
    }
  }

  async getCardTransactions(cardId: string): Promise<CardTransactionDTO[]> {
    if (this.isMockCard(cardId)) return [];
    try {
      const raw = await allawee.getCardTransactions(cardId);
      return (raw ?? []).map((t: any) => ({
        id: t.id ?? "",
        type: t.type ?? "debit",
        amount: t.amount ?? 0,
        currency: t.currency ?? "USD",
        description: t.description ?? t.narration ?? "",
        merchantName: t.merchant?.name ?? t.merchantName,
        date: t.date ?? t.createdAt ?? new Date().toISOString(),
        status: t.status ?? "completed",
      }));
    } catch {
      return [];
    }
  }

  // ── Customer Management ────────────────────────────────────────────────────

  async createCustomer(params: {
    firstName: string;
    lastName: string;
    email: string;
    bvn: string;
    dateOfBirth: string;
    phone: string;
  }): Promise<CustomerDTO> {
    try {
      const raw = await allawee.createCustomer(params);
      return toCustomerDTO(raw);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "createCustomer");
    }
  }

  async verifyCustomerAddress(params: {
    customerId: string;
    address: string;
    city: string;
    state: string;
    country?: string;
    documentType?: string;
    documentUrl?: string;
  }): Promise<CustomerDTO> {
    try {
      const raw = await allawee.verifyCustomerAddress(params);
      return toCustomerDTO(raw);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "verifyCustomerAddress");
    }
  }

  async getCustomer(customerId: string): Promise<CustomerDTO> {
    try {
      const raw = await allawee.getCustomer(customerId);
      return toCustomerDTO(raw);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "getCustomer");
    }
  }

  async terminateCustomerCards(customerId: string): Promise<void> {
    try {
      await allawee.terminateCustomerCards(customerId);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "terminateCustomerCards");
    }
  }

  // ── Merchant Tokens ────────────────────────────────────────────────────────

  async listMerchantTokens(cardId: string): Promise<MerchantTokenDTO[]> {
    if (this.isMockCard(cardId)) {
      return MOCK_MERCHANT_TOKENS.filter((t) => !revokedMockTokens.has(t.id)).map(toMerchantTokenDTO);
    }
    try {
      const raw = await allawee.listMerchantTokens(cardId);
      return raw.map(toMerchantTokenDTO);
    } catch (err) {
      console.warn("[AllaweeAdapter] listMerchantTokens failed:", (err as Error).message);
      return [];
    }
  }

  async revokeMerchantToken(
    cardId: string,
    tokenId: string,
  ): Promise<{ success: boolean; merchantName: string }> {
    const mockToken = MOCK_MERCHANT_TOKENS.find((t) => t.id === tokenId);
    const merchantName = mockToken?.merchantName ?? tokenId;

    if (this.isMockCard(cardId)) {
      revokedMockTokens.add(tokenId);
      return { success: true, merchantName };
    }
    try {
      await allawee.revokeMerchantToken(cardId, tokenId);
      return { success: true, merchantName };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "revokeMerchantToken");
    }
  }

  // ── Unsupported operations ─────────────────────────────────────────────────

  async createVirtualAccount(_params: never): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "createVirtualAccount");
  }

  async getVirtualAccount(_accountReference: string): Promise<VirtualAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getVirtualAccount");
  }

  async verifyBvn(_params: never): Promise<BvnVerificationDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBvn");
  }

  async verifyNin(_nin: string): Promise<NinVerificationDTO> {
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

  async getBanks(_forceRefresh?: boolean): Promise<BankDTO[]> {
    throw new UnsupportedOperationError(PROVIDER, "getBanks");
  }

  async verifyBankAccount(_accountNumber: string, _bankCode: string): Promise<BankAccountDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyBankAccount");
  }

  async disburseFunds(_params: never): Promise<DisbursementDTO> {
    throw new UnsupportedOperationError(PROVIDER, "disburseFunds");
  }

  async getDisbursementStatus(_reference: string): Promise<DisbursementDTO> {
    throw new UnsupportedOperationError(PROVIDER, "getDisbursementStatus");
  }

  async verifyTransaction(_transactionReference: string): Promise<TransactionStatusDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyTransaction");
  }

  async initializeCardPayment(_params: never): Promise<CardPaymentInitDTO> {
    throw new UnsupportedOperationError(PROVIDER, "initializeCardPayment");
  }

  async verifyCardPayment(_reference: string): Promise<CardPaymentVerifyDTO> {
    throw new UnsupportedOperationError(PROVIDER, "verifyCardPayment");
  }

  async processWebhook(
    _rawPayload: Record<string, unknown>,
    _signature: string,
  ): Promise<WebhookEventDTO> {
    throw new UnsupportedOperationError(PROVIDER, "processWebhook");
  }

  // ── Health ─────────────────────────────────────────────────────────────────

  async checkProviderHealth(): Promise<HealthCheckDTO> {
    if (!paymentConfig.allawee.enabled) {
      return {
        provider: PROVIDER,
        healthy: false,
        latencyMs: 0,
        message: "Allawee not configured (mock mode active)",
      };
    }
    const start = Date.now();
    try {
      await allawee.listCards("_healthcheck_");
      return { provider: PROVIDER, healthy: true, latencyMs: Date.now() - start };
    } catch (err) {
      // A 404/not-found for the probe user is fine — means the API is reachable
      const msg = (err as Error).message ?? "";
      const isReachable = msg.includes("404") || msg.includes("not found");
      return {
        provider: PROVIDER,
        healthy: isReachable,
        latencyMs: Date.now() - start,
        message: isReachable ? "API reachable" : msg,
      };
    }
  }
}
