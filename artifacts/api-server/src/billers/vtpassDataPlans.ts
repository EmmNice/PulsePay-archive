/**
 * VTpass's data bundles, in PulsePay's own plan shape.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this exists
 *
 * `dataPlans.ts` is fed exclusively by 9PSB VAS, which sells MTN, Airtel, Glo and 9mobile and
 * nothing else. It already says so, honestly, in the branch that tells a customer
 * *"We do not sell data bundles for SMILE yet."*
 *
 * That sentence became false the moment VTpass was wired in. VTpass sells `smile-direct` and
 * `spectranet`, and `vtpass-bills.ts` can vend them — but the CUSTOMER-FACING catalogue never
 * offered them, so the capability was unreachable from either app. A product you can vend but
 * cannot display is not a product.
 *
 * So the catalogue falls back to VTpass exactly where 9PSB has nothing: same endpoint, same shape,
 * same purchase flow. Neither client needed a line of code — both already read
 * `GET /api/data/plans?phone=`.
 *
 * ## The planId is the variation code, and that is load-bearing
 *
 * A plan's `planId` is the only thing that can complete a purchase: the route sends it back,
 * `resolveDataPlan` looks it up in this catalogue, and the product key becomes
 * `${network}:${planId}`. For a VTpass plan the `planId` IS the VTpass `variation_code`, so
 * `resolveProduct` in vtpass-bills.ts can resolve `smile:smile-2gb` to serviceID `smile-direct` and
 * variation `smile-2gb` with no admin mapping at all.
 *
 * That matters because the alternative — requiring an operator to hand-map every Smile bundle before
 * any of them work — is a feature that ships broken and stays broken until somebody notices.
 */

import { getVtpassVariations, serviceIdFor, type VtpassKind } from "./vtpassCatalogue.js";
import { tagVtpassPlanId } from "./vtpassPlanTag.js";
import {
  bucketForDays,
  classifyCadence,
  parseValidityDays,
  splitBundleName,
  type NormalisedDataPlan,
} from "../dataPlans.js";

/**
 * Networks VTpass can serve that 9PSB cannot.
 *
 * Deliberately NOT the four MNOs. 9PSB is the primary for those and its catalogue is the one the
 * customer's price was computed from — quietly substituting VTpass's MTN list would mean the
 * displayed price and the vending provider disagreed, which is the exact class of bug the price
 * guard in vtpass-bills.ts exists to prevent. This fills a GAP; it does not compete.
 */
const VTPASS_ONLY_NETWORKS = new Set(["smile", "spectranet"]);

export function isVtpassOnlyNetwork(network: string | null | undefined): boolean {
  return VTPASS_ONLY_NETWORKS.has(String(network ?? "").trim().toLowerCase());
}

/*
 * ── THE PROVENANCE TAG ───────────────────────────────────────────────────────
 *
 * The paragraph above is right that VTpass must not COMPETE with 9PSB for the four MNOs. It was
 * wrong about the consequence: it left `getDataPlanCatalogue`'s error branch with no fallback at all,
 * so one provider throwing took mobile data down on every network.
 *
 * The tag is what makes a fallback safe there. It lives in its own import-free module because
 * `psb-bills.ts` has to recognise it and this file imports `dataPlans.ts`, which imports
 * `psb-bills.ts` — see the note in vtpassPlanTag.ts for why a guard must not sit inside a require
 * cycle on a path that moves money.
 *
 * Re-exported here so callers that already deal in plan ids have one place to look.
 */
export {
  VTPASS_PLAN_TAG,
  tagVtpassPlanId,
  isVtpassTaggedPlanId,
  stripVtpassPlanTag,
} from "./vtpassPlanTag.js";

/** Every network VTpass can supply bundles for, for diagnostics and copy. */
export const VTPASS_BROADBAND_NETWORKS = [...VTPASS_ONLY_NETWORKS];

/**
 * Turn one VTpass variation into a PulsePay plan.
 *
 * Their variations carry a name and an amount and nothing else — no separate validity field — so the
 * duration has to be read out of the name (`"Smile 2GB - 30 days"`). A name we cannot parse yields
 * `days: null`, which `bucketForDays` puts in the "monthly" group rather than dropping the plan:
 * an unparseable duration is a display imperfection, whereas hiding a bundle the customer can
 * actually buy is a missing product.
 */
