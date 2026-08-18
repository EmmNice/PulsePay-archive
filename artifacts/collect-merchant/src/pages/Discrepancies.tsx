import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Card, Loaded } from "../ui.js";

interface Discrepancy {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly detail: string;
  readonly currency: string;
  readonly createdAt: string;
}
interface Response {
  readonly discrepancies: readonly Discrepancy[];
}

/**
 * The discrepancy queue.
 *
 * Reconciliation findings a human should look at — an amount that did not match, a
 * clawback, an inflow we could not attribute. Real items or an empty queue; nothing is
 * resolved automatically, and nothing is invented.
 */
export function Discrepancies() {
  const state = useApi<Response>(() => client.get("/v1/discrepancies", { query: { limit: 50 } }), []);
  return (
    <div>
      <h1>Discrepancies</h1>
      <Card>
        <Loaded state={state} empty={(d) => d.discrepancies.length === 0}>
          {(data) => (
            <table className="table">
              <thead>
                <tr>
                  <th>Kind</th>
                  <th>State</th>
                  <th>Detail</th>
                  <th>Raised</th>
                </tr>
              </thead>
              <tbody>
                {data.discrepancies.map((d) => (
                  <tr key={d.id}>
                    <td>
                      <span className={`status status-${d.kind}`}>{d.kind}</span>
                    </td>
                    <td>{d.state}</td>
                    <td>{d.detail}</td>
                    <td>{new Date(d.createdAt).toLocaleString()}</td>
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
