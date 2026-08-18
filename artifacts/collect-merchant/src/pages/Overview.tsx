import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Card, Loaded, Money } from "../ui.js";

interface BalancesResponse {
  readonly balances: readonly { currency: string; available: number }[];
}

/** The overview: the merchant's balance, straight from the ledger-derived endpoint. */
export function Overview() {
  const balances = useApi<BalancesResponse>(() => client.get("/v1/balance"), []);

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
    </div>
  );
}
