import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Card, Loaded, Money } from "../ui.js";

interface Txn {
  readonly id: string;
  readonly reference: string;
  readonly status: string;
  readonly settlementStatus: string;
  readonly amount: number;
  readonly providerFee: number;
  readonly netAmount: number;
  readonly currency: string;
  readonly completedAt: string | null;
}
interface TxnResponse {
  readonly transactions: readonly Txn[];
}

/**
 * The authoritative financial records.
 *
 * `status` (the payment outcome) and `settlementStatus` (has the money reached us) are
 * shown as SEPARATE columns, because they answer different questions and folding them
 * would hide one of the answers.
 */
export function Transactions() {
  const state = useApi<TxnResponse>(() => client.get("/v1/transactions", { query: { limit: 50 } }), []);
  return (
    <div>
      <h1>Transactions</h1>
      <Card>
        <Loaded state={state} empty={(d) => d.transactions.length === 0}>
          {(data) => (
            <table className="table">
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Amount</th>
                  <th>Provider fee</th>
                  <th>Status</th>
                  <th>Settlement</th>
                </tr>
              </thead>
              <tbody>
                {data.transactions.map((t) => (
                  <tr key={t.id}>
                    <td>{t.reference}</td>
                    <td>
                      <Money minor={t.amount} currency={t.currency} />
                    </td>
                    <td>
                      <Money minor={t.providerFee} currency={t.currency} />
                    </td>
                    <td>
                      <span className={`status status-${t.status}`}>{t.status}</span>
                    </td>
                    <td>
                      <span className="settlement">{t.settlementStatus}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Card>
    </div>
  );
}
