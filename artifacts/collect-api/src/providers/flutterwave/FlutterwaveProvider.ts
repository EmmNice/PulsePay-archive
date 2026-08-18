/**
 * The Flutterwave adapter.
 *
 * The only place in the codebase that knows Flutterwave exists, beyond its own
 * subdirectory. Everything above it depends on `CollectionProvider`.
 *
 * WHAT IT DOES NOT DO
 *
 *   It does not fabricate a result when unconfigured, it does not implement an
 *   endpoint we have no documentation for, and it does not decide whether our
 *   account is permitted to use a payment method. That last one is
 *   `provider_capabilities` — a property of the account, deliberately unseeded
 *   until Flutterwave confirms. `capabilities()` here says only what this code can
 *   call.
 */
import { timingSafeEqual, createHash } from "node:crypto";
import {
  BaseCollectionProvider,
  type CollectionProvider,
} from "../CollectionProvider.js";
import {
  type Bank,
  type Capability,
  type CollectionPage,
  type CollectionQuery,
  type CreateVirtualAccountRequest,
  type InboundWebhookContext,
  type NormalizedInboundEvent,
  type PayoutRequest,
  type PayoutResult,
  type ProviderAccountLink,
  type ProviderBalance,
  type ProviderHealth,
  type ProviderName,
  type ProviderResult,
  type ProvisionMerchantRequest,
  type RefundRequest,
  type RefundResult,
  type ResolvedAccount,
  type SettlementPage,
  type SettlementQuery,
  type VerifiedCollection,
  type VirtualAccountDetails,
  type WebhookAuthResult,
  failed,
  isSuccess,
  ok,
} from "../types.js";
import type { CurrencyCode } from "../../money/index.js";
import { fromDecimalString } from "../../money/index.js";
import type { DataEnvironment } from "../../config/env.js";
import type {
  FlutterwaveCredentials,
  FlutterwaveSettings,
} from "../../config/flutterwave.js";
import { type FlutterwaveClient, type FetchLike, createFlutterwaveClient } from "./v3/client.js";
import {
  BANKS,
  PAYOUT_SUBACCOUNTS,
  SETTLEMENTS,
  TRANSACTIONS,
  TRANSFERS,
  VIRTUAL_ACCOUNTS,
} from "./v3/endpoints.js";
import {
  type RawSettlement,
  type RawTransaction,
  type RawTransfer,
  type RawVirtualAccount,
  type RawWebhookBody,
  normaliseInboundEvent,
  normalisePayout,
  normaliseSettlement,
  normaliseVerifiedCollection,
  normaliseVirtualAccount,
} from "./v3/normalise.js";
import type { EgressTransport } from "./egress/transport.js";
import type { MerchantStructureStrategy } from "./strategies/index.js";

/**
 * Capabilities this adapter implements, each against a documented v3 endpoint.
 *
 * The strategy contributes the merchant-structure ones, so a structure that cannot
 * do something does not advertise it.
 */
const BASE_CAPABILITIES: readonly Capability[] = [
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
  "webhook.verify",
];

export interface FlutterwaveProviderDependencies {
  readonly credentials: FlutterwaveCredentials;
  readonly settings: FlutterwaveSettings;
  readonly strategy: MerchantStructureStrategy;
  readonly egress: EgressTransport;
  /** Transport for everything that is not a payout. */
  readonly fetchImpl: FetchLike;
}

export class FlutterwaveProvider extends BaseCollectionProvider implements CollectionProvider {
  readonly name: ProviderName = "flutterwave";
  readonly environment: DataEnvironment;

  private readonly client: FlutterwaveClient;
  /** Payouts use the egress transport; nothing else does. */
  private readonly payoutClient: FlutterwaveClient;
  private readonly credentials: FlutterwaveCredentials;
  private readonly settings: FlutterwaveSettings;
  private readonly strategy: MerchantStructureStrategy;
  private readonly egress: EgressTransport;

