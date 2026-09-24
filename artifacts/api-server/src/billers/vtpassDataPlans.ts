import { getVtpassVariations, serviceIdFor, type VtpassKind } from "./vtpassCatalogue.js";
import { tagVtpassPlanId } from "./vtpassPlanTag.js";
import {
  bucketForDays,
  classifyCadence,
  parseValidityDays,
  splitBundleName,
  type NormalisedDataPlan,
} from "../dataPlans.js";

const VTPASS_ONLY_NETWORKS = new Set(["smile", "spectranet"]);

export function isVtpassOnlyNetwork(network: string | null | undefined): boolean {
  return VTPASS_ONLY_NETWORKS.has(String(network ?? "").trim().toLowerCase());
}

export {
  VTPASS_PLAN_TAG,
  tagVtpassPlanId,
  isVtpassTaggedPlanId,
  stripVtpassPlanTag,
} from "./vtpassPlanTag.js";

export const VTPASS_BROADBAND_NETWORKS = [...VTPASS_ONLY_NETWORKS];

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
  const validityMatch = label.match(/(\d+)\s*(day|days|month|months|hr|hrs|hour|hours|week|weeks)\b/i);
  const validity = validityMatch ? validityMatch[0].trim() : "";
  const days = validity ? parseValidityDays(validity) : null;
  const { headline, detail } = splitBundleName(label);

  return {
    planId: code,
    size: label,
    headline,
    detail,
    validity: validity || "See plan details",
    days,
    price,
    cadence: classifyCadence(validity || "—"),
    bucket: bucketForDays(days),
    label,
  };
}

export async function vtpassDataPlans(network: string): Promise<NormalisedDataPlan[]> {
  const serviceID = serviceIdFor("data" as VtpassKind, network);
  if (!serviceID) return [];
  const variations = await getVtpassVariations(serviceID);
  const plans = variations
    .map(variationToPlan)
    .filter((p): p is NormalisedDataPlan => p !== null)
    .sort((a, b) => a.price - b.price);
  if (plans.length) {
    console.log(`[VtpassDataPlans] ${network} → ${plans.length} bundle(s) from ${serviceID}`);
  }
  return plans;
}

export async function vtpassMnoDataPlans(network: string): Promise<NormalisedDataPlan[]> {
  if (isVtpassOnlyNetwork(network)) {
    console.warn(
      `[VtpassDataPlans] ${network} is VTpass-only — use vtpassDataPlans (untagged) for it, ` +
        `not the MNO fallback.`,
    );
    return [];
  }
  const plans = await vtpassDataPlans(network);
  return plans.map((p) => ({ ...p, planId: tagVtpassPlanId(p.planId) }));
}
