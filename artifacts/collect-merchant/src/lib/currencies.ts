/**
 * Currency availability, read from the backend.
 *
 * The dashboard does NOT decide which currencies are live — that is a backend fact,
 * enforced at collection time by the capability layer — so it reads `/v1/currencies` and
 * renders whatever the API reports. NGN is enabled; USD/EUR/GBP are represented and shown
 * as not-yet-enabled rather than hidden, so the roadmap is honest instead of a currency
 * silently missing from a dropdown.
 *
 * Pure helpers so the availability logic is testable without a browser.
 */
import type { CollectClient } from "./api.js";

export interface CurrencyInfo {
  readonly currency: string;
  readonly exponent: number;
  readonly enabled: boolean;
  readonly symbol: string;
  readonly name: string;
  readonly minorUnit: string;
  readonly minimumAmountMinor: number | null;
  readonly maximumAmountMinor: number | null;
}

export interface CurrenciesResponse {
  readonly currencies: readonly CurrencyInfo[];
}

export function fetchCurrencies(client: CollectClient): Promise<CurrenciesResponse> {
  return client.get<CurrenciesResponse>("/v1/currencies");
}

/** Only the currencies a merchant may transact in right now. */
export function enabledCurrencies(list: readonly CurrencyInfo[]): CurrencyInfo[] {
  return list.filter((c) => c.enabled);
}

/** Represented but not yet enabled — shown as "coming soon", never as available. */
export function representedButDisabled(list: readonly CurrencyInfo[]): CurrencyInfo[] {
  return list.filter((c) => !c.enabled);
}

/**
 * The currency a new-payment form should default to.
 *
 * The first enabled currency, or null when none is enabled — in which case a form must not
 * offer a currency at all rather than defaulting to a disabled one and producing a request
 * the backend will refuse.
 */
export function defaultCurrency(list: readonly CurrencyInfo[]): string | null {
  return enabledCurrencies(list)[0]?.currency ?? null;
}