  constructor(dependencies: FlutterwaveProviderDependencies) {
    super();
    this.credentials = dependencies.credentials;
    this.settings = dependencies.settings;
    this.strategy = dependencies.strategy;
    this.egress = dependencies.egress;
    this.environment = dependencies.settings.environment;
    this.client = createFlutterwaveClient(
      dependencies.credentials,
      dependencies.settings,
      dependencies.fetchImpl,
    );
    this.payoutClient = createFlutterwaveClient(
      dependencies.credentials,
      dependencies.settings,
      dependencies.egress.fetch,
    );
  }

  protected declaredCapabilities(): ReadonlySet<Capability> {
    const capabilities = new Set<Capability>(BASE_CAPABILITIES);
    for (const capability of this.strategy.capabilities) capabilities.add(capability);
    // The provider's own funding simulator exists only in test mode, so the
    // capability is only declared where it can actually be used.
    if (
      this.environment === "sandbox" &&
      this.strategy.capabilities.has("merchant.payout_subaccount")
    ) {
      capabilities.add("sandbox.simulate_funding");
    }
    return capabilities;
  }

  // -- Collection ----------------------------------------------------------

  async createVirtualAccount(
    request: CreateVirtualAccountRequest,
  ): Promise<ProviderResult<VirtualAccountDetails>> {
    if (request.kind === "static") {
      // The provider requires a natural person's BVN or NIN for a permanent
      // account. A business has neither, so this cannot be defaulted.
      if (!request.identity?.bvn && !request.identity?.nin) {
        return failed(
          "static_account_identity_required",
          "A static virtual account requires a BVN or NIN, which is a natural person's " +
            "identifier. A business does not have one, so a director's identity must be " +
            "supplied. See FLW-VA-STATIC-IDENTITY.",
          false,
        );
      }
      if (this.settings.vaMode !== "dynamic_and_static") {
        return failed(
          "static_accounts_disabled",
          "Static virtual accounts are not enabled. Set COLLECT_VA_MODE=dynamic_and_static " +
            "once the director-identity question is resolved (FLW-VA-STATIC-IDENTITY).",
          false,
        );
      }
    }

    if (request.kind === "dynamic" && !request.expectedAmount) {
      return failed(
        "dynamic_account_amount_required",
        "A dynamic virtual account is created for one payment and requires its amount.",
        false,
      );
    }

    const basePayload: Record<string, unknown> = {
      email: request.customerEmail,
      tx_ref: request.reference,
      phonenumber: request.customerPhone,
      narration: request.narration,
      ...(request.kind === "static"
        ? {
            is_permanent: true,
            ...(request.identity?.bvn ? { bvn: request.identity.bvn } : {}),
            ...(request.identity?.nin ? { nin: request.identity.nin } : {}),
          }
        : {
            // Major units: the provider's documented examples use them here.
            amount: request.expectedAmount!.minor / 100,
          }),
      ...(request.customerName
        ? {
            firstname: request.customerName.split(" ")[0],
            lastname: request.customerName.split(" ").slice(1).join(" ") || undefined,
          }
        : {}),
    };

    // The structure may need to add merchant-specific fields, and one structure
    // legitimately cannot — see collectionSubaccountSplit.
    const decorated = this.strategy.decorateVirtualAccount(basePayload, {
      providerAccountRef: request.providerAccountRef ?? null,
      providerWalletRef: null,
    });
    if (!isSuccess(decorated)) return decorated;

    const result = await this.client.request<RawVirtualAccount>({
      endpoint: VIRTUAL_ACCOUNTS.create,
      semantics: "money_moving",
      // Creating an account is not itself a transfer, but a duplicate would give a
      // payer two places to send money. The reference makes a retry resolvable.
      reference: request.reference,
      body: decorated.value,
    });
    if (!isSuccess(result)) return result;

    const details = normaliseVirtualAccount(result.value, request.currency);
    if (!details) {
      return failed(
        "provider_response_unusable",
        "Flutterwave created a virtual account but the response was missing the account " +
          "number or bank name, so it cannot be presented to a payer.",
        false,
      );
    }
    return ok(details);
  }

