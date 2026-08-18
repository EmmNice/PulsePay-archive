/**
 * The public checkout endpoint.
 *
 * A payer holds no credential — they arrived from a link or a redirect — so this route
 * is unauthenticated and the payment's public id IS the capability. That id is a random
 * token (`pay_…`), not a sequential number, so it cannot be enumerated; possessing it is
 * the proof that you were sent to this checkout, exactly as a hosted-checkout URL works
 * everywhere else.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 *   · It never changes state. A payer refreshing the page, or a redirect landing back
 *     here, must not be able to nudge a payment forward — `succeeded` comes only from a
 *     provider-verified inflow, and the checkout view is read-only by construction.
 *   · It exposes only what a payer needs to pay: who they are paying, how much, in what
 *     currency, and where to send it. Not the merchant's internal ids, not other
 *     customers, not the provider's own references.
 *
 * WHY THE DISPLAYED AMOUNT IS `amountToTransfer` AND NOT `amount`
 *
 *   A dynamic virtual account is quoted fee-inclusive by the provider: a ₦5,000 payment
 *   is collected as ₦5,102. The payer must be shown ₦5,102, because that is what the
 *   provider will match against. Showing the ₦5,000 payment amount produces an
 *   underpayment, which the provider auto-reverses — the merchant sees a failed
 *   collection and the payer watches money leave and come back. This is the single most
 *   important line in the file, and there is a test named for it.
 */
import { eq } from "drizzle-orm";
import { type CurrencyCode, fromStoredMinor } from "../money/index.js";
import * as schema from "../db/schema/index.js";
import { errors } from "../http/errors.js";
import { type RequestContext, ok } from "../http/pipeline.js";
import type { RouteDefinition } from "../http/router.js";

export interface CheckoutView {
  readonly id: string;
  readonly status: string;
  /** The merchant the payer is paying. A display name only. */
  readonly merchantName: string;
  /** The payment amount, for the payer's reference. */
  readonly amount: number;
  readonly currency: string;
  readonly description: string | null;
  readonly expiresAt: string | null;
  /**
   * Present only while the payment is still open. `null` once it is terminal, so a paid
   * or expired checkout cannot show account details that would invite a second payment.
   */
  readonly transfer: CheckoutTransfer | null;
}

export interface CheckoutTransfer {
  readonly accountNumber: string;
  readonly bankName: string;
  readonly accountName: string | null;
  /** THE FEE-INCLUSIVE FIGURE. What the payer must actually send. */
  readonly amountToTransfer: number;
  readonly currency: string;
  readonly expiresAt: string | null;
}

const OPEN_STATUSES = new Set(["initialized", "pending", "processing"]);

export const checkoutRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/checkout/:paymentId",
  permission: null,
  publicReason:
    "A payer holds no credential; the payment's random public id is the capability, as a " +
    "hosted-checkout URL is everywhere.",
  async handler(context) {
    const publicId = context.params.paymentId!;

    /*
     * Read cross-tenant, because a public endpoint has no tenant scope — there is no
     * actor to derive one from. The lookup is by the single opaque id the payer
     * presented, so it returns at most that one payment; the service role's breadth is
     * not a leak here because the id is the authorisation.
     */
    const view = await context.deps.db.withService(async ({ tx }) => {
      const rows = await tx
        .select({
          publicId: schema.payments.publicId,
          status: schema.payments.status,
          amountMinor: schema.payments.amountMinor,
          currency: schema.payments.currency,
          description: schema.payments.description,
          expiresAt: schema.payments.expiresAt,
          virtualAccountId: schema.payments.virtualAccountId,
          merchantName: schema.businesses.legalName,
        })
        .from(schema.payments)
        .innerJoin(schema.businesses, eq(schema.businesses.id, schema.payments.businessId))
        .where(eq(schema.payments.publicId, publicId))
        .limit(1);

      const payment = rows[0];
      if (!payment) return null;

      const currency = payment.currency as CurrencyCode;
      let transfer: CheckoutTransfer | null = null;

      if (payment.virtualAccountId !== null && OPEN_STATUSES.has(payment.status)) {
        const accounts = await tx
          .select()
          .from(schema.virtualAccounts)
          .where(eq(schema.virtualAccounts.id, payment.virtualAccountId))
          .limit(1);
        const account = accounts[0];
        if (account) {
          transfer = {
            accountNumber: account.accountNumber,
            bankName: account.bankName ?? "",
            accountName: account.accountName,
            /*
             * The fee-inclusive quote, falling back to the payment amount only when the
             * account carries no quote (a static account has none). It is NEVER
             * `payment.amountMinor` when a quote exists.
             */
            amountToTransfer: fromStoredMinor(
              account.expectedAmountMinor ?? payment.amountMinor,
              currency,
            ).minor,
            currency: account.currency,
            expiresAt: account.expiresAt?.toISOString() ?? null,
          };
        }
      }

      const checkout: CheckoutView = {
        id: payment.publicId,
        status: payment.status,
        merchantName: payment.merchantName,
        amount: fromStoredMinor(payment.amountMinor, currency).minor,
        currency: payment.currency,
        description: payment.description,
        expiresAt: payment.expiresAt?.toISOString() ?? null,
        transfer,
      };
      return checkout;
    });

    // `not_found` for an unknown id, with no hint about whether it ever existed. The id
    // is a secret, so a 404 is the only safe answer to one we do not recognise.
    if (!view) throw errors.notFound("Checkout");

    return ok({ checkout: view });
  },
};
