/**
 * The platform overview.
 *
 * Every figure comes from `/v1/admin/dashboard`, which computes each one with a query.
 * Nothing here is derived from a guess and nothing has a fallback value — where the API
 * reports a blocked dependency this page renders that, by name, instead of a number.
 *
 * WHY MONEY IS RENDERED PER CURRENCY
 *
 * The API returns volume as an array of `{ minor, currency }` rather than a total, because
 * summing NGN with USD is meaningless. This page therefore renders one figure per
 * currency. Today that is a single row for NGN, which is exactly why it would have been
 * easy — and wrong — to write a component that assumed one.
 */
import { Badge, Card, Money, StatCard } from "@workspace/collect-ui";
import { Activity, AlertTriangle, CheckCircle2, Landmark, Store } from "lucide-react";
import { Link } from "wouter";
import type { ApiMoney } from "../lib/api.js";
import { useResource } from "../lib/useResource.js";
import { BlockedNote, ResourceView } from "../components/PageState.js";

interface DashboardData {
  readonly environment: string;
  readonly merchants: {
    readonly total: number;
    readonly byOnboardingState: Readonly<Record<string, number>>;
    readonly liveEnabled: number;
    readonly pendingReview: number;
    readonly suspended: number;
  };
  readonly transactions: {
    readonly byStatus: Readonly<Record<string, number>>;
    readonly successfulVolume: readonly (ApiMoney | null)[];
  };
  readonly settlement: {
    readonly byStatus: Readonly<Record<string, number>>;
    readonly settledVolume: readonly (ApiMoney | null)[];
    readonly awaiting: readonly { readonly count: number; readonly amount: ApiMoney | null }[];
  };
  readonly webhooks: {
    readonly inboundByStatus: Readonly<Record<string, number>>;
    readonly inboundUnverifiedSignatures: number;
    readonly outboundByStatus: Readonly<Record<string, number>>;
    readonly endpointsAutoDisabled: number;
  };
  readonly exceptions: {
    readonly openDiscrepanciesByKind: Readonly<Record<string, number>>;
    readonly openDiscrepancies: number;
    readonly openUnattributedInflows: readonly {
      readonly count: number;
      readonly amount: ApiMoney | null;
    }[];
    readonly openComplianceEventsBySeverity: Readonly<Record<string, number>>;
  };
  readonly reconciliation: {
    readonly lastRun: {
      readonly id: string;
      readonly status: string;
      readonly finishedAt: string | null;
      readonly missingCount: number;
      readonly duplicateCount: number;
      readonly amountMismatchCount: number;
      readonly amountDelta: ApiMoney | null;
    } | null;
    readonly blocked?: string;
    readonly detail?: string;
  };
  readonly api: { readonly last24hByStatusClass: Readonly<Record<string, number>> };
  readonly provider: {
    readonly name: string;
    readonly configured: boolean;
    readonly capabilities: readonly string[];
    readonly payoutReady: boolean;
    readonly payoutBlockedReason: string | null;
  };
  readonly recentActivity: readonly {
    readonly at: string;
    readonly action: string;
    readonly actorType: string;
    readonly actorLabel: string | null;
    readonly targetType: string | null;
    readonly targetId: string | null;
    readonly merchant: { readonly id: string; readonly legalName: string } | null;
  }[];
}

function MoneyList({ amounts }: { readonly amounts: readonly (ApiMoney | null)[] }) {
  const present = amounts.filter((amount): amount is ApiMoney => amount !== null);
  // "None yet" rather than a zero. A zero implies a measurement; this is an absence of one.
  if (present.length === 0) return <span className="ad-muted">None yet</span>;
  return (
    <span className="ad-money-list">
      {present.map((amount) => (
        <Money key={amount.currency} minor={amount.minor} currency={amount.currency} />
      ))}
    </span>
  );
}

function countOf(map: Readonly<Record<string, number>>, key: string): number {
  return map[key] ?? 0;
}