  async verifyCollectionByProviderId(
    providerTransactionId: string,
  ): Promise<ProviderResult<VerifiedCollection>> {
    const result = await this.client.request<RawTransaction>({
      endpoint: TRANSACTIONS.verifyById,
      pathParams: { id: providerTransactionId },
      semantics: "read",
    });
    return this.normaliseVerification(result);
  }

  async verifyCollectionByReference(
    reference: string,
  ): Promise<ProviderResult<VerifiedCollection>> {
    const result = await this.client.request<RawTransaction>({
      endpoint: TRANSACTIONS.verifyByReference,
      query: { tx_ref: reference },
      semantics: "read",
    });
    return this.normaliseVerification(result);
  }

  private normaliseVerification(
    result: ProviderResult<RawTransaction>,
  ): ProviderResult<VerifiedCollection> {
    if (!isSuccess(result)) return result;
    const collection = normaliseVerifiedCollection(result.value);
    if (!collection) {
      /*
       * A verification we cannot parse is NOT a failed payment.
       *
       * It is an unknown one. Returning `error` here would let a caller conclude the
       * payment failed, when in fact we simply could not read the answer — and the
       * amount may be perfectly good. The engine must retry or escalate.
       */
      return failed(
        "verification_unreadable",
        "Flutterwave's verification response could not be read as a transaction. The " +
          "outcome is unknown, not failed: the amount, currency or reference was missing " +
          "or could not be represented exactly.",
        true,
      );
    }
    return ok(collection);
  }

  async listCollections(query: CollectionQuery): Promise<ProviderResult<CollectionPage>> {
    const result = await this.client.request<RawTransaction[]>({
      endpoint: TRANSACTIONS.list,
      semantics: "read",
      query: {
        from: query.from.toISOString().slice(0, 10),
        to: query.to.toISOString().slice(0, 10),
        page: query.page ?? 1,
      },
    });
    if (!isSuccess(result)) return result;

    const rows = Array.isArray(result.value) ? result.value : [];
    const items: VerifiedCollection[] = [];
    for (const row of rows) {
      const normalised = normaliseVerifiedCollection(row);
      // A row that will not normalise is skipped rather than aborting the sweep, so
      // one malformed record cannot hide every other discrepancy in the window.
      if (normalised) items.push(normalised);
    }
    return ok({ items, page: query.page ?? 1, totalPages: null, totalItems: null });
  }

  // -- Inbound webhooks ----------------------------------------------------

  /**
   * Authenticate a delivery.
   *
   * v3 echoes the secret hash configured on the dashboard in a `verif-hash` header.
   * Compared in constant time, and FAILING CLOSED: an absent header or an absent
   * configured secret both authenticate to false. There is no path where an
   * unverifiable delivery is accepted.
   *
   * NOTE ON THE SCHEME: v4's documentation describes an HMAC-SHA256 signature in a
   * `flutterwave-signature` header, and contradicts itself by showing framework
   * examples that compare the raw secret for equality. Since this adapter is v3,
   * the equality scheme is correct here — but the ambiguity is why authentication
   * lives behind this method rather than being written into the pipeline.
   * `FLW-WEBHOOK-SIG`.
   */
  authenticateWebhook(context: InboundWebhookContext): WebhookAuthResult {
    const configured = this.credentials.secretHash;
    if (!configured) {
      return {
        authenticated: false,
        reason:
          "COLLECT_FLW_SECRET_HASH is not configured, so no delivery can be authenticated. " +
          "Refusing rather than accepting unverified events.",
      };
    }

    const header = context.headers["verif-hash"];
    const presented = Array.isArray(header) ? header[0] : header;
    if (!presented) {
      return { authenticated: false, reason: "The verif-hash header was absent." };
    }

    // Digested to a fixed width first, because timingSafeEqual throws on a length
    // mismatch and that throw would itself leak the length.
    const left = createHash("sha256").update(presented, "utf8").digest();
    const right = createHash("sha256").update(configured, "utf8").digest();
    if (!timingSafeEqual(left, right)) {
      return { authenticated: false, reason: "The verif-hash header did not match." };
    }
    return { authenticated: true };
  }

