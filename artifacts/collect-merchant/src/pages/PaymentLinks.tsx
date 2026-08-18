import { Card, CellCode, type Column, Badge, Money, Table } from "@workspace/collect-ui";
import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Loaded } from "../ui.js";
import { PageHeader } from "./shared.js";

interface PaymentLink {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly amount: number | null;
  readonly currency: string;
  readonly isActive: boolean;
  readonly useCount: number;
  readonly maxUses: number | null;
}
interface LinksResponse {
  readonly paymentLinks: readonly PaymentLink[];
}

export function PaymentLinks() {
  const state = useApi<LinksResponse>(
    () => client.get("/v1/payment_links", { query: { limit: 50 } }),
    [],
  );

  const columns: readonly Column<PaymentLink>[] = [
    {
      key: "title",
      header: "Title",
      cell: (row) => <span className="cell-strong">{row.title}</span>,
    },
    {
      key: "slug",
      header: "Slug",
      hideOnMobile: true,
      cell: (row) => <CellCode>{row.slug}</CellCode>,
    },
    {
      key: "amount",
      header: "Amount",
      align: "end",
      cell: (row) =>
        // A null amount is a real product state — the payer chooses — not missing data, so it
        // is labelled rather than shown as a dash.
        row.amount === null ? (
          <span className="cell-muted">Payer chooses</span>
        ) : (
          <Money minor={row.amount} currency={row.currency} />
        ),
    },
    {
      key: "uses",
      header: "Uses",
      align: "end",
      cell: (row) => (
        <span className="pp-num">
          {row.useCount}
          {row.maxUses === null ? "" : ` / ${row.maxUses}`}
        </span>
      ),
    },
    {
      key: "active",
      header: "State",
      cell: (row) => (
        <Badge tone={row.isActive ? "success" : "neutral"} dot>
          {row.isActive ? "Active" : "Closed"}
        </Badge>
      ),
    },
  ];

  return (
    <div className="pp-stack">
      <PageHeader
        title="Payment links"
        lede="Reusable links you can share. A closed or fully-used link tells the payer so, rather than failing silently."
      />
      <Card pad="flush">
        <Loaded
          state={state}
          skeleton="table"
          skeletonColumns={5}
          empty={(data) => data.paymentLinks.length === 0}
          emptyTitle="No payment links yet"
          emptyDescription="Create a link through the API to share a fixed or payer-chosen amount."
        >
          {(data) => (
            <Table
              caption="Your payment links"
              columns={columns}
              rows={data.paymentLinks}
              rowKey={(row) => row.id}
              rowMuted={(row) => !row.isActive}
            />
          )}
        </Loaded>
      </Card>
    </div>
  );
}
