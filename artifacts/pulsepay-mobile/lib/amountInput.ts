/**
 * Live formatting for a naira amount field.
 *
 * ## Why this is not `toLocaleString` at the call site
 *
 * A currency field has two values that must not be confused: what the customer is
 * LOOKING at ("100,000.50") and what gets sent ("100000.50"). Formatting inside the
 * `onChangeText` handler and storing the result is the bug that produces
 * `parseFloat("100,000.50") === 100`, silently funding a wallet with ₦100 instead of
 * ₦100,000. So the screen keeps the clean value in state and formats only for display,
 * and both directions live here where they can be tested against each other.
 *
 * ## Why grouping while typing, but not the decimals
 *
 * Thousands separators appear as the digits arrive, because the whole point is that a
 * customer can see at a glance whether they typed five zeros or six — that is the error
 * this exists to prevent. The `.00` is deliberately NOT auto-appended into the field:
 * completing "1" to "1.00" the instant it is typed means the next keystroke lands after
 * the decimals and "10" becomes unreachable. The canonical `₦100,000.00` form is shown
 * separately, as a read-only confirmation line.
 */

/** Naira has two decimal places, so the field accepts at most two. */
const MAX_DECIMALS = 2;

/**
 * Reduce arbitrary typed text to a clean numeric string.
 *
 * Accepts what a customer can produce with a decimal keypad and a paste: digits, dots,
 * spaces, commas, currency signs. Returns something `Number()` can read, or `''`.
 *
 * Total by construction — every branch returns a string, so there is no input for which
 * this throws or yields `undefined`.
 */
export function sanitiseAmountInput(raw: string | null | undefined): string {
  // Commas first: they are separators this module itself emits, so a value round-tripping
  // through the field must survive. Without this, editing a grouped value drops digits.
  const stripped = (raw ?? "").replace(/[^0-9.]/g, "");
  if (!stripped) return "";

  // Only the FIRST dot is a decimal point. "1.2.3" is a typo, not a number — keep the
  // first separator and treat the rest of the digits as decimals rather than rejecting
  // the whole entry, which would silently discard a keystroke.
  const firstDot = stripped.indexOf(".");
  let intPart = firstDot === -1 ? stripped : stripped.slice(0, firstDot);
  const decPart = firstDot === -1 ? null : stripped.slice(firstDot + 1).replace(/\./g, "");

  // Leading zeros go, so "007" is 7 — but a lone "0" stays, because "0." is the start of
  // a legitimate sub-naira amount and stripping it makes the dot unreachable.
  intPart = intPart.replace(/^0+(?=\d)/, "");

  if (decPart === null) return intPart;
  return `${intPart}.${decPart.slice(0, MAX_DECIMALS)}`;
}

/**
 * Add thousands separators for display, preserving what is mid-typing.
 *
 * A trailing dot and one-digit decimals are kept exactly as typed: rewriting "100000."
 * to "100,000" would delete the separator the customer just pressed, and rewriting
 * "100000.5" to "100,000.50" would put the caret in the wrong place.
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
 * `null` rather than `0` or `NaN`: a caller testing `if (!amount)` cannot tell ₦0 from
 * "nothing typed", and `NaN` compares false against every bound so it slips past a
 * `< 100` minimum check. Both mistakes were live on the card-funding screen.
 */
export function parseAmountInput(clean: string | null | undefined): number | null {
  const value = sanitiseAmountInput(clean);
  if (!value || value === ".") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

/**
 * The canonical, fully-formed figure — "₦100,000.00" — for a confirmation line.
 *
 * Always two decimals, because this is the settled amount rather than the one being
 * typed. Returns `null` when there is no amount, so the caller renders nothing instead
 * of a "₦0.00" that looks like a stuck field.
 */
export function canonicalAmountLabel(clean: string | null | undefined): string | null {
  const n = parseAmountInput(clean);
  if (n === null) return null;
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
