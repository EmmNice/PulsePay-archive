/**
 * Render an amount of money in the currency it is actually held in.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * PulsePay issues cards in two currencies on one issuer, and every notification about a card
 * was written when there was only one. So the currency was not a variable — it was a `$`
 * typed into a template string. Found in production, in the alert raised for funding trace
 * 1403 on a NAIRA card:
 *
 *     `Card ${cardId}: wallet debited ₦${requestedNgn} for $${quote.amountUsd.toFixed(2)} …`
 *
 * `quote.amountUsd` is the amount in the CARD's currency — naira for a naira card, as
 * `passThroughNgnQuote` documents. So a ₦1,000 funding of a naira card raised a critical alert
 * reading "wallet debited ₦1000 for $1000.00", inviting whoever answered it to look for a
 * thousand dollars that never existed. The same literal reached the customer: the funding
 * receipt email announced "Card funded — $1,000.00" for naira.
 *
 * That class of defect cannot be fixed by editing the strings, because the next currency-blind
 * template is one commit away. It is fixed by having exactly one place that decides how money
 * is written, and by that place refusing to guess.
 *
 * ## Why there is no default currency
 *
 * The obvious signature is `formatMoney(amount, currency = "USD")`, and it is the bug. A
 * default is indistinguishable from a fact at the point of use: the caller that forgot to pass
 * a currency renders a plausible dollar figure, and nothing anywhere reports that a currency
 * was assumed. That is how `cardContext` came to read `row.currency ?? "USD"` — a naira card
 * with an unset column described itself in dollars.
 *
 * So an unknown currency renders as unknown. It is uglier in an email and it is correct: a
 * reader who sees "(currency unrecorded)" knows not to trust the figure, whereas a reader who
 * sees "$1,000.00" has been told something false with full confidence. This mirrors
 * `cards/fx.ts`, which refuses to convert without an operator rate rather than inventing one.
 *
 * ## Why a non-finite amount says so
 *
 * `NaN` is a reachable value on the money paths — deliberately, since removing the FX
 * fallbacks made an unconfigured rate produce `NaN` rather than a rate of zero. `${NaN}`
 * renders "NaN", and "₦NaN" shipped to a customer's screen once already. A non-finite amount
 * is therefore named as unavailable rather than printed, so it reads as the defect it is and
 * cannot be mistaken for a number.
 *
 * ## Scope
 *
 * Display only. Nothing here is arithmetic — see `money.ts` for exact kobo maths and
 * `payment/adapters/swerv/amounts.ts` for provider-boundary rounding. Two decimal places is
 * correct for both currencies PulsePay holds (`CardCurrency = "USD" | "NGN"`); a currency with
 * a different subdivision would need its precision added here rather than assumed.
 */

/**
 * Symbols for the currencies PulsePay actually holds.
 *
 * Anything absent from this table is rendered with its ISO code — "XAF 1,000.00" — which is
 * both honest and unambiguous. Adding a symbol is a deliberate act; falling back to one is not.
 */
export const CURRENCY_SYMBOL: Readonly<Record<string, string>> = Object.freeze({
  NGN: "₦",
  USD: "$",
});

/** Text used where a currency should have been recorded and was not. */
export const UNRECORDED_CURRENCY_NOTE = "(currency unrecorded)";

/**
 * A currency code we are willing to act on, or `null`.
 *
 * `null` for anything that is not a non-empty string: an unset column, a missing field, a
 * number, a blank. The caller decides what to do about it, and every caller in this module
 * decides to say so.
 */
export function normaliseCurrencyCode(currency: unknown): string | null {
  if (typeof currency !== "string") return null;
  const code = currency.trim().toUpperCase();
  return code.length === 0 ? null : code;
}

/**
 * The prefix money in this currency is written with.
 *
 * Empty string for an unrecorded currency — NOT "$". A caller that concatenates this onto a
 * figure gets an unadorned number, which is a weaker statement than a wrong one.
 */
export function currencySymbolFor(currency: unknown): string {
  const code = normaliseCurrencyCode(currency);
  if (code === null) return "";
  return CURRENCY_SYMBOL[code] ?? `${code} `;
}

function magnitudeOf(amount: number): string {
  return Math.abs(amount).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Write an amount of money.
 *
 * Accepts the shapes money arrives in: a number, or the string a `numeric` column yields.
 *
 * The sign goes before the symbol. `toLocaleString` puts it after, which renders a negative
 * naira figure as "₦-38,500.00" — something nobody writes, and which reads for a moment as
 * though the currency itself were negative.
 */
export function formatMoney(
  amount: number | string | null | undefined,
  currency: unknown,
): string {
  const code = normaliseCurrencyCode(currency);
  const value = typeof amount === "number" ? amount : parseFloat(String(amount ?? ""));

  if (!Number.isFinite(value)) {
    return code === null
      ? "(amount and currency unavailable)"
      : `(${code} amount unavailable)`;
  }

  const sign = value < 0 ? "-" : "";
  if (code === null) return `${sign}${magnitudeOf(value)} ${UNRECORDED_CURRENCY_NOTE}`;
  return `${sign}${currencySymbolFor(code)}${magnitudeOf(value)}`;
}

/**
 * Name a currency in prose, for a sentence rather than a figure.
 *
 * "the NGN card" reads better than "the ₦ card", and an unrecorded currency has to be
 * describable too — a sentence with a hole in it is worse than one that names the hole.
 */
export function currencyName(currency: unknown): string {
  return normaliseCurrencyCode(currency) ?? "an unrecorded currency";
}
