export const CURRENCY_SYMBOL: Readonly<Record<string, string>> = Object.freeze({
  NGN: "₦",
  USD: "$",
});

export const UNRECORDED_CURRENCY_NOTE = "(currency unrecorded)";

export function normaliseCurrencyCode(currency: unknown): string | null {
  if (typeof currency !== "string") return null;
  const code = currency.trim().toUpperCase();
  return code.length === 0 ? null : code;
}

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

export function currencyName(currency: unknown): string {
  return normaliseCurrencyCode(currency) ?? "an unrecorded currency";
}
