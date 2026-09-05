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

/** The product kinds that can carry a convenience fee. */
export type FeeKind = "cable" | "electricity";

/** The parsed per-biller fee map. Absent kinds and absent billers both mean "no fee". */
export type UtilityFeeTable = Partial<Record<FeeKind, Record<string, number>>>;

/**
 * Parse `vas_convenience_fees`, tolerating anything malformed as "no fees".
 *
 * Malformed config must never *invent* a charge. A fee that appears because JSON was broken
 * is money taken from a customer that nobody configured, so every failure path here returns
 * an empty table rather than a default figure.
 *
 * Negatives are dropped rather than clamped to zero, and that distinction matters: a
 * negative would be a DISCOUNT, and the cable/electricity routes do not discount — that
 * confusion is precisely what the last pricing bug was. Zero IS kept, because "explicitly
 * free" is a legitimate thing for an operator to record.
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
 * Case-insensitive and separator-insensitive, because the same biller reaches this code as
 * `DSTV`, `dstv` and `Startimes` from three different directions — the same reason
 * `lookup` in billerDiscounts.ts normalises.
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
 * ## Why this takes arguments now
 *
 * It used to take none, and both the cable and the electricity route called it identically —
 * so the fee was all-or-nothing across both products. "Charge ₦200 on DSTV and nothing on
 * electricity" was not expressible at all, and per-provider amounts (₦200 DSTV, ₦100
 * Startimes) even less so.
 *
 * The rule is deliberately flat: the fee is whatever is recorded for that exact biller, and
 * no entry means no fee. No flat fallback, no per-kind default, no precedence between them.
 * A ladder would reproduce the last pricing bug — two settings with an implicit order that
 * an operator reads as one — in a new costume.
 *
 * `vas_convenience_fee_enabled` stays as the master switch, because one place to stop
 * charging during an incident is worth keeping.
 */
export async function computeUtilityConvenienceFee(
  kind: FeeKind,
  billerId: string | null | undefined,
): Promise<number> {
  const enabled = await getControlBool("vas_convenience_fee_enabled");
  if (!enabled) return 0;

  const table = parseUtilityFees(await getControl("vas_convenience_fees"));
  const fee = feeForBiller(table, kind, billerId);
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
