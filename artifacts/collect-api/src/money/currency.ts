/**
 * Currency registry.
 *
 * The platform is multi-currency from day one (prompt §16), so nothing here
 * assumes NGN and nothing hard-codes two decimal places. A currency's
 * `exponent` is the number of decimal places it has, which is what converts
 * between a human-facing decimal amount and the integer minor units all
 * arithmetic uses.
 *
 * DELIBERATELY NOT HERE: whether a currency is *enabled*. Being able to
 * represent an amount and being allowed to transact in it are different
 * questions. Representation is a property of the currency; enablement is
 * configuration resolved by the capability layer against the provider and the
 * payment method. Mixing them would mean a disabled currency could not even be
 * stored, which would make historical records unreadable the moment a currency
 * was switched off.
 */

import { UnknownCurrencyError } from "./errors.js";

export const CURRENCY_CODES = ["NGN", "USD", "EUR", "GBP"] as const;

export type CurrencyCode = (typeof CURRENCY_CODES)[number];

export interface CurrencyDefinition {
  readonly code: CurrencyCode;
  /** Decimal places. NGN has 2, so ₦1.00 is 100 minor units (kobo). */
  readonly exponent: number;
  readonly name: string;
  readonly symbol: string;
  /** Name of the minor unit, for error messages and documentation. */
  readonly minorUnit: string;
}

const REGISTRY: Readonly<Record<CurrencyCode, CurrencyDefinition>> = Object.freeze({
  NGN: { code: "NGN", exponent: 2, name: "Nigerian Naira", symbol: "₦", minorUnit: "kobo" },
  USD: { code: "USD", exponent: 2, name: "US Dollar", symbol: "$", minorUnit: "cent" },
  EUR: { code: "EUR", exponent: 2, name: "Euro", symbol: "€", minorUnit: "cent" },
  GBP: { code: "GBP", exponent: 2, name: "Pound Sterling", symbol: "£", minorUnit: "penny" },
});

export function isCurrencyCode(value: unknown): value is CurrencyCode {
  return typeof value === "string" && (CURRENCY_CODES as readonly string[]).includes(value);
}

export function currency(code: string): CurrencyDefinition {
  if (!isCurrencyCode(code)) throw new UnknownCurrencyError(code);
  return REGISTRY[code];
}

export function exponentOf(code: CurrencyCode): number {
  return REGISTRY[code].exponent;
}

/** 10 ** exponent — the number of minor units in one major unit. */
export function minorUnitsPerMajor(code: CurrencyCode): number {
  return 10 ** REGISTRY[code].exponent;
}

export function allCurrencies(): readonly CurrencyDefinition[] {
  return CURRENCY_CODES.map((c) => REGISTRY[c]);
}
