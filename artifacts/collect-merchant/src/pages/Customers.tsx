import { Card, type Column, Table } from "@workspace/collect-ui";
import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Loaded } from "../ui.js";
import { PageHeader, formatDate } from "./shared.js";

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
  const state = useApi<CustomersResponse>(
    () => client.get("/v1/customers", { query: { limit: 50 } }),
    [],
  );

  const columns: readonly Column<Customer>[] = [
    {
      key: "email",
      header: "Email",
      cell: (row) => <span className="cell-strong">{row.email}</span>,
    },
    {
      key: "name",
      header: "Name",
      // An em dash, not "Unknown": we were simply never told, and inventing a label for
      // absent data is how a UI starts asserting things the merchant did not provide.
      cell: (row) => row.name ?? <span className="cell-muted">—</span>,
    },
    {
      key: "since",
      header: "First seen",
      hideOnMobile: true,
      cell: (row) => <span className="cell-muted">{formatDate(row.createdAt)}</span>,
    },
  ];

  return (
    <div className="pp-stack">
      <PageHeader
        title="Customers"
        lede="People who have paid you, recorded from what you sent with each payment."
      />
      <Card pad="flush">
        <Loaded
          state={state}
          skeleton="table"
          skeletonColumns={3}
          empty={(data) => data.customers.length === 0}
          emptyTitle="No customers yet"
          emptyDescription="A customer is recorded the first time you include their email on a payment."
        >
          {(data) => (
            <Table
              caption="Customers who have paid you"
              columns={columns}
              rows={data.customers}
              rowKey={(row) => row.id}
            />
          )}
        </Loaded>
      </Card>
    </div>
  );
}