  parseWebhook(context: InboundWebhookContext): NormalizedInboundEvent {
    return normaliseInboundEvent((context.parsedBody ?? {}) as RawWebhookBody);
  }

  acknowledgeWebhook(): unknown {
    // The provider only requires a 2xx; the body is not significant for v3.
    return { status: "success" };
  }

  // -- Merchant provisioning ----------------------------------------------

  async provisionMerchant(
    request: ProvisionMerchantRequest,
  ): Promise<ProviderResult<ProviderAccountLink>> {
    const supported = this.strategy.supportedCurrencies;
    if (supported && !supported.includes(request.currency)) {
      // A structural limit, not a configuration one: payout subaccount wallets are
      // NGN-only at the provider, so no amount of configuration makes them hold USD.
      return failed(
        "structure_currency_unsupported",
        `The ${this.strategy.kind} structure supports only ${supported.join(", ")}, ` +
          `so it cannot represent a merchant in ${request.currency}.`,
        false,
      );
    }
    return this.strategy.provision(request, this.client);
  }

  // -- Optional capabilities ----------------------------------------------

  async refund(request: RefundRequest): Promise<ProviderResult<RefundResult>> {
    const result = await this.client.request<{ id?: number | string; status?: string }>({
      endpoint: TRANSACTIONS.refund,
      pathParams: { id: request.providerTransactionId },
      semantics: "money_moving",
      reference: request.providerTransactionId,
      body: { amount: request.amount.minor / 100 },
    });
    if (!isSuccess(result)) return result;

    const raw = result.value;
    const status =
      typeof raw.status === "string" && raw.status.toLowerCase().includes("completed")
        ? ("succeeded" as const)
        : ("pending" as const);
    return ok({
      providerRefundId: raw.id === undefined ? request.providerTransactionId : String(raw.id),
      status,
      amount: request.amount,
      providerStatusRaw: typeof raw.status === "string" ? raw.status : "",
    });
  }

  async listSettlements(query: SettlementQuery): Promise<ProviderResult<SettlementPage>> {
    const result = await this.client.request<RawSettlement[]>({
      endpoint: SETTLEMENTS.list,
      semantics: "read",
      query: {
        from: query.from.toISOString().slice(0, 10),
        to: query.to.toISOString().slice(0, 10),
        page: query.page ?? 1,
      },
    });
    if (!isSuccess(result)) return result;

    const rows = Array.isArray(result.value) ? result.value : [];
    const items = rows
      .map((row) => normaliseSettlement(row))
      .filter((row): row is NonNullable<typeof row> => row !== null);
    return ok({ items, page: query.page ?? 1, totalPages: null });
  }

  payoutAvailability(): { readonly ready: boolean; readonly blockedReason: string | null } {
    return { ready: this.egress.payoutReady, blockedReason: this.egress.blockedReason };
  }

  async createPayout(request: PayoutRequest): Promise<ProviderResult<PayoutResult>> {
    if (!this.egress.payoutReady) {
      /*
       * Refused before the call, not after.
       *
       * The engine is expected to check `payoutAvailability()` and park the payout
       * with this reason. This is the second line of defence so a caller that
       * forgot cannot send a transfer through an unverified egress path — where it
       * would be rejected by Flutterwave's IP allow-list anyway, but only after
       * the payout had been recorded as attempted.
       */
      return failed(
        "payout_egress_blocked",
        this.egress.blockedReason ??
          "Payout egress is not ready. See EXTERNAL-DEPENDENCIES.md → FLW-EGRESS-IP.",
        false,
      );
    }

    const result = await this.payoutClient.request<RawTransfer>({
      endpoint: TRANSFERS.create,
      semantics: "money_moving",
      reference: request.reference,
      body: {
        account_bank: request.destinationBankCode,
        account_number: request.destinationAccountNumber,
        amount: request.amount.minor / 100,
        currency: request.amount.currency,
        narration: request.narration,
        reference: request.reference,
        callback_url: request.callbackUrl,
        debit_currency: request.amount.currency,
        // Names which balance funds the transfer. Under the payout-subaccount
        // structure this is what stops one merchant's payout being funded from
        // another's balance.
        ...(request.sourceOfFunds ? { debit_subaccount: request.sourceOfFunds } : {}),
      },
    });
    if (!isSuccess(result)) return result;

    const payout = normalisePayout(result.value);
    if (!payout) {
      // A transfer may well have been created. Reporting failure here could leave a
      // real payout invisible, so the outcome is explicitly unknown.
      return {
        outcome: "indeterminate",
        reason:
          "Flutterwave accepted the transfer but its response could not be read, so whether " +
          "a payout exists is unknown. Query by reference before retrying.",
        reference: request.reference,
      };
    }
    return ok(payout);
  }

