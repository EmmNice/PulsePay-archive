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
  CardFundingReceipt,
  CardWithdrawalReceipt,
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  VerifiedKycProfile,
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

/*
 * REMOVED: MOCK_MERCHANT_TOKENS — a hardcoded Netflix / Spotify / ChatGPT Plus
 * array, and the in-memory `revokedMockTokens` Set that went with it.
 *
 * These were served to real customers. `isMockCard()` returned true for any card
 * whose id begins "MOCK-" or "PENDING-" regardless of environment (see the note
 * on `assertIssuedAtProvider` below), and every card in the database was a
 * `MOCK-` card for a long stretch of this project's history. So a customer
 * opening Card Settings → Connected Subscriptions on their own card was shown
 * three subscriptions they had never signed up for, with plausible-looking
 * "last charged" dates computed from `Date.now()`, each with a working Revoke
 * button that added the id to an in-memory Set, reported success, wrote a
 * `card_token_revoked` audit row, and forgot the whole thing on next deploy.
 *
 * There is nothing to replace it with: `allawee.listMerchantTokens` already
 * fetches the real linked accounts from the issuer. Cards the issuer has never
 * heard of now refuse the operation instead of inventing an answer.
 */

// ── Adapter ───────────────────────────────────────────────────────────────────

export class AllaweeAdapter implements IPaymentProvider {
  readonly providerName: ProviderName = "allawee";

  private get effectiveMock(): boolean {
    return paymentConfig.allawee.effectiveMock;
  }

  /**
   * Mock mode, and ONLY mock mode.
   *
   * This used to read
   *
   *     this.effectiveMock || cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-")
   *
   * and that was the single most damaging line in the payment layer. `effectiveMock`
   * is properly double-gated (`ALLOW_MOCK_CARDS === "true" && !isProduction`, see
   * PaymentConfig), but the two prefix clauses were gated on **nothing**. They are
   * keyed on persisted data, so they fired in production, with every flag off, for
   * any legacy card — and the comments in PaymentConfig and MockFacialProvider record
   * that every card in the database was a `MOCK-` card at one point.
   *
   * The consequence was not a cosmetic placeholder. It fabricated funding
   * confirmations (`fundVirtualCard` returned `balance: amountUsd` without ever
   * contacting the issuer), fabricated freeze and terminate results, fabricated card
   * faces bearing "MOCK CARD", and fabricated the connected-subscriptions list.
   * `readiness.ts` could not see any of it, because `fabricatedDataSwitches` only
   * inspects the env flags — so the readiness report said "no fabricated data" while
   * this branch was serving it.
   */
  private isMockCard(_cardId: string): boolean {
    return this.effectiveMock;
  }

