/**
 * Transaction search, and the full trace of one.
 *
 * TWO STATUS DIMENSIONS, SHOWN AS TWO COLUMNS
 *
 * `status` and `settlementStatus` answer different questions, and an operator reading only
 * the first draws the wrong conclusion: a `successful` transaction that is
 * `awaiting_settlement` means the merchant has been credited in our ledger and the money
 * has not yet arrived from the provider. Collapsing them into one "status" chip is the
 * single most misleading thing this screen could do, so both are always present and the
 * trace additionally states a plain-language `disposition` computed by the backend.
 */
import { Badge, type Column, Money, StatusBadge, Table } from "@workspace/collect-ui";
import { ArrowLeft } from "lucide-react";
import { Link } from "wouter";
import { useState } from "react";
import type { ApiMoney } from "../lib/api.js";
import { useResource } from "../lib/useResource.js";
import { BlockedNote, ResourceView } from "../components/PageState.js";
import { DataTable, FilterSearch, FilterSelect } from "../components/DataTable.js";

interface TransactionRow {
  readonly id: string;
  readonly pulsepayReference: string;
  readonly status: string;
  readonly settlementStatus: string;
  readonly amounts: {
    readonly gross: ApiMoney | null;
    readonly net: ApiMoney | null;
    readonly providerFee: ApiMoney | null;
  };
  readonly paymentMethod: string | null;
  readonly provider: {
    readonly name: string;
    readonly transactionId: string | null;
    readonly reference: string | null;
  };
  readonly failure: { readonly code: string; readonly message: string | null } | null;
  readonly merchant: { readonly id: string; readonly legalName: string };
  readonly customerEmail: string | null;
  readonly createdAt: string | null;
}

