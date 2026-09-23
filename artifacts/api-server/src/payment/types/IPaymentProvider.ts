/**
 * IPaymentProvider — The universal contract for all payment provider adapters.
 *
 * Adapters MUST:
 *   1. Implement every method declared here.
 *   2. Throw `UnsupportedOperationError` for features their provider doesn't support.
 *   3. Map all provider-specific errors to types from `errors.ts`.
 *   4. Return the DTOs defined in `dtos.ts` — never raw provider response shapes.
 *
 * The PaymentService resolves and calls the correct adapter via the Factory;
 * business logic must never instantiate adapters directly.
 */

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
  TransactionQueryContext,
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
} from "./dtos.js";

export type { HealthCheckDTO };

/**
 * Identifier for each concrete adapter — used as factory key.
 *
 * Provider scope (do not widen without explicit product-owner approval):
 *   psb         — 9PSB WAAS. Banking: wallets/NUBANs, identity, disbursements,
 *                 transaction verification, statements. PRIMARY.
 *                 ALSO the intended issuer of NGN virtual cards (product
 *                 decision, 2026-08-19) — but 9PSB's card-issuance API is not
 *                 yet documented anywhere PulsePay has access to. Every card
 *                 method on PsbAdapter throws UnsupportedOperationError until
 *                 that changes. See docs/9psb-card-issuance-open-questions.md
 *                 for the exact questions blocking implementation, and
 *                 `cards/provider-routing.ts` for how NGN card creation is
 *                 gated on this being ready (NGN_CARDS_VIA_9PSB env var).
 *   swerv       — virtual cards, USD and NGN. Added 2026-08-31 against Swerv's
 *                 published OpenAPI document rather than assumed shapes. Card
 *                 issuance, retrieval, freeze/unfreeze/terminate, transaction
 *                 retrieval and webhooks are implemented; every banking method
 *                 throws UnsupportedOperationError even though Swerv's API
 *                 offers payouts and wallets, because 9PSB owns banking here.
 *                 Card fund/withdraw transport exists but is gated behind
 *                 SWERV_ALLOW_MONEY_MOVEMENT (default off) pending PulsePay's
 *                 ledger and fee rules. See docs/swerv-card-integration.md.
 *   flutterwave — FALLBACK, scoped to ATM/debit-card wallet funding and bills.
 *   mock        — tests only.
 *
 * Monnify and Paystack were removed entirely on 2026-08-12. The card issuer that
 * preceded Swerv was removed on 2026-09-07: its integration never worked even for
 * USD, no card was ever issued through it, and production holds no row naming it.
 */
/**
 * Every provider PulsePay can name.
 *
 * NOT every entry implements this interface. `vtpass` is a BILLS-ONLY provider: it vends
 * airtime and data through `BILL_PROVIDERS` in bills.ts and has no accounts, transfers, cards
 * or KYC, so there is no `VtpassAdapter` and `PaymentProviderFactory` cannot resolve it. That is
 * correct rather than a gap — bills were deliberately kept off this interface (see
 * `FlutterwaveAdapter`: `deliverBill` "carries wallet-refund semantics that don't fit this
 * interface"), so a bills-only vendor has nothing to implement.
 *
 * `BILLS_ONLY_PROVIDERS` in ProviderCapabilities.ts stops such a name being selected for a
 * capability it cannot serve, which is what keeps the factory from ever being asked.
 */
export type ProviderName = "psb" | "swerv" | "flutterwave" | "vtpass" | "mock";

export interface IPaymentProvider {
  /** Identifies this adapter — must match a ProviderName key. */
  readonly providerName: ProviderName;

  // ── Virtual Accounts ───────────────────────────────────────────────────────
  createVirtualAccount(params: {
    accountReference: string;
    accountName: string;
    customerEmail: string;
    customerName: string;
    bvn?: string;
  }): Promise<VirtualAccountDTO>;

  getVirtualAccount(accountReference: string): Promise<VirtualAccountDTO>;

