import { Card, CellMeta, type Column, Money, StatusBadge, Table } from "@workspace/collect-ui";
import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Loaded } from "../ui.js";
import { PageHeader, formatDateTime } from "./shared.js";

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
 * `status` (did the payment succeed) and `settlementStatus` (has the money reached our bank)
 * are SEPARATE columns, because they answer different questions and folding them into one
 * would hide an answer a merchant needs when money is verified but not yet paid out.
 *
 * `amount` here is what was ACTUALLY collected — for a bank transfer that is the
 * fee-inclusive figure the payer was quoted, not the payment's face amount. `netAmount` is
 * what the ledger made payable to the merchant. The three columns are the arithmetic:
 * collected − provider fee = net.
 */
export function Transactions() {
  const state = useApi<TxnResponse>(
    () => client.get("/v1/transactions", { query: { limit: 50 } }),
    [],
  );

  const columns: readonly Column<Txn>[] = [
    {
      key: "reference",
      header: "Reference",
      cell: (row) => (
        <>
          <span className="cell-strong">{row.reference}</span>
          {row.completedAt ? <CellMeta>{formatDateTime(row.completedAt)}</CellMeta> : null}
        </>
      ),
    },
    {
      key: "amount",
      header: "Collected",
      align: "end",
      cell: (row) => <Money minor={row.amount} currency={row.currency} />,
    },
    {
      key: "fee",
      header: "Provider fee",
      align: "end",
      hideOnMobile: true,
      cell: (row) => (
        <Money minor={row.providerFee} currency={row.currency} tone="muted" />
      ),
    },
    {
      key: "net",
      header: "Net to you",
      align: "end",
      cell: (row) => <Money minor={row.netAmount} currency={row.currency} />,
    },
    {
      key: "status",
      header: "Status",
      cell: (row) => <StatusBadge status={row.status} />,
    },
    {
      key: "settlement",
      header: "Settlement",
      hideOnMobile: true,
      cell: (row) => <StatusBadge status={row.settlementStatus} />,
    },
  ];

  return (
    <div className="pp-stack">
      <PageHeader
        title="Transactions"
        lede="Verified collections. “Collected” is what the payer actually sent; “Net to you” is what the ledger made payable after the provider's own fee."
      />
      <Card pad="flush">
        <Loaded
          state={state}
          skeleton="table"
          skeletonColumns={6}
          empty={(data) => data.transactions.length === 0}
          emptyTitle="No transactions yet"
          emptyDescription="A transaction appears once a payment has been verified against the provider. Nothing is recorded here on the strength of a webhook alone."
        >
          {(data) => (
            <Table
              caption="Verified collections, with fees and net amounts"
              columns={columns}
              rows={data.transactions}
              rowKey={(row) => row.id}
            />
          )}
        </Loaded>
      </Card>
    </div>
  );
}