export function Transactions() {
  const [reference, setReference] = useState("");
  const [status, setStatus] = useState("");
  const [settlementStatus, setSettlementStatus] = useState("");
  const [merchantId, setMerchantId] = useState("");

  const columns: readonly Column<TransactionRow>[] = [
    {
      key: "reference",
      header: "Reference",
      cell: (row) => (
        <div className="ad-cell-stack">
          <Link href={`/transactions/${row.id}`}>
            <code>{row.pulsepayReference}</code>
          </Link>
          {/* The provider's id on the row, because reconciling against Flutterwave needs
              Flutterwave's identifier and going into each transaction to find it is what
              an operator does fifty times a day otherwise. */}
          {row.provider.transactionId ? (
            <code className="ad-muted ad-truncate">{row.provider.transactionId}</code>
          ) : null}
        </div>
      ),
    },
    {
      key: "merchant",
      header: "Merchant",
      cell: (row) => <Link href={`/merchants/${row.merchant.id}`}>{row.merchant.legalName}</Link>,
    },
    {
      key: "status",
      header: "Status",
      cell: (row) => (
        <div className="ad-cell-stack">
          <StatusBadge status={row.status} />
          {row.failure ? (
            <span className="ad-muted ad-truncate">{row.failure.code}</span>
          ) : null}
        </div>
      ),
    },
    {
      key: "settlement",
      header: "Settlement",
      cell: (row) => <StatusBadge status={row.settlementStatus} />,
      hideOnMobile: true,
    },
    {
      key: "gross",
      header: "Gross",
      align: "end",
      cell: (row) =>
        row.amounts.gross ? (
          <Money minor={row.amounts.gross.minor} currency={row.amounts.gross.currency} />
        ) : (
          "—"
        ),
    },
    {
      key: "net",
      header: "Net",
      align: "end",
      cell: (row) =>
        row.amounts.net ? (
          <Money minor={row.amounts.net.minor} currency={row.amounts.net.currency} />
        ) : (
          /*
            Net is null when the provider reported no fee. Shown as "pending" rather than
            as a zero — provider fees are never estimated, so the figure is genuinely not
            known yet rather than known to be nothing.
          */
          <span className="ad-muted">pending fee</span>
        ),
      hideOnMobile: true,
    },
    {
      key: "method",
      header: "Method",
      cell: (row) => row.paymentMethod ?? "—",
      hideOnMobile: true,
    },
    {
      key: "created",
      header: "Created",
      cell: (row) => (row.createdAt ? new Date(row.createdAt).toLocaleString() : "—"),
      hideOnMobile: true,
    },
  ];

  return (
    <DataTable<TransactionRow>
      endpoint="/v1/admin/transactions"
      caption="Transactions, newest first"
      title="Transactions"
      description="The authoritative financial records. One reference box matches ours, the provider's transaction id and the provider's reference."
      columns={columns}
      rowKey={(row) => row.id}
      filters={{ reference, status, settlementStatus, merchantId }}
      emptyTitle="No transactions match"
      emptyDescription="Adjust the filters, or check the environment."
      controls={
        <>
          <FilterSearch
            label="Reference"
            value={reference}
            onChange={setReference}
            placeholder="Ours or the provider's"
          />
          <FilterSearch
            label="Merchant id"
            value={merchantId}
            onChange={setMerchantId}
            placeholder="biz_…"
          />
          <FilterSelect
            label="Status"
            value={status}
            onChange={setStatus}
            options={[
              { value: "created", label: "Created" },
              { value: "pending", label: "Pending" },
              { value: "successful", label: "Successful" },
              { value: "failed", label: "Failed" },
              { value: "cancelled", label: "Cancelled" },
              { value: "expired", label: "Expired" },
              { value: "reversed", label: "Reversed" },
            ]}
          />
          <FilterSelect
            label="Settlement"
            value={settlementStatus}
            onChange={setSettlementStatus}
            options={[
              { value: "not_applicable", label: "Not applicable" },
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
// The trace
// ---------------------------------------------------------------------------

interface TraceData {
  readonly transaction: {
    readonly id: string;
    readonly pulsepayReference: string;
    readonly environment: string;
    readonly status: string;
    readonly settlementStatus: string;
    readonly disposition: string;
    readonly amounts: Readonly<Record<string, ApiMoney | null>>;
    readonly failure: { readonly code: string; readonly message: string | null } | null;
    readonly timestamps: Readonly<Record<string, string | null>>;
  };
  readonly merchant: { readonly id: string; readonly legalName: string };
  readonly customer: { readonly id: string; readonly email: string | null; readonly name: string | null } | null;
  readonly payment: {
    readonly id: string;
    readonly reference: string;
    readonly status: string;
    readonly requestedAmount: ApiMoney | null;
    readonly paymentMethod: string | null;
    readonly virtualAccount: {
      readonly accountNumber: string;
      readonly bankName: string | null;
      readonly expectedAmount: ApiMoney | null;
    } | null;
  } | null;
  readonly provider: {
    readonly name: string;
    readonly transactionId: string | null;
    readonly reference: string | null;
    readonly sessionRef: string | null;
    readonly records: readonly Record<string, unknown>[];
    readonly recordsNote: { readonly blocked: string; readonly detail: string } | null;
  };
  readonly settlement: Record<string, unknown> | null;
  readonly attempts: readonly Record<string, unknown>[];
  readonly statusHistory: readonly Record<string, unknown>[];
  readonly inboundWebhooks: readonly Record<string, unknown>[];
  readonly outboundWebhooks: readonly Record<string, unknown>[];
  readonly ledger: readonly Record<string, unknown>[];
  readonly fees: readonly Record<string, unknown>[];
  readonly discrepancies: readonly Record<string, unknown>[];
  readonly limitations: readonly { readonly blocked: string; readonly detail: string }[];
}

const DISPOSITION_LABELS: Readonly<Record<string, { label: string; tone: "success" | "warning" | "danger" | "neutral" }>> = {
  settled: { label: "Settled — money received from the provider", tone: "success" },
  credited_awaiting_settlement: {
    label: "Credited to the merchant, awaiting settlement from the provider",
    tone: "success",
  },
  settlement_flagged: { label: "Settlement flagged — needs investigation", tone: "warning" },
  awaiting_provider_verification: {
    label: "A webhook arrived; the provider has not confirmed the outcome",
    tone: "warning",
  },
  pending: { label: "Pending — no outcome yet", tone: "neutral" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  expired: { label: "Expired — a late transfer can still succeed", tone: "warning" },
  reversed: { label: "Reversed — the provider clawed the money back", tone: "danger" },
};

export function TransactionTrace({ transactionId }: { readonly transactionId: string }) {
  const { state, reload } = useResource<TraceData>(`/v1/admin/transactions/${transactionId}`);

  return (
    <ResourceView state={state} reload={reload} skeletonRows={12}>
      {(data) => {
        const t = data.transaction;
        const disposition = DISPOSITION_LABELS[t.disposition] ?? {
          label: t.disposition,
          tone: "neutral" as const,
        };

        return (
          <div className="pp-stack">
            <div className="ad-detail-head">
              <Link href="/transactions" className="ad-back">
                <ArrowLeft size={14} aria-hidden="true" /> All transactions
              </Link>
              <div className="ad-detail-title">
                <h2>
                  <code>{t.pulsepayReference}</code>
                </h2>
                <StatusBadge status={t.status} />
                <StatusBadge status={t.settlementStatus} />
              </div>
              <Link href={`/merchants/${data.merchant.id}`}>{data.merchant.legalName}</Link>
            </div>

            {/* The one-line answer to "what happened to this payment", computed by the
                backend from both status dimensions so the console cannot get it wrong. */}
            <Badge tone={disposition.tone} size="md">
              {disposition.label}
            </Badge>

            {t.failure ? (
              <BlockedNote blocker={t.failure.code}>
                <p>{t.failure.message ?? "The provider declined this payment."}</p>
              </BlockedNote>
            ) : null}

            {data.limitations.map((limitation) => (
              <BlockedNote key={limitation.blocked} blocker={limitation.blocked}>
                <p>{limitation.detail}</p>
              </BlockedNote>
            ))}

            <div className="ad-two-col">
              <Section title="Amounts">
                <dl className="ad-defs">
                  {Object.entries(t.amounts).map(([label, amount]) => (
                    <div key={label}>
                      <dt>{label.replace(/([A-Z])/g, " $1").toLowerCase()}</dt>
                      <dd>
                        {amount ? (
                          <Money minor={amount.minor} currency={amount.currency} />
                        ) : (
                          <span className="ad-muted">—</span>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              </Section>

              <Section title="Timeline">
                <dl className="ad-defs">
                  {Object.entries(t.timestamps).map(([label, value]) => (
                    <div key={label}>
                      <dt>{label.replace(/([A-Z])/g, " $1").toLowerCase()}</dt>
                      <dd>
                        {value ? new Date(value).toLocaleString() : <span className="ad-muted">—</span>}
                      </dd>
                    </div>
                  ))}
                </dl>
              </Section>
            </div>

            <div className="ad-two-col">
              <Section title="Payment (what the merchant asked for)">
                {data.payment ? (
                  <dl className="ad-defs">
                    <div>
                      <dt>reference</dt>
                      <dd>
                        <code>{data.payment.reference}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>status</dt>
                      <dd>
                        <StatusBadge status={data.payment.status} />
                      </dd>
                    </div>
                    <div>
                      <dt>requested</dt>
                      <dd>
                        {data.payment.requestedAmount ? (
                          <Money
                            minor={data.payment.requestedAmount.minor}
                            currency={data.payment.requestedAmount.currency}
                          />
                        ) : (
                          "—"
                        )}
                      </dd>
                    </div>
                    {data.payment.virtualAccount ? (
                      <>
                        <div>
                          <dt>virtual account</dt>
                          <dd>
                            <code>{data.payment.virtualAccount.accountNumber}</code>{" "}
                            {data.payment.virtualAccount.bankName}
                          </dd>
                        </div>
                        <div>
                          <dt>quoted to payer</dt>
                          <dd>
                            {data.payment.virtualAccount.expectedAmount ? (
                              <Money
                                minor={data.payment.virtualAccount.expectedAmount.minor}
                                currency={data.payment.virtualAccount.expectedAmount.currency}
                              />
                            ) : (
                              "—"
                            )}
                            {/* The quoted amount is fee-inclusive for a dynamic virtual
                                account, so it legitimately differs from the face amount.
                                Said here because otherwise it reads as an overpayment. */}
                            <span className="ad-muted"> fee-inclusive</span>
                          </dd>
                        </div>
                      </>
                    ) : null}
                  </dl>
                ) : (
                  <p className="ad-muted">
                    No payment record — this transaction was not created from a merchant payment.
                  </p>
                )}
              </Section>

              <Section title="Provider">
                <dl className="ad-defs">
                  <div>
                    <dt>provider</dt>
                    <dd>{data.provider.name}</dd>
                  </div>
                  <div>
                    <dt>transaction id</dt>
                    <dd>
                      <code>{data.provider.transactionId ?? "—"}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>reference</dt>
                    <dd>
                      <code>{data.provider.reference ?? "—"}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>session ref</dt>
                    <dd>
                      <code>{data.provider.sessionRef ?? "—"}</code>
                    </dd>
                  </div>
                </dl>
                {data.provider.recordsNote ? (
                  <BlockedNote blocker={data.provider.recordsNote.blocked}>
                    <p>{data.provider.recordsNote.detail}</p>
                  </BlockedNote>
                ) : (
                  <RawRows caption="Provider records" rows={data.provider.records} />
                )}
              </Section>
            </div>

            <Section title="Status history" description="Written by the database itself, so it cannot have gaps.">
              <RawRows caption="Status transitions" rows={data.statusHistory} />
            </Section>

            <Section title="Ledger postings" description="Double-entry. Debits must equal credits.">
              <RawRows caption="Ledger entries" rows={data.ledger} />
            </Section>

            <div className="ad-two-col">
              <Section title="Inbound provider webhooks">
                <RawRows caption="Inbound webhooks" rows={data.inboundWebhooks} />
              </Section>
              <Section title="Outbound merchant notifications">
                <RawRows caption="Outbound deliveries" rows={data.outboundWebhooks} />
              </Section>
            </div>

            <div className="ad-two-col">
              <Section title="Provider attempts">
                <RawRows caption="Payment attempts" rows={data.attempts} />
              </Section>
              <Section title="Fees charged">
                <RawRows caption="Transaction fees" rows={data.fees} />
              </Section>
            </div>

            {data.discrepancies.length > 0 ? (
              <Section title="Discrepancies">
                <RawRows caption="Discrepancies" rows={data.discrepancies} />
              </Section>
            ) : null}

            {data.customer ? (
              <Section title="Customer">
                <dl className="ad-defs">
                  <div>
                    <dt>email</dt>
                    <dd>{data.customer.email ?? "—"}</dd>
                  </div>
                  <div>
                    <dt>name</dt>
                    <dd>{data.customer.name ?? "—"}</dd>
                  </div>
                </dl>
              </Section>
            ) : null}
          </div>
        );
      }}
    </ResourceView>
  );
}

function Section({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly children: React.ReactNode;
}) {
  return (
    <section className="pp-card">
      <header className="pp-card__header">
        <h3 className="pp-card__title">{title}</h3>
        {description ? <p className="pp-card__description">{description}</p> : null}
      </header>
      <div className="pp-card__body">{children}</div>
    </section>
  );
}

/** Renders whatever columns the API returned; see the note on `RawTable` in MerchantDetail. */
function RawRows({
  caption,
  rows,
}: {
  readonly caption: string;
  readonly rows: readonly Record<string, unknown>[];
}) {
  if (rows.length === 0) {
    /*
      An empty section is an ANSWER, and often the answer an operator came for: "no webhook
      was ever received for this payment" explains a great deal. Rendering nothing at all
      would leave them unsure whether the section had failed to load.
    */
    return <p className="ad-muted">None recorded.</p>;
  }

  const keys = Object.keys(rows[0]!);
  return (
    <Table
      caption={caption}
      density="compact"
      rows={rows}
      rowKey={(_row, index) => String(index)}
      columns={keys.map((key) => ({
        key,
        header: key.replace(/_/g, " "),
        cell: (row: Record<string, unknown>) => {
          const value = row[key];
          if (value === null || value === undefined) return <span className="ad-muted">—</span>;
          if (typeof value === "boolean") return value ? "yes" : "no";
          if (typeof value === "object") return <code className="ad-truncate">{JSON.stringify(value)}</code>;
          return String(value);
        },
      }))}
    />
  );
}