  async getPayout(providerPayoutId: string): Promise<ProviderResult<PayoutResult>> {
    const result = await this.client.request<RawTransfer>({
      endpoint: TRANSFERS.get,
      pathParams: { id: providerPayoutId },
      semantics: "read",
    });
    if (!isSuccess(result)) return result;
    const payout = normalisePayout(result.value);
    return payout
      ? ok(payout)
      : failed("payout_status_unreadable", "The transfer status could not be read.", true);
  }

  async listBanks(country: string): Promise<ProviderResult<readonly Bank[]>> {
    const result = await this.client.request<{ code?: string; name?: string }[]>({
      endpoint: BANKS.list,
      pathParams: { country: country.toUpperCase() },
      semantics: "read",
    });
    if (!isSuccess(result)) return result;
    const banks = (Array.isArray(result.value) ? result.value : [])
      .filter((row) => typeof row.code === "string" && typeof row.name === "string")
      .map((row) => ({ code: row.code!, name: row.name! }));
    return ok(banks);
  }

  async resolveAccount(
    bankCode: string,
    accountNumber: string,
  ): Promise<ProviderResult<ResolvedAccount>> {
    const result = await this.client.request<{ account_number?: string; account_name?: string }>({
      endpoint: BANKS.resolveAccount,
      semantics: "read",
      body: { account_number: accountNumber, account_bank: bankCode },
    });
    if (!isSuccess(result)) return result;
    const name = result.value.account_name?.trim();
    if (!name) {
      return failed(
        "account_name_unresolved",
        "Flutterwave did not return an account name for that bank and account number.",
        false,
      );
    }
    return ok({ accountNumber, accountName: name });
  }

  async getBalance(
    currency: CurrencyCode,
    providerAccountRef?: string,
  ): Promise<ProviderResult<ProviderBalance>> {
    if (!providerAccountRef) {
      return failed(
        "balance_scope_required",
        "A payout-subaccount reference is required to read a per-merchant balance.",
        false,
      );
    }
    const result = await this.client.request<{
      available_balance?: number | string;
      ledger_balance?: number | string;
    }>({
      endpoint: PAYOUT_SUBACCOUNTS.balances,
      pathParams: { accountReference: providerAccountRef },
      semantics: "read",
    });
    if (!isSuccess(result)) return result;

    const { moneyFromProvider } = await import("./v3/normalise.js");
    const available = moneyFromProvider(result.value.available_balance, currency);
    if (!available) {
      // A balance that will not parse must not become zero. Zero reads as "nothing
      // to pay out", which is a different and dangerous statement.
      return failed(
        "balance_unreadable",
        "The available balance could not be read exactly, so it must not be treated as zero.",
        true,
      );
    }
    return ok({
      currency,
      available,
      ledger: moneyFromProvider(result.value.ledger_balance, currency),
    });
  }

  async simulateFunding(
    providerAccountRef: string,
    amount: { readonly minor: number; readonly currency: CurrencyCode },
  ): Promise<ProviderResult<void>> {
    if (this.environment !== "sandbox") {
      // Structurally refused outside sandbox, not merely discouraged. A simulator
      // reachable in production is a way to invent money.
      return failed(
        "simulation_not_permitted",
        "Funding simulation is a sandbox-only provider facility and cannot be used against " +
          "production.",
        false,
      );
    }
    const result = await this.client.request<unknown>({
      endpoint: PAYOUT_SUBACCOUNTS.simulateFunding,
      pathParams: { accountReference: providerAccountRef },
      semantics: "money_moving",
      reference: `sim_${providerAccountRef}_${amount.minor}`,
      body: { currency: amount.currency, amount: String(amount.minor / 100) },
    });
    return isSuccess(result) ? ok(undefined) : result;
  }

