/**
 * Shared Data Transfer Objects (DTOs)
 *
 * All adapters return these standardized types. Business logic must depend only
 * on DTOs, never on raw provider response shapes.
 *
 * Security rules:
 *   - BVN, NIN, CVV, and full card PANs must never appear in logs.
 *   - Masked PAN (last-4) is safe to log.
 *   - DTOs intentionally do NOT expose full PAN or raw CVV except where
 *     strictly required (e.g. freshly-issued card reveal — handled separately).
 */

// ── Virtual Accounts ──────────────────────────────────────────────────────────

export interface BankAccountEntryDTO {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

/**
 * A provisioned virtual account / wallet NUBAN.
 *
 * Shape note: this used to carry a `banks[]` array because Monnify could return
 * several collection accounts for one reference. With Monnify removed (2026-08-12),
 * 9PSB is the sole provisioner and returns exactly ONE wallet account, so the
 * DTO is flat. `banks` is retained as an optional convenience for any consumer
 * that still wants to iterate a list.
 */
export interface VirtualAccountDTO {
  accountReference: string;
  accountNumber: string;
  bankCode: string;
  bankName: string;
  accountName: string;
  customerName: string;
  customerEmail: string;
  currency?: string;
  status?: string;
  createdAt?: string;
  meta?: Record<string, unknown>;
  /** Optional multi-account view; single-element for 9PSB. */
  banks?: BankAccountEntryDTO[];
}

// ── Identity Verification ─────────────────────────────────────────────────────

export type BvnMatchStatus = "FULL_MATCH" | "PARTIAL_MATCH" | "NO_MATCH";

/**
 * The identity record a provider resolves once verification is fully proven.
 *
 * Modelled explicitly rather than left as `unknown` because callers legitimately
 * need to read it: `gender` in particular is mandatory for 9PSB wallet opening
 * and this record is the only authoritative source for it (it comes from the
 * BVN/NIN record, which is what wallet opening validates against). Typing it as
 * `unknown` meant that fact could only be reached through a cast.
 *
 * Field formats vary per provider and per identity type — 9PSB returns
 * `dateOfBirth` as "1997-05-05" for a BVN but "09-04-1989" for a NIN, and
 * `gender` as "Male" vs "m" — so values are carried through as reported and
 * normalised at the point of use, never assumed here.
 */
export interface VerifiedIdentityDTO {
  validated: boolean;
  identityNo?: string;
  type?: "BVN" | "NIN";
  firstName?: string;
  lastName?: string;
  middleName?: string;
  dateOfBirth?: string;
  gender?: string;
  phoneNumber?: string;
  email?: string;
  address?: string;
  message?: string;
}

export interface BvnVerificationDTO {
  bvn: string;           // Masked: "****1234"
  /** Provider-reported identity fields, when the lookup resolved synchronously. */
  firstName?: string;
  lastName?: string;
  name?: string;
  mobile?: string;       // Masked: "0803***1234"
  phoneNumber?: string;
  dateOfBirth?: string;
  /**
   * Name-match verdict. Only produced by providers that perform a name match;
   * 9PSB's identity API returns resolved identity data instead, so this is
   * optional rather than assumed.
   */
  matchStatus?: BvnMatchStatus;
  isMatch?: boolean;     // true when FULL_MATCH or PARTIAL_MATCH
  /** True only when identity is fully proven. PENDING must never set this. */
  verified?: boolean;
  /**
   * SUCCESS — identity proven.
   * PENDING — provider requires a second factor (OTP); NOT yet verified.
   * FAILED  — rejected.
   */
  status?: "SUCCESS" | "PENDING" | "FAILED";
  message?: string;
  /** Provider correlation data (e.g. transactionRef / maskedPhone for OTP). */
  meta?: Record<string, unknown>;
}

/**
 * Result of a wallet KYC-tier upgrade request.
 *
 * PENDING is the common case for real providers: the upgrade is queued for
 * review and the outcome arrives later by webhook (9PSB doc §9b) or is polled
 * via the upgrade-status endpoint (§6). Only SUCCESS may raise a user's tier.
 */
export interface WalletTierUpgradeDTO {
  status: "SUCCESS" | "PENDING" | "FAILED";
  message: string;
  /** The tier the provider reports after processing, when it says. */
  tier?: string;
  meta?: Record<string, unknown>;
}

/**
 * Documents a provider may require to grant a tier upgrade.
 * All base64 image strings. Which are mandatory is provider- and tier-specific,
 * so the adapter validates rather than this type.
 */
export interface WalletTierUpgradeDocuments {
  userPhoto?: string;
  idType?: string;
  idNumber?: string;
  idIssueDate?: string;
  idExpiryDate?: string;
  idCardFront?: string;
  idCardBack?: string;
  houseNumber?: string;
  streetName?: string;
  state?: string;
  city?: string;
  localGovernment?: string;
  pep?: string;
  customerSignature?: string;
  utilityBill?: string;
  nearestLandmark?: string;
  placeOfBirth?: string;
  proofOfAddressVerification?: string;
}

export interface NinVerificationDTO {
  verified: boolean;
  message: string;
  /** Provider-reported identity data, when the lookup resolved synchronously. */
  firstName?: string;
  lastName?: string;
  dateOfBirth?: string;
  phoneNumber?: string;
  /**
   * SUCCESS  — identity resolved, `verified` is authoritative.
   * PENDING  — provider requires a second factor (e.g. OTP) to complete.
   * FAILED   — lookup rejected.
   */
  status?: "SUCCESS" | "PENDING" | "FAILED";
  /** Provider correlation data (e.g. transactionRef/maskedPhone for OTP). */
  meta?: Record<string, unknown>;
}

// ── Banks & Account Name Lookup ───────────────────────────────────────────────

export interface BankDTO {
  name: string;
  code: string;
  ussdTemplate?: string;
  baseUssdCode?: string;
  transferUssdTemplate?: string;
}

export interface BankAccountDTO {
  accountNumber: string;
  accountName: string;
  bankCode: string;
}

// ── Disbursements ─────────────────────────────────────────────────────────────

export type DisbursementStatus = "SUCCESS" | "PENDING" | "FAILED" | "PROCESSING";

export interface DisbursementDTO {
  reference: string;
  paymentReference: string;
  status: DisbursementStatus;
  amount: number;
  fee: number;
  narration: string;
  destinationBankCode: string;
  destinationAccountNumber: string;
  currency: string;
  createdAt: string;
  /** Raw provider correlation data (response codes, raw envelope) for audit. */
  meta?: Record<string, unknown>;
}

// ── Transaction Status ────────────────────────────────────────────────────────

/**
 * Normalized transaction-verification verdict.
 *
 * These values mirror 9PSB's requery (TSQ) outcomes, which is the only
 * transaction-verification source now that Monnify is gone:
 *   SUCCESS    — settled. The only value that may authorize giving value.
 *   PROCESSING — accepted, outcome not yet final (9PSB responseCode 09).
 *   PENDING    — ambiguous, requires another requery (96/97/98/99/68).
 *   FAILED     — rejected.
 *
 * NOTE: `PROCESSING` and `PENDING` must never be treated as success.
 */
export type TransactionStatus = "SUCCESS" | "PENDING" | "PROCESSING" | "FAILED";

/**
 * Extra context some providers require to query a transaction's status.
 *
 * 9PSB's §8 TSQ marks amount, transactionType, transactionDate and accountNo as
 * MANDATORY alongside the reference — a reference alone is not a valid query.
 * Providers that only need a reference simply ignore this.
 */
export interface TransactionQueryContext {
  /** Original transaction amount, in major units. */
  amount?: number;
  /** The wallet/account the transaction was performed on. */
  accountNumber?: string;
  /** When the transaction was initiated (Date or ISO string). */
  transactionDate?: Date | string;
  /** Provider transaction type, e.g. OTHER_BANKS for a bank payout. */
  transactionType?: string;
}

export interface TransactionStatusDTO {
  transactionReference: string;
  status: TransactionStatus;
  amount: number;
  currency: string;
  paymentMethod?: string;
  paidAt?: string;
  /** Provider-side reference, when distinct from ours. */
  paymentReference?: string;
  settledAmount?: number;
  productReference?: string;
  /** Raw provider correlation data (response codes, raw envelope) for audit. */
  meta?: Record<string, unknown>;
}

// ── Card Payments (Flutterwave — ATM / Debit Card funding) ────────────────────

export interface CardPaymentInitDTO {
  reference: string;
  authorizationUrl?: string; // undefined in testMode
  publicKey?: string;
  testMode: boolean;
  amount: number;
}

export interface CardPaymentVerifyDTO {
  reference: string;
  status: "success" | "failed" | "pending";
  amount: number;           // in Naira (converted from kobo internally)
  currency: string;
  email: string;
  metadata?: Record<string, unknown>;
  channel?: string;         // card | bank | ussd | qr | mobile_money | bank_transfer
  /**
   * The card, when the charge was made with one and the provider tokenized it.
   *
   * Present so the funding routes can offer to save the card. Deliberately a nested
   * optional object rather than five loose optional fields: either the provider gave us a
   * reusable authorization and the details that describe it, or it gave us nothing, and
   * those two states should not be representable as a half-filled DTO.
   *
   * `token` is a BEARER CREDENTIAL — it can charge the customer. It must not be logged,
   * must not be returned to any client, and must be encrypted before it is stored.
   */
  savedCard?: {
    token: string;
    last4?: string;
    brand?: string;
    issuer?: string;
    expMonth?: string;
    expYear?: string;
  };
}

// ── Virtual Cards ─────────────────────────────────────────────────────────────

export type VirtualCardStatus = "active" | "frozen" | "terminated" | "pending";

/**
 * A card's billing address, as a merchant's checkout form expects it.
 *
 * Provider-neutral on purpose: it is the issuer's address for the card, and every
 * card issuer has one. `street` and `postalCode` are required because those are the
 * two fields AVS verifies — a partial address is worse than none, since it invites
 * the customer to guess the rest and be declined.
 */
export interface CardBillingAddress {
  street: string;
  postalCode: string;
  city?: string;
  state?: string;
  country?: string;
}

export interface VirtualCardDTO {
  cardId: string;
  maskedNumber: string;     // •••• •••• •••• 1234 — safe to log
  fullCardNumber?: string;  // only present on initial issuance for mock cards
  cvv?: string;             // only present on initial issuance for mock cards
  expiryMonth: string;
  expiryYear: string;
  cardType: string;         // VISA | MASTERCARD | VERVE
  currency: string;
  balance: number;
  status: VirtualCardStatus;
  nameOnCard: string;
  providerRef?: string;
  isMock: boolean;
  /**
   * The billing address held by the ISSUER for this card — what a merchant's AVS
   * check compares the checkout form against. For a Swerv USD card this is a US
   * address Swerv assigns, not the cardholder's Nigerian address.
   *
   * Absent when the issuer supplies no usable one. See
   * `payment/adapters/swerv/billingAddress.ts`.
   */
  billingAddress?: CardBillingAddress;
}

export interface CardStatusDTO {
  cardId: string;
  status: VirtualCardStatus;
  /**
   * Whether the issuer has APPLIED this state, or merely accepted the instruction.
   *
   * ## Why this had to exist
   *
   * Swerv answers `POST /cards/{id}/freeze` with `{ "message": "Card frozen is processing" }` — an
   * acknowledgement, not a confirmation. The adapter reported the intended status and PulsePay wrote
   * `status: frozen, syncStatus: CONFIRMED`, so the card face said "Frozen by you".
   *
   * Measured against the live provider, sixty-eight seconds after that call:
   *
   *     GET /cards/{id} → { "freeze": false, "status": "ACTIVE" }
   *
   * The freeze had not been applied. A customer who froze a card they believed compromised was
   * shown a frozen card that the issuer would still authorise — the most dangerous shape of lie
   * this product can tell, because the customer stops looking for the problem.
   *
   * `undefined` or `true` means the issuer states the card IS in this status. `false` means it took
   * the instruction and has not applied it yet: `cards/lifecycle` then keeps the `*_pending` status
   * (which is unusable) and lets the reconciler or the `card.freezed` webhook settle it from the
   * provider's own state, rather than PulsePay asserting an outcome nobody has confirmed.
   */
  confirmed?: boolean;
}

/**
 * What a withdrawal instruction produced at the issuer.
 *
 * ## Why this replaced a bare `VirtualCardDTO`
 *
 * `withdrawFromVirtualCard` used to return just the refreshed card, which threw away the
 * one thing the settlement path actually needs: the issuer's own identifier for the
 * transaction the instruction created.
 *
 * That omission was not an oversight so much as a documented belief. The Swerv adapter
 * carried the comment *"responds with `{ message }` and nothing else — no reference, no
 * status, no amount"*, so correlation was built around not having one: a settling webhook
 * was matched back to a pending withdrawal by card plus amount, and a partial unique index
 * had to forbid two in-flight withdrawals on one card because that match is ambiguous the
 * moment there are two.
 *
 * Swerv have since confirmed (2026-08-31) that the withdraw response *does* carry a
 * `transaction` object with `id` and `reference`, and that the settling
 * `card.transaction` webhook's `transaction_id` matches that `id`. So the identifier
 * exists, and matching on it is exact rather than inferred.
 *
 * ## Why both identifiers
 *
 * `providerTransactionId` is the correlation key — Swerv named it as the field the webhook
 * matches. `providerReference` is what Swerv described as a secondary reconciliation
 * identifier, so it is kept for reconciling against their dashboard and statements rather
 * than for matching.
 *
 * Both are nullable, and callers must treat them as such. An issuer may not return one, and
 * Swerv's own client returns `undefined` for an empty 200 — so "we asked and got no id" is a
 * real outcome that has to degrade to the older card-and-amount match rather than fail.
 */
/**
 * What the issuer said when asked to fund a card.
 *
 * ## Why funding needs a receipt at all, when withdrawal's exists for matching
 *
 * `CardWithdrawalReceipt` below exists because withdrawal is asynchronous and the id is how a
 * later webhook is matched to the right pending row. Funding is synchronous — Swerv confirmed on
 * 2026-09-01 that `POST /cards/{id}/fund` answers `COMPLETED` and the card balance is already
 * updated — so there is no pending row to match.
 *
 * It is needed for the opposite reason: to stop a match. The `card.transaction` webhook for a
 * `FUNDING` category arrives AFTER the synchronous response and adjusts `virtual_cards.balance`
 * by a relative delta. Without the id recorded against the row the route already wrote, that
 * webhook credits the same funding a second time. The receipt is what makes the synchronous
 * credit and the webhook the same event rather than two.
 *
 * `providerStatus` is carried so the ledger row can record what the issuer actually said, rather
 * than only what PulsePay concluded from it.
 */
export interface CardFundingReceipt {
  /** The card as the issuer now reports it, including their post-funding balance. */
  card: VirtualCardDTO;
  /** Swerv's `transaction.id`. Null when the issuer did not return one. */
  providerTransactionId: string | null;
  /** Secondary reconciliation identifier. Null when absent. */
  providerReference: string | null;
  /**
   * The issuer's own status verbatim, e.g. `COMPLETED`.
   *
   * Null for an issuer that has no status concept on funding — the NGN path never calls a
   * provider at all, and some issuers' fund calls return no transaction envelope.
   */
  providerStatus: string | null;
}

export interface CardWithdrawalReceipt {
  /** The card as the issuer reports it after the instruction. */
  card: VirtualCardDTO;
  /**
   * The issuer's id for the transaction this instruction created.
   *
   * For Swerv this is `transaction.id`, and the settling `card.transaction` webhook carries
   * the same value in `transaction_id`.
   */
  providerTransactionId: string | null;
  /** The issuer's secondary reference for the same transaction, for reconciliation. */
  providerReference: string | null;
}

export interface CardTransactionDTO {
  id: string;
  type: string;
  amount: number;
  currency: string;
  description: string;
  merchantName?: string;
  date: string;
  status: string;
  /**
   * What KIND of movement this is, verbatim from the provider — a withdrawal, a funding, or ordinary
   * card spend.
   *
   * ## Why this had to be added
   *
   * It was dropped. `SwervCardTransaction.category` has always been on the wire (`FUNDING` |
   * `WITHDRAW` | `Transaction`), and `toCardTransactionDTO` folded it into `type` — which is only
   * `DEBIT`/`CREDIT` — and into `description` as the third item of a `??` chain. So a withdrawal and a
   * purchase both arrived as `type: "DEBIT"`, indistinguishable.
   *
   * That cost more than tidiness. `cards/withdrawalReconciler.ts` reads this ledger to settle
   * withdrawals the settlement webhook never confirmed, and with no category it could only match on
   * the provider's transaction id. When that id is absent — the provider returned no
   * `transaction.id`, or the row predates the column — the reconciler had no safe move left and
   * parked the withdrawal for a human, because matching a bare `DEBIT` by amount would credit a
   * customer for money they SPENT at a merchant. A customer's card stayed debited with their wallet
   * uncredited, and the reconciler that exists to fix exactly that could not act.
   *
   * With the category carried through, "is this a withdrawal?" is answerable from the provider's own
   * word for it rather than inferred, so the amount becomes corroboration instead of the key.
   *
   * Optional and nullable on purpose: a provider that does not classify its transactions must leave
   * this absent rather than have something plausible invented for it, and the reconciler treats
   * absent as "cannot tell" — never as "probably a withdrawal".
   */
  category?: string | null;
  /**
   * The provider's SECONDARY identifier for this movement, verbatim.
   *
   * Distinct from `id`, and both are needed. A card funding response mints two keys — a
   * `transaction.id` and a `transaction.reference` — and a provider's ledger may key the same
   * movement by either. Anything correlating our record against theirs therefore has to compare
   * both, which is the lesson `swervWebhook`'s dedupe learned the expensive way: it checked one
   * of the pair and silently matched nothing for months.
   *
   * This field was previously projected away here, which quietly disarmed a check that already
   * existed: `cards/fundingReconciler.ts`'s `verifyWithIssuer` matches on
   * `[t.id, t.providerRef, t.reference]`, and two of those three were never present on the
   * object it was given. So reconciliation could only ever match by `id`, and a ledger row keyed
   * by reference read as NOT_FOUND — the verdict that starts a refund conversation.
   *
   * Optional and nullable: a provider with a single identifier must leave it absent rather than
   * have `id` copied into it, which would make a one-key provider look like a corroborated
   * two-key match.
   */
  reference?: string | null;
  /**
   * The provider's TRANSACTION ID and nothing else — the only field a money decision may key on.
   *
   * ## Why `id` above could not be that field
   *
   * `id` is the display/compatibility identifier and, on Swerv, it is
   * `t.id ?? t.reference ?? ""`. So a ledger row with no transaction id arrives with a REFERENCE in
   * `id`, and any consumer comparing against it is comparing against a reference without being able
   * to tell. `cards/fundingReconciler.ts` documents, correctly, that "a reference, providerRef,
   * amount, or time window never enters this decision" — and that claim was untrue for exactly that
   * fallback. This field is what makes it true: it is populated from the provider's transaction id
   * alone and is never filled from a reference.
   *
   * `null` is a statement — "this row has no transaction id, so it can prove no identity" — and
   * consumers treat it as absent rather than falling back to anything else. `undefined` means the
   * adapter has not been taught this field yet, which is the only case where a consumer may fall
   * back to `id`.
   *
   * Typed to allow a number because that is what a provider may actually put on the wire; see
   * `payment/providerTransactionId.ts`, which is the one place the coercion is decided.
   */
  providerTransactionId?: string | number | bigint | null;
}

// ── Customer / KYC ────────────────────────────────────────────────────────────

export type CustomerStatus = "PENDING" | "PENDING_ADDRESS" | "APPROVED" | "FAILED" | "ACTIVE";

export interface CustomerDTO {
  customerId: string;
  firstName: string;
  lastName: string;
  email: string;
  status: CustomerStatus;
  /**
   * Whether the PROVIDER considers this customer ready to be issued a card.
   *
   * Deliberately separate from `status`. A provider can accept a KYC submission —
   * leaving the customer `APPROVED` — while still not permitting card issuance,
   * and PulsePay's card eligibility must depend on the provider's answer to the
   * card question rather than on our having successfully submitted something.
   * Only the adapter can decide this, because only it knows the provider's own
   * vocabulary. `undefined` means "not yet known".
   */
  cardEligible?: boolean;
  /** Provider-reported KYC tier, verbatim, when the provider has tiers. */
  providerTier?: string;
}

/**
 * KYC that PulsePay has ALREADY VERIFIED, ready to forward to a card issuer.
 *
 * The contract of this type is the important part: **every field present has been
 * verified by PulsePay's own KYC system.** It is assembled by
 * `cards/kycSync.buildVerifiedProfile`, which omits — or refuses outright — anything
 * it cannot show was verified. An adapter receiving this may therefore present it to
 * a provider as approved information, which is exactly what an adapter must not do
 * with unchecked input.
 *
 * `tier` is the PulsePay tier that was approved, so an adapter can decide how much of
 * the provider's own KYC ladder that satisfies.
 */
export interface VerifiedKycProfile {
  /** The PulsePay KYC tier that was approved (1, 2 or 3). */
  tier: number;
  firstName: string;
  lastName: string;
  middleName?: string;
  email: string;
  phone: string;
  /** `YYYY-MM-DD`. */
  dateOfBirth?: string;
  /** `"male" | "female"` — sourced from the verified identity record, not self-declared. */
  gender?: string;
  placeOfBirth?: string;
  /** ISO-3166 alpha-2. */
  country?: string;
  /** Present only when the BVN was verified. */
  bvn?: string;
  /** `NIN | DRIVERS_LICENSE | VOTERS_CARD | PASSPORT` — present from Tier 2 up. */
  documentType?: string;
  /** Present from Tier 2 up. */
  documentNumber?: string;
  /** Present only when the structured address columns are populated. */
  address?: {
    street: string;
    city: string;
    state: string;
    lga?: string;
    postalCode?: string;
    country: string;
  };
}

// ── Merchant Tokens (subscriptions stored on card) ───────────────────────────

export type MerchantTokenStatus = "active" | "paused" | "revoked";

export interface MerchantTokenDTO {
  id: string;
  merchantName: string;
  merchantId: string;
  category: string;
  lastChargeDate?: string;
  lastChargeAmount?: number;
  currency: string;
  status: MerchantTokenStatus;
  createdAt?: string;
}

// ── Webhooks ──────────────────────────────────────────────────────────────────

export interface WebhookEventDTO {
  provider: string;
  eventType: string;
  reference: string;
  amount?: number;
  currency?: string;
  status?: string;
  metadata?: Record<string, unknown>;
  rawPayload: Record<string, unknown>;
}

// ── Health ────────────────────────────────────────────────────────────────────

export interface HealthCheckDTO {
  provider: string;
  healthy: boolean;
  latencyMs: number;
  message?: string;
}
