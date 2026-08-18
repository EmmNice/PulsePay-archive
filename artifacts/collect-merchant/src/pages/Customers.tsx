import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Card, Loaded } from "../ui.js";

interface Customer {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly createdAt: string;
}
interface CustomersResponse {
  readonly customers: readonly Customer[];
}

export function Customers() {
  const state = useApi<CustomersResponse>(() => client.get("/v1/customers", { query: { limit: 50 } }), []);
  return (
    <div>
      <h1>Customers</h1>
      <Card>
        <Loaded state={state} empty={(d) => d.customers.length === 0}>
          {(data) => (
            <table className="table">
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Name</th>
                  <th>Since</th>
                </tr>
              </thead>
              <tbody>
                {data.customers.map((c) => (
                  <tr key={c.id}>
                    <td>{c.email}</td>
                    <td>{c.name ?? "—"}</td>
                    <td>{new Date(c.createdAt).toLocaleDateString()}</td>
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
