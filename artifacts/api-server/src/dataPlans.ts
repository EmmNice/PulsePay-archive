/**
 * The mobile data catalogue, from the provider rather than from a hardcoded list.
 *
 * ## What was wrong
 *
 * Three separate problems met in this one flow.
 *
 * **The catalogue was invented.** The plans the customer saw lived in a constant
 * inside a React page — five MTN bundles at prices that were never right for long,
 * with locally-invented ids like `"mtn-3"`. The mobile app carried a *different*
 * hardcoded list with different ids and different prices. Neither id means anything
 * to 9PSB, whose catalogue is keyed by its own `productId`, so `"MTN:mtn-3"` could
 * never resolve at the provider.
 *
 * **The purchase was broken.** The web page posted `{ network, phoneNumber, planId }`
 * while the contract requires `amount` as well, so zod rejected every single web
 * data purchase before it reached the handler.
 *
 * **The price came from the client.** `POST /api/data/topup` did
 * `parseFloat(input.amount)` and debited that, with no server-side plan to check it
 * against. A caller could ask for the 20GB plan and name their own price.
 *
 * ## What this does
 *
 * 9PSB already exposes the real catalogue — `GET /vas/api/v1/topup/dataPlans?phone=`
 * — and the wrapper for it (`psbVas.getDataPlans`) had been sitting in the codebase
 * unused. This module makes it the source of truth: the catalogue is fetched,
 * normalised, cached briefly, and the price for a purchase is read from it rather
 * than from the request body.
 *
 * ## Honest unavailability
 *
 * When the VAS credentials are absent the catalogue is genuinely unknown, and this
 * says so rather than falling back to a stale hardcoded list. Showing prices we
 * cannot honour is how a customer gets debited for a bundle that never arrives —
 * and the plans previously shown could not have been fulfilled at all.
 *
 * ## Why plans are keyed by phone number
 *
 * 9PSB derives the network from the MSISDN, so the catalogue call takes a phone
 * number, not a network name. That is also a useful property: the plans shown are
 * the plans that number can actually buy.
 */
import * as psbVas from "./psb-vas.js";
import { recordProviderFailure } from "./providerDiag.js";

/** How PulsePay describes a bundle to its own clients. */
export interface NormalisedDataPlan {
  /** The PROVIDER's product id. The only id that can complete a purchase. */
  planId: string;
  /** e.g. "1GB", "500MB" — as the provider names it. */
  size: string;
  /** e.g. "30 Days", "1 Day". */
  validity: string;
  /** Naira, as a number, derived from the provider's amount. */
  price: number;
  /** Grouping for the UI: what kind of plan this is by duration. */
  cadence: DataPlanCadence;
  /** Provider's own label, kept for display when it says more than size alone. */
  label: string;
}

export type DataPlanCadence = "daily" | "weekly" | "monthly" | "extended";

export interface DataPlanCatalogue {
  /** False when the provider could not be asked; `plans` is then empty. */
  available: boolean;
  /** Why it is unavailable, for the client to show and an admin to read. */
  reason?: string;
  network: string | null;
  plans: NormalisedDataPlan[];
  /** Where these came from. Never anything but "provider" when available. */
  source: "provider";
  fetchedAt: string;
}

/**
 * Bucket a plan by how long it lasts.
 *
 * The customer asked for daily / weekly / monthly groupings, and 9PSB does not
 * supply a category — only a validity string. Parsing days out of that is the only
 * way to group them, and it has to tolerate the several shapes providers use
 * ("30 Days", "30days", "1 Month", "7 Day").
 */
export function classifyCadence(validity: string): DataPlanCadence {
  const v = validity.toLowerCase();

  // Months first: "1 Month" would otherwise match no day pattern at all.
  const monthMatch = v.match(/(\d+)\s*month/);
  if (monthMatch) {
    const months = Number(monthMatch[1]);
    return months <= 1 ? "monthly" : "extended";
  }
  if (/\byear|annual\b/.test(v)) return "extended";
  if (/\bweek\b/.test(v)) {
    const weekMatch = v.match(/(\d+)\s*week/);
    const weeks = weekMatch ? Number(weekMatch[1]) : 1;
    return weeks <= 1 ? "weekly" : "monthly";
  }

  const dayMatch = v.match(/(\d+)\s*day/);
  const days = dayMatch ? Number(dayMatch[1]) : NaN;
  if (!Number.isFinite(days)) return "monthly"; // unknown shape: the common case
  if (days <= 3) return "daily";
  if (days <= 10) return "weekly";
  if (days <= 62) return "monthly";
  return "extended";
}

