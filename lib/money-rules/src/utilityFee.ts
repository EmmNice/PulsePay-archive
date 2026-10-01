import { toKobo } from "./kobo";

/**
 * The total a customer pays for electricity or cable: the bill plus PulsePay's service fee.
 *
 * The fee comes from the server. When it has not loaded, or failed to, there is no honest total to
 * show — so `canQuoteTotal` gates every place that would display one, and `utilityTotal` returns null
 * rather than quietly treating an unknown fee as zero.
 */
export interface UtilityCharge {
  base: number;
  fee: number;
  total: number;
}

/** A fee the server has actually given us. Zero counts: it is a real, quotable "Free". */
export function canQuoteTotal(fee: number | null | undefined): fee is number {
  return typeof fee === "number" && Number.isFinite(fee) && fee >= 0;
}

/**
 * Bill plus fee, in kobo. Call only once `canQuoteTotal(fee)` holds — an invalid fee is treated as
 * zero here, which is right for an itemised breakdown and wrong for a headline total.
 */
export function utilityCharge(base: number, fee: number | null | undefined): UtilityCharge {
  const safeBase = Number.isFinite(base) && base > 0 ? base : 0;
  const safeFee = typeof fee === "number" && Number.isFinite(fee) && fee > 0 ? fee : 0;
  return { base: safeBase, fee: safeFee, total: (toKobo(safeBase) + toKobo(safeFee)) / 100 };
}

/** The headline total, or null when the fee is not known yet. */
export function utilityTotal(base: number, fee: number | null | undefined): number | null {
  if (!canQuoteTotal(fee)) return null;
  if (!Number.isFinite(base)) return null;
  return utilityCharge(base, fee).total;
}