  // ── Identity Verification ──────────────────────────────────────────────────
  /**
   * Begin identity verification.
   *
   * A PENDING result means a second factor (OTP) was dispatched and identity is
   * NOT yet proven — callers must not grant a KYC tier on PENDING. Supplying
   * `image` selects the synchronous facial path where the provider supports it.
   */
  verifyBvn(params: {
    bvn: string;
    name: string;
    dateOfBirth: string; // YYYY-MM-DD
    mobileNo: string;
    image?: string;
    transactionRef?: string;
  }): Promise<BvnVerificationDTO>;

  /**
   * NIN lookup. 9PSB's identity endpoint requires a phone number and a caller
   * -supplied correlation ref, so both are accepted as optional extras rather
   * than being invented inside the adapter.
   */
  verifyNin(
    nin: string,
    opts?: { phoneNo?: string; transactionRef?: string; image?: string },
  ): Promise<NinVerificationDTO>;

  /**
   * Complete a pending OTP identity verification.
   * Only a `verified: true` result here proves identity.
   */
  completeIdentityOtp(
    transactionRef: string,
    otp: string,
  ): Promise<{ verified: boolean; message: string; responseCode?: string; identity?: VerifiedIdentityDTO }>;

  /**
   * Request a KYC tier upgrade on a provisioned wallet.
   *
   * Only the PROVIDER may grant a tier — never infer it locally from the fact
   * that a form was submitted. A PENDING result means the upgrade is under
   * review and the outcome will arrive by webhook.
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
  }): Promise<WalletTierUpgradeDTO>;

  /**
   * The DEDICATED tier-2 → tier-3 upgrade.
   *
   * 9PSB confirmed (15 Sep) that a customer already at tier 2 uses a SEPARATE endpoint —
   * `walletUpgrade-tier3-base64` — which needs only the wallet, BVN, NIN and a proof of address,
   * not the full tier-2 document bundle. Optional because it is 9PSB-specific: no other provider
   * implements a tier ladder, and the interface must not force them to stub it.
   */
  upgradeWalletToTier3?(params: {
    accountNumber: string;
    bvn: string;
    nin: string;
    proofOfAddressVerification: string;
  }): Promise<WalletTierUpgradeDTO>;

  // ── Banks ──────────────────────────────────────────────────────────────────
  getBanks(forceRefresh?: boolean): Promise<BankDTO[]>;

  verifyBankAccount(
    accountNumber: string,
    bankCode: string,
  ): Promise<BankAccountDTO>;

  // ── Disbursements ──────────────────────────────────────────────────────────
  disburseFunds(params: {
    amount: number;
    reference: string;
    narration: string;
    destinationBankCode: string;
    destinationAccountNumber: string;
    /**
     * The beneficiary's name, from a name enquiry. REQUIRED.
     *
     * This field was missing from the provider-agnostic contract entirely, one layer
     * above the defect that made every external transfer fail: 9PSB reject a
     * disbursement with `"name is required"`, and a contract with nowhere to put the
     * name guarantees that any route adopting this seam repeats that failure. It is
     * required rather than optional because there is no such thing as a bank transfer
     * with no beneficiary — every Nigerian payout carries the name a name enquiry
     * returned, and an adapter that does not need it can ignore it.
     */
    destinationAccountName: string;
    currency?: string;
    sourceAccountNumber: string;
    idempotencyKey?: string;
  }): Promise<DisbursementDTO>;

  /**
   * Query a disbursement's status.
   *
   * `ctx` carries the extra fields some providers mandate (9PSB §8 TSQ requires
   * amount/transactionType/transactionDate/accountNo in addition to the
   * reference). Providers that don't need it ignore it.
   */
  getDisbursementStatus(
    reference: string,
    ctx?: TransactionQueryContext,
  ): Promise<DisbursementDTO>;

  // ── Transaction Verification ───────────────────────────────────────────────
  verifyTransaction(
    transactionReference: string,
    ctx?: TransactionQueryContext,
  ): Promise<TransactionStatusDTO>;

  // ── Card Payments (ATM / Debit Card funding) ───────────────────────────────
  initializeCardPayment(params: {
    email: string;
    amountNgn: number;
    reference: string;
    callbackUrl: string;
    /** The customer's own name, so the provider's receipt greets them and not the merchant. */
    customerName?: string;
    metadata?: Record<string, unknown>;
  }): Promise<CardPaymentInitDTO>;

  verifyCardPayment(reference: string): Promise<CardPaymentVerifyDTO>;