/** Turn the provider's row into ours, or null if it is unusable. */
function normalise(raw: psbVas.DataPlan): NormalisedDataPlan | null {
  const planId = String(raw.productId ?? "").trim();
  if (!planId) return null;

  // The provider sends amount as a string, sometimes with separators.
  const price = Number(String(raw.amount ?? "").replace(/[^\d.]/g, ""));
  if (!Number.isFinite(price) || price <= 0) return null;

  const size = String(raw.dataBundle ?? "").trim() || "Data";
  const validity = String(raw.validity ?? "").trim() || "—";

  return {
    planId,
    size,
    validity,
    price,
    cadence: classifyCadence(validity),
    label: size,
  };
}

/**
 * Cache entry per network.
 *
 * A catalogue is not per-customer, so it is cached by the network the number
 * belongs to rather than by the number itself — otherwise every customer pays the
 * latency of a fresh provider call. Short TTL because bundle pricing does change,
 * and a stale price here becomes a failed purchase rather than a wrong debit (the
 * amount is re-derived from the catalogue at purchase time either way).
 */
const CACHE_TTL_MS = 30 * 60 * 1000;

interface CacheEntry {
  plans: NormalisedDataPlan[];
  fetchedAt: number;
}

const cache = new Map<string, CacheEntry>();

/** Test seam — the cache is module-global. */
export function resetDataPlanCache(): void {
  cache.clear();
}

/** Sort so the cheapest plan in each cadence comes first. */
function sortPlans(plans: NormalisedDataPlan[]): NormalisedDataPlan[] {
  const order: Record<DataPlanCadence, number> = {
    daily: 0,
    weekly: 1,
    monthly: 2,
    extended: 3,
  };
  return [...plans].sort(
    (a, b) => order[a.cadence] - order[b.cadence] || a.price - b.price,
  );
}

/**
 * The bundles this phone number can buy.
 *
 * Never throws: a provider failure yields `available: false` with the reason, so a
 * caller cannot mistake an outage for an empty catalogue.
 */
export async function getDataPlanCatalogue(phone: string): Promise<DataPlanCatalogue> {
  const now = new Date();
  const base = { source: "provider" as const, fetchedAt: now.toISOString() };

  if (!psbVas.psbVasEnabled) {
    return {
      ...base,
      available: false,
      reason:
        "The data bundle catalogue is provided by our telecoms partner, which is not configured on this deployment.",
      network: null,
      plans: [],
    };
  }

  let network: string | null = null;
  try {
    network = await psbVas.getPhoneNetwork(phone);
  } catch {
    // Not fatal: the plans call also keys on the phone number. The network is
    // only used for the cache key and for display.
    network = null;
  }

  const cacheKey = network ?? `phone:${phone.slice(-4)}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return { ...base, available: true, network, plans: cached.plans, fetchedAt: new Date(cached.fetchedAt).toISOString() };
  }

  try {
    const raw = await psbVas.getDataPlans(phone);
    const plans = sortPlans(raw.map(normalise).filter((p): p is NormalisedDataPlan => p !== null));

    if (!plans.length) {
      return {
        ...base,
        available: false,
        reason: "Our telecoms partner returned no data bundles for this number.",
        network,
        plans: [],
      };
    }

    cache.set(cacheKey, { plans, fetchedAt: Date.now() });
    return { ...base, available: true, network, plans };
  } catch (err: any) {
    recordProviderFailure("psb-vas", "getDataPlans", err);
    return {
      ...base,
      available: false,
      reason: "We could not load data bundles just now. Please try again shortly.",
      network,
      plans: [],
    };
  }
}

/**
 * Resolve one plan for a purchase, authoritatively.
 *
 * This is the security-relevant half of the module. `POST /api/data/topup` took the
 * price from the request body, so the plan the customer selected and the amount
 * they were debited were two independent client-supplied values. Now the amount is
 * looked up from the provider's catalogue for that number, and a `planId` that is
 * not in it is refused rather than forwarded.
 *
 * Returns null when the plan is not offered for this number, which the caller must
 * treat as a rejection — never as "use the amount they sent".
 */
export async function resolveDataPlan(
  phone: string,
  planId: string,
): Promise<{ plan: NormalisedDataPlan } | { error: string }> {
  const catalogue = await getDataPlanCatalogue(phone);
  if (!catalogue.available) {
    return { error: catalogue.reason ?? "Data bundles are unavailable right now." };
  }
  const plan = catalogue.plans.find((p) => p.planId === planId);
  if (!plan) {
    return {
      error:
        "That data plan is no longer available for this number. Please choose a plan from the current list.",
    };
  }
  return { plan };
}
