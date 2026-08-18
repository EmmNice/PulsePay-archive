/**
 * Transaction routes.
 *
 * `transactions` is the authoritative financial record, so this endpoint is what a
 * merchant reconciles against. It reports the provider's figures as reported and
 * computes nothing — a net amount we derived would be a number the merchant could not
 * check against their provider statement.
 */
import { desc } from "drizzle-orm";
import { type CurrencyCode, fromStoredMinor } from "../money/index.js";
import * as schema from "../db/schema/index.js";
import { type RequestContext, ok, requireActor } from "../http/pipeline.js";
import type { RouteDefinition } from "../http/router.js";

export const listTransactionsRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/transactions",
  permission: "payments:read",
  async handler(context) {
    const { tenant } = requireActor(context);
    const rawLimit = context.request.query.get("limit");
    const limit = rawLimit ? Math.min(Math.max(Number(rawLimit), 1), 100) : 25;

    const transactions = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      const rows = await tx
        .select()
        .from(schema.transactions)
        .orderBy(desc(schema.transactions.id))
        .limit(limit);

      return rows.map((row) => {
        const currency = row.currency as CurrencyCode;
        return {
          id: row.publicId,
          reference: row.pulsepayReference,
          status: row.status,
          /*
           * Settlement is a SEPARATE dimension, reported separately.
           *
           * A merchant asks two different questions — "did this succeed" and "has the
           * money reached me" — and folding them into one field would make one of the
           * answers unavailable. A `successful` transaction that is
           * `awaiting_settlement` is the normal state for hours.
           */
          settlementStatus: row.settlementStatus,
          currency,
          amount: fromStoredMinor(row.grossAmountMinor, currency).minor,
          // Provider-reported, never recomputed. A figure we derived is one the merchant
          // cannot reconcile against their provider statement.
          providerFee: fromStoredMinor(row.providerFeeMinor, currency).minor,
          platformFee: fromStoredMinor(row.platformFeeMinor, currency).minor,
          netAmount: fromStoredMinor(row.netAmountMinor, currency).minor,
          settledAmount:
            row.settledAmountMinor === null
              ? null
              : fromStoredMinor(row.settledAmountMinor, currency).minor,
          method: row.paymentMethodCode,
          /*
           * The provider's session reference is exposed; the provider's own transaction
           * id is not.
           *
           * The session reference is what a bank quotes in a dispute, so a merchant
           * genuinely needs it to answer their customer. The provider transaction id is
           * an internal handle whose exposure would leak which provider we use and let a
           * merchant construct provider-side references — and §4 requires the provider to
           * stay behind PulsePay's own abstraction.
           */
          providerSessionRef: row.providerSessionRef,
          failureMessage: row.failureMessage,
          completedAt: row.completedAt?.toISOString() ?? null,
          settledAt: row.settledAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        };
      });
    });

    return ok({ transactions, hasMore: transactions.length === limit });
  },
};
