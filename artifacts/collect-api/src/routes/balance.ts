/**
 * The merchant balance route.
 *
 * A balance is DERIVED from the ledger, never stored — so it cannot drift from the
 * entries that justify it. `GET /v1/balance` sums the merchant's payable account per
 * currency, tenant-scoped, so a merchant sees only their own.
 */
import { and, eq } from "drizzle-orm";
import { fromStoredMinor, type CurrencyCode } from "../money/index.js";
import * as schema from "../db/schema/index.js";
import { ACCOUNTS, merchantBalance } from "../payments/ledger.js";
import { type RequestContext, ok, requireActor } from "../http/pipeline.js";
import type { RouteDefinition } from "../http/router.js";

export const getBalanceRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/balance",
  // A balance is money information, gated on the same permission as settlements — reading
  // what you are owed is a finance view, not a payments-operations one.
  permission: "settlements:read",
  async handler(context) {
    const { tenant } = requireActor(context);

    const balances = await context.deps.db.withTenant(tenant, async ({ tx }) => {
      /*
       * Which currencies the merchant actually has a payable account in — derived from
       * the ledger, so a merchant with no collections yet gets an empty list rather than
       * a fabricated zero in every represented currency.
       */
      const accounts = await tx
        .select({ currency: schema.ledgerAccounts.currency })
        .from(schema.ledgerAccounts)
        .where(
          and(
            eq(schema.ledgerAccounts.businessId, tenant.businessId),
            eq(schema.ledgerAccounts.environment, tenant.environment),
            eq(schema.ledgerAccounts.code, ACCOUNTS.merchantPayable.code),
          ),
        );

      const result: { currency: string; available: number }[] = [];
      for (const account of accounts) {
        const currency = account.currency as CurrencyCode;
        const balance = await merchantBalance(tx, tenant.businessId, tenant.environment, currency);
        result.push({
          currency,
          // Read back through the money module so the safe-range assertion applies.
          available: fromStoredMinor(balance.minor, currency).minor,
        });
      }
      return result;
    });

    return ok({ balances });
  },
};
