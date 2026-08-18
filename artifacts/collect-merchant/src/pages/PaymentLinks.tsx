import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Card, Loaded, Money } from "../ui.js";

interface PaymentLink {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly amount: number | null;
  readonly currency: string;
  readonly isActive: boolean;
  readonly useCount: number;
}
interface LinksResponse {
  readonly paymentLinks: readonly PaymentLink[];
}

export function PaymentLinks() {
  const state = useApi<LinksResponse>(() => client.get("/v1/payment_links", { query: { limit: 50 } }), []);
  return (
    <div>
      <h1>Payment links</h1>
      <Card>
        <Loaded state={state} empty={(d) => d.paymentLinks.length === 0}>
          {(data) => (
            <table className="table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Slug</th>
                  <th>Amount</th>
                  <th>Uses</th>
                  <th>Active</th>
                </tr>
              </thead>
              <tbody>
                {data.paymentLinks.map((l) => (
                  <tr key={l.id}>
                    <td>{l.title}</td>
                    <td>
                      <code>{l.slug}</code>
                    </td>
                    <td>{l.amount === null ? "Payer chooses" : <Money minor={l.amount} currency={l.currency} />}</td>
                    <td>{l.useCount}</td>
                    <td>{l.isActive ? "Yes" : "No"}</td>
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
