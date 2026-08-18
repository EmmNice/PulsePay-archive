/**
 * The provider boundary, expressed entirely in PulsePay's vocabulary.
 *
 * No Flutterwave type, field name, status string or endpoint appears in this file
 * or in anything that imports it other than the adapter itself. That is what makes
 * a second provider a new directory rather than a rewrite of the payment engine.
 *
 * WHY RESULTS ARE A UNION RATHER THAN EXCEPTIONS
 *
 *   A provider call has four possible outcomes and they are not interchangeable:
 *
 *     success        the provider acted and told us what happened
 *     declined       the provider definitively refused — a business outcome
 *     error          the call did not reach a decision; safe to treat as no-op
 *     indeterminate  we do not know whether money moved
 *
 *   `indeterminate` is the reason this is a union. With exceptions, a caller
 *   writes `try { … } catch { markFailed() }` and it looks correct — and it is
 *   catastrophic, because a timeout on a charge or a payout may well have moved
 *   money. Returning a union means the compiler makes the caller name that case,
 *   and the only correct handling is to verify against the provider rather than
 *   assume either way. Prompt §27 requires exactly this distinction.
 */
import type { Money } from "../money/index.js";
import type { CurrencyCode } from "../money/index.js";
import type { DataEnvironment } from "../config/env.js";

export type ProviderName = "flutterwave";

/**
 * What an adapter is able to do against documented provider APIs.
 *
 * DISTINCT FROM WHETHER OUR ACCOUNT MAY DO IT. There are two gates and conflating
 * them is a mistake:
 *
 *   `capabilities()` — this adapter implements the call against a documented
 *                      endpoint. A property of the code.
 *   `provider_capabilities` — Flutterwave has confirmed the method is enabled for
 *                      our account in this environment. A property of the account,
 *                      and deliberately unseeded until confirmed (`FLW-METHODS`).
 *
 * The payment engine must satisfy both. An adapter that can call an endpoint says
 * nothing about whether we are permitted to.
 */
