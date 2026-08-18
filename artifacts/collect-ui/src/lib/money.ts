/**
 * Money formatting for display — the design system's copy of the one rule that matters.
 *
 * THE API SPEAKS INTEGER MINOR UNITS. ₦5,000.00 is `500000`. This module turns such an
 * integer into something a human reads, and deliberately provides NO INVERSE: display is a
 * dead end, so a rounded string can never re-enter a calculation. Any amount sent back to
 * the API is composed in minor units directly.
 *
 * The major value is derived by integer division and remainder, never by dividing the whole
 * amount as a float, so a large minor value cannot lose precision on the way to the string.
 * This mirrors the backend's `toMajorUnitNumber` rule ("display and external serialisation
 * only, never fed back into arithmetic") and enforces it by simply not offering the
 * opposite direction.
 *
 * WHY IT LIVES HERE AS WELL AS IN THE APP. Every one of the three deployables shows money,
 * and each showing it slightly differently is how a merchant ends up reconciling a dashboard
 * figure against a checkout figure that rounded another way. One formatter, one answer.
 */

/** Minor-unit exponents for the currencies the platform represents. */
const EXPONENTS: Readonly<Record<string, number>> = { NGN: 2, USD: 2, EUR: 2, GBP: 2 };

const SYMBOLS: Readonly<Record<string, string>> = { NGN: "₦", USD: "$", EUR: "€", GBP: "£" };

export function exponentOf(currency: string): number {
  return EXPONENTS[currency] ?? 2;
}

export function symbolOf(currency: string): string {
  // An unknown currency falls back to its code plus a space — "KES 1,200.00" — rather than a
  // guessed symbol. Inventing a glyph for a currency we do not know is worse than being plain.
  return SYMBOLS[currency] ?? `${currency} `;
}

export interface FormatMinorOptions {
  /** Omit the currency symbol — for a table column that already has a currency header. */
  readonly bare?: boolean;
  /** Always show a sign, so a credit and a debit are distinguishable at a glance. */
  readonly signed?: boolean;
}

/**
 * Format an integer number of minor units.
 *
 * Grouping comes from `Intl.NumberFormat` applied to the WHOLE part only; the fractional
 * part is rendered from the remainder and zero-padded. That keeps the operation exact for
 * any safe integer.
 */
export function formatMinor(
  minor: number,
  currency: string,
  options: FormatMinorOptions = {},
): string {
  const symbol = options.bare ? "" : symbolOf(currency);
  if (!Number.isFinite(minor)) {
    // Never render "NaN" where an amount belongs. A dash is honest: no figure is available.
    return options.bare ? "—" : `${symbol}—`;
  }

  const exponent = exponentOf(currency);
  const negative = minor < 0;
  const abs = Math.abs(Math.trunc(minor));
  const divisor = 10 ** exponent;
  const whole = Math.trunc(abs / divisor);
  const fraction = abs % divisor;

  const wholeText = new Intl.NumberFormat("en-NG").format(whole);
  const fractionText = exponent > 0 ? `.${String(fraction).padStart(exponent, "0")}` : "";
  const sign = negative ? "-" : options.signed && minor > 0 ? "+" : "";

  return `${sign}${symbol}${wholeText}${fractionText}`;
}

/**
 * Split a formatted amount into its major and minor halves.
 *
 * For the one place a design wants the kobo smaller than the naira — the single large figure
 * on a checkout page. Returned as parts rather than as markup so the component decides the
 * elements, and so this stays testable as pure logic.
 */
export interface AmountParts {
  readonly sign: string;
  readonly symbol: string;
  readonly whole: string;
  /** Includes the decimal separator, e.g. `.00`. Empty for a zero-exponent currency. */
  readonly fraction: string;
}

export function amountParts(minor: number, currency: string): AmountParts {
  const exponent = exponentOf(currency);
  const finite = Number.isFinite(minor);
  const negative = finite && minor < 0;
  const abs = finite ? Math.abs(Math.trunc(minor)) : 0;
  const divisor = 10 ** exponent;

  return {
    sign: negative ? "-" : "",
    symbol: symbolOf(currency),
    whole: finite ? new Intl.NumberFormat("en-NG").format(Math.trunc(abs / divisor)) : "—",
    fraction: finite && exponent > 0 ? `.${String(abs % divisor).padStart(exponent, "0")}` : "",
  };
}
