/**
 * The provenance tag on a data plan id.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why a data plan id has to say where it came from
 *
 * `getDataPlanCatalogue` is fed by 9PSB. When 9PSB's catalogue call THREW, that branch had no
 * fallback, so mobile data went dark on every network for everybody — while VTpass sat there
 * configured, healthy and already vending, holding a full catalogue (verified live: airtel-data 26
 * bundles, mtn-data 37, glo-data 79, etisalat-data 18). Every other bill product walks a provider
 * chain; the data CATALOGUE was hardwired to one provider, so one provider's outage was a total
 * outage of the highest-volume product on the platform.
 *
 * The fallback could not just serve VTpass's bundles under bare plan ids. A `planId` is
 * provider-specific and is the only thing that can complete a purchase. 9PSB DOES sell all four
 * MNOs, so `psbSellsNetwork("Airtel")` is true and the vend would be ATTEMPTED at 9PSB with a VTpass
 * `variation_code`. That rejection is definitive, a definitive rejection is `refunded`, and
 * `refunded` is terminal — `canFallBack` in bills.ts is exactly `unconfigured` and nothing else. So
 * every purchase would debit and refund, and the provider that could actually vend the bundle would
 * never be asked. That is the same trap Spectranet hit.
 *
 * A `vt:` prefix makes the routing unambiguous in both directions with no shared state:
 *
 *   - 9PSB sees the tag and reports `unconfigured` WITHOUT sending anything, so the chain falls
 *     through. Nothing was attempted, so there is nothing to double-spend.
 *   - VTpass strips it and treats the remainder as one of its own variation codes for any network,
 *     because the tag is proof of exactly that.
 *
 * It also fails safe once 9PSB recovers: a tagged id is not in 9PSB's catalogue, so `resolveDataPlan`
 * refuses the purchase with "that plan is no longer available" before any money moves.
 *
 * ## Why this is its own module
 *
 * It has NO imports, deliberately.
 *
 * `psb-bills.ts` needs to recognise the tag, and the obvious home for these helpers —
 * `vtpassDataPlans.ts` — imports `dataPlans.ts`, which imports `psb-bills.ts`. Putting them there
 * closes a require cycle through three modules on the vend path, where a partially-initialised
 * binding would read as `undefined` and silently skip the guard. A guard that can evaporate
 * depending on module load order is not a guard, and this is a path that moves customer money, so
 * the cycle is designed out rather than reasoned about.
 */

export const VTPASS_PLAN_TAG = "vt:";

/** Mint a tagged plan id. The only place the prefix is ever added. */
export function tagVtpassPlanId(variationCode: string): string {
  return `${VTPASS_PLAN_TAG}${variationCode}`;
}

export function isVtpassTaggedPlanId(planId: string | null | undefined): boolean {
  return String(planId ?? "").startsWith(VTPASS_PLAN_TAG);
}

/**
 * The VTpass variation code inside a tagged plan id, or null.
 *
 * Null rather than the input when the tag is absent, so a caller cannot accidentally treat an
 * untagged 9PSB productId as a VTpass variation code — which is the misrouting this whole mechanism
 * exists to make impossible.
 */
export function stripVtpassPlanTag(planId: string | null | undefined): string | null {
  const s = String(planId ?? "");
  if (!s.startsWith(VTPASS_PLAN_TAG)) return null;
  const code = s.slice(VTPASS_PLAN_TAG.length).trim();
  return code || null;
}
