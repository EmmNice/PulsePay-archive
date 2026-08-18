import { CreditCard } from "lucide-react";
import { CellCode, CellMeta, Card, type Column, Money, StatusBadge, Table } from "@workspace/collect-ui";
import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Loaded } from "../ui.js";
import { PageHeader, formatDateTime } from "./shared.js";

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

/**
 * The payment list.
 *
 * `amount` is the merchant's REQUESTED amount — their intent. What a payer was actually
 * quoted for a bank transfer is fee-inclusive and larger, and it belongs on the payment's own
 * page rather than here, where a column of "amount" must mean one consistent thing.
 */
export function Payments() {
  const state = useApi<PaymentsResponse>(
    () => client.get("/v1/payments", { query: { limit: 50 } }),
    [],
  );

  const columns: readonly Column<Payment>[] = [
    {
      key: "reference",
      header: "Reference",
      cell: (row) => (
        <>
          <span className="cell-strong">{row.reference}</span>
          <CellMeta>
            <CellCode>{row.id}</CellCode>
          </CellMeta>
        </>
      ),
    },
    {
      key: "amount",
      header: "Amount requested",
      align: "end",
      cell: (row) => <Money minor={row.amount} currency={row.currency} />,
    },
    {
      key: "status",
      header: "Status",
      cell: (row) => <StatusBadge status={row.status} />,
    },
    {
      key: "created",
      header: "Created",
      hideOnMobile: true,
      cell: (row) => <span className="cell-muted">{formatDateTime(row.createdAt)}</span>,
    },
  ];

  return (
    <div className="pp-stack">
      <PageHeader
        title="Payments"
        lede="Every payment you have requested, newest first. A payment becomes a transaction once money is verified against it."
      />
      <Card pad="flush">
        <Loaded
          state={state}
          skeleton="table"
          skeletonColumns={4}
          empty={(data) => data.payments.length === 0}
          emptyTitle="No payments yet"
          emptyDescription="When you create a payment through the API or a payment link, it will appear here."
        >
          {(data) => (
            <Table
              caption="Payments you have requested"
              columns={columns}
              rows={data.payments}
              rowKey={(row) => row.id}
            />
          )}
        </Loaded>
      </Card>
      <p className="page-note">
        <CreditCard size={14} aria-hidden="true" />
        Amounts shown are what you requested. For a bank transfer the payer is quoted a
        fee-inclusive figure, which is recorded on the transaction.
      </p>
    </div>
  );
}