  // -- Diagnostics --------------------------------------------------------

  async health(): Promise<ProviderHealth> {
    // A harmless read. Never reports whether a credential is merely present, and
    // never includes the credential.
    const result = await this.client.request<unknown>({
      endpoint: BANKS.list,
      pathParams: { country: "NG" },
      semantics: "read",
    });
    return {
      provider: this.name,
      environment: this.environment,
      configured: true,
      reachable: isSuccess(result),
      detail: isSuccess(result)
        ? "Reachable and authenticated."
        : `Not reachable: ${"message" in result ? result.message : result.outcome}`,
      checkedAt: new Date(),
    };
  }
}

/**
 * A provider that is not configured.
 *
 * Every call fails closed with a named configuration error. This exists so the
 * service can boot and report the provider as unavailable through diagnostics —
 * rather than crashing at import, which would make an unrelated deploy fail — while
 * making it impossible for any call to return a synthetic success.
 */
export class UnconfiguredFlutterwaveProvider
  extends BaseCollectionProvider
  implements CollectionProvider
{
  readonly name: ProviderName = "flutterwave";

  constructor(
    readonly environment: DataEnvironment,
    private readonly reason: string,
    private readonly missing: readonly string[],
  ) {
    super();
  }

  protected declaredCapabilities(): ReadonlySet<Capability> {
    // Nothing is claimed. A capability check is the correct place for a caller to
    // discover the provider cannot act.
    return new Set<Capability>();
  }

  private refuse<T>(): ProviderResult<T> {
    return failed(
      "provider_unconfigured",
      `${this.reason} Missing: ${this.missing.join(", ") || "credentials"}.`,
      false,
    );
  }

  // The parameters are declared and ignored deliberately. Declaring them keeps
  // this class substitutable for the configured adapter at every call site, so a
  // caller cannot be written against a narrower signature than the interface.
  async createVirtualAccount(
    _request: CreateVirtualAccountRequest,
  ): Promise<ProviderResult<VirtualAccountDetails>> {
    return this.refuse();
  }
  async verifyCollectionByProviderId(
    _providerTransactionId: string,
  ): Promise<ProviderResult<VerifiedCollection>> {
    return this.refuse();
  }
  async verifyCollectionByReference(
    _reference: string,
  ): Promise<ProviderResult<VerifiedCollection>> {
    return this.refuse();
  }
  async listCollections(_query: CollectionQuery): Promise<ProviderResult<CollectionPage>> {
    return this.refuse();
  }
  authenticateWebhook(_context: InboundWebhookContext): WebhookAuthResult {
    return {
      authenticated: false,
      reason: "The provider is not configured, so no delivery can be authenticated.",
    };
  }
  parseWebhook(_context: InboundWebhookContext): NormalizedInboundEvent {
    return {
      kind: "ignored",
      providerEventId: "",
      reference: null,
      providerSessionRef: null,
      reportedAmount: null,
      destinationAccountNumber: null,
      eventTypeRaw: "",
    };
  }
  acknowledgeWebhook(): unknown {
    return { status: "success" };
  }
  async provisionMerchant(
    _request: ProvisionMerchantRequest,
  ): Promise<ProviderResult<ProviderAccountLink>> {
    return this.refuse();
  }
  payoutAvailability(): { readonly ready: boolean; readonly blockedReason: string | null } {
    return { ready: false, blockedReason: this.reason };
  }
  async health(): Promise<ProviderHealth> {
    return {
      provider: this.name,
      environment: this.environment,
      configured: false,
      reachable: false,
      detail: this.reason,
      checkedAt: new Date(),
    };
  }
}

/** Zero in a currency, for building empty fee totals without a literal. */
export const zeroIn = (currency: CurrencyCode) => fromDecimalString("0", currency);
