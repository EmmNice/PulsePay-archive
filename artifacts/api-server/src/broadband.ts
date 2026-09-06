/**
 * Broadband — Smile and Spectranet.
 * ─────────────────────────────────────────────────────────────────────────────
 * The customer-facing half of a capability that already existed and could not be reached.
 *
 * `vtpass-bills.ts` has been able to vend `smile-direct` and `spectranet` since VTpass was wired in.
 * Nothing could ask it to. The only route to a data bundle was a screen that infers the network from
 * a phone number, and that inference is performed by 9PSB — which sells four mobile networks and has
 * never heard of Smile. So `isVtpassOnlyNetwork(network)` was never true and the fallback was dead
 * code: real bundles, real vending, no way in.
 *
 * ── EXPLICIT CHOICE, NOT INFERENCE ───────────────────────────────────────────
 *
 * Everything here takes the provider as a parameter. There is no detection step and no MSISDN
 * lookup, because a broadband account is not a phone line — the customer types an account number or
 * a customer ID. That is also why broadband is NOT on the Data screen: a flow whose first move is
 * "we detected your network from your number" cannot express "I want Smile".
 *
 * ── ONE MONEY PATH ───────────────────────────────────────────────────────────
 *
 * This module reads catalogues and prices plans. It moves nothing. A broadband purchase goes through
 * `POST /api/data/topup` — the same audited route as any other data bundle, with its idempotency
 * mutex, PIN step-up, KYC and compliance limits, fraud controls and `data_enabled` kill switch — and
 * vends through the existing provider chain as `kind: "data"`. Broadband is separate in the UI and
 * in the catalogue; it is deliberately NOT separate in the ledger.
 */

import {
  BROADBAND_PROVIDER_IDS,
  broadbandAccountLabel,
  broadbandProviderLabel,
  normaliseBroadbandProvider,
  type BroadbandProviderId,
} from "@workspace/nigeria";
import { vtpassDataPlans } from "./billers/vtpassDataPlans.js";
import { vtpassConfigured } from "./vtpass.js";
import type { NormalisedDataPlan } from "./dataPlans.js";
import { bucketsFor, type DataPlanBucket } from "./dataPlans.js";

export type { BroadbandProviderId };

/**
 * The provider id as it appears in a product key: `smile:<variation>`.
 *
 * Lower-cased because `serviceIdFor` normalises its lookup key, and because the product key is a
 * wire value that ends up in `transactions` — keeping it lower-case means one spelling in the ledger
 * rather than two.
 */
export function productKeyFor(provider: BroadbandProviderId, planId: string): string {
  return `${provider.toLowerCase()}:${planId}`;
}

export interface BroadbandProviderSummary {
  id: BroadbandProviderId;
  label: string;
  /** What to call the number the customer must type. They genuinely differ. */
  accountLabel: string;
}

/**
 * The selectable providers.
 *
 * Served rather than hardcoded in each client for the reason the DISCO and network lists were
 * centralised: two hand-maintained copies drift, and a client that offers a provider the server
 * cannot vend produces a failure at the moment the customer commits.
 */
export function broadbandProviders(): BroadbandProviderSummary[] {
  return BROADBAND_PROVIDER_IDS.map((id) => ({
    id,
    label: broadbandProviderLabel(id),
    accountLabel: broadbandAccountLabel(id),
  }));
}

export interface BroadbandCatalogue {
  available: boolean;
  reason?: string;
  provider: BroadbandProviderId | null;
  accountLabel: string | null;
  plans: NormalisedDataPlan[];
  buckets: DataPlanBucket[];
  fetchedAt: string;
}

/**
 * The plans one provider is currently selling.
 *
 * Reuses the same `NormalisedDataPlan` shape and the same duration buckets as the mobile-data
 * catalogue, so both clients render broadband with the components they already have. The shape is
 * shared; the FLOW is not.
 */
export async function broadbandCatalogue(rawProvider: string): Promise<BroadbandCatalogue> {
  const fetchedAt = new Date().toISOString();
  const provider = normaliseBroadbandProvider(rawProvider);

  if (!provider) {
    return {
      available: false,
      reason: `Choose a broadband provider. We support ${BROADBAND_PROVIDER_IDS.join(" and ")}.`,
      provider: null,
      accountLabel: null,
      plans: [],
      buckets: [],
      fetchedAt,
    };
  }

  if (!vtpassConfigured()) {
    /*
     * Named honestly rather than blamed on a partner. Broadband has exactly one supplier today, so
     * "not configured" is the whole truth and an operator reading this knows what to fix.
     */
    return {
      available: false,
      reason: "Broadband bundles are not available on this deployment yet.",
      provider,
      accountLabel: broadbandAccountLabel(provider),
      plans: [],
      buckets: [],
      fetchedAt,
    };
  }

  const plans = await vtpassDataPlans(provider).catch((err: any) => {
    console.warn(`[Broadband] could not load ${provider} plans: ${err?.message}`);
    return [] as NormalisedDataPlan[];
  });

  if (!plans.length) {
    return {
      available: false,
      reason: `We could not load ${provider} bundles just now. Please try again shortly.`,
      provider,
      accountLabel: broadbandAccountLabel(provider),
      plans: [],
      buckets: [],
      fetchedAt,
    };
  }

  return {
    available: true,
    provider,
    accountLabel: broadbandAccountLabel(provider),
    plans,
    buckets: bucketsFor(plans),
    fetchedAt,
  };
}

/**
 * Resolve one plan for a purchase, authoritatively.
 *
 * The security-relevant half, and the same contract as `resolveDataPlan`: the PRICE comes from the
 * provider's catalogue, never from the request. A `planId` that is not currently on sale for this
 * provider is refused rather than forwarded — otherwise a caller could name a plan and its price
 * independently, which is the hole that was closed on the mobile-data route.
 */
export async function resolveBroadbandPlan(
  rawProvider: string,
  planId: string,
): Promise<{ plan: NormalisedDataPlan; provider: BroadbandProviderId } | { error: string }> {
  const catalogue = await broadbandCatalogue(rawProvider);
  if (!catalogue.available || !catalogue.provider) {
    return { error: catalogue.reason ?? "Broadband bundles are unavailable right now." };
  }
  const plan = catalogue.plans.find((p) => p.planId === planId);
  if (!plan) {
    return {
      error:
        "That bundle is no longer available from this provider. Please choose one from the current list.",
    };
  }
  return { plan, provider: catalogue.provider };
}
