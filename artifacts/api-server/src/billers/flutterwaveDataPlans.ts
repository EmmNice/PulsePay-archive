import { getDataBundleItems, flutterwaveEnabled } from "../flutterwave.js";
import {
  bucketForDays,
  classifyCadence,
  parseValidityDays,
  splitBundleName,
  type NormalisedDataPlan,
} from "../dataPlans.js";

import { FLW_PLAN_TAG } from "./flutterwavePlanTag.js";

export { FLW_PLAN_TAG, flutterwavePlanPair, isFlutterwaveTaggedPlanId } from "./flutterwavePlanTag.js";

/**
 * Data bundles from Flutterwave, the bills fallback behind 9PSB. Plan ids carry the `flw:` tag
 * (see flutterwavePlanTag.ts) so 9PSB steps aside and Flutterwave vends the exact item quoted.
 */
/** Flutterwave names a bundle's network as the first word of `biller_name` ("MTN 50 MB"). */
function networkOf(item: { biller_name?: string; name?: string }): string {
  const first = String(item.biller_name || item.name || "").trim().split(/\s+/)[0] ?? "";
  return first.toUpperCase();
}

export function itemToPlan(item: {
  biller_code?: string;
  item_code?: string;
  biller_name?: string;
  short_name?: string;
  amount?: number | string;
}): NormalisedDataPlan | null {
  const billerCode = String(item.biller_code ?? "").trim();
  const itemCode = String(item.item_code ?? "").trim();
  const price = Number(item.amount);
  if (!billerCode || !itemCode || !Number.isFinite(price) || price <= 0) return null;

  // "MTN 1.5 GB 30 days" → size "1.5 GB 30 days"; the network is shown elsewhere on the screen.
  const label = String(item.biller_name || item.short_name || itemCode)
    .trim()
    .replace(/^\S+\s+/, "")
    .replace(/\s*data bundle\s*$/i, "")
    .trim() || itemCode;
  const validityMatch = label.match(/(\d+)\s*(day|days|month|months|hr|hrs|hour|hours|week|weeks)\b/i);
  const validity = validityMatch ? validityMatch[0].trim() : "";
  const days = validity ? parseValidityDays(validity) : null;
  const { headline, detail } = splitBundleName(label.replace(/(\d)\s+(kb|mb|gb|tb)\b/i, "$1$2"));

  return {
    planId: `${FLW_PLAN_TAG}${billerCode}:${itemCode}`,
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

export async function flutterwaveDataPlans(network: string): Promise<NormalisedDataPlan[]> {
  if (!flutterwaveEnabled) return [];
  const wanted = network.trim().toUpperCase();
  const items = await getDataBundleItems();
  const plans = items
    .filter((i) => networkOf(i) === wanted)
    .map(itemToPlan)
    .filter((p): p is NormalisedDataPlan => p !== null)
    .sort((a, b) => a.price - b.price);
  if (plans.length) console.log(`[FlwDataPlans] ${wanted} → ${plans.length} bundle(s)`);
  return plans;
}
