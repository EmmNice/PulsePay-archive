import { describe, expect, it } from "vitest";
import { CollectClient } from "./api.js";
import {
  type CurrencyInfo,
  defaultCurrency,
  enabledCurrencies,
  fetchCurrencies,
  representedButDisabled,
} from "./currencies.js";

function info(currency: string, enabled: boolean): CurrencyInfo {
  return {
    currency,
    exponent: 2,
    enabled,
    symbol: currency === "NGN" ? "₦" : "$",
    name: currency,
    minorUnit: "minor",
    minimumAmountMinor: null,
    maximumAmountMinor: null,
  };
}

const LIST = [info("NGN", true), info("USD", false), info("EUR", false), info("GBP", false)];

describe("selecting currencies", () => {
  it("returns only enabled currencies as transactable", () => {
    expect(enabledCurrencies(LIST).map((c) => c.currency)).toEqual(["NGN"]);
  });

  it("keeps represented-but-disabled currencies visible rather than hiding them", () => {
    // The roadmap must be honest: USD/EUR/GBP are shown as not-yet-enabled, not omitted.
    expect(representedButDisabled(LIST).map((c) => c.currency)).toEqual(["USD", "EUR", "GBP"]);
  });

  it("defaults a form to the first enabled currency", () => {
    expect(defaultCurrency(LIST)).toBe("NGN");
  });

  it("defaults to null when nothing is enabled, so a form offers no disabled currency", () => {
    expect(defaultCurrency([info("USD", false)])).toBeNull();
  });
});

describe("fetching currencies", () => {
  it("reads /v1/currencies from the backend rather than a hard-coded list", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ currencies: LIST }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = new CollectClient({ baseUrl: "https://api.test", fetchImpl });
    const response = await fetchCurrencies(client);
    expect(calls[0]).toBe("https://api.test/v1/currencies");
    expect(response.currencies).toHaveLength(4);
    expect(defaultCurrency(response.currencies)).toBe("NGN");
  });
});
