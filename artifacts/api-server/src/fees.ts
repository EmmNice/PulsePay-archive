/**
 * server/fees.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Module 1 — Dynamic Fee Engine (inbound funding + VAS + wholesale margin).
 *
 * All monetary policy is read live from the `bank_controls` table via
 * server/controls.ts so admins can toggle/tune it without a redeploy.
 * Every helper here is safe-by-default: when a fee is disabled it returns 0,
 * so wiring these into money paths is a no-op until an admin turns it on.
 */
import { getControl, getControlBool, getControlNumber } from "./controls";
import { toKobo, koboToNumber, percentOfKobo } from "./money";

/**
 * Compute the inbound (deposit) funding fee for a credited amount.
 * Returns 0 when the engine is disabled (the default) or when the amount is
 * non-positive. The fee never exceeds the credited amount.
 */
export async function computeInboundFee(amount: number): Promise<number> {
  if (!(amount > 0)) return 0;
  const enabled = await getControlBool("inbound_fee_enabled");
  if (!enabled) return 0;

  // Module 5A: all of this is integer kobo. The percentage branch previously did
  // `(amount * pct) / 100` in floating point and then `.toFixed(2)`, which can
  // round a half-kobo the wrong way — `(1.005).toFixed(2)` is "1.00", losing a
  // kobo on every affected deposit.
  const amountKobo = toKobo(amount);
  const type = (await getControl("inbound_fee_type")) || "flat";
  const capKobo = toKobo(await getControlNumber("inbound_cap"));

  let feeKobo: number;
  if (type === "percentage") {
    const pct = await getControlNumber("inbound_percentage_rate");
    feeKobo = percentOfKobo(amountKobo, pct);
  } else {
    feeKobo = toKobo(await getControlNumber("inbound_flat_rate"));
  }

  if (capKobo > 0) feeKobo = Math.min(feeKobo, capKobo);
  feeKobo = Math.min(feeKobo, amountKobo); // never charge more than what came in
  return koboToNumber(Math.max(0, feeKobo));
}

/**
 * Wholesale cost we pay 9PSB for a single outbound disbursement, tiered by
 * transfer size. Used to compute the true margin between the fee charged to the
 * user (dynamic, from admin_pricing_tiers) and our provider cost.
 *
 * These are 9PSB's wholesale tiers, NOT user-facing pricing:
 *   < ₦10,000            → ₦10
 *   ₦10,000 – ₦49,999    → ₦20
 *   ≥ ₦50,000            → ₦40
 *
 * Intentionally hardcoded: this is a negotiated provider rate card, not an
 * admin-tunable knob. The user-facing fee IS admin-tunable — see pricing.ts.
 */
export function psbDisbursementCost(amount: number): number {
  if (amount < 10000) return 10;
  if (amount < 50000) return 20;
  return 40;
}

/**
 * VAS convenience fee for utility bills (electricity/cable).
 * Returns 0 when disabled (the default).
 */
export async function computeUtilityConvenienceFee(): Promise<number> {
  const enabled = await getControlBool("vas_convenience_fee_enabled");
  if (!enabled) return 0;
  const fee = await getControlNumber("utility_convenience_fee");
  // Normalise through kobo so an admin value like 100.005 cannot become a
  // fractional-kobo fee that later rounds unpredictably.
  return koboToNumber(Math.max(0, toKobo(fee || 0)));
}

/**
 * KYC lookup cost to charge the user for a BVN/NIN verification.
 * Returns 0 when the platform absorbs KYC costs (the default).
 */
export async function computeKycLookupFee(): Promise<number> {
  const absorb = await getControlBool("absorb_kyc_costs");
  if (absorb) return 0;
  const fee = await getControlNumber("kyc_lookup_fee");
  return koboToNumber(Math.max(0, toKobo(fee || 0)));
}
