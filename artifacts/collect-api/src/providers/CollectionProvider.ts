/**
 * The provider interface.
 *
 *   PulsePay core → CollectionProvider → adapter → provider HTTP API
 *
 * The core depends on this file and never on an adapter. Adding a second provider
 * means adding a directory, not editing the payment engine.
 *
 * OPTIONAL METHODS ARE OPTIONAL ON PURPOSE
 *
 *   Everything beyond the collection essentials is optional, and whether it exists
 *   is declared by `capabilities()`. Call sites ask before they act:
 *
 *     if (!provider.supports("refund.create")) throw errors.notImplemented(…)
 *
 *   The alternative — every adapter implementing every method and throwing
 *   "unsupported" — puts the discovery at call time and buries it in a catch. The
 *   consumer platform's provider interface has exactly that shape and its
 *   Flutterwave adapter throws from 26 of about 30 methods, which is a lot of code
 *   that exists to say no.
 *
 * NO METHOD RETURNS A BARE VALUE. Everything returns `ProviderResult`, so an
 * indeterminate outcome cannot be flattened into a failure by a caller that forgot
 * it was possible.
 */
import type {
  Bank,
  Capability,
  CollectionPage,
  CollectionQuery,
  CreateVirtualAccountRequest,
  InboundWebhookContext,
  NormalizedInboundEvent,
  PayoutRequest,
  PayoutResult,
  ProviderAccountLink,
  ProviderBalance,
  ProviderHealth,
  ProviderName,
  ProviderResult,
  ProvisionMerchantRequest,
  RefundRequest,
  RefundResult,
  ResolvedAccount,
  SettlementPage,
  SettlementQuery,
  VerifiedCollection,
  VirtualAccountDetails,
  WebhookAuthResult,
} from "./types.js";
import type { CurrencyCode } from "../money/index.js";
import type { DataEnvironment } from "../config/env.js";

export interface CollectionProvider {
  readonly name: ProviderName;
  readonly environment: DataEnvironment;

  /**
   * What this adapter implements against documented provider endpoints.
   *
   * Declared, never inferred. A capability absent from this set is one we have no
   * documented endpoint for — not one that merely failed once.
   */
  capabilities(): ReadonlySet<Capability>;
  supports(capability: Capability): boolean;

  // -- Collection ----------------------------------------------------------

  /** Issue an account for a payer to transfer into. */
  createVirtualAccount(
    request: CreateVirtualAccountRequest,
  ): Promise<ProviderResult<VirtualAccountDetails>>;

  /**
   * Ask the provider what actually happened.
   *
   * The only authoritative source for an amount. A webhook body is a prompt to
   * call this, never a substitute for it.
   */
  verifyCollectionByProviderId(
    providerTransactionId: string,
  ): Promise<ProviderResult<VerifiedCollection>>;

  verifyCollectionByReference(reference: string): Promise<ProviderResult<VerifiedCollection>>;

  /**
   * List what the provider believes happened in a window.
   *
   * The reconciliation sweep depends on this: it is the only detection that does
   * not require the provider to have successfully called us. A payment that
   * arrived while our webhook endpoint was down is invisible to every other check.
   */
  listCollections(query: CollectionQuery): Promise<ProviderResult<CollectionPage>>;

  // -- Inbound webhooks ----------------------------------------------------

  /**
   * Authenticate a delivery. MUST fail closed.
   *
   * An absent signature, an absent configured secret, or an unrecognised scheme
   * all authenticate to false. There is no "assume valid because we cannot check".
   */
  authenticateWebhook(context: InboundWebhookContext): WebhookAuthResult;

  parseWebhook(context: InboundWebhookContext): NormalizedInboundEvent;

  /** The exact body this provider requires as an acknowledgement. */
  acknowledgeWebhook(): unknown;

  // -- Merchant provisioning ----------------------------------------------

  /**
   * Represent a merchant at the provider.
   *
   * How that is done depends on the structure Flutterwave confirms for our
   * platform model, which is why it sits behind a strategy rather than being
   * written into this adapter. See `FLW-MERCHANT-STRUCTURE`.
   */
  provisionMerchant(
    request: ProvisionMerchantRequest,
  ): Promise<ProviderResult<ProviderAccountLink>>;

