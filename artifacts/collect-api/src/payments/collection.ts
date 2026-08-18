/**
 * Creating and reading a payment.
 *
 * The service layer between the HTTP routes and the provider. Routes stay thin
 * adapters — parse, call, serialise — because logic in a route is logic that is only
 * reachable through HTTP and therefore only testable through HTTP.
 *
 * MONEY CROSSES THE API AS INTEGER MINOR UNITS
 *
 *   `{ "amount": 500000, "currency": "NGN" }` is ₦5,000.00. Not `5000.00`, and not a
 *   float. A JSON number is an IEEE-754 double, so `amount: 5000.15` is already not
 *   exactly 5000.15 by the time it reaches us, and the error is silent. Integer minor
 *   units are exact in every JSON implementation, and they are what the ledger stores,
 *   so no conversion happens anywhere in between.
 *
 *   The cost is that integrators must multiply by 100. That is a documented,
 *   one-line, testable inconvenience. The alternative is unexplainable one-kobo
 *   discrepancies in somebody's settlement report.
 *
 * A PAYMENT AND ITS TRANSACTION ARE CREATED TOGETHER
 *
 *   `payments` is the merchant's intent; `transactions` is the financial record. The
 *   record starts at `created` and exists from the outset so that an inbound webhook
 *   always has a row to move. Creating it lazily on first inflow would mean the
 *   highest-pressure code path — an unattributed payment arriving — is also the one
 *   doing an insert it might race another delivery on.
 */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { CollectDatabase } from "../db/client.js";
import type { CollectionProvider } from "../providers/CollectionProvider.js";
import type { DataEnvironment } from "../config/env.js";
import { errors } from "../http/errors.js";
import { newPublicId } from "../db/ids.js";
import {
  type CurrencyCode,
  type Money,
  fromMinor,
  fromStoredMinor,
  isCurrencyCode,
  toStoredMinor,
} from "../money/index.js";
import * as schema from "../db/schema/index.js";
import { type TransitionActor, transitionWith } from "./store.js";

/**
 * The largest amount a single payment may request.
 *
 * Not a provider limit — ours are unconfirmed (`FLW-LIMITS-FEES`) — but a sanity
 * bound. Its purpose is to catch a caller who sent major units by mistake: ₦5,000
 * entered as `500000000` is a fat-finger, and a hard ceiling turns it into a 400
 * instead of a payment request for ₦5,000,000.
 */
export const MAX_PAYMENT_MINOR = 1_000_000_000_00;

export const createPaymentSchema = z
  .object({
    reference: z
      .string()
      .trim()
      .min(1)
      .max(128)
      // Constrained so a reference is safe in a URL, a CSV export and a provider's
      // `tx_ref` field without escaping. Rejecting early beats discovering that the
      // provider silently truncated it.
      .regex(
        /^[A-Za-z0-9._:-]+$/,
        "A reference may contain letters, numbers, and the characters . _ : -",
      ),
    amount: z
      .number()
      .int("An amount must be an integer number of minor units, e.g. 500000 for NGN 5,000.00.")
      .positive()
      .max(MAX_PAYMENT_MINOR),
    currency: z.string().length(3).toUpperCase(),
    description: z.string().trim().max(500).optional(),
    customer: z
      .object({
        email: z.string().trim().email().max(320),
        name: z.string().trim().max(200).optional(),
        phone: z.string().trim().max(40).optional(),
      })
      .optional(),
    method: z.enum(["bank_transfer"]).optional(),
    expiresInSeconds: z.number().int().min(60).max(60 * 60 * 24 * 7).optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
    redirectUrl: z.string().trim().url().max(2048).optional(),
  })
  .strict();

export type CreatePaymentInput = z.infer<typeof createPaymentSchema>;

export interface PaymentResource {
  readonly id: string;
  readonly reference: string;
  readonly amount: number;
  readonly currency: string;
  readonly status: string;
  readonly description: string | null;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  /** What the payer must do next. Absent once nothing is outstanding. */
  readonly nextAction: BankTransferInstruction | null;
}

export interface BankTransferInstruction {
  readonly type: "bank_transfer";
  readonly accountNumber: string;
  readonly bankName: string;
  readonly accountName: string | null;
  /**
   * What the payer must send, which is NOT always the payment amount.
   *
   * A dynamic virtual account is quoted fee-inclusive by the provider: a ₦100 payment
   * is collected as ₦102. Showing the payer the payment amount produces an
   * underpayment, which the provider then auto-reverses — so the merchant sees a
   * failed collection and the payer sees money leave and come back.
   */
  readonly amountToTransfer: number;
  readonly currency: string;
  readonly expiresAt: string | null;
  readonly instruction: string | null;
}

