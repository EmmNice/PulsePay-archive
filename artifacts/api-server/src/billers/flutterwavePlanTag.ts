/**
 * Flutterwave data bundles are identified as `flw:<billerCode>:<itemCode>`.
 *
 * Kept free of imports so any adapter can recognise a Flutterwave bundle without loading the
 * Flutterwave client: 9PSB uses it to step aside, Flutterwave to vend the exact item quoted.
 */
export const FLW_PLAN_TAG = "flw:";

export function isFlutterwaveTaggedPlanId(planId: string | null | undefined): boolean {
  return String(planId ?? "").startsWith(FLW_PLAN_TAG);
}

/** `flw:BIL104:MD104` → `{ billerCode: "BIL104", itemCode: "MD104" }`; anything else → null. */
export function flutterwavePlanPair(
  planId: string | null | undefined,
): { billerCode: string; itemCode: string } | null {
  const s = String(planId ?? "");
  if (!s.startsWith(FLW_PLAN_TAG)) return null;
  const [billerCode, itemCode, ...rest] = s.slice(FLW_PLAN_TAG.length).split(":");
  if (!billerCode || !itemCode || rest.length) return null;
  return { billerCode, itemCode };
}