  // ── Virtual Cards ──────────────────────────────────────────────────────────
  // Swerv issues both currencies. 9PSB remains the intended NGN issuer on the
  // original product decision, pending their card-issuance API docs — see the
  // ProviderName comment above and cards/provider-routing.ts. Every adapter must
  // still implement the full set below; an adapter that does not yet support cards
  // (e.g. PsbAdapter today, FlutterwaveAdapter always) throws
  // UnsupportedOperationError rather than omitting the method.
  createVirtualCard(params: {
    userId: string;
    currency: string;
    nameOnCard: string;
    fundingAmountUsd?: number;
    /**
     * The card scheme the CUSTOMER asked for, e.g. `VISA` or `MASTERCARD`.
     *
     * Optional, and absent means "whatever this deployment is configured for" — so every existing
     * caller, and both adapters that refuse card issuance outright, are unaffected.
     *
     * It exists because the scheme is a visible property of the product a customer is paying for:
     * some merchants take one network and not the other, and the logo is printed on the card face.
     * Deciding it from a deployment-wide environment variable made it an operator setting, which is
     * the wrong owner for a choice only the cardholder can make.
     *
     * An adapter is expected to VALIDATE it against what the provider actually issues and refuse
     * rather than substitute. Silently issuing a different network from the one somebody chose and
     * paid for is worse than refusing, because the card arrives looking wrong and the money is gone.
     */
    network?: string;
  }): Promise<VirtualCardDTO>;

  getVirtualCard(cardId: string): Promise<VirtualCardDTO>;

  listVirtualCards(userId: string): Promise<VirtualCardDTO[]>;

  freezeVirtualCard(cardId: string): Promise<CardStatusDTO>;

  unfreezeVirtualCard(cardId: string): Promise<CardStatusDTO>;

  terminateVirtualCard(cardId: string): Promise<void>;

  /**
   * Fund a card at the issuer.
   *
   * Returns a receipt rather than the card, for the reason set out on `CardFundingReceipt`:
   * the issuer's transaction id is what stops the `FUNDING` webhook crediting the same funding
   * a second time. It used to return `VirtualCardDTO`, and every caller threw that away.
   *
   * Implementations MUST treat a non-settled provider answer as a throw, not as a quiet
   * success — a 200 whose body says `FAILED` is a failed funding.
   */
  /**
   * Fund a card in the CARD's own currency.
   *
   * `currency` is REQUIRED, and that is the point: this used to take `amountUsd` and the Swerv
   * adapter hardcoded `"USD"` when converting to the wire amount. A naira card funded through
   * it therefore had a dollar unit rule applied to a naira figure. Making the currency an
   * argument means the compiler asks every caller which currency it is moving.
   */
  fundVirtualCard(
    cardId: string,
    amount: number,
    currency: string,
  ): Promise<CardFundingReceipt>;

  /**
   * Instruct the issuer to move funds off the card.
   *
   * Returns a receipt rather than just the refreshed card, because the issuer's identifier
   * for the transaction it created is what lets a later settlement webhook be matched to
   * this exact withdrawal. See `CardWithdrawalReceipt` for why that changed.
   *
   * An adapter that has no identifier to give returns nulls; it must not invent one.
   */
  /** Withdraw from a card in the CARD's own currency. See `fundVirtualCard` on the currency. */
  withdrawFromVirtualCard(
    cardId: string,
    amount: number,
    currency: string,
  ): Promise<CardWithdrawalReceipt>;

  /**
   * Push a card PIN to the issuer, for issuers that hold one.
   *
   * Optional because a card PIN is genuinely not a universal capability: some issuers hold
   * the PIN, some have no PIN concept for the product, and PulsePay additionally keeps its
   * own PIN for the checks it performs itself. An adapter that cannot do this omits the
   * method rather than throwing, and `cardPinCurrencies` below is how the card service
   * knows which it is BEFORE telling a customer their PIN was set.
   *
   * Never log the PIN, never store it, never echo it.
   */
  setCardPin?(cardId: string, pin: string): Promise<void>;

