import { ShieldCheck } from "lucide-react";
import { Card, type Column, Notice, StatusBadge, Table } from "@workspace/collect-ui";
import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Loaded } from "../ui.js";
import { PageHeader, formatDateTime } from "./shared.js";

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
 * Reconciliation findings a human should look at — an amount that did not match, a reversal,
 * an inflow we could not attribute. READ-ONLY, deliberately: reconciliation detects and
 * classifies, and resolving a discrepancy is a money decision that does not belong behind a
 * one-click button in a dashboard. That is the same rule the backend enforces, so the UI
 * offers no "resolve" action rather than offering one the API would refuse.
 */
export function Discrepancies() {
  const state = useApi<Response>(
    () => client.get("/v1/discrepancies", { query: { limit: 50 } }),
    [],
  );

  const columns: readonly Column<Discrepancy>[] = [
    {
      key: "kind",
      header: "Kind",
      cell: (row) => <StatusBadge status={row.kind} />,
    },
    {
      key: "state",
      header: "State",
      cell: (row) => <StatusBadge status={row.state} />,
    },
    {
      key: "detail",
      header: "What we found",
      cell: (row) => <span className="cell-detail">{row.detail}</span>,
    },
    {
      key: "raised",
      header: "Raised",
      hideOnMobile: true,
      cell: (row) => <span className="cell-muted">{formatDateTime(row.createdAt)}</span>,
    },
  ];

  return (
    <div className="pp-stack">
      <PageHeader
        title="Discrepancies"
        lede="Where our records and the provider's disagree. Each item is for a human to review."
      />
      <Card pad="flush">
        <Loaded
          state={state}
          skeleton="table"
          skeletonColumns={4}
          empty={(data) => data.discrepancies.length === 0}
          emptyTitle="Nothing to review"
          emptyDescription="Your records and the provider's agree on every transaction we have reconciled."
          emptyAction={undefined}
        >
          {(data) => (
            <Table
              caption="Reconciliation findings awaiting review"
              columns={columns}
              rows={data.discrepancies}
              rowKey={(row) => row.id}
            />
          )}
        </Loaded>
      </Card>
      <Notice tone="info" icon={<ShieldCheck size={15} />}>
        Reconciliation only detects and records. Nothing here is resolved automatically and no
        money is moved to make a discrepancy disappear.
      </Notice>
    </div>
  );
}