export const CAPABILITIES = [
  "virtual_account.dynamic",
  "virtual_account.static",
  "collection.verify",
  "collection.list",
  "refund.create",
  "settlement.read",
  "payout.bank",
  "payout.status",
  "bank.list",
  "bank.resolve_account",
  "merchant.collection_subaccount",
  "merchant.payout_subaccount",
  "merchant.balance",
  "split.percentage",
  "split.flat",
  "webhook.verify",
  "sandbox.simulate_funding",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

export interface ProviderSuccess<T> {
  readonly outcome: "success";
  readonly value: T;
}

/** The provider reached a decision and it was no. Do not retry. */
export interface ProviderDeclined {
  readonly outcome: "declined";
  readonly code: string;
  readonly message: string;
}

/**
 * The call failed without reaching a decision.
 *
 * Safe to treat as though nothing happened. Only used where that is genuinely
 * true — a validation rejection, an authentication failure, a 404.
 */
export interface ProviderError {
  readonly outcome: "error";
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

/**
 * We do not know whether the operation took effect.
 *
 * A network failure or timeout on a money-moving call. MUST NOT be treated as
 * failure or success: resolve it by querying the provider for the reference we
 * sent. For an idempotency key this is the state that is never released, because
 * re-running is how you charge or pay twice.
 */
export interface ProviderIndeterminate {
  readonly outcome: "indeterminate";
  readonly reason: string;
  /** The reference to query with, so the outcome can actually be resolved. */
  readonly reference: string | null;
}

export type ProviderResult<T> =
  | ProviderSuccess<T>
  | ProviderDeclined
  | ProviderError
  | ProviderIndeterminate;

export const ok = <T>(value: T): ProviderSuccess<T> => ({ outcome: "success", value });

export const declined = (code: string, message: string): ProviderDeclined => ({
  outcome: "declined",
  code,
  message,
});

export const failed = (code: string, message: string, retryable = false): ProviderError => ({
  outcome: "error",
  code,
  message,
  retryable,
});

export const indeterminate = (reason: string, reference: string | null): ProviderIndeterminate => ({
  outcome: "indeterminate",
  reason,
  reference,
});

/** Narrowing helper, so call sites read as intent rather than string comparison. */
export function isSuccess<T>(result: ProviderResult<T>): result is ProviderSuccess<T> {
  return result.outcome === "success";
}

/**
 * Whether an outcome leaves the money position unknown.
 *
 * The single most important predicate in the provider layer: it decides whether a
 * caller may safely conclude anything at all.
 */
export function isUnresolved<T>(result: ProviderResult<T>): result is ProviderIndeterminate {
  return result.outcome === "indeterminate";
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

export type CollectionMethod = "bank_transfer" | "card" | "ussd" | "mobile_money";

export interface CreateVirtualAccountRequest {
  /** Our reference. Namespaced, and echoed back by the provider on every inflow. */
  readonly reference: string;
  readonly kind: "dynamic" | "static";
  readonly currency: CurrencyCode;
  /** Required for a dynamic account; absent for a static one. */
  readonly expectedAmount?: Money;
  readonly customerEmail: string;
  readonly customerName?: string;
  readonly customerPhone?: string;
  /** Shown on the payer's transfer instruction. */
  readonly narration?: string;
  /**
   * A natural person's identity, required by the provider for a STATIC account.
   *
   * A business does not have one, so a per-merchant static account needs a
   * director's. Gated behind `FLW-VA-STATIC-IDENTITY`.
   */
  readonly identity?: { readonly bvn?: string; readonly nin?: string };
  /** Provider-side account reference, when the structure routes through one. */
  readonly providerAccountRef?: string;
}

export interface VirtualAccountDetails {
  readonly accountNumber: string;
  readonly bankName: string;
  readonly bankCode: string | null;
  readonly accountName: string | null;
  readonly currency: CurrencyCode;
  /** What the payer must send, which may exceed the transaction amount by a fee. */
  readonly amountToTransfer: Money | null;
  readonly expiresAt: Date | null;
  readonly providerAccountRef: string | null;
  readonly providerReference: string | null;
  readonly instruction: string | null;
}

export type VerifiedCollectionStatus = "successful" | "pending" | "failed";

/**
 * A collection as the provider reports it, after verification.
 *
 * This is the ONLY thing a caller may treat as authoritative about an amount. The
 * webhook body is never trusted for value.
 */
export interface VerifiedCollection {
  readonly providerTransactionId: string;
  /** The reference we supplied, echoed back. Compared before crediting. */
  readonly reference: string;
  /** The provider's session reference; what a bank quotes in a dispute. */
  readonly providerSessionRef: string | null;
  readonly status: VerifiedCollectionStatus;
  /** Net amount the provider attributes to the transaction. */
  readonly amount: Money;
  /** What the payer actually sent, where reported. */
  readonly amountCharged: Money | null;
  readonly providerFee: Money | null;
  readonly method: CollectionMethod;
  readonly paidAt: Date | null;
  readonly customerEmail: string | null;
  /** Destination account for a bank transfer, used to attribute a static account. */
  readonly destinationAccountNumber: string | null;
  readonly providerStatusRaw: string;
  readonly declineReason: string | null;
}

export interface CollectionQuery {
  readonly from: Date;
  readonly to: Date;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface CollectionPage {
  readonly items: readonly VerifiedCollection[];
  readonly page: number;
  readonly totalPages: number | null;
  readonly totalItems: number | null;
}

// ---------------------------------------------------------------------------
// Refunds, settlement, payouts
// ---------------------------------------------------------------------------

export interface RefundRequest {
  readonly providerTransactionId: string;
  readonly amount: Money;
  readonly reason?: string;
}

export interface RefundResult {
  readonly providerRefundId: string;
  readonly status: "pending" | "succeeded" | "failed";
  readonly amount: Money;
  readonly providerStatusRaw: string;
}

export interface SettlementQuery {
  readonly from: Date;
  readonly to: Date;
  readonly page?: number;
}

export interface SettlementRecord {
  readonly providerSettlementId: string;
  readonly grossAmount: Money;
  readonly netAmount: Money;
  readonly feeAmount: Money;
  readonly providerStatusRaw: string;
  readonly destination: "wallet" | "bank_account" | null;
  readonly dueAt: Date | null;
  readonly settledAt: Date | null;
  readonly transactionCount: number | null;
  /** Provider-reported fee breakdown, recorded as reported and never recomputed. */
  readonly fees: readonly { readonly type: string; readonly amount: Money }[];
  readonly raw: unknown;
}

export interface SettlementPage {
  readonly items: readonly SettlementRecord[];
  readonly page: number;
  readonly totalPages: number | null;
}

export interface PayoutRequest {
  readonly reference: string;
  readonly amount: Money;
  readonly destinationBankCode: string;
  readonly destinationAccountNumber: string;
  readonly destinationAccountName?: string;
  readonly narration?: string;
  /** Which provider-side balance funds this, where the structure has several. */
  readonly sourceOfFunds?: string;
  readonly callbackUrl?: string;
}

export interface PayoutResult {
  readonly providerPayoutId: string;
  readonly reference: string;
  /** Initiation NEVER means completed; the provider reports queued first. */
  readonly status: "queued" | "pending" | "succeeded" | "failed";
  readonly requestedAmount: Money;
  /** What was actually debited, which is not the requested amount once fees apply. */
  readonly actualDebit: Money | null;
  readonly fee: Money | null;
  readonly vat: Money | null;
  /** Proof-of-payment reference, for a merchant dispute. */
  readonly proof: string | null;
  readonly providerStatusRaw: string;
  readonly failureReason: string | null;
}

export interface Bank {
  readonly code: string;
  readonly name: string;
}

export interface ResolvedAccount {
  readonly accountNumber: string;
  readonly accountName: string;
}

export interface ProviderBalance {
  readonly currency: CurrencyCode;
  readonly available: Money;
  readonly ledger: Money | null;
}

// ---------------------------------------------------------------------------
// Merchant provisioning
// ---------------------------------------------------------------------------

export interface ProvisionMerchantRequest {
  readonly businessPublicId: string;
  readonly legalName: string;
  readonly email: string;
  readonly phone?: string;
  readonly country: string;
  readonly currency: CurrencyCode;
  readonly settlementBankCode?: string;
  readonly settlementAccountNumber?: string;
  readonly splitPercentageBp?: number;
  readonly splitFlatAmount?: Money;
}

/** What linking a merchant at the provider produced. Persisted to `provider_accounts`. */
export interface ProviderAccountLink {
  readonly structure:
    | "collection_subaccount_split"
    | "payout_subaccount_wallet"
    | "platform_of_record";
  readonly providerAccountRef: string | null;
  readonly providerWalletRef: string | null;
  readonly providerNuban: string | null;
  readonly providerBankName: string | null;
  readonly providerBankCode: string | null;
  /** What the provider confirmed at link time, so a later change is detectable. */
  readonly capabilitySnapshot: Record<string, unknown>;
  readonly raw: unknown;
}

// ---------------------------------------------------------------------------
// Inbound webhooks
// ---------------------------------------------------------------------------

export interface InboundWebhookContext {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The exact bytes received. Signature checks must not use a re-serialised body. */
  readonly rawBody: string;
  readonly parsedBody: unknown;
}

export type WebhookAuthResult =
  | { readonly authenticated: true }
  | { readonly authenticated: false; readonly reason: string };

export type InboundEventKind =
  | "collection.completed"
  | "payout.completed"
  | "refund.completed"
  | "settlement.completed"
  | "ignored";

/**
 * A provider event, normalised.
 *
 * `providerEventId` is the PER-TRANSACTION identifier and is the deduplication
 * key. It is deliberately not the merchant reference: on a static virtual account
 * the provider returns the SAME reference on every inflow, so deduplicating on it
 * would treat a merchant's second genuine payment as a replay of the first and
 * silently drop it.
 */
export interface NormalizedInboundEvent {
  readonly kind: InboundEventKind;
  readonly providerEventId: string;
  readonly reference: string | null;
  readonly providerSessionRef: string | null;
  /** Present for information only. NEVER used to credit; verification decides. */
  readonly reportedAmount: Money | null;
  readonly destinationAccountNumber: string | null;
  readonly eventTypeRaw: string;
}

export interface ProviderHealth {
  readonly provider: ProviderName;
  readonly environment: DataEnvironment;
  readonly configured: boolean;
  readonly reachable: boolean;
  readonly detail: string;
  readonly checkedAt: Date;
}