  /**
   * Card currencies for which this issuer accepts a PIN.
   *
   * Needed because support is per-product, not per-issuer: Swerv documents
   * `PATCH /cards/{id}/pin` for NGN Verve cards only. Without this the card service would
   * have to attempt the call and interpret a failure, which cannot distinguish "this
   * product has no PIN" from "the issuer was briefly unreachable" — and those must produce
   * different answers for the customer.
   */
  readonly cardPinCurrencies?: readonly string[];

  /**
   * Whether this issuer can list and revoke the merchants holding billing access to a card.
   *
   * Declared rather than discovered, for the same reason as `cardPinCurrencies`: every adapter has
   * a `listMerchantTokens` method because the interface requires one, and an adapter without the
   * capability throws `UnsupportedOperationError` from it. Attempting the call to find out means a
   * customer taps "Connected Subscriptions" and is shown an error — which is precisely what
   * happened. Swerv has no such API, so a Swerv card was answering a deliberate
   * `UNSUPPORTED_OPERATION` that `internalError` then laundered into "Something went wrong on our
   * side. Please try again".
   *
   * Undefined reads as FALSE. Under-promising hides a row; over-promising shows a customer a
   * feature that errors on every tap.
   */
  readonly supportsMerchantTokens?: boolean;

  /**
   * When a withdrawal from this issuer is actually settled.
   *
   * `"SYNCHRONOUS"` — a successful `withdrawFromVirtualCard` means the funds have moved.
   * `"CONFIRMED_BY_WEBHOOK"` — the call only ACCEPTS the withdrawal; settlement arrives
   * later as a webhook, and the customer must not be credited until it does.
   *
   * Declared here rather than branched on provider name inside the card service, so the
   * one module that knows a given API's semantics is that API's own adapter. Omitting it
   * means `"SYNCHRONOUS"`, which is the historical behaviour and true of every adapter
   * that does not set it.
   */
  readonly withdrawalSettlement?: "SYNCHRONOUS" | "CONFIRMED_BY_WEBHOOK";

  getCardTransactions(cardId: string): Promise<CardTransactionDTO[]>;

  // ── Customer Management ────────────────────────────────────────────────────
  createCustomer(params: {
    firstName: string;
    lastName: string;
    email: string;
    bvn: string;
    dateOfBirth: string;
    phone: string;
  }): Promise<CustomerDTO>;

  verifyCustomerAddress(params: {
    customerId: string;
    address: string;
    city: string;
    state: string;
    country?: string;
    documentType?: string;
    documentUrl?: string;
  }): Promise<CustomerDTO>;

  getCustomer(customerId: string): Promise<CustomerDTO>;

  /**
   * Submit KYC that PulsePay has already verified, for an existing customer.
   *
   * Called by `cards/kycSync.ts` after each PulsePay KYC tier is approved, so that a
   * customer is already verified at the issuer before they ask for a card. The
   * `profile` carries only PulsePay-verified fields (see `VerifiedKycProfile`), so an
   * adapter may forward it as approved information.
   *
   * The adapter decides which provider calls that requires — one endpoint or several,
   * and which of the provider's own KYC tiers `profile.tier` satisfies. That mapping
   * is provider-specific and must not leak into the caller.
   *
   * Return the customer as the provider now sees it, including `cardEligible` where
   * the provider's answer allows that to be determined. Adapters whose provider has
   * no customer-KYC concept throw `UnsupportedOperationError`, which the sync treats
   * as "nothing to do" rather than as a failure to retry.
   */
  submitCustomerKyc(params: {
    customerId: string;
    profile: VerifiedKycProfile;
  }): Promise<CustomerDTO>;

  terminateCustomerCards(customerId: string): Promise<void>;

  // ── Merchant Tokens ────────────────────────────────────────────────────────
  listMerchantTokens(cardId: string): Promise<MerchantTokenDTO[]>;

  revokeMerchantToken(
    cardId: string,
    tokenId: string,
  ): Promise<{ success: boolean; merchantName: string }>;

  // ── Webhooks ───────────────────────────────────────────────────────────────
  /** Verify signature and parse a raw webhook payload into a standardized event. */
  processWebhook(
    rawPayload: Record<string, unknown>,
    signature: string,
  ): Promise<WebhookEventDTO>;

  // ── Health ─────────────────────────────────────────────────────────────────
  checkProviderHealth(): Promise<HealthCheckDTO>;
}
