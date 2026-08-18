import { Info, Wallet } from "lucide-react";
import { Card, Money, Notice, StatCard } from "@workspace/collect-ui";
import { client } from "../lib/client.js";
import { type CurrenciesResponse, fetchCurrencies } from "../lib/currencies.js";
import { useApi } from "../lib/useApi.js";
import { Loaded } from "../ui.js";
import { PageHeader } from "./shared.js";

interface BalancesResponse {
  readonly balances: readonly { currency: string; available: number }[];
}

/**
 * The overview.
 *
 * There is deliberately NO chart, NO trend and NO "this month" figure. Every one of those
 * needs a comparison the API does not return, and computing one in the browser from a single
 * value would be a fabricated statistic — the thing this product refuses to render. What is
 * here is the balance, straight from the ledger-derived endpoint, and which currencies are
 * actually enabled.
 */
export function Overview() {
  const balances = useApi<BalancesResponse>(() => client.get("/v1/balance"), []);
  // Currency availability is a backend fact, read from the API, never hard-coded here.
  const currencies = useApi<CurrenciesResponse>(() => fetchCurrencies(client), []);

  return (
    <div className="pp-stack">
      <PageHeader
        title="Overview"
        lede="Your available balance, derived from the double-entry ledger."
      />

      <Card title="Available balance" description="Net of fees, from verified collections.">
        <Loaded
          state={balances}
          skeleton="block"
          empty={(data) => data.balances.length === 0}
          emptyTitle="No balance yet"
          emptyDescription="Once a payment is verified, the amount payable to you appears here."
        >
          {(data) => (
            <div className="pp-grid pp-grid--stats">
              {data.balances.map((balance) => (
                <StatCard
                  key={balance.currency}
                  icon={<Wallet size={18} />}
                  label={`${balance.currency} available`}
                  value={
                    <Money minor={balance.available} currency={balance.currency} size="lg" />
                  }
                />
              ))}
            </div>
          )}
        </Loaded>
      </Card>

      <Notice tone="info" icon={<Info size={15} />}>
        Your balance reflects collections we have verified with the provider. Funds move from
        the provider to your bank as settlements confirm — a settlement does not change what
        you are owed, only where the money sits.
      </Notice>

      <Card
        title="Currencies"
        description="Only enabled currencies can be collected. Others are represented for reporting."
      >
        <Loaded
          state={currencies}
          skeleton="block"
          empty={(data) => data.currencies.length === 0}
          emptyTitle="No currency configuration available"
        >
          {(data) => (
            <ul className="currency-list">
              {data.currencies.map((currency) => (
                <li key={currency.currency} className="currency-row">
                  <span className="currency-row__code">
                    <span className="currency-row__symbol" aria-hidden="true">
                      {currency.symbol}
                    </span>
                    {currency.currency}
                  </span>
                  <span className="currency-row__name">{currency.name}</span>
                  <span
                    className={
                      currency.enabled ? "pp-badge pp-badge--success pp-badge--sm" : "pp-badge pp-badge--neutral pp-badge--sm"
                    }
                  >
                    {currency.enabled ? "Enabled" : "Not yet enabled"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Loaded>
      </Card>
    </div>
  );
}
