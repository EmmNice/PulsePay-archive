/**
 * Settlements, reconciliation runs and fees.
 *
 * The recurring theme: where the platform holds two figures that disagree, both are shown.
 * A settlement carries the provider's verbatim status alongside our normalised one, a
 * reconciliation run carries a signed delta, and a fee row carries its provenance. Reducing
 * any of those to one value would be tidier and would destroy the information an operator
 * came for.
 */
import { useState } from "react";
import { Badge, type Column, Money, StatusBadge } from "@workspace/collect-ui";
import { Link } from "wouter";
import type { ApiMoney } from "../lib/api.js";
import { useResource } from "../lib/useResource.js";
import { BlockedNote, ResourceView } from "../components/PageState.js";
import { DataTable, FilterSearch, FilterSelect } from "../components/DataTable.js";

// ---------------------------------------------------------------------------
// Settlements
// ---------------------------------------------------------------------------

interface SettlementRow {
  readonly id: string;
  readonly provider: string;
  readonly providerSettlementId: string;
  readonly amounts: {
    readonly gross: ApiMoney | null;
    readonly fee: ApiMoney | null;
    readonly net: ApiMoney | null;
  };
  readonly providerStatus: string | null;
  readonly status: string;
  readonly settledAt: string | null;
  readonly merchant: { readonly id: string; readonly legalName: string } | null;
  readonly itemCount: number;
  readonly membershipDisclosed: boolean;
  readonly blocked?: string;
  readonly detail?: string;
}

