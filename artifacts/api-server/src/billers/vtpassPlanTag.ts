export const VTPASS_PLAN_TAG = "vt:";

export function tagVtpassPlanId(variationCode: string): string {
  return `${VTPASS_PLAN_TAG}${variationCode}`;
}

export function isVtpassTaggedPlanId(planId: string | null | undefined): boolean {
  return String(planId ?? "").startsWith(VTPASS_PLAN_TAG);
}

export function stripVtpassPlanTag(planId: string | null | undefined): string | null {
  const s = String(planId ?? "");
  if (!s.startsWith(VTPASS_PLAN_TAG)) return null;
  const code = s.slice(VTPASS_PLAN_TAG.length).trim();
  return code || null;
}