export function variationToPlan(v: {
  variation_code: string;
  name: string;
  variation_amount: string;
}): NormalisedDataPlan | null {
  const price = Number.parseFloat(String(v.variation_amount));
  if (!Number.isFinite(price) || price <= 0) return null;
  const code = String(v.variation_code ?? "").trim();
  if (!code) return null;

  const label = String(v.name ?? code).trim();
  /*
   * Pull a validity phrase out of the name: "30 days", "1 Month", "7 Day", "24 hrs".
   * Their naming is not consistent, so this is a best effort and says so by leaving `days` null.
   */
  const validityMatch = label.match(/(\d+)\s*(day|days|month|months|hr|hrs|hour|hours|week|weeks)\b/i);
  const validity = validityMatch ? validityMatch[0].trim() : "";
  const days = validity ? parseValidityDays(validity) : null;
  /*
   * The same splitter the 9PSB path uses, so a headline reads identically whichever provider
   * supplied it. VTpass packs the size, the allowance and the duration into one `name`, exactly as
   * 9PSB packs marketing prose into `dataBundle` — the problem `splitBundleName` was written for.
   */
  const { headline, detail } = splitBundleName(label);

  return {
    // The VTpass variation code, which is exactly what a purchase needs. See the header.
    planId: code,
    size: label,
    headline,
    detail,
    validity: validity || "See plan details",
    days,
    price,
    // Classified from the validity phrase, like the 9PSB path. An empty phrase falls to the
    // module's own default rather than being guessed at here.
    cadence: classifyCadence(validity || "—"),
    bucket: bucketForDays(days),
    label,
  };
}

/**
 * VTpass's bundles for a network, or an empty list.
 *
 * Empty rather than throwing, because every caller treats an empty catalogue as "we cannot offer
 * this" — which is the honest and safe answer, and the same shape the 9PSB path uses.
 */
export async function vtpassDataPlans(network: string): Promise<NormalisedDataPlan[]> {
  const serviceID = serviceIdFor("data" as VtpassKind, network);
  if (!serviceID) return [];
  const variations = await getVtpassVariations(serviceID);
  const plans = variations
    .map(variationToPlan)
    .filter((p): p is NormalisedDataPlan => p !== null)
    // Cheapest first, matching how the 9PSB list is presented.
    .sort((a, b) => a.price - b.price);
  if (plans.length) {
    console.log(`[VtpassDataPlans] ${network} → ${plans.length} bundle(s) from ${serviceID}`);
  }
  return plans;
}

/**
 * VTpass's bundles for one of the four MNOs, tagged so the vend cannot be misrouted.
 *
 * Separate from `vtpassDataPlans` rather than a flag on it, because the two have different safety
 * properties and conflating them is how the tag would eventually be forgotten:
 *
 *   - `vtpassDataPlans` serves Smile and Spectranet, which 9PSB does not sell. Its plan ids are
 *     deliberately UNTAGGED: `psbSellsNetwork("Smile")` is already false, so 9PSB reports
 *     `unconfigured` on its own and the untagged code resolves through `isVtpassOnlyNetwork`.
 *     Broadband depends on that exact shape (`smile:smile-2gb`).
 *   - this one serves MTN / Airtel / Glo / 9mobile, which 9PSB DOES sell — so the tag is the only
 *     thing stopping 9PSB from attempting the vend and refunding it terminally.
 *
 * Empty list when VTpass cannot supply the network either, which every caller reads as "we still
 * cannot offer this" — the same honest, safe answer as before.
 */
export async function vtpassMnoDataPlans(network: string): Promise<NormalisedDataPlan[]> {
  if (isVtpassOnlyNetwork(network)) {
    /*
     * Refused rather than silently tagging. Smile and Spectranet must keep producing UNTAGGED ids,
     * and returning tagged ones here would break broadband the moment somebody routed it through
     * this function by mistake.
     */
    console.warn(
      `[VtpassDataPlans] ${network} is VTpass-only — use vtpassDataPlans (untagged) for it, ` +
        `not the MNO fallback.`,
    );
    return [];
  }
  const plans = await vtpassDataPlans(network);
  return plans.map((p) => ({ ...p, planId: tagVtpassPlanId(p.planId) }));
}