export function Settlements() {
  const [status, setStatus] = useState("");
  const [reference, setReference] = useState("");
  const [merchantId, setMerchantId] = useState("");

  const columns: readonly Column<SettlementRow>[] = [
    {
      key: "reference",
      header: "Provider settlement",
      cell: (row) => (
        <div className="ad-cell-stack">
          <code>{row.providerSettlementId}</code>
          <span className="ad-muted">{row.provider}</span>
        </div>
      ),
    },
    {
      key: "merchant",
      header: "Merchant",
      cell: (row) =>
        row.merchant ? (
          <Link href={`/merchants/${row.merchant.id}`}>{row.merchant.legalName}</Link>
        ) : (
          // A pooled settlement covering several merchants is a legitimate shape, not
          // missing data.
          <span className="ad-muted">pooled</span>
        ),
    },
    {
      key: "status",
      header: "Status",
      cell: (row) => (
        <div className="ad-cell-stack">
          <StatusBadge status={row.status} />
          {/* The provider's own words, kept alongside ours so an unrecognised provider
              status is visible rather than silently mapped into a bucket that looks fine. */}
          {row.providerStatus && row.providerStatus !== row.status ? (
            <span className="ad-muted">provider: {row.providerStatus}</span>
          ) : null}
        </div>
      ),
    },
    {
      key: "gross",
      header: "Gross",
      align: "end",
      cell: (row) => (row.amounts.gross ? <Money minor={row.amounts.gross.minor} currency={row.amounts.gross.currency} /> : "—"),
    },
    {
      key: "fee",
      header: "Fee",
      align: "end",
      cell: (row) => (row.amounts.fee ? <Money minor={row.amounts.fee.minor} currency={row.amounts.fee.currency} /> : "—"),
      hideOnMobile: true,
    },
    {
      key: "net",
      header: "Net",
      align: "end",
      cell: (row) => (row.amounts.net ? <Money minor={row.amounts.net.minor} currency={row.amounts.net.currency} /> : "—"),
    },
    {
      key: "membership",
      header: "Transactions covered",
      align: "end",
      cell: (row) =>
        row.membershipDisclosed ? (
          row.itemCount
        ) : (
          /*
            No membership means nothing was posted to the ledger and no transaction was
            marked settled — the provider did not say which payments this covered.
            Attributing an aggregate without disclosure would be inventing which merchants
            got paid.
          */
          <Badge tone="warning">not disclosed</Badge>
        ),
    },
    {
      key: "settled",
      header: "Settled",
      cell: (row) => (row.settledAt ? new Date(row.settledAt).toLocaleDateString() : "—"),
      hideOnMobile: true,
    },
  ];

  return (
    <DataTable<SettlementRow>
      endpoint="/v1/admin/settlements"
      caption="Settlements"
      title="Settlements"
      description="What the provider says it has paid out, and which transactions it covered."
      columns={columns}
      rowKey={(row) => row.id}
      filters={{ status, reference, merchantId }}
      emptyTitle="No settlements recorded"
      emptyDescription="Settlement data requires live provider access; Flutterwave settles live only."
      controls={
        <>
          <FilterSearch label="Reference" value={reference} onChange={setReference} />
          <FilterSearch label="Merchant id" value={merchantId} onChange={setMerchantId} placeholder="biz_…" />
          <FilterSelect
            label="Status"
            value={status}
            onChange={setStatus}
            options={[
              { value: "awaiting_settlement", label: "Awaiting settlement" },
              { value: "settling", label: "Settling" },
              { value: "settled", label: "Settled" },
              { value: "flagged", label: "Flagged" },
            ]}
          />
        </>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Reconciliation runs
// ---------------------------------------------------------------------------

interface RunRow {
  readonly id: string;
  readonly provider: string;
  readonly window: { readonly start: string | null; readonly end: string | null };
  readonly status: string;
  readonly counts: {
    readonly provider: number;
    readonly local: number;
    readonly missing: number;
    readonly duplicate: number;
    readonly reversed: number;
    readonly amountMismatch: number;
  };
  readonly amountDelta: ApiMoney | null;
  readonly finishedAt: string | null;
}

export function ReconciliationRuns() {
  const columns: readonly Column<RunRow>[] = [
    {
      key: "window",
      header: "Window",
      cell: (row) => (
        <span className="ad-muted">
          {row.window.start ? new Date(row.window.start).toLocaleDateString() : "?"} →{" "}
          {row.window.end ? new Date(row.window.end).toLocaleDateString() : "?"}
        </span>
      ),
    },
    { key: "status", header: "Status", cell: (row) => <StatusBadge status={row.status} /> },
    { key: "provider", header: "Provider rows", align: "end", cell: (row) => row.counts.provider },
    { key: "local", header: "Local rows", align: "end", cell: (row) => row.counts.local },
    {
      key: "missing",
      header: "Missing locally",
      align: "end",
      // The most serious finding: the provider recorded a success we did not, which means
      // money may have arrived and never been credited.
      cell: (row) =>
        row.counts.missing > 0 ? <Badge tone="danger">{row.counts.missing}</Badge> : 0,
    },
    {
      key: "mismatch",
      header: "Amount mismatches",
      align: "end",
      cell: (row) =>
        row.counts.amountMismatch > 0 ? <Badge tone="warning">{row.counts.amountMismatch}</Badge> : 0,
      hideOnMobile: true,
    },
    {
      key: "delta",
      header: "Delta",
      align: "end",
      // Signed: provider total minus local total. The sign is the diagnostic.
      cell: (row) =>
        row.amountDelta ? (
          <Money minor={row.amountDelta.minor} currency={row.amountDelta.currency} tone="directional" signed />
        ) : (
          "—"
        ),
    },
    {
      key: "finished",
      header: "Finished",
      cell: (row) => (row.finishedAt ? new Date(row.finishedAt).toLocaleString() : "running"),
      hideOnMobile: true,
    },
  ];

  return (
    <DataTable<RunRow>
      endpoint="/v1/admin/reconciliation/runs"
      caption="Reconciliation runs"
      title="Reconciliation runs"
      description="Each comparison of our records against the provider's."
      columns={columns}
      rowKey={(row) => row.id}
      emptyTitle="No reconciliation has ever run"
      emptyDescription="This is not 'no problems found' — it is 'no comparison has been made'. Pulling the provider's listing requires confirmed credentials."
    />
  );
}

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

interface FeeData {
  readonly environment: string;
  readonly rules: readonly {
    readonly id: string;
    readonly scope: { readonly kind: string; readonly merchant?: { readonly id: string; readonly legalName: string } };
    readonly currency: string;
    readonly paymentMethod: string | null;
    readonly calculation: string;
    readonly percentageBasisPoints: number | null;
    readonly flat: ApiMoney | null;
    readonly cap: ApiMoney | null;
    readonly floor: ApiMoney | null;
    readonly bearer: string;
    readonly effectiveFrom: string | null;
    readonly effectiveTo: string | null;
  }[];
  readonly charged: readonly {
    readonly feeType: string;
    readonly source: string;
    readonly count: number;
    readonly total: ApiMoney | null;
  }[];
  readonly providerFeesUnreconciled: number;
  readonly blocked?: string;
  readonly detail?: string;
}

export function Fees() {
  const { state, reload } = useResource<FeeData>("/v1/admin/fees/rules");

  return (
    <ResourceView state={state} reload={reload}>
      {(data) => (
        <div className="pp-stack">
          {data.blocked ? (
            <BlockedNote blocker={data.blocked}>
              <p>{data.detail}</p>
            </BlockedNote>
          ) : null}

          <section className="pp-card">
            <header className="pp-card__header">
              <h3 className="pp-card__title">Fee rules</h3>
              <p className="pp-card__description">
                Percentages are basis points — 1% is 100 — because no float ever enters a fee
                calculation. A rule with no merchant is the platform default; a method-specific
                rule wins over a method-agnostic one, then the newest.
              </p>
            </header>
            <div className="pp-card__body">
              {data.rules.length === 0 ? (
                <p className="ad-muted">
                  No fee rules configured. With no rule the platform fee is zero — a rate is
                  never invented.
                </p>
              ) : (
                <table className="pp-table pp-table--compact">
                  <caption className="pp-sr-only">Fee rules</caption>
                  <thead>
                    <tr>
                      <th>Scope</th>
                      <th>Currency</th>
                      <th>Method</th>
                      <th>Calculation</th>
                      <th>Rate (bp)</th>
                      <th>Flat</th>
                      <th>Bearer</th>
                      <th>Effective from</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rules.map((rule) => (
                      <tr key={rule.id}>
                        <td>
                          {rule.scope.merchant ? (
                            <Link href={`/merchants/${rule.scope.merchant.id}`}>
                              {rule.scope.merchant.legalName}
                            </Link>
                          ) : (
                            <Badge tone="neutral">platform default</Badge>
                          )}
                        </td>
                        <td>{rule.currency}</td>
                        <td>{rule.paymentMethod ?? <span className="ad-muted">any</span>}</td>
                        <td>{rule.calculation.replace(/_/g, " ")}</td>
                        <td>{rule.percentageBasisPoints ?? "—"}</td>
                        <td>{rule.flat ? <Money minor={rule.flat.minor} currency={rule.flat.currency} /> : "—"}</td>
                        <td>{rule.bearer}</td>
                        <td>{rule.effectiveFrom ? new Date(rule.effectiveFrom).toLocaleDateString() : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          <section className="pp-card">
            <header className="pp-card__header">
              <h3 className="pp-card__title">Fees actually charged</h3>
              <p className="pp-card__description">
                `provider_reported` is the provider's own figure; `platform_calculated` is ours.
                The distinction is why the column exists.
              </p>
            </header>
            <div className="pp-card__body">
              {data.charged.length === 0 ? (
                <p className="ad-muted">No fees have been charged in this environment.</p>
              ) : (
                <dl className="ad-defs">
                  {data.charged.map((row) => (
                    <div key={`${row.feeType}-${row.source}`}>
                      <dt>
                        {row.feeType.replace(/_/g, " ")} <span className="ad-muted">({row.source})</span>
                      </dt>
                      <dd>
                        {row.count} ×{" "}
                        {row.total ? <Money minor={row.total.minor} currency={row.total.currency} /> : "—"}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </section>
        </div>
      )}
    </ResourceView>
  );
}