export interface CollectionDeps {
  readonly db: CollectDatabase;
  readonly provider: CollectionProvider;
  readonly environment: DataEnvironment;
  readonly now: () => Date;
}

function assertCurrency(value: string): CurrencyCode {
  if (!isCurrencyCode(value)) {
    throw errors.validation(
      `${value} is not a supported currency.`,
      { supported: ["NGN"] },
    );
  }
  return value;
}

/**
 * Create a payment and, for a bank transfer, the account the payer sends to.
 *
 * The provider call happens AFTER the payment row exists. If the provider fails we
 * still hold a record of what the merchant asked for, so a retry is idempotent on
 * their reference and a support question has something to look at. Creating the
 * account first would mean a provider-issued account with no local record — money
 * could arrive at an account we have no row for, which is the worst available ordering.
 */
export async function createPayment(
  deps: CollectionDeps,
  tenant: { readonly businessId: number; readonly environment: DataEnvironment },
  input: CreatePaymentInput,
  actor: TransitionActor,
  apiKeyId: number | null,
): Promise<PaymentResource> {
  const currency = assertCurrency(input.currency);
  const amount = fromMinor(input.amount, currency);
  const now = deps.now();
  const expiresAt = input.expiresInSeconds
    ? new Date(now.getTime() + input.expiresInSeconds * 1000)
    : null;

  await assertCurrencyEnabled(deps, currency);

  const created = await deps.db.withTenant(tenant, async ({ tx }) => {
    let customerId: number | null = null;
    if (input.customer) {
      /*
       * Upserted on email within the tenant, so repeated payments from one payer do not
       * accumulate duplicate customer rows. Email is the only identifier we are given and
       * `COLLECT-CUSTOMER-SEMANTICS` records that who "customer" refers to is still
       * unconfirmed — this stores what the merchant told us and infers nothing.
       */
      const existing = await tx
        .select({ id: schema.customers.id })
        .from(schema.customers)
        .where(
          and(
            eq(schema.customers.businessId, tenant.businessId),
            eq(schema.customers.environment, tenant.environment),
            eq(schema.customers.email, input.customer.email.toLowerCase()),
          ),
        )
        .limit(1);

      customerId =
        existing[0]?.id ??
        (
          await tx
            .insert(schema.customers)
            .values({
              publicId: newPublicId("customer"),
              businessId: tenant.businessId,
              environment: tenant.environment,
              email: input.customer.email.toLowerCase(),
              name: input.customer.name ?? null,
              phone: input.customer.phone ?? null,
              meta: {},
            })
            .returning({ id: schema.customers.id })
        )[0]!.id;
    }

    const payments = await tx
      .insert(schema.payments)
      .values({
        publicId: newPublicId("payment"),
        businessId: tenant.businessId,
        environment: tenant.environment,
        reference: input.reference,
        amountMinor: toStoredMinor(amount),
        currency,
        status: "initialized",
        customerId,
        paymentMethodCode: input.method ?? "bank_transfer",
        description: input.description ?? null,
        meta: input.meta ?? {},
        redirectUrl: input.redirectUrl ?? null,
        expiresAt,
        createdVia: apiKeyId === null ? "dashboard" : "api",
        createdByApiKey: apiKeyId,
      })
      .returning({ id: schema.payments.id, publicId: schema.payments.publicId });

    const payment = payments[0]!;

    await tx.insert(schema.transactions).values({
      publicId: newPublicId("transaction"),
      businessId: tenant.businessId,
      environment: tenant.environment,
      paymentId: payment.id,
      customerId,
      pulsepayReference: `${payment.publicId}`,
      status: "created",
      currency,
      grossAmountMinor: toStoredMinor(amount),
      provider: deps.provider.name,
      paymentMethodCode: input.method ?? "bank_transfer",
      meta: {},
    });

    return payment;
  });

  const instruction = await issueBankTransferAccount(deps, tenant, {
    paymentId: created.id,
    paymentPublicId: created.publicId,
    reference: input.reference,
    amount,
    customerEmail: input.customer?.email ?? null,
    expiresAt,
    actor,
  });

  const resource = await readPayment(deps, tenant, created.publicId);
  if (!resource) throw errors.internal("The payment was created but could not be read back.");
  return { ...resource, nextAction: instruction };
}

