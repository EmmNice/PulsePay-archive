/**
 * One merchant, in full — and the actions an operator may take on them.
 *
 * The point of this page is that an operator can understand a merchant's complete
 * operational state WITHOUT opening a database session. That is a security property as much
 * as a convenience: every read here goes through a role that cannot write and cannot select
 * a credential column, and every action is recorded.
 *
 * WHAT IS NOT ON THIS PAGE
 *
 * No API secret, no webhook signing secret, no password hash, no full BVN or NIN. Not
 * because the page avoids rendering them — the database role serving these reads has those
 * columns revoked, so the API could not send them.
 *
 * EVERY ACTION REQUIRES A TYPED REASON
 *
 * Not friction for its own sake: the reason is written to the merchant record and the audit
 * trail, and a suspension whose reason is "asdf" is one nobody can review later. The API
 * enforces a minimum length, and this form asks for it properly rather than letting the
 * operator discover the requirement from a 400.
 */
import { type ReactNode, useCallback, useState } from "react";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EnvironmentBadge,
  Money,
  Notice,
  StatusBadge,
  Table,
  TextField,
  useToast,
} from "@workspace/collect-ui";
import { ArrowLeft, Ban, ShieldCheck, TrendingUp, Undo2 } from "lucide-react";
import { Link } from "wouter";
import type { ApiMoney } from "../lib/api.js";
import { useSession } from "../lib/session.js";
import { useMutation, useResource } from "../lib/useResource.js";
import { ActionError, ResourceView } from "../components/PageState.js";

interface MerchantDetailData {
  readonly environment: string;
  readonly merchant: {
    readonly id: string;
    readonly legalName: string;
    readonly tradingName: string | null;
    readonly rcNumber: string | null;
    readonly tin: string | null;
    readonly businessType: string | null;
    readonly industry: string | null;
    readonly website: string | null;
    readonly country: string | null;
    readonly supportEmail: string;
    readonly supportPhone: string | null;
    readonly onboardingState: string;
    readonly riskTier: string;
    readonly liveEnabled: boolean;
    readonly suspendedReason: string | null;
    readonly approvedAt: string | null;
    readonly createdAt: string | null;
  };
  readonly users: readonly {
    readonly id: string;
    readonly email: string;
    readonly fullName: string;
    readonly role: string;
    readonly status: string;
    readonly emailVerified: boolean;
    readonly mfaEnrolled: boolean;
    readonly lastLoginAt: string | null;
  }[];
  readonly verification: {
    readonly directors: readonly Record<string, unknown>[];
    readonly documents: readonly Record<string, unknown>[];
  };
  readonly money: {
    readonly balances: readonly (ApiMoney | null)[];
    readonly volumeByStatus: readonly {
      readonly status: string;
      readonly count: number;
      readonly gross: ApiMoney | null;
      readonly net: ApiMoney | null;
    }[];
    readonly settlementByStatus: readonly {
      readonly status: string;
      readonly count: number;
      readonly amount: ApiMoney | null;
    }[];
  };
  readonly provider: {
    readonly accounts: readonly Record<string, unknown>[];
    readonly virtualAccounts: readonly Record<string, unknown>[];
  };
  readonly api: {
    readonly keys: readonly {
      readonly id: string;
      readonly environment: string;
      readonly keyType: string;
      readonly last4: string;
      readonly label: string | null;
      readonly lastUsedAt: string | null;
      readonly revokedAt: string | null;
    }[];
  };
  readonly webhooks: {
    readonly endpoints: readonly {
      readonly id: string;
      readonly url: string;
      readonly secretLast4: string;
      readonly isActive: boolean;
      readonly consecutiveFailures: number;
      readonly disabledReason: string | null;
    }[];
  };
  readonly fees: { readonly rules: readonly Record<string, unknown>[] };
  readonly risk: {
    readonly openExceptionsByKind: Readonly<Record<string, number>>;
    readonly complianceEvents: readonly Record<string, unknown>[];
  };
  readonly audit: readonly {
    readonly at: string | null;
    readonly action: string;
    readonly actorType: string;
    readonly actorLabel: string | null;
  }[];
}

