/**
 * Money for the merchant dashboard.
 *
 * DISPLAY COMES FROM THE DESIGN SYSTEM, and is re-exported here rather than reimplemented.
 * All three deployables show amounts, and each having its own formatter is how a dashboard
 * figure ends up disagreeing with the checkout figure for the same payment. One formatter,
 * one answer, tested in `@workspace/collect-ui`.
 *
 * WHAT STAYS HERE is the opposite direction: reading an amount a merchant TYPED into a form
 * and turning it into integer minor units. That is input parsing, not display, and it
 * deliberately does not exist in the design system — the display module offers no inverse,
 * so a rendered string can never re-enter arithmetic. A typed string is a different thing
 * from a rendered one: it has not been rounded or grouped by us, and it is validated here
 * rather than trusted.
 */
export { exponentOf, formatMinor, symbolOf } from "@workspace/collect-ui";

import { exponentOf } from "@workspace/collect-ui";

/**
 * Parse a user-entered major-unit amount into integer minor units, exactly.
 *
 * For a form where a merchant types "50.00". Rejects anything with more fractional digits
 * than the currency has — there is no half kobo, the same rule the backend enforces — and
 * returns null rather than rounding, so the UI shows a validation error instead of silently
 * sending an amount the merchant did not intend.
 */
export function parseMajorToMinor(input: string, currency: string): number | null {
  const exponent = exponentOf(currency);
  const trimmed = input.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  if (frac.length > exponent) return null;
  const padded = frac.padEnd(exponent, "0");
  const minor = Number(whole) * 10 ** exponent + Number(padded || "0");
  return Number.isSafeInteger(minor) ? minor : null;
}
