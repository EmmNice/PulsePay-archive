/**
 * Inbound webhooks, outbound deliveries, provider health, API activity.
 *
 * THE TWO WEBHOOK DIRECTIONS ARE SEPARATE SCREENS, DELIBERATELY.
 *
 * Inbound is money arriving: a failure can mean a payment was made and never credited.
 * Outbound is a notification leaving: a failure means a merchant does not know about a
 * payment they did receive — annoying, not financial, and safely retryable. One combined
 * "webhooks" screen with a single status column is how an operator comes to treat a missed
 * credit as a delivery problem.
 */
import { useCallback, useState } from "react";
import { Badge, Button, type Column, Money, useToast } from "@workspace/collect-ui";
import { RefreshCcw } from "lucide-react";
import { Link } from "wouter";
import type { ApiMoney } from "../lib/api.js";
import { useSession } from "../lib/session.js";
import { useMutation, useResource } from "../lib/useResource.js";
import { ActionError, BlockedNote, ResourceView } from "../components/PageState.js";
import { DataTable, FilterSearch, FilterSelect } from "../components/DataTable.js";

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

interface InboundRow {
  readonly provider: string;
  readonly providerEventId: string;
  readonly eventType: string;
  readonly reportedAmount: ApiMoney | null;
  readonly signatureVerified: boolean;
  readonly processingStatus: string;
  readonly failureReason: string | null;
  readonly attempts: number;
  readonly receivedAt: string | null;
  readonly transaction: { readonly id: string; readonly status: string } | null;
  readonly merchant: { readonly id: string; readonly legalName: string } | null;
  readonly attributed: boolean;
  readonly possibleDuplicates: number;
}

/** Which processing outcomes mean money may not have reached a merchant. */
const ALARMING = new Set([
  "unattributed",
  "verification_failed",
  "verification_indeterminate",
  "held",
]);