  // -- Optional, gated by capabilities() ----------------------------------

  refund?(request: RefundRequest): Promise<ProviderResult<RefundResult>>;

  listSettlements?(query: SettlementQuery): Promise<ProviderResult<SettlementPage>>;

  /**
   * Whether payouts can currently leave our network, and why not if they cannot.
   *
   * Checked BEFORE a payout is attempted, not discovered from a failure. The
   * distinction matters in the merchant's ledger: a payout that was never sent is
   * parked, not failed, and recording it as failed would be a false statement about
   * their money. Flutterwave requires the calling IP to be whitelisted, and there
   * is no way to ask whether it is — so this reports configuration rather than
   * probing with real money.
   */
  payoutAvailability(): { readonly ready: boolean; readonly blockedReason: string | null };

  /** Initiate a payout. Initiation is never completion. */
  createPayout?(request: PayoutRequest): Promise<ProviderResult<PayoutResult>>;

  getPayout?(providerPayoutId: string): Promise<ProviderResult<PayoutResult>>;

  listBanks?(country: string): Promise<ProviderResult<readonly Bank[]>>;

  /** Confirm a destination account before money is sent to it. */
  resolveAccount?(
    bankCode: string,
    accountNumber: string,
  ): Promise<ProviderResult<ResolvedAccount>>;

  /**
   * The balance a payout would draw on.
   *
   * Needed because a payout must never be initiated against funds that have not
   * settled. Which balance this reports depends on the merchant structure.
   */
  getBalance?(
    currency: CurrencyCode,
    providerAccountRef?: string,
  ): Promise<ProviderResult<ProviderBalance>>;

  /**
   * Simulate an inflow. SANDBOX ONLY.
   *
   * Present only where the provider offers its own documented test facility.
   * Using the provider's simulator is not faking; inventing one would be. The
   * adapter refuses to expose this outside the sandbox environment.
   */
  simulateFunding?(
    providerAccountRef: string,
    amount: { readonly minor: number; readonly currency: CurrencyCode },
  ): Promise<ProviderResult<void>>;

  // -- Diagnostics --------------------------------------------------------

  /**
   * Report reachability and configuration.
   *
   * Must not disclose whether a credential is merely present on an
   * unauthenticated surface, and must never include the credential itself.
   */
  health(): Promise<ProviderHealth>;
}

/**
 * Base class supplying the capability plumbing.
 *
 * Adapters declare a set once and inherit `supports`, so the two cannot disagree.
 */
export abstract class BaseCollectionProvider implements CollectionProvider {
  abstract readonly name: ProviderName;
  abstract readonly environment: DataEnvironment;

  protected abstract declaredCapabilities(): ReadonlySet<Capability>;

  capabilities(): ReadonlySet<Capability> {
    return this.declaredCapabilities();
  }

  supports(capability: Capability): boolean {
    return this.declaredCapabilities().has(capability);
  }

  abstract createVirtualAccount(
    request: CreateVirtualAccountRequest,
  ): Promise<ProviderResult<VirtualAccountDetails>>;
  abstract verifyCollectionByProviderId(
    providerTransactionId: string,
  ): Promise<ProviderResult<VerifiedCollection>>;
  abstract verifyCollectionByReference(
    reference: string,
  ): Promise<ProviderResult<VerifiedCollection>>;
  abstract listCollections(query: CollectionQuery): Promise<ProviderResult<CollectionPage>>;
  abstract authenticateWebhook(context: InboundWebhookContext): WebhookAuthResult;
  abstract parseWebhook(context: InboundWebhookContext): NormalizedInboundEvent;
  abstract acknowledgeWebhook(): unknown;
  abstract provisionMerchant(
    request: ProvisionMerchantRequest,
  ): Promise<ProviderResult<ProviderAccountLink>>;
  abstract payoutAvailability(): { readonly ready: boolean; readonly blockedReason: string | null };
  abstract health(): Promise<ProviderHealth>;
}
