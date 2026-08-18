import { client } from "../lib/client.js";
import { type CurrenciesResponse, fetchCurrencies } from "../lib/currencies.js";
import { useApi } from "../lib/useApi.js";
import { Card, Loaded, Money } from "../ui.js";

interface BalancesResponse {
  readonly balances: readonly { currency: string; available: number }[];
}

/** The overview: the merchant's balance, straight from the ledger-derived endpoint. */
export function Overview() {
  const balances = useApi<BalancesResponse>(() => client.get("/v1/balance"), []);
  // Currency availability is read from the backend, never hard-coded here.
  const currencies = useApi<CurrenciesResponse>(() => fetchCurrencies(client), []);

  return (
    <div>
      <h1>Overview</h1>
      <Card title="Available balance">
        <Loaded state={balances} empty={(d) => d.balances.length === 0}>
          {(data) => (
            <ul className="balances">
              {data.balances.map((b) => (
                <li key={b.currency}>
                  <span className="balance-currency">{b.currency}</span>
                  <Money minor={b.available} currency={b.currency} />
                </li>
              ))}
            </ul>
          )}
        </Loaded>
      </Card>
      <p className="hint">
        Your balance is derived from the ledger, net of fees. It reflects verified
        collections; funds become payable as settlements confirm.
      </p>

      <Card title="Currencies">
        <Loaded state={currencies} empty={(d) => d.currencies.length === 0}>
          {(data) => (
            <ul className="currencies">
              {data.currencies.map((c) => (
                <li key={c.currency} className={c.enabled ? "currency enabled" : "currency disabled"}>
                  <span className="currency-code">
                    {c.symbol} {c.currency}
                  </span>
                  <span className="currency-name">{c.name}</span>
                  <span className={c.enabled ? "badge badge-live" : "badge badge-soon"}>
                    {c.enabled ? "Enabled" : "Not yet enabled"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Loaded>
      </Card>
      <p className="hint">
        Only enabled currencies can be collected. Others are represented for reporting and
        will become available once provider support is confirmed.
      </p>
    </div>
  );
}
