import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Card, Loaded, Money } from "../ui.js";

interface Payment {
  readonly id: string;
  readonly reference: string;
  readonly amount: number;
  readonly currency: string;
  readonly status: string;
  readonly createdAt: string;
}
interface PaymentsResponse {
  readonly payments: readonly Payment[];
}

export function Payments() {
  const state = useApi<PaymentsResponse>(() => client.get("/v1/payments", { query: { limit: 50 } }), []);
  return (
    <div>
      <h1>Payments</h1>
      <Card>
        <Loaded state={state} empty={(d) => d.payments.length === 0}>
          {(data) => (
            <table className="table">
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Amount</th>
                  <th>Status</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {data.payments.map((p) => (
                  <tr key={p.id}>
                    <td>{p.reference}</td>
                    <td>
                      <Money minor={p.amount} currency={p.currency} />
                    </td>
                    <td>
                      <span className={`status status-${p.status}`}>{p.status}</span>
                    </td>
                    <td>{new Date(p.createdAt).toLocaleString()}</td>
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