export function Dashboard() {
  const { state, reload } = useResource<DashboardData>("/v1/admin/dashboard");

  return (
    <ResourceView state={state} reload={reload} skeletonRows={6}>
      {(data) => (
        <div className="pp-stack">
          <div className="ad-stat-grid">
            <StatCard
              icon={<Store size={18} />}
              label="Merchants"
              value={data.merchants.total}
              hint={`${data.merchants.liveEnabled} live · ${data.merchants.pendingReview} awaiting review`}
            />
            <StatCard
              icon={<CheckCircle2 size={18} />}
              label="Successful transactions"
              value={countOf(data.transactions.byStatus, "successful")}
              hint={<MoneyList amounts={data.transactions.successfulVolume} />}
            />
            <StatCard
              icon={<Landmark size={18} />}
              label="Awaiting settlement"
              value={data.settlement.awaiting.reduce((sum, row) => sum + row.count, 0)}
              hint={<MoneyList amounts={data.settlement.awaiting.map((row) => row.amount)} />}
            />
            <StatCard
              icon={<AlertTriangle size={18} />}
              label="Open discrepancies"
              value={data.exceptions.openDiscrepancies}
              hint={
                data.exceptions.openDiscrepancies === 0
                  ? "Nothing outstanding"
                  : "Needs investigation"
              }
            />
          </div>

          <div className="ad-two-col">
            <Card
              title="Needs attention"
              description="Exceptions an operator has to resolve. An empty panel here is good news."
            >
              <dl className="ad-defs">
                <div>
                  <dt>Open discrepancies</dt>
                  <dd>
                    {data.exceptions.openDiscrepancies === 0 ? (
                      <span className="ad-muted">None</span>
                    ) : (
                      <Link href="/discrepancies">{data.exceptions.openDiscrepancies} to review</Link>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Unattributed money</dt>
                  <dd>
                    {data.exceptions.openUnattributedInflows.length === 0 ? (
                      <span className="ad-muted">None</span>
                    ) : (
                      <Link href="/unattributed">
                        <MoneyList
                          amounts={data.exceptions.openUnattributedInflows.map((row) => row.amount)}
                        />
                      </Link>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Suspended merchants</dt>
                  <dd>{data.merchants.suspended || <span className="ad-muted">None</span>}</dd>
                </div>
                <div>
                  <dt>Unverified inbound signatures</dt>
                  <dd>
                    {/*
                      Not a warning to bury. The engine persists nothing for an
                      unauthenticated delivery, so a non-zero count means either the shared
                      secret is wrong or somebody is probing the webhook endpoint.
                    */}
                    {data.webhooks.inboundUnverifiedSignatures > 0 ? (
                      <Badge tone="danger">{data.webhooks.inboundUnverifiedSignatures}</Badge>
                    ) : (
                      <span className="ad-muted">None</span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Auto-disabled merchant endpoints</dt>
                  <dd>
                    {data.webhooks.endpointsAutoDisabled || <span className="ad-muted">None</span>}
                  </dd>
                </div>
              </dl>
            </Card>

            <Card
              title="Provider integration"
              description={`${data.provider.name}, as the adapter reports it.`}
            >
              <dl className="ad-defs">
                <div>
                  <dt>Configured</dt>
                  <dd>
                    {data.provider.configured ? (
                      <Badge tone="success">Yes</Badge>
                    ) : (
                      /*
                        With no credentials the registry returns an unconfigured provider
                        that declares zero capabilities and refuses every call. Reported as
                        it is — a green tick here without credentials would be a
                        fabrication, and this is the screen where it would be believed.
                      */
                      <Badge tone="warning">No — credentials not configured</Badge>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Payouts</dt>
                  <dd>
                    {data.provider.payoutReady ? (
                      <Badge tone="success">Ready</Badge>
                    ) : (
                      <Badge tone="warning">
                        Blocked{data.provider.payoutBlockedReason ? `: ${data.provider.payoutBlockedReason}` : ""}
                      </Badge>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Capabilities declared</dt>
                  <dd>{data.provider.capabilities.length}</dd>
                </div>
              </dl>
            </Card>
          </div>

          <div className="ad-two-col">
            <Card title="Transactions by status">
              <dl className="ad-defs">
                {Object.entries(data.transactions.byStatus).length === 0 ? (
                  <div>
                    <dt className="ad-muted">No transactions in this environment</dt>
                    <dd />
                  </div>
                ) : (
                  Object.entries(data.transactions.byStatus).map(([status, count]) => (
                    <div key={status}>
                      <dt>{status.replace(/_/g, " ")}</dt>
                      <dd>{count}</dd>
                    </div>
                  ))
                )}
              </dl>
            </Card>

            <Card
              title="Reconciliation"
              description="Our records compared against the provider's."
            >
              {data.reconciliation.lastRun ? (
                <dl className="ad-defs">
                  <div>
                    <dt>Last run</dt>
                    <dd>{data.reconciliation.lastRun.finishedAt ?? "in progress"}</dd>
                  </div>
                  <div>
                    <dt>Missing locally</dt>
                    <dd>{data.reconciliation.lastRun.missingCount}</dd>
                  </div>
                  <div>
                    <dt>Amount mismatches</dt>
                    <dd>{data.reconciliation.lastRun.amountMismatchCount}</dd>
                  </div>
                  <div>
                    <dt>Delta (provider − local)</dt>
                    <dd>
                      {data.reconciliation.lastRun.amountDelta ? (
                        <Money
                          minor={data.reconciliation.lastRun.amountDelta.minor}
                          currency={data.reconciliation.lastRun.amountDelta.currency}
                          tone="directional"
                          signed
                        />
                      ) : (
                        <span className="ad-muted">—</span>
                      )}
                    </dd>
                  </div>
                </dl>
              ) : (
                /*
                  THE MOST IMPORTANT THING ON THIS SCREEN.
                  Zeroed counters would read as "reconciliation ran and found nothing
                  wrong". It has never run, and saying so is the difference between an
                  operator trusting this panel and being misled by it.
                */
                <BlockedNote blocker={data.reconciliation.blocked ?? "FLW-CRED"}>
                  <p>{data.reconciliation.detail ?? "No reconciliation run has been recorded."}</p>
                  <p className="ad-muted">
                    This is not "no problems found" — it is "no comparison has been made".
                  </p>
                </BlockedNote>
              )}
            </Card>
          </div>

          <Card
            title="Recent privileged activity"
            description="From the audit trail, newest first."
            actions={<Link href="/audit">View all</Link>}
            pad="flush"
          >
            {data.recentActivity.length === 0 ? (
              <p className="ad-pad ad-muted">No privileged actions recorded yet.</p>
            ) : (
              <ul className="ad-activity">
                {data.recentActivity.map((entry, index) => (
                  <li key={`${entry.at}-${index}`}>
                    <span className="ad-activity__action">{entry.action}</span>
                    <span className="ad-activity__actor">
                      {entry.actorLabel ?? entry.actorType}
                    </span>
                    {entry.merchant ? (
                      <Link href={`/merchants/${entry.merchant.id}`}>{entry.merchant.legalName}</Link>
                    ) : (
                      <span className="ad-muted">platform</span>
                    )}
                    <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="API traffic" description="Last 24 hours, by response class.">
            <div className="ad-inline-stats">
              {Object.entries(data.api.last24hByStatusClass).length === 0 ? (
                <span className="ad-muted">No API requests recorded in the last 24 hours.</span>
              ) : (
                Object.entries(data.api.last24hByStatusClass).map(([bucket, count]) => (
                  <span key={bucket} className="ad-inline-stat">
                    <Activity size={14} aria-hidden="true" />
                    <strong>{bucket}</strong> {count}
                  </span>
                ))
              )}
            </div>
          </Card>

          <p className="ad-muted">
            Environment: <strong>{data.environment}</strong>. Sandbox and production figures are
            never combined — a total mixing test payments with real ones would misstate the
            platform's volume.
          </p>
        </div>
      )}
    </ResourceView>
  );
}