/**
 * Ask the provider for an account, and record what it returned.
 *
 * A provider refusal is surfaced, never swallowed. In particular the
 * `collection_subaccount_split` structure REFUSES to decorate a virtual account,
 * because Flutterwave documents splits on a charge and not on virtual-account creation
 * (`FLW-VA-SPLIT`). That refusal reaches the merchant as a 501 naming the blocker —
 * which is the honest answer, and much better than an account that collects money into
 * PulsePay's balance while our records show the merchant as settled.
 */
async function issueBankTransferAccount(
  deps: CollectionDeps,
  tenant: { readonly businessId: number; readonly environment: DataEnvironment },
  request: {
    readonly paymentId: number;
    readonly paymentPublicId: string;
    readonly reference: string;
    readonly amount: Money;
    readonly customerEmail: string | null;
    readonly expiresAt: Date | null;
    readonly actor: TransitionActor;
  },
): Promise<BankTransferInstruction | null> {
  if (!deps.provider.supports("virtual_account.dynamic")) {
    throw errors.notImplemented(
      "Bank transfer collection is not available: the provider adapter declares no " +
        "dynamic virtual-account capability. See docs/payment-collection/" +
        "EXTERNAL-DEPENDENCIES.md → FLW-CRED and FLW-METHODS.",
    );
  }

  const result = await deps.provider.createVirtualAccount({
    reference: request.reference,
    kind: "dynamic",
    currency: request.amount.currency,
    expectedAmount: request.amount,
    /*
     * The provider requires an email. `.invalid` is a reserved TLD that can never
     * resolve, so a payment created without a customer gets a syntactically valid
     * address that cannot reach anybody by accident — as opposed to a made-up
     * `example.com` address, which is a real domain.
     */
    customerEmail: request.customerEmail ?? "payer@pulsepay.invalid",
    narration: `Payment ${request.paymentPublicId}`,
  });

  if (result.outcome === "indeterminate") {
    /*
     * The provider may or may not have created an account. The payment stays
     * `initialized` and the caller gets a 202 — not a failure, because an account may
     * exist and money could arrive at it. The reconciliation sweep resolves this.
     */
    throw errors.providerStatusUnknown(
      `The payment was recorded but the collection account could not be confirmed: ` +
        `${result.reason}`,
    );
  }

  if (result.outcome !== "success") {
    const message =
      result.outcome === "declined"
        ? `The provider declined to create a collection account: ${result.message}`
        : result.message;
    // `provider_unconfigured` and the split refusal are configuration problems, not
    // transient ones, so they surface as 501 naming what must be resolved.
    if (result.outcome === "error" && !result.retryable) {
      throw errors.notImplemented(message);
    }
    throw errors.provider(message);
  }

  const details = result.value;

  const accountId = await deps.db.withTenant(tenant, async ({ tx }) => {
    const inserted = await tx
      .insert(schema.virtualAccounts)
      .values({
        publicId: newPublicId("virtualAccount"),
        businessId: tenant.businessId,
        environment: tenant.environment,
        provider: deps.provider.name,
        kind: "dynamic",
        accountNumber: details.accountNumber,
        accountName: details.accountName,
        bankName: details.bankName,
        bankCode: details.bankCode,
        currency: request.amount.currency,
        providerTxRef: details.providerReference,
        providerAccountRef: details.providerAccountRef,
        /*
         * The fee-inclusive figure the provider quoted the payer, stored so verification
         * compares against what was actually asked for. Falling back to the payment
         * amount when the provider quoted none is correct: a static account has no
         * per-payment figure.
         */
        expectedAmountMinor: details.amountToTransfer
          ? toStoredMinor(details.amountToTransfer)
          : toStoredMinor(request.amount),
        status: "active",
        // `dynamic_account_expires` requires this. A dynamic account with no expiry
        // would keep accepting transfers against a closed payment.
        expiresAt: details.expiresAt ?? request.expiresAt ?? new Date(Date.now() + 86_400_000),
        raw: null,
      })
      .returning({ id: schema.virtualAccounts.id });
    return inserted[0]!.id;
  });

  /*
   * The payment becomes `pending`: an instrument now exists for the payer to use.
   *
   * Evidence is `provider_accepted` — the provider acknowledged the request. It is NOT
   * a statement about money, and the database will not let it reach a success.
   */
  await transitionWith(
    deps.db,
    tenant,
    "provider_accepted",
    async ({ tx }) => {
      await tx
        .update(schema.payments)
        .set({ status: "pending", virtualAccountId: accountId, updatedAt: deps.now() })
        .where(eq(schema.payments.id, request.paymentId));

      await tx
        .update(schema.transactions)
        .set({ status: "pending", updatedAt: deps.now() })
        .where(eq(schema.transactions.paymentId, request.paymentId));
    },
    { actor: request.actor, reason: "Collection account issued to the payer." },
  );

  return {
    type: "bank_transfer",
    accountNumber: details.accountNumber,
    bankName: details.bankName,
    accountName: details.accountName,
    amountToTransfer: toStoredMinor(details.amountToTransfer ?? request.amount),
    currency: request.amount.currency,
    expiresAt: (details.expiresAt ?? request.expiresAt)?.toISOString() ?? null,
    instruction: details.instruction,
  };
}

