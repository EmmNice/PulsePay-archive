/**
 * Money formatting for display.
 *
 * The API speaks integer minor units — ₦5,000.00 is `500000` — and this is the ONE place
 * that turns a minor-unit integer into something a human reads. It never turns a displayed
 * value back into an amount: display is a dead end, so a rounded string can never re-enter
 * a calculation. Any amount sent back to the API is composed in minor units directly.
 *
 * The mirror of the backend's rule (`toMajorUnitNumber` is "display and external
 * serialisation only, never fed back into arithmetic"), enforced here by simply not
 * providing an inverse.
 */

/** Minor-unit exponents for the currencies the platform represents. */
const EXPONENTS: Record<string, number> = { NGN: 2, USD: 2, EUR: 2, GBP: 2 };

const SYMBOLS: Record<string, string> = { NGN: "₦", USD: "$", EUR: "€", GBP: "£" };

export function exponentOf(currency: string): number {
  return EXPONENTS[currency] ?? 2;
}

/**
 * Format a minor-unit integer as a currency string.
 *
 * Uses `Intl.NumberFormat` on the MAJOR value only for grouping and fixed decimals; the
 * major value is derived by integer division and remainder, never by floating-point
 * division of the whole amount, so a large minor value cannot lose precision on the way to
 * the string.
 */
export function formatMinor(minor: number, currency: string): string {
  if (!Number.isFinite(minor)) return `${symbolOf(currency)}0.00`;
  const exponent = exponentOf(currency);
  const negative = minor < 0;
  const abs = Math.abs(Math.trunc(minor));
  const divisor = 10 ** exponent;
  const whole = Math.trunc(abs / divisor);
  const frac = abs % divisor;

  const wholeStr = new Intl.NumberFormat("en-NG").format(whole);
  const fracStr = exponent > 0 ? `.${String(frac).padStart(exponent, "0")}` : "";
  return `${negative ? "-" : ""}${symbolOf(currency)}${wholeStr}${fracStr}`;
}

export function symbolOf(currency: string): string {
  return SYMBOLS[currency] ?? `${currency} `;
}

/**
 * Parse a user-entered major-unit amount into minor units, exactly.
 *
 * For a form where a merchant types "50.00". Rejects anything with more fractional digits
 * than the currency has — there is no half kobo, the same rule the backend enforces — and
 * returns null rather than rounding, so a UI can show a validation error instead of
 * silently sending the wrong amount.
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