  /**
   * Refuse an operation on a card the issuer has never heard of.
   *
   * `MOCK-` and `PENDING-` ids are cards that exist in our database but not at
   * Allawee — `cards/lifecycle.ts` uses the same prefix test to mean exactly that.
   * Sending such an id to the real API would produce an opaque 404; fabricating a
   * response is what caused the reported bug. Neither is acceptable, so the
   * operation is refused with a sentence that says what is actually true.
   */
  private assertIssuedAtProvider(cardId: string, operation: string): void {
    if (cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-")) {
      const err: any = new Error(
        "This card was never issued, so it cannot be used or managed. " +
        "Please contact support to have it removed and a real card issued.",
      );
      err.code = "CARD_NOT_ISSUED";
      err.operation = operation;
      console.error(
        `[AllaweeAdapter] ${operation} refused for un-issued card ${cardId} — ` +
        "no provider record exists. Refusing to fabricate a response.",
      );
      throw err;
    }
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
      // Dev/test only, and now honest about it: `nameOnCard: "MOCK CARD"` was the
      // same class of defect as the "JOHN DOE (Dev Mode)" name that was removed
      // from the transfer name enquiry — a placeholder identity presented as real.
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
    this.assertIssuedAtProvider(cardId, "getVirtualCard");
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
    // Reporting "frozen" for a card we never told the issuer about is the worst
    // possible lie in a card product: the customer believes the card is blocked.
    this.assertIssuedAtProvider(cardId, "freezeVirtualCard");
    try {
      await allawee.freezeCard(cardId);
      return { cardId, status: "frozen" };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "freezeVirtualCard");
    }
  }

  async unfreezeVirtualCard(cardId: string): Promise<CardStatusDTO> {
    if (this.isMockCard(cardId)) return { cardId, status: "active" };
    this.assertIssuedAtProvider(cardId, "unfreezeVirtualCard");
    try {
      await allawee.unfreezeCard(cardId);
      return { cardId, status: "active" };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "unfreezeVirtualCard");
    }
  }

  async terminateVirtualCard(cardId: string): Promise<void> {
    if (this.isMockCard(cardId)) return;
    /*
     * Deliberately NOT refused for un-issued cards.
     *
     * Terminating a card the issuer never had is a no-op at the provider and the
     * right outcome locally: the customer wants the dead card gone, and our own
     * lifecycle transition is what actually removes it. Refusing here would trap
     * a `MOCK-` card in the customer's list with no way to delete it. This is the
     * one operation where "nothing to send upstream" genuinely means success.
     */
    if (cardId.startsWith("MOCK-") || cardId.startsWith("PENDING-")) {
      console.warn(
        `[AllaweeAdapter] terminateVirtualCard: ${cardId} was never issued at the provider — ` +
        "nothing to terminate upstream, allowing local removal to proceed.",
      );
      return;
    }
    try {
      await allawee.terminateCard(cardId);
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "terminateVirtualCard");
    }
  }

  /**
   * Allawee funding.
   *
   * Returns a `CardFundingReceipt` to satisfy the interface, with both identifiers and the
   * status NULL: Allawee's `POST /cards/{id}/fund` returns a card object, not a transaction
   * envelope, so there is no id to record and no issuer status to quote. `providerStatus: null`
   * is the honest value and the funding webhook dedupe simply has nothing to match on for an
   * Allawee card — which is the behaviour that existed before, not a regression.
   */
  async fundVirtualCard(cardId: string, amountUsd: number): Promise<CardFundingReceipt> {
    if (this.isMockCard(cardId)) {
      return {
        card: {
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
        },
        providerTransactionId: null,
        providerReference: null,
        providerStatus: null,
      };
    }
    /*
     * The most serious of the fabrications this branch used to produce.
     *
     * `balance: amountUsd` was returned without any call to the issuer, so the
     * customer was told their money had landed on the card. Their wallet was
     * genuinely debited by the route; the card was never credited, because the
     * card does not exist. Money left and nothing arrived, and the response said
     * it had worked.
     */
    this.assertIssuedAtProvider(cardId, "fundVirtualCard");
    try {
      const raw = await allawee.fundCard(cardId, amountUsd);
      return {
        card: toVirtualCardDTO(raw, ""),
        providerTransactionId: null,
        providerReference: null,
        providerStatus: null,
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "fundVirtualCard");
    }
  }

  async withdrawFromVirtualCard(cardId: string, amountUsd: number): Promise<CardWithdrawalReceipt> {
    /*
     * Nulls for both identifiers, deliberately.
     *
     * Allawee's withdraw response is not known to carry a transaction id, and this adapter
     * has never issued a card in production (see `docs/allawee-integration-gap.md`), so
     * there is no observed payload to read one from. Returning null is the honest answer and
     * keeps the card-and-amount fallback in `matchPendingWithdrawal` as this provider's
     * correlation path — inventing an id here would be worse than having none, because it
     * would look like an exact match downstream.
     */
    if (this.isMockCard(cardId)) {
      return {
        card: {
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
        },
        providerTransactionId: null,
        providerReference: null,
      };
    }
    this.assertIssuedAtProvider(cardId, "withdrawFromVirtualCard");
    try {
      const raw = await allawee.withdrawFromCard(cardId, amountUsd);
      return {
        card: toVirtualCardDTO(raw, ""),
        providerTransactionId: null,
        providerReference: null,
      };
    } catch (err) {
      throw classifyProviderError(PROVIDER, err, "withdrawFromVirtualCard");
    }
  }

  async getCardTransactions(cardId: string): Promise<CardTransactionDTO[]> {
    if (this.isMockCard(cardId)) return [];
    this.assertIssuedAtProvider(cardId, "getCardTransactions");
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

  /**
   * Forward PulsePay-verified KYC to Allawee.
   *
   * Allawee's only documented post-creation KYC call is the address/document
   * verification, so that is the one this maps onto — and only when PulsePay actually
   * has a verified structured address to send. Anything else would be inventing a
   * request shape, which is precisely what `docs/allawee-integration-gap.md` records
   * going wrong here before: every field of `POST /customers` was rejected as unknown
   * because the body had been guessed rather than read off the contract.
   *
   * With no address to send there is nothing this provider can be told, so it throws
   * `UnsupportedOperationError` — which the KYC sync records as "nothing to do"
   * rather than retrying forever.
   */
  async submitCustomerKyc(params: {
    customerId: string;
    profile: VerifiedKycProfile;
  }): Promise<CustomerDTO> {
    const { address } = params.profile;
    if (!address) {
      throw new UnsupportedOperationError(
        PROVIDER,
        "submitCustomerKyc without an address (Allawee documents no other post-creation KYC call)",
      );
    }
    return this.verifyCustomerAddress({
      customerId: params.customerId,
      address: address.street,
      city: address.city,
      state: address.state,
      country: address.country,
      documentType: params.profile.documentType,
    });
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

  /** Allawee does expose these, so the Connected Subscriptions row is real for its cards. */
  readonly supportsMerchantTokens = true;

  async listMerchantTokens(cardId: string): Promise<MerchantTokenDTO[]> {
    // In mock mode there are no linked accounts, and there is no honest way to
    // invent any. An empty list is the truth for a card that cannot be charged.
    if (this.isMockCard(cardId)) return [];
    this.assertIssuedAtProvider(cardId, "listMerchantTokens");
    try {
      const raw = await allawee.listMerchantTokens(cardId);
      return raw.map(toMerchantTokenDTO);
    } catch (err) {
      /*
       * Previously `return []` — which rendered the "No merchants connected"
       * empty state. That reads as "nothing can charge this card", a security
       * assurance, when the truth was "we could not reach the issuer and do not
       * know". A customer checking what can bill their card deserves the
       * difference. Propagate, and let the screen show its error state.
       */
      throw classifyProviderError(PROVIDER, err, "listMerchantTokens");
    }
  }

  async revokeMerchantToken(
    cardId: string,
    tokenId: string,
  ): Promise<{ success: boolean; merchantName: string }> {
    /*
     * No mock branch. It used to add the id to an in-memory Set and report
     * success — so the customer was told "Netflix can no longer charge this card",
     * a `card_token_revoked` audit row was written, and the subscription
     * reappeared on the next deploy. A revocation that did not happen must never
     * be reported as one.
     */
    this.assertIssuedAtProvider(cardId, "revokeMerchantToken");

    /*
     * Resolve the merchant's real name from the issuer before revoking, so the
     * confirmation the customer reads and the audit row we write both name the
     * merchant that was actually removed. This replaces a lookup against the
     * hardcoded mock array, which meant a genuine revoke could be reported under
     * a fabricated merchant name if the token ids happened to collide.
     *
     * Best-effort: a failure here must not block the revocation itself, which is
     * the security-relevant action.
     */
    let merchantName = tokenId;
    try {
      const tokens = await allawee.listMerchantTokens(cardId);
      merchantName = tokens.find((t) => t.id === tokenId)?.merchantName ?? tokenId;
    } catch {
      // Leave the id as the label; the revoke below still runs.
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