/** Read one payment. Returns null when it is not this tenant's, per row-level security. */
export async function readPayment(
  deps: CollectionDeps,
  tenant: { readonly businessId: number; readonly environment: DataEnvironment },
  publicId: string,
): Promise<PaymentResource | null> {
  return deps.db.withTenant(tenant, async ({ tx }) => {
    const rows = await tx
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.publicId, publicId))
      .limit(1);
    const payment = rows[0];
    if (!payment) return null;

    let nextAction: BankTransferInstruction | null = null;
    // Only an outstanding payment has a next action. Returning transfer instructions for
    // a payment already succeeded invites a second payment for the same order.
    if (
      payment.virtualAccountId !== null &&
      ["initialized", "pending", "processing"].includes(payment.status)
    ) {
      const accounts = await tx
        .select()
        .from(schema.virtualAccounts)
        .where(eq(schema.virtualAccounts.id, payment.virtualAccountId))
        .limit(1);
      const account = accounts[0];
      if (account) {
        nextAction = {
          type: "bank_transfer",
          accountNumber: account.accountNumber,
          bankName: account.bankName ?? "",
          accountName: account.accountName,
          amountToTransfer: account.expectedAmountMinor ?? payment.amountMinor,
          currency: account.currency,
          expiresAt: account.expiresAt?.toISOString() ?? null,
          instruction: null,
        };
      }
    }

    return serialisePayment(payment, nextAction);
  });
}

export async function listPayments(
  deps: CollectionDeps,
  tenant: { readonly businessId: number; readonly environment: DataEnvironment },
  options: { readonly limit: number; readonly status?: string },
): Promise<readonly PaymentResource[]> {
  return deps.db.withTenant(tenant, async ({ tx }) => {
    const rows = await tx
      .select()
      .from(schema.payments)
      .where(
        options.status
          ? eq(schema.payments.status, options.status as "pending")
          : undefined,
      )
      .orderBy(desc(schema.payments.id))
      .limit(options.limit);
    return rows.map((row) => serialisePayment(row, null));
  });
}

function serialisePayment(
  payment: typeof schema.payments.$inferSelect,
  nextAction: BankTransferInstruction | null,
): PaymentResource {
  return {
    id: payment.publicId,
    reference: payment.reference,
    // Read back through the money module so the safe-range assertion applies rather
    // than trusting a raw bigint that a driver may have widened.
    amount: fromStoredMinor(payment.amountMinor, payment.currency as CurrencyCode).minor,
    currency: payment.currency,
    status: payment.status,
    description: payment.description,
    createdAt: payment.createdAt.toISOString(),
    expiresAt: payment.expiresAt?.toISOString() ?? null,
    nextAction,
  };
}

/**
 * Refuse a currency the platform is represented for but has not enabled.
 *
 * §16 requires USD, EUR and GBP to exist in the schema while only NGN is active. The
 * check reads `currency_config` rather than a constant, so enabling one is a
 * configuration change — and a disabled currency fails with a clear reason instead of
 * a foreign-key error from three layers down.
 */
async function assertCurrencyEnabled(
  deps: CollectionDeps,
  currency: CurrencyCode,
): Promise<void> {
  const enabled = await deps.db.withService(async ({ tx }) => {
    const rows = await tx
      .select({ enabled: schema.currencyConfig.enabled })
      .from(schema.currencyConfig)
      .where(eq(schema.currencyConfig.currency, currency))
      .limit(1);
    return rows[0]?.enabled ?? false;
  });
  if (!enabled) {
    throw errors.validation(
      `${currency} is represented but not enabled for collection on this platform.`,
    );
  }
}
