/**
 * Amount-field formatting for web and admin.
 *
 * A deliberate port of `pulsepay-mobile/lib/amountInput.ts`, not a re-invention: the two must
 * agree digit for digit, because the same customer's ₦20,000 has to look the same in the app
 * and in the browser, and an admin adjusting a ledger is reading a figure a customer will see
 * on the other platform.
 *
 * Kept as a copy rather than moved into `@workspace/statement-period` for one reason: that
 * package is the shared *money and date* library and this is *input editing* — it deals in
 * half-typed values ("1500.", "0.") that are not numbers yet, which is a different concern from
 * formatting a settled figure. `amountToWords` DOES live in the shared package, because a
 * spelled-out amount is the same problem everywhere. `currencyInputParity.test.ts` asserts the
 * two copies of this file stay behaviourally identical.
 */

/** Kobo. Two decimal places is the most a naira amount can carry. */
const MAX_DECIMALS = 2;

/**
 * Reduce arbitrary typed or pasted text to a clean numeric string.
 *
 * The important case is a PASTE. `replace(/[^0-9]/g, "")` — which is what the hand-rolled
 * fields used — turns "₦20,000.00" into "2000000", multiplying the amount by a hundred
 * silently. This keeps the decimal point and drops the separators.
 */
export function sanitiseAmountInput(raw: string | null | undefined): string {
  const stripped = (raw ?? "").replace(/[^0-9.]/g, "");
  if (!stripped) return "";

  // Only the FIRST dot is a decimal point. "1.2.3" is a typo, not a rejection: keep the first
  // separator and treat the remaining digits as decimals rather than discarding a keystroke.
  const firstDot = stripped.indexOf(".");
  let intPart = firstDot === -1 ? stripped : stripped.slice(0, firstDot);
  const decPart = firstDot === -1 ? null : stripped.slice(firstDot + 1).replace(/\./g, "");

  // "007" becomes 7, but a lone "0" stays — "0." is the start of a legitimate sub-naira amount
  // and stripping the zero makes the dot unreachable.
  intPart = intPart.replace(/^0+(?=\d)/, "");

  if (decPart === null) return intPart;
  return `${intPart}.${decPart.slice(0, MAX_DECIMALS)}`;
}

/**
 * Add thousands separators for display, preserving what is mid-typing.
 *
 * A trailing dot and single-digit decimals survive exactly as typed: rewriting "100000." to
 * "100,000" would delete the separator just pressed, and "100000.5" to "100,000.50" would put
 * the caret in the wrong place.
 */
export function groupAmountInput(clean: string | null | undefined): string {
  const value = clean ?? "";
  if (!value) return "";

  const dot = value.indexOf(".");
  const intPart = dot === -1 ? value : value.slice(0, dot);
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  if (dot === -1) return grouped;
  // `slice(dot)` keeps the dot itself, so a trailing separator survives.
  return `${grouped}${value.slice(dot)}`;
}

/**
 * The number to send, or `null` when there is nothing usable yet.
 *
 * `null` rather than `0` or `NaN`: a caller testing `if (!amount)` cannot tell ₦0 from "nothing
 * typed", and `NaN` compares false against every bound so it slips straight past a `< 100`
 * minimum check.
 */
export function parseAmountInput(clean: string | null | undefined): number | null {
  const value = sanitiseAmountInput(clean);
  if (!value || value === ".") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

/** The canonical, fully-formed figure — "₦100,000.00" — for a confirmation line. */
export function canonicalAmountLabel(clean: string | null | undefined): string | null {
  const n = parseAmountInput(clean);
  if (n === null) return null;
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
