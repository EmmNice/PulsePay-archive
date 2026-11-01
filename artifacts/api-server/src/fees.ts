/**
 * Fee engine for inbound funding, VAS and wholesale margin.
 *
 * Policy is read live from `bank_controls` via controls.ts. A disabled fee returns 0.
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

  // Work in integer kobo; float maths with toFixed(2) rounds half-kobo wrongly ((1.005).toFixed(2) is "1.00").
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
 * Wholesale cost 9PSB charges us per outbound disbursement, used to compute margin.
 * Not user-facing pricing (see pricing.ts). Hardcoded because it is a negotiated rate card:
 * under ₦10,000 costs ₦10, up to ₦49,999 costs ₦20, and ₦50,000 or more costs ₦40.
 */
export function psbDisbursementCost(amount: number): number {
  if (amount < 10000) return 10;
  if (amount < 50000) return 20;
  return 40;
}

/** The product kinds that can carry a convenience fee. */
export type FeeKind = "cable" | "electricity";

/** The parsed per-biller fee map. Absent kinds and absent billers both mean "no fee". */
export type UtilityFeeTable = Partial<Record<FeeKind, Record<string, number>>>;

/**
 * Parse `vas_convenience_fees`, tolerating anything malformed as "no fees".
 *
 * Malformed config must never create a charge, so every failure returns an empty table.
 * Negatives are dropped (these routes do not discount); zero is kept as "explicitly free".
 */
export function parseUtilityFees(raw: string | null | undefined): UtilityFeeTable {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: UtilityFeeTable = {};
    for (const kind of ["cable", "electricity"] as const) {
      const table = (parsed as Record<string, unknown>)[kind];
      if (!table || typeof table !== "object" || Array.isArray(table)) continue;
      const clean: Record<string, number> = {};
      for (const [biller, value] of Object.entries(table as Record<string, unknown>)) {
        const n = typeof value === "number" ? value : Number.parseFloat(String(value));
        if (Number.isFinite(n) && n >= 0) clean[biller.trim()] = n;
      }
      if (Object.keys(clean).length > 0) out[kind] = clean;
    }
    return out;
  } catch {
    console.error(
      "[Fees] vas_convenience_fees is not valid JSON — no convenience fee will be charged " +
        "until it is fixed. Charging nothing is the safe direction; charging a guess is not.",
    );
    return {};
  }
}

/**
 * Look a biller's fee up in a parsed table. Naira. Zero when there is no entry.
 *
 * Case- and separator-insensitive, since billers arrive as `DSTV`, `dstv` and so on, as in
 * `lookup` in billerDiscounts.ts.
 */
export function feeForBiller(
  table: UtilityFeeTable,
  kind: FeeKind,
  billerId: string | null | undefined,
): number {
  const entries = table[kind];
  if (!entries || !billerId) return 0;
  const normalise = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const wanted = normalise(billerId);
  for (const [key, value] of Object.entries(entries)) {
    if (normalise(key) === wanted) return value;
  }
  return 0;
}

/**
 * The convenience fee for one biller. Returns 0 when disabled or unconfigured.
 *
 * The fee is whatever is recorded for that exact biller; no entry means no fee, with no
 * fallback or default. `vas_convenience_fee_enabled` is the master switch.
 */
export async function computeUtilityConvenienceFee(
  kind: FeeKind,
  billerId: string | null | undefined,
): Promise<number> {
  const enabled = await getControlBool("vas_convenience_fee_enabled");
  if (!enabled) return 0;

  const table = parseUtilityFees(await getControl("vas_convenience_fees"));
  const fee = feeForBiller(table, kind, billerId);
  // Normalise through kobo so a value like 100.005 cannot become a fractional-kobo fee.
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
