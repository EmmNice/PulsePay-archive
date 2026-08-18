/**
 * Configuration the merchant frontend reads.
 *
 * The dashboard must not hard-code which currencies are live: availability is a backend
 * fact, enforced at collection time by the capability layer, and surfaced here so the UI
 * reflects it rather than guessing. Disabled currencies are returned too, flagged, so a
 * frontend can honestly show "NGN, with USD/EUR/GBP represented but not yet enabled".
 */
import { listCurrencyConfig } from "../payments/capability.js";
import { type RequestContext, ok, requireActor } from "../http/pipeline.js";
import type { RouteDefinition } from "../http/router.js";

export const listCurrenciesRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/currencies",
  // A broadly-held read scope: any authenticated merchant user or key that can read
  // payments can see which currencies they may transact in.
  permission: "payments:read",
  async handler(context) {
    // Authenticated, but the data itself is platform configuration read with the service
    // role — identical for every merchant — so there is nothing tenant-scoped to leak.
    requireActor(context);
    const currencies = await listCurrencyConfig(context.deps);
    return ok({ currencies });
  },
};
