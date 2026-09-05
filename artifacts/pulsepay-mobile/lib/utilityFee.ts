/**
 * What a utility bill actually costs: the package price plus the convenience fee.
 *
 * ## The bug this replaces
 *
 * The cable screen used to run every package through `quoteDiscount` from
 * lib/discountLogic.ts, which SUBTRACTS. A ₦2,150 DSTV Padi package with a ₦200 rule
 * rendered as "₦2,150 · pay ₦1,950" behind a green "Save ₦200" pill — and then the screen
 * posted `amount: "2150"` and the server debited ₦2,150 plus the convenience fee.
 *
 * Two separate mistakes stacked on each other:
 *
 *   1. The cable and electricity purchase routes never consult the discount table at all.
 *      Only airtime and data do. So the saving was not merely mis-signed, it was invented
 *      from a setting nothing applies. The server now refuses to serve those rules to a
 *      client at all (`customerFacingDiscountRules` in the api-server), so the screens
 *      cannot make this mistake again even if someone re-adds the code.
 *   2. The real utility knob is a FEE that is ADDED — `utility_convenience_fee`, applied
 *      by `computeUtilityConvenienceFee`. Nothing exposed it to a client, so the sheets
 *      hardcoded a `Fee: Free` row, which was true only while the fee was switched off
 *      and became a lie the moment it was switched on.
 *
 * So this module does the one piece of arithmetic those screens need, in the one
 * direction the server actually charges, and it is deliberately not called "discount"
 * anything.
 *
 * ## Why the fee is a fetched value and not a constant
 *
 * It is an admin control. It is read at debit time by the server, so a client that
 * hardcodes it is a client that will eventually disagree with the ledger. The client
 * displays it and never sends it — see `useUtilityFee`.
 *
 * Pure, and imports nothing from react-native, so it is unit-testable. See
 * lib/apiBase.ts for why that constraint exists in this project.
 */

/** A utility charge, itemised exactly as the customer should see it before paying. */
export interface UtilityCharge {
  /** The package price / the amount the customer chose. Naira. */
  base: number;
  /** The convenience fee the server will add. Naira. Zero when disabled. */
  fee: number;
  /** What leaves the wallet: `base + fee`. Naira. */
  total: number;
}

/**
 * Round to whole kobo.
 *
 * The server computes this total in integer kobo (`addKobo(toKobo(amount),
 * toKobo(fee))`) precisely so a float sum cannot land a kobo away from the figures it
 * records separately. A client that adds naira floats can therefore display a total a
 * kobo off the debit, which on a payment screen is indistinguishable from a bug in the
 * price. Matching the server's unit is cheaper than explaining the discrepancy.
 */
function toKobo(naira: number): number {
  return Math.round(naira * 100);
}

/**
 * Itemise a utility charge.
 *
 * A negative or non-finite fee is treated as zero rather than trusted. The server clamps
 * the same way (`Math.max(0, toKobo(fee || 0))`), and a client that rendered a negative
 * fee would be back to displaying a discount — the very thing this module exists to stop.
 */
export function utilityCharge(base: number, fee: number | null | undefined): UtilityCharge {
  const safeBase = Number.isFinite(base) && base > 0 ? base : 0;
  const safeFee = typeof fee === "number" && Number.isFinite(fee) && fee > 0 ? fee : 0;
  const total = (toKobo(safeBase) + toKobo(safeFee)) / 100;
  return { base: safeBase, fee: safeFee, total };
}

/**
 * Whether a total may be shown at all.
 *
 * `null` fee means "we could not read it", which is NOT the same as zero and must never
 * be rendered as though it were. The server will still add whatever the fee is, so
 * displaying `base` as the total would understate the debit — the original defect, in a
 * new place. Callers use this to withhold the total and to block the confirm button.
 */
export function canQuoteTotal(fee: number | null | undefined): fee is number {
  return typeof fee === "number" && Number.isFinite(fee) && fee >= 0;
}

/**
 * The itemised rows for the confirmation sheet, in the order the customer reads them.
 *
 * The fee row is included even when the fee is ZERO, unlike the old `Fee: Free`, which
 * was hardcoded and therefore said "Free" while a fee was being charged. A row that is
 * always present and always true is worth more than a row that is usually right: the
 * customer learns where the fee appears, so its absence is informative rather than
 * ambiguous.
 */
export function utilityFeeRows(
  charge: UtilityCharge,
  labels: { base: string; fee?: string; total?: string },
): Array<{ label: string; value: string; muted?: boolean; strong?: boolean }> {
  const naira = (n: number) =>
    `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  return [
    { label: labels.base, value: naira(charge.base) },
    {
      label: labels.fee ?? "Service fee",
      value: charge.fee > 0 ? naira(charge.fee) : "Free",
      muted: charge.fee === 0,
    },
    { label: labels.total ?? "Total payable", value: naira(charge.total), strong: true },
  ];
}