export function InboundWebhooks() {
  const [status, setStatus] = useState("");
  const [providerEventId, setProviderEventId] = useState("");
  const [signatureVerified, setSignatureVerified] = useState("");

  const columns: readonly Column<InboundRow>[] = [
    {
      key: "event",
      header: "Provider event",
      cell: (row) => (
        <div className="ad-cell-stack">
          <code className="ad-truncate">{row.providerEventId}</code>
          <span className="ad-muted">{row.eventType}</span>
        </div>
      ),
    },
    {
      key: "signature",
      header: "Signature",
      cell: (row) =>
        row.signatureVerified ? (
          <Badge tone="success">verified</Badge>
        ) : (
          /*
            Not a footnote. The engine persists nothing for an unauthenticated delivery, so
            an unverified row means the shared secret is wrong or somebody is probing the
            endpoint.
          */
          <Badge tone="danger">unverified</Badge>
        ),
    },
    {
      key: "outcome",
      header: "Outcome",
      cell: (row) => (
        <div className="ad-cell-stack">
          <Badge tone={ALARMING.has(row.processingStatus) ? "warning" : "neutral"}>
            {row.processingStatus.replace(/_/g, " ")}
          </Badge>
          {row.failureReason ? <span className="ad-muted ad-truncate">{row.failureReason}</span> : null}
        </div>
      ),
    },
    {
      key: "amount",
      header: "Reported",
      align: "end",
      cell: (row) =>
        row.reportedAmount ? (
          <Money minor={row.reportedAmount.minor} currency={row.reportedAmount.currency} />
        ) : (
          "—"
        ),
      hideOnMobile: true,
    },
    {
      key: "attribution",
      header: "Merchant",
      cell: (row) =>
        row.merchant ? (
          <Link href={`/merchants/${row.merchant.id}`}>{row.merchant.legalName}</Link>
        ) : (
          // The operationally interesting case: money arrived and we could not tell whose
          // it was.
          <Badge tone="warning">unattributed</Badge>
        ),
    },
    {
      key: "transaction",
      header: "Transaction",
      cell: (row) => (row.transaction ? <Link href={`/transactions/${row.transaction.id}`}>trace</Link> : "—"),
      hideOnMobile: true,
    },
    {
      key: "received",
      header: "Received",
      cell: (row) => (row.receivedAt ? new Date(row.receivedAt).toLocaleString() : "—"),
      hideOnMobile: true,
    },
  ];

  return (
    <DataTable<InboundRow>
      endpoint="/v1/admin/webhooks/inbound"
      caption="Inbound provider webhooks"
      title="Inbound webhooks"
      description="Provider events we received. A failure here can mean a payment was made and never credited."
      columns={columns}
      rowKey={(row) => `${row.provider}-${row.providerEventId}`}
      filters={{ status, providerEventId, signatureVerified }}
      emptyTitle="No inbound webhooks"
      controls={
        <>
          <FilterSearch label="Provider event id" value={providerEventId} onChange={setProviderEventId} />
          <FilterSelect
            label="Outcome"
            value={status}
            onChange={setStatus}
            options={[
              { value: "received", label: "Received" },
              { value: "credited", label: "Credited" },
              { value: "held", label: "Held" },
              { value: "unattributed", label: "Unattributed" },
              { value: "verification_failed", label: "Verification failed" },
              { value: "verification_indeterminate", label: "Verification indeterminate" },
              { value: "already_credited", label: "Already credited" },
              { value: "provider_declined", label: "Provider declined" },
            ]}
          />
          <FilterSelect
            label="Signature"
            value={signatureVerified}
            onChange={setSignatureVerified}
            options={[
              { value: "true", label: "Verified" },
              { value: "false", label: "Unverified" },
            ]}
          />
        </>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Outbound
// ---------------------------------------------------------------------------

interface OutboundRow {
  readonly eventId: string;
  readonly eventType: string;
  readonly attemptNo: number;
  readonly status: string;
  readonly responseStatus: number | null;
  readonly error: string | null;
  readonly nextRetryAt: string | null;
  readonly endpoint: {
    readonly id: string;
    readonly url: string;
    readonly isActive: boolean;
    readonly consecutiveFailures: number;
    readonly disabledReason: string | null;
  };
  readonly merchant: { readonly id: string; readonly legalName: string };
  readonly retryable: boolean;
}

export function OutboundWebhooks() {
  const { canRender } = useSession();
  const toast = useToast();
  const mutation = useMutation();
  const [status, setStatus] = useState("");
  const [merchantId, setMerchantId] = useState("");
  const [refresh, setRefresh] = useState(0);

  const canRetry = canRender("admin:webhooks:retry");

  const retry = useCallback(
    async (row: OutboundRow) => {
      const result = await mutation.run<{ changed: boolean; detail?: string }>(
        `/v1/admin/webhooks/events/${row.eventId}/retry`,
        { endpointId: row.endpoint.id },
      );
      if (result) {
        toast.show(result.changed ? "success" : "info", result.detail ?? "Queued.");
        setRefresh((value) => value + 1);
      }
    },
    [mutation, toast],
  );

  const columns: readonly Column<OutboundRow>[] = [
    {
      key: "event",
      header: "Event",
      cell: (row) => (
        <div className="ad-cell-stack">
          <code className="ad-truncate">{row.eventType}</code>
          <span className="ad-muted">attempt {row.attemptNo}</span>
        </div>
      ),
    },
    {
      key: "merchant",
      header: "Merchant",
      cell: (row) => <Link href={`/merchants/${row.merchant.id}`}>{row.merchant.legalName}</Link>,
    },
    {
      key: "endpoint",
      header: "Endpoint",
      cell: (row) => (
        <div className="ad-cell-stack">
          <code className="ad-truncate">{row.endpoint.url}</code>
          {!row.endpoint.isActive ? (
            <Badge tone="danger">{row.endpoint.disabledReason ?? "disabled"}</Badge>
          ) : null}
        </div>
      ),
    },
    {
      key: "status",
      header: "Result",
      cell: (row) => (
        <div className="ad-cell-stack">
          <Badge
            tone={
              row.status === "succeeded"
                ? "success"
                : row.status === "exhausted"
                  ? "danger"
                  : row.status === "failed"
                    ? "warning"
                    : "neutral"
            }
          >
            {row.status}
          </Badge>
          {row.responseStatus ? <span className="ad-muted">HTTP {row.responseStatus}</span> : null}
          {row.error ? <span className="ad-muted ad-truncate">{row.error}</span> : null}
        </div>
      ),
    },
    {
      key: "next",
      header: "Next attempt",
      cell: (row) => (row.nextRetryAt ? new Date(row.nextRetryAt).toLocaleString() : "—"),
      hideOnMobile: true,
    },
    {
      key: "actions",
      header: "",
      cell: (row) =>
        canRetry && row.retryable ? (
          <Button
            size="sm"
            variant="secondary"
            leadingIcon={<RefreshCcw size={14} />}
            loading={mutation.state.status === "running"}
            onClick={() => void retry(row)}
          >
            Retry
          </Button>
        ) : null,
    },
  ];

  return (
    <div className="pp-stack">
      {mutation.state.status === "failed" ? (
        <ActionError message={mutation.state.message} blocker={mutation.state.blocker} />
      ) : null}

      <DataTable<OutboundRow>
        endpoint="/v1/admin/webhooks/deliveries"
        caption="Outbound webhook deliveries"
        title="Outbound deliveries"
        description="Notifications to merchants, one row per attempt. A retry re-sends the same event — the payload is append-only and cannot change."
        columns={columns}
        rowKey={(row) => `${row.eventId}-${row.endpoint.id}-${row.attemptNo}`}
        filters={{ status, merchantId }}
        refreshToken={refresh}
        rowMuted={(row) => !row.endpoint.isActive}
        emptyTitle="No outbound deliveries"
        controls={
          <>
            <FilterSearch label="Merchant id" value={merchantId} onChange={setMerchantId} placeholder="biz_…" />
            <FilterSelect
              label="Result"
              value={status}
              onChange={setStatus}
              options={[
                { value: "pending", label: "Pending" },
                { value: "succeeded", label: "Succeeded" },
                { value: "failed", label: "Failed" },
                { value: "exhausted", label: "Exhausted" },
              ]}
            />
          </>
        }
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Provider health
// ---------------------------------------------------------------------------

interface ProviderData {
  readonly environment: string;
  readonly provider: {
    readonly name: string;
    readonly configured: boolean;
    readonly technicalCapabilities: readonly string[];
    readonly payoutReady: boolean;
    readonly payoutBlockedReason: string | null;
  };
  readonly inbound: { readonly failuresByReason: readonly { readonly reason: string; readonly count: number }[] };
  readonly attempts: {
    readonly errorsByCode: readonly { readonly code: string; readonly count: number; readonly lastSeenAt: string | null }[];
    readonly last24h: { readonly count: number; readonly averageMs: number | null; readonly maxMs: number | null } | null;
  };
  readonly merchantAccounts: readonly { readonly structure: string; readonly status: string; readonly count: number }[];
  readonly knownBlockers: readonly { readonly id: string; readonly blocks: string }[];
}

export function ProviderHealth() {
  const { state, reload } = useResource<ProviderData>("/v1/admin/provider/health");

  return (
    <ResourceView state={state} reload={reload}>
      {(data) => (
        <div className="pp-stack">
          <section className="pp-card">
            <header className="pp-card__header">
              <h3 className="pp-card__title">{data.provider.name}</h3>
              <p className="pp-card__description">
                As the adapter reports it. Nothing here is a status light we set ourselves.
              </p>
            </header>
            <div className="pp-card__body">
              <dl className="ad-defs">
                <div>
                  <dt>Configured</dt>
                  <dd>
                    {data.provider.configured ? (
                      <Badge tone="success">yes</Badge>
                    ) : (
                      <Badge tone="warning">no — credentials not configured</Badge>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Payouts</dt>
                  <dd>
                    {data.provider.payoutReady ? (
                      <Badge tone="success">ready</Badge>
                    ) : (
                      <Badge tone="warning">
                        blocked{data.provider.payoutBlockedReason ? `: ${data.provider.payoutBlockedReason}` : ""}
                      </Badge>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Technical capabilities</dt>
                  <dd>
                    {data.provider.technicalCapabilities.length === 0 ? (
                      <span className="ad-muted">none declared</span>
                    ) : (
                      <span className="ad-chips">
                        {data.provider.technicalCapabilities.map((capability) => (
                          <Badge key={capability} tone="neutral">
                            {capability}
                          </Badge>
                        ))}
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          <section className="pp-card">
            <header className="pp-card__header">
              <h3 className="pp-card__title">Known blockers</h3>
              <p className="pp-card__description">
                Structural, not transient. Each is an external dependency awaiting confirmation.
              </p>
            </header>
            <div className="pp-card__body">
              <dl className="ad-defs">
                {data.knownBlockers.map((blocker) => (
                  <div key={blocker.id}>
                    <dt>
                      <code>{blocker.id}</code>
                    </dt>
                    <dd>{blocker.blocks}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </section>

          <div className="ad-two-col">
            <section className="pp-card">
              <header className="pp-card__header">
                <h3 className="pp-card__title">Provider errors</h3>
              </header>
              <div className="pp-card__body">
                {data.attempts.errorsByCode.length === 0 ? (
                  <p className="ad-muted">No provider errors recorded.</p>
                ) : (
                  <dl className="ad-defs">
                    {data.attempts.errorsByCode.map((row) => (
                      <div key={row.code}>
                        <dt>
                          <code>{row.code}</code>
                        </dt>
                        <dd>
                          {row.count}
                          {row.lastSeenAt ? (
                            <span className="ad-muted"> · last {new Date(row.lastSeenAt).toLocaleString()}</span>
                          ) : null}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </section>

            <section className="pp-card">
              <header className="pp-card__header">
                <h3 className="pp-card__title">Inbound failures</h3>
              </header>
              <div className="pp-card__body">
                {data.inbound.failuresByReason.length === 0 ? (
                  <p className="ad-muted">No inbound failures recorded.</p>
                ) : (
                  <dl className="ad-defs">
                    {data.inbound.failuresByReason.map((row) => (
                      <div key={row.reason}>
                        <dt>{row.reason}</dt>
                        <dd>{row.count}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </section>
          </div>

          {data.attempts.last24h ? (
            <section className="pp-card">
              <header className="pp-card__header">
                <h3 className="pp-card__title">Provider latency, last 24 hours</h3>
              </header>
              <div className="pp-card__body">
                <div className="ad-inline-stats">
                  <span className="ad-inline-stat">
                    <strong>{data.attempts.last24h.count}</strong> calls
                  </span>
                  <span className="ad-inline-stat">
                    <strong>{data.attempts.last24h.averageMs ?? "—"}</strong> ms average
                  </span>
                  <span className="ad-inline-stat">
                    <strong>{data.attempts.last24h.maxMs ?? "—"}</strong> ms slowest
                  </span>
                </div>
              </div>
            </section>
          ) : null}
        </div>
      )}
    </ResourceView>
  );
}

// ---------------------------------------------------------------------------
// API activity
// ---------------------------------------------------------------------------

interface ApiData {
  readonly environment: string;
  readonly window: string;
  readonly byEndpoint: readonly {
    readonly method: string;
    readonly path: string;
    readonly requests: number;
    readonly errors: number;
    readonly averageLatencyMs: number | null;
  }[];
  readonly byMerchant: readonly {
    readonly merchant: { readonly id: string; readonly legalName: string };
    readonly requests: number;
    readonly errors: number;
    readonly lastSeenAt: string | null;
  }[];
  readonly authenticationFailures: readonly {
    readonly path: string;
    readonly errorCode: string | null;
    readonly count: number;
    readonly lastSeenAt: string | null;
  }[];
  readonly keys: readonly {
    readonly id: string;
    readonly merchant: { readonly id: string; readonly legalName: string };
    readonly environment: string;
    readonly keyType: string;
    readonly last4: string;
    readonly label: string | null;
    readonly lastUsedAt: string | null;
    readonly active: boolean;
  }[];
}

export function ApiActivity() {
  const { state, reload } = useResource<ApiData>("/v1/admin/api/activity");

  return (
    <ResourceView state={state} reload={reload}>
      {(data) => (
        <div className="pp-stack">
          <section className="pp-card">
            <header className="pp-card__header">
              <h3 className="pp-card__title">Authentication failures</h3>
              <p className="pp-card__description">
                Separated from the general error rate on purpose: a 401 spike on one path is
                either a merchant with a stale key or somebody guessing.
              </p>
            </header>
            <div className="pp-card__body">
              {data.authenticationFailures.length === 0 ? (
                <p className="ad-muted">No authentication failures in the last {data.window}.</p>
              ) : (
                <dl className="ad-defs">
                  {data.authenticationFailures.map((row) => (
                    <div key={`${row.path}-${row.errorCode}`}>
                      <dt>
                        <code>{row.path}</code> <span className="ad-muted">{row.errorCode}</span>
                      </dt>
                      <dd>{row.count}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </section>

          <div className="ad-two-col">
            <section className="pp-card">
              <header className="pp-card__header">
                <h3 className="pp-card__title">Busiest endpoints</h3>
                <p className="pp-card__description">Last {data.window}.</p>
              </header>
              <div className="pp-card__body">
                {data.byEndpoint.length === 0 ? (
                  <p className="ad-muted">No API traffic recorded.</p>
                ) : (
                  <dl className="ad-defs">
                    {data.byEndpoint.slice(0, 12).map((row) => (
                      <div key={`${row.method}-${row.path}`}>
                        <dt>
                          <code>
                            {row.method} {row.path}
                          </code>
                        </dt>
                        <dd>
                          {row.requests}
                          {row.errors > 0 ? (
                            <Badge tone="warning">{row.errors} errors</Badge>
                          ) : null}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </section>

            <section className="pp-card">
              <header className="pp-card__header">
                <h3 className="pp-card__title">Busiest merchants</h3>
              </header>
              <div className="pp-card__body">
                {data.byMerchant.length === 0 ? (
                  <p className="ad-muted">No merchant API traffic recorded.</p>
                ) : (
                  <dl className="ad-defs">
                    {data.byMerchant.slice(0, 12).map((row) => (
                      <div key={row.merchant.id}>
                        <dt>
                          <Link href={`/merchants/${row.merchant.id}`}>{row.merchant.legalName}</Link>
                        </dt>
                        <dd>
                          {row.requests}
                          {row.errors > 0 ? <Badge tone="warning">{row.errors} errors</Badge> : null}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </section>
          </div>

          <section className="pp-card">
            <header className="pp-card__header">
              <h3 className="pp-card__title">API keys</h3>
              <p className="pp-card__description">
                Last four characters and state only. The hash a key is looked up by is
                unreadable by the database role serving this page.
              </p>
            </header>
            <div className="pp-card__body">
              {data.keys.length === 0 ? (
                <p className="ad-muted">No API keys issued.</p>
              ) : (
                <table className="pp-table pp-table--compact">
                  <caption className="pp-sr-only">API keys</caption>
                  <thead>
                    <tr>
                      <th>Key</th>
                      <th>Merchant</th>
                      <th>Environment</th>
                      <th>Last used</th>
                      <th>State</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.keys.slice(0, 50).map((key) => (
                      <tr key={key.id}>
                        <td>
                          <code>••••{key.last4}</code>
                        </td>
                        <td>
                          <Link href={`/merchants/${key.merchant.id}`}>{key.merchant.legalName}</Link>
                        </td>
                        <td>{key.environment}</td>
                        <td>{key.lastUsedAt ? new Date(key.lastUsedAt).toLocaleString() : "never"}</td>
                        <td>
                          {key.active ? <Badge tone="success">active</Badge> : <Badge tone="danger">revoked</Badge>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      )}
    </ResourceView>
  );
}

export { BlockedNote };