type ActionKind = "suspend" | "restore" | "enable_live" | "risk_tier" | "verification";

const TABS = [
  "Overview",
  "Users",
  "Verification",
  "Money",
  "Provider",
  "API & webhooks",
  "Risk",
  "Activity",
] as const;

export function MerchantDetail({ merchantId }: { readonly merchantId: string }) {
  const { canRender } = useSession();
  const toast = useToast();
  const [tab, setTab] = useState<(typeof TABS)[number]>("Overview");
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState<ActionKind | null>(null);
  const [reason, setReason] = useState("");
  const [riskTier, setRiskTier] = useState("standard");
  const [decision, setDecision] = useState<"approved" | "rejected" | "more_info_required">("approved");

  const { state, reload } = useResource<MerchantDetailData>(
    `/v1/admin/merchants/${merchantId}`,
    { _r: refresh },
  );
  const mutation = useMutation();

  const perform = useCallback(async () => {
    if (!pending) return;

    const body =
      pending === "risk_tier"
        ? { riskTier, reason }
        : pending === "verification"
          ? { decision, note: reason }
          : { reason };

    const path =
      pending === "verification"
        ? `/v1/admin/merchants/${merchantId}/verification`
        : `/v1/admin/merchants/${merchantId}/${pending}`;

    const result = await mutation.run<{ changed: boolean; detail?: string }>(path, body);

    if (result) {
      /*
       * The API reports whether anything actually changed, and the toast says which.
       * "Already suspended" is a different message from "suspended", and telling an
       * operator the action succeeded when it was a no-op would hide a race with a
       * colleague doing the same thing.
       */
      toast.show(
        result.changed ? "success" : "info",
        result.detail ?? (result.changed ? "Done." : "No change was needed."),
      );
      setPending(null);
      setReason("");
      setRefresh((value) => value + 1);
      reload();
    }
  }, [pending, riskTier, reason, decision, merchantId, mutation, toast, reload]);

  const canAct = canRender("admin:merchants:write");
  const canVerify = canRender("admin:merchants:verify");

  return (
    <ResourceView state={state} reload={reload} skeletonRows={10}>
      {(data) => {
        const m = data.merchant;
        const suspended = m.onboardingState === "suspended";

        return (
          <div className="pp-stack">
            <div className="ad-detail-head">
              <Link href="/merchants" className="ad-back">
                <ArrowLeft size={14} aria-hidden="true" /> All merchants
              </Link>
              <div className="ad-detail-title">
                <h2>{m.legalName}</h2>
                <Badge tone={suspended ? "danger" : m.onboardingState === "approved" ? "success" : "warning"}>
                  {m.onboardingState.replace(/_/g, " ")}
                </Badge>
                <EnvironmentBadge live={m.liveEnabled} />
                <Badge tone="neutral">risk: {m.riskTier}</Badge>
              </div>
              <code className="ad-muted">{m.id}</code>
            </div>

            {suspended && m.suspendedReason ? (
              <Notice tone="warning">
                <strong>Suspended</strong>
                <p>{m.suspendedReason}</p>
              </Notice>
            ) : null}

            {mutation.state.status === "failed" ? (
              <ActionError message={mutation.state.message} blocker={mutation.state.blocker} />
            ) : null}

            {canAct || canVerify ? (
              <Card
                title="Actions"
                description="Every action is validated server-side, recorded in the audit trail, and requires a reason."
              >
                <div className="ad-actions">
                  {canAct && !suspended ? (
                    <Button
                      variant="destructive"
                      leadingIcon={<Ban size={16} />}
                      onClick={() => setPending("suspend")}
                    >
                      Suspend
                    </Button>
                  ) : null}
                  {canAct && suspended ? (
                    <Button
                      variant="secondary"
                      leadingIcon={<Undo2 size={16} />}
                      onClick={() => setPending("restore")}
                    >
                      Lift suspension
                    </Button>
                  ) : null}
                  {canAct && !m.liveEnabled && m.onboardingState === "approved" ? (
                    <Button
                      leadingIcon={<TrendingUp size={16} />}
                      onClick={() => setPending("enable_live")}
                    >
                      Enable live access
                    </Button>
                  ) : null}
                  {canAct ? (
                    <Button variant="secondary" onClick={() => setPending("risk_tier")}>
                      Change risk tier
                    </Button>
                  ) : null}
                  {canVerify && !suspended ? (
                    <Button
                      variant="secondary"
                      leadingIcon={<ShieldCheck size={16} />}
                      onClick={() => setPending("verification")}
                    >
                      Review verification
                    </Button>
                  ) : null}
                </div>

                {/*
                  Stated on the screen, because it is a surprise otherwise: lifting a
                  suspension does not restore production access. Two decisions, two
                  actions.
                */}
                {suspended ? (
                  <p className="ad-muted">
                    Lifting a suspension returns the merchant to approved with live access
                    still disabled. Re-enabling production is a separate action.
                  </p>
                ) : null}
              </Card>
            ) : null}

            <nav className="ad-tabs" aria-label="Merchant sections">
              {TABS.map((name) => (
                <button
                  key={name}
                  type="button"
                  className={name === tab ? "ad-tab ad-tab--active" : "ad-tab"}
                  aria-current={name === tab ? "page" : undefined}
                  onClick={() => setTab(name)}
                >
                  {name}
                </button>
              ))}
            </nav>

            {tab === "Overview" ? (
              <Card title="Business information">
                <dl className="ad-defs ad-defs--two">
                  <Def label="Legal name" value={m.legalName} />
                  <Def label="Trading name" value={m.tradingName} />
                  <Def label="RC number" value={m.rcNumber} />
                  <Def label="TIN" value={m.tin} />
                  <Def label="Type" value={m.businessType} />
                  <Def label="Industry" value={m.industry} />
                  <Def label="Country" value={m.country} />
                  <Def label="Website" value={m.website} />
                  <Def label="Support email" value={m.supportEmail} />
                  <Def label="Support phone" value={m.supportPhone} />
                  <Def label="Approved" value={m.approvedAt ? new Date(m.approvedAt).toLocaleString() : null} />
                  <Def label="Created" value={m.createdAt ? new Date(m.createdAt).toLocaleString() : null} />
                </dl>
              </Card>
            ) : null}

            {tab === "Users" ? (
              <Card title="Team" pad="flush">
                <Table
                  caption="Merchant users"
                  density="compact"
                  rows={data.users}
                  rowKey={(row) => row.id}
                  rowMuted={(row) => row.status === "disabled"}
                  columns={[
                    { key: "email", header: "Email", cell: (row) => row.email },
                    { key: "name", header: "Name", cell: (row) => row.fullName },
                    { key: "role", header: "Role", cell: (row) => <Badge tone="neutral">{row.role}</Badge> },
                    { key: "status", header: "Status", cell: (row) => <StatusBadge status={row.status} /> },
                    {
                      key: "mfa",
                      header: "2FA",
                      cell: (row) =>
                        row.mfaEnrolled ? (
                          <Badge tone="success">Enrolled</Badge>
                        ) : (
                          <Badge tone="warning">Not enrolled</Badge>
                        ),
                      hideOnMobile: true,
                    },
                    {
                      key: "last",
                      header: "Last sign-in",
                      cell: (row) => (row.lastLoginAt ? new Date(row.lastLoginAt).toLocaleString() : "never"),
                      hideOnMobile: true,
                    },
                  ]}
                />
              </Card>
            ) : null}

            {tab === "Verification" ? (
              <div className="pp-stack">
                <Card title="Directors" pad="flush">
                  <RawTable
                    caption="Directors"
                    rows={data.verification.directors}
                    empty="No directors recorded."
                  />
                  <p className="ad-pad ad-muted">
                    Identity numbers appear as the last four digits only. The full values are
                    encrypted and the database role serving this page cannot read them.
                  </p>
                </Card>
                <Card title="Documents" pad="flush">
                  <RawTable
                    caption="KYB documents"
                    rows={data.verification.documents}
                    empty="No documents uploaded."
                  />
                </Card>
              </div>
            ) : null}

            {tab === "Money" ? (
              <div className="pp-stack">
                <Card
                  title="Balance"
                  description="Derived from the ledger, exactly as the merchant's own dashboard derives it. There is no stored balance column."
                >
                  {data.money.balances.filter(Boolean).length === 0 ? (
                    <p className="ad-muted">No ledger entries in this environment.</p>
                  ) : (
                    <div className="ad-inline-stats">
                      {data.money.balances
                        .filter((amount): amount is ApiMoney => amount !== null)
                        .map((amount) => (
                          <Money
                            key={amount.currency}
                            minor={amount.minor}
                            currency={amount.currency}
                            size="lg"
                          />
                        ))}
                    </div>
                  )}
                </Card>

                <Card title="Transactions by status" pad="flush">
                  <Table
                    caption="Volume by transaction status"
                    density="compact"
                    rows={data.money.volumeByStatus}
                    rowKey={(row, index) => `${row.status}-${index}`}
                    columns={[
                      { key: "status", header: "Status", cell: (row) => <StatusBadge status={row.status} /> },
                      { key: "count", header: "Count", align: "end", cell: (row) => row.count },
                      {
                        key: "gross",
                        header: "Gross",
                        align: "end",
                        cell: (row) =>
                          row.gross ? <Money minor={row.gross.minor} currency={row.gross.currency} /> : "—",
                      },
                      {
                        key: "net",
                        header: "Net",
                        align: "end",
                        cell: (row) =>
                          row.net ? <Money minor={row.net.minor} currency={row.net.currency} /> : "—",
                      },
                    ]}
                  />
                </Card>

                <Card title="Settlement state" pad="flush">
                  <Table
                    caption="Settlement state"
                    density="compact"
                    rows={data.money.settlementByStatus}
                    rowKey={(row, index) => `${row.status}-${index}`}
                    columns={[
                      { key: "status", header: "Status", cell: (row) => <StatusBadge status={row.status} /> },
                      { key: "count", header: "Count", align: "end", cell: (row) => row.count },
                      {
                        key: "amount",
                        header: "Amount",
                        align: "end",
                        cell: (row) =>
                          row.amount ? <Money minor={row.amount.minor} currency={row.amount.currency} /> : "—",
                      },
                    ]}
                  />
                </Card>
              </div>
            ) : null}

            {tab === "Provider" ? (
              <div className="pp-stack">
                <Card title="Provider accounts" pad="flush">
                  <RawTable
                    caption="Provider accounts"
                    rows={data.provider.accounts}
                    empty="No provider account is linked."
                  />
                </Card>
                <Card title="Virtual accounts" pad="flush">
                  <RawTable
                    caption="Virtual accounts"
                    rows={data.provider.virtualAccounts}
                    empty="No virtual accounts issued."
                  />
                </Card>
              </div>
            ) : null}

            {tab === "API & webhooks" ? (
              <div className="pp-stack">
                <Card title="API keys" pad="flush">
                  <Table
                    caption="API keys"
                    density="compact"
                    rows={data.api.keys}
                    rowKey={(row) => row.id}
                    rowMuted={(row) => row.revokedAt !== null}
                    columns={[
                      {
                        key: "key",
                        header: "Key",
                        // Last four characters only. The hash the key is looked up by is
                        // revoked from this database role, so the secret is unobtainable
                        // here by construction rather than by omission.
                        cell: (row) => <code>••••{row.last4}</code>,
                      },
                      { key: "env", header: "Environment", cell: (row) => row.environment },
                      { key: "type", header: "Type", cell: (row) => row.keyType, hideOnMobile: true },
                      { key: "label", header: "Label", cell: (row) => row.label ?? "—", hideOnMobile: true },
                      {
                        key: "used",
                        header: "Last used",
                        cell: (row) => (row.lastUsedAt ? new Date(row.lastUsedAt).toLocaleString() : "never"),
                        hideOnMobile: true,
                      },
                      {
                        key: "state",
                        header: "State",
                        cell: (row) =>
                          row.revokedAt ? <Badge tone="danger">Revoked</Badge> : <Badge tone="success">Active</Badge>,
                      },
                    ]}
                  />
                </Card>

                <Card title="Webhook endpoints" pad="flush">
                  <Table
                    caption="Webhook endpoints"
                    density="compact"
                    rows={data.webhooks.endpoints}
                    rowKey={(row) => row.id}
                    rowMuted={(row) => !row.isActive}
                    columns={[
                      { key: "url", header: "URL", cell: (row) => <code className="ad-truncate">{row.url}</code> },
                      {
                        key: "secret",
                        header: "Secret",
                        // Enough to confirm WHICH secret the merchant holds, without
                        // disclosing it.
                        cell: (row) => <code>whsec_••••{row.secretLast4}</code>,
                        hideOnMobile: true,
                      },
                      {
                        key: "failures",
                        header: "Consecutive failures",
                        align: "end",
                        cell: (row) =>
                          row.consecutiveFailures > 0 ? (
                            <Badge tone="warning">{row.consecutiveFailures}</Badge>
                          ) : (
                            0
                          ),
                      },
                      {
                        key: "state",
                        header: "State",
                        cell: (row) =>
                          row.isActive ? (
                            <Badge tone="success">Active</Badge>
                          ) : (
                            <Badge tone="danger">{row.disabledReason ?? "Disabled"}</Badge>
                          ),
                      },
                    ]}
                  />
                </Card>
              </div>
            ) : null}

            {tab === "Risk" ? (
              <div className="pp-stack">
                <Card title="Open exceptions">
                  {Object.keys(data.risk.openExceptionsByKind).length === 0 ? (
                    <p className="ad-muted">No open discrepancies for this merchant.</p>
                  ) : (
                    <dl className="ad-defs">
                      {Object.entries(data.risk.openExceptionsByKind).map(([kind, count]) => (
                        <div key={kind}>
                          <dt>{kind.replace(/_/g, " ")}</dt>
                          <dd>{count}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </Card>
                <Card title="Compliance events" pad="flush">
                  <RawTable
                    caption="Compliance events"
                    rows={data.risk.complianceEvents}
                    empty="No compliance events recorded."
                  />
                </Card>
                <Card title="Fee rules" pad="flush">
                  <RawTable
                    caption="Fee rules"
                    rows={data.fees.rules}
                    empty="No merchant-specific fee rules. The platform default applies."
                  />
                </Card>
              </div>
            ) : null}

            {tab === "Activity" ? (
              <Card title="Audit activity" description="Privileged actions concerning this merchant." pad="flush">
                <Table
                  caption="Audit activity"
                  density="compact"
                  rows={data.audit}
                  rowKey={(row, index) => `${row.at ?? index}-${index}`}
                  columns={[
                    {
                      key: "at",
                      header: "When",
                      cell: (row) => (row.at ? new Date(row.at).toLocaleString() : "—"),
                    },
                    { key: "action", header: "Action", cell: (row) => <code>{row.action}</code> },
                    {
                      key: "actor",
                      header: "Actor",
                      cell: (row) => row.actorLabel ?? row.actorType,
                      hideOnMobile: true,
                    },
                  ]}
                />
              </Card>
            ) : null}

            <ConfirmDialog
              open={pending !== null}
              onCancel={() => {
                setPending(null);
                mutation.reset();
              }}
              onConfirm={() => void perform()}
              destructive={pending === "suspend"}
              busy={mutation.state.status === "running"}
              confirmLabel={
                pending === "suspend"
                  ? "Suspend this merchant"
                  : pending === "restore"
                    ? "Lift the suspension"
                    : pending === "enable_live"
                      ? "Enable live access"
                      : pending === "risk_tier"
                        ? "Change risk tier"
                        : "Record decision"
              }
              title={
                pending === "suspend"
                  ? `Suspend ${m.legalName}?`
                  : pending === "restore"
                    ? `Lift the suspension on ${m.legalName}?`
                    : pending === "enable_live"
                      ? `Enable live access for ${m.legalName}?`
                      : pending === "risk_tier"
                        ? `Change the risk tier for ${m.legalName}?`
                        : `Record a verification decision for ${m.legalName}?`
              }
              body={
                <div className="pp-stack">
                  {/* Names the consequence, specifically. "Are you sure?" tells an
                      operator nothing they did not already know. */}
                  {pending === "suspend" ? (
                    <p>
                      Live access will be switched off and every dashboard session for this
                      merchant will be ended immediately. Their production API keys will stop
                      authenticating.
                    </p>
                  ) : null}
                  {pending === "restore" ? (
                    <p>
                      The merchant returns to approved. Live access stays <strong>off</strong>{" "}
                      and must be enabled separately.
                    </p>
                  ) : null}
                  {pending === "enable_live" ? (
                    <p>This merchant will be able to collect real money immediately.</p>
                  ) : null}

                  {pending === "risk_tier" ? (
                    <label className="ad-filter">
                      <span>New risk tier</span>
                      <select value={riskTier} onChange={(event) => setRiskTier(event.target.value)}>
                        <option value="low">Low</option>
                        <option value="standard">Standard</option>
                        <option value="elevated">Elevated</option>
                        <option value="high">High</option>
                      </select>
                    </label>
                  ) : null}

                  {pending === "verification" ? (
                    <label className="ad-filter">
                      <span>Decision</span>
                      <select
                        value={decision}
                        onChange={(event) =>
                          setDecision(event.target.value as typeof decision)
                        }
                      >
                        <option value="approved">Approve</option>
                        <option value="more_info_required">Request more information</option>
                        <option value="rejected">Reject</option>
                      </select>
                    </label>
                  ) : null}

                  <TextField
                    label={pending === "verification" ? "Note" : "Reason"}
                    value={reason}
                    required
                    hint="At least 10 characters. Written to the audit trail and reviewable later."
                    onChange={(event) => setReason(event.target.value)}
                  />

                  {mutation.state.status === "failed" ? (
                    <ActionError message={mutation.state.message} blocker={mutation.state.blocker} />
                  ) : null}
                </div>
              }
            />
          </div>
        );
      }}
    </ResourceView>
  );
}

function Def({ label, value }: { readonly label: string; readonly value: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value === null || value === undefined || value === "" ? <span className="ad-muted">—</span> : value}</dd>
    </div>
  );
}

/**
 * A table for sections whose columns come straight from the API.
 *
 * Used for provider accounts, KYB documents and fee rules: shapes that are wide,
 * provider-specific and read rarely. Hand-writing a column set for each would be more code
 * to drift out of date than value delivered, and this way a field the backend adds appears
 * immediately rather than being silently dropped.
 */
function RawTable({
  caption,
  rows,
  empty,
}: {
  readonly caption: string;
  readonly rows: readonly Record<string, unknown>[];
  readonly empty: string;
}) {
  if (rows.length === 0) return <p className="ad-pad ad-muted">{empty}</p>;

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
