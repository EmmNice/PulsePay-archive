/**
 * Currencies and capabilities, customers, staff, the audit log.
 *
 * THE CONFIGURATION SCREEN IS THE ONE THAT MATTERS MOST HERE.
 *
 * The requirement is explicit: an admin must not be able to enable a currency simply
 * because a toggle exists. So the button is DISABLED when the backend says it cannot be
 * enabled, and the reason is printed next to it — the API returns an `enablement` object
 * with `canEnable` and a `reason`, computed from whether a confirmed provider capability
 * exists. The console does not decide this and does not guess it; it renders the backend's
 * answer, and the backend refuses the write independently if the console is wrong.
 */
import { useCallback, useState } from "react";
import { Badge, Button, type Column, ConfirmDialog, TextField, useToast } from "@workspace/collect-ui";
import { Link } from "wouter";
import { useSession } from "../lib/session.js";
import { useMutation, useResource } from "../lib/useResource.js";
import { ActionError, BlockedNote, ResourceView } from "../components/PageState.js";
import { DataTable, FilterSearch, FilterSelect } from "../components/DataTable.js";

// ---------------------------------------------------------------------------
// Currencies and capabilities
// ---------------------------------------------------------------------------

interface CurrencyRow {
  readonly currency: string;
  readonly exponent: number;
  readonly enabled: boolean;
  readonly notes: string | null;
  readonly providerCapabilities: {
    readonly declared: number;
    readonly enabled: number;
    readonly confirmed: number;
  };
  readonly enablement: {
    readonly canEnable: boolean;
    readonly canDisable: boolean;
    readonly reason: string | null;
    readonly blocked?: string;
  };
  readonly transactionCount: number;
}

interface CurrencyData {
  readonly environment: string;
  readonly currencies: readonly CurrencyRow[];
}

interface CapabilityData {
  readonly environment: string;
  readonly paymentMethods: readonly { readonly code: string; readonly display_name: string }[];
  readonly adapter: {
    readonly provider: string;
    readonly technicalCapabilities: readonly string[];
    readonly note: string;
  };
  readonly capabilities: readonly {
    readonly currency: string;
    readonly paymentMethod: string;
    readonly enabled: boolean;
    readonly currencyEnabled: boolean;
    readonly confirmedAt: string | null;
    readonly confirmedSource: string | null;
    readonly effective: boolean;
  }[];
  readonly blocked?: string;
  readonly detail?: string;
}

export function Configuration() {
  const { canRender } = useSession();
  const toast = useToast();
  const mutation = useMutation();
  const [refresh, setRefresh] = useState(0);
  const [target, setTarget] = useState<CurrencyRow | null>(null);
  const [reason, setReason] = useState("");

  const currencies = useResource<CurrencyData>("/v1/admin/config/currencies", { _r: refresh });
  const capabilities = useResource<CapabilityData>("/v1/admin/config/capabilities", { _r: refresh });

  const canWrite = canRender("admin:config:write");

  const toggle = useCallback(async () => {
    if (!target) return;
    const result = await mutation.run<{ changed: boolean; detail?: string }>(
      `/v1/admin/config/currencies/${target.currency}`,
      { enabled: !target.enabled, reason },
    );
    if (result) {
      toast.show(result.changed ? "success" : "info", result.detail ?? "Done.");
      setTarget(null);
      setReason("");
      setRefresh((value) => value + 1);
    }
  }, [target, reason, mutation, toast]);

  return (
    <div className="pp-stack">
      {mutation.state.status === "failed" ? (
        <ActionError message={mutation.state.message} blocker={mutation.state.blocker} />
      ) : null}

      <ResourceView state={currencies.state} reload={currencies.reload}>
        {(data) => (
          <section className="pp-card">
            <header className="pp-card__header">
              <h3 className="pp-card__title">Currencies</h3>
              <p className="pp-card__description">
                Enabling a currency requires a confirmed provider capability. Existing records in
                a disabled currency stay readable — every money column references this table.
              </p>
            </header>
            <div className="pp-card__body">
              <table className="pp-table pp-table--compact">
                <caption className="pp-sr-only">Currency configuration</caption>
                <thead>
                  <tr>
                    <th>Currency</th>
                    <th>State</th>
                    <th>Confirmed capabilities</th>
                    <th>Transactions</th>
                    <th>Notes</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.currencies.map((row) => (
                    <tr key={row.currency}>
                      <td>
                        <strong>{row.currency}</strong>
                      </td>
                      <td>
                        {row.enabled ? (
                          <Badge tone="success">enabled</Badge>
                        ) : (
                          <Badge tone="neutral">disabled</Badge>
                        )}
                      </td>
                      <td>{row.providerCapabilities.confirmed}</td>
                      <td>{row.transactionCount}</td>
                      <td className="ad-truncate">{row.notes ?? "—"}</td>
                      <td>
                        {canWrite ? (
                          <div className="ad-cell-stack">
                            <Button
                              size="sm"
                              variant={row.enabled ? "secondary" : "primary"}
                              // Disabled when the BACKEND says it cannot be enabled. The
                              // reason is shown beneath, so the control explains itself
                              // rather than failing when pressed.
                              disabled={row.enabled ? !row.enablement.canDisable : !row.enablement.canEnable}
                              onClick={() => setTarget(row)}
                            >
                              {row.enabled ? "Disable" : "Enable"}
                            </Button>
                            {!row.enabled && !row.enablement.canEnable && row.enablement.reason ? (
                              <span className="ad-muted">
                                {row.enablement.reason}
                                {row.enablement.blocked ? ` (${row.enablement.blocked})` : ""}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </ResourceView>

      <ResourceView state={capabilities.state} reload={capabilities.reload}>
        {(data) => (
          <div className="pp-stack">
            <section className="pp-card">
              <header className="pp-card__header">
                <h3 className="pp-card__title">Adapter capabilities</h3>
                <p className="pp-card__description">{data.adapter.note}</p>
              </header>
              <div className="pp-card__body">
                {data.adapter.technicalCapabilities.length === 0 ? (
                  <p className="ad-muted">
                    The adapter declares no capabilities, which means credentials are not
                    configured. No capability can be enabled in this state.
                  </p>
                ) : (
                  <span className="ad-chips">
                    {data.adapter.technicalCapabilities.map((capability) => (
                      <Badge key={capability} tone="neutral">
                        {capability}
                      </Badge>
                    ))}
                  </span>
                )}
              </div>
            </section>

            <section className="pp-card">
              <header className="pp-card__header">
                <h3 className="pp-card__title">Provider capabilities</h3>
                <p className="pp-card__description">
                  An absent row means the method is not offered. That is the default, and it is
                  why this table is empty until a capability is confirmed in writing.
                </p>
              </header>
              <div className="pp-card__body">
                {data.blocked ? (
                  <BlockedNote blocker={data.blocked}>
                    <p>{data.detail}</p>
                  </BlockedNote>
                ) : (
                  <table className="pp-table pp-table--compact">
                    <caption className="pp-sr-only">Provider capabilities</caption>
                    <thead>
                      <tr>
                        <th>Currency</th>
                        <th>Method</th>
                        <th>Capability</th>
                        <th>Currency enabled</th>
                        <th>Effective</th>
                        <th>Confirmed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.capabilities.map((row) => (
                        <tr key={`${row.currency}-${row.paymentMethod}`}>
                          <td>{row.currency}</td>
                          <td>{row.paymentMethod}</td>
                          <td>
                            {row.enabled ? <Badge tone="success">enabled</Badge> : <Badge tone="neutral">disabled</Badge>}
                          </td>
                          <td>{row.currencyEnabled ? "yes" : "no"}</td>
                          <td>
                            {/* Both must hold. Showing them separately is what lets an
                                operator see WHICH one is blocking collection. */}
                            {row.effective ? <Badge tone="success">yes</Badge> : <Badge tone="warning">no</Badge>}
                          </td>
                          <td className="ad-truncate">
                            {row.confirmedSource ?? <span className="ad-muted">unconfirmed</span>}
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

      <ConfirmDialog
        open={target !== null}
        onCancel={() => {
          setTarget(null);
          mutation.reset();
        }}
        onConfirm={() => void toggle()}
        busy={mutation.state.status === "running"}
        destructive={target?.enabled === true}
        confirmLabel={target?.enabled ? `Disable ${target.currency}` : `Enable ${target?.currency ?? ""}`}
        title={target?.enabled ? `Disable ${target.currency}?` : `Enable ${target?.currency ?? ""}?`}
        body={
          <div className="pp-stack">
            {target?.enabled ? (
              <p>
                New collections in {target.currency} will be refused. Existing records remain
                readable and unchanged.
              </p>
            ) : (
              <p>
                Merchants will be able to collect in {target?.currency}, subject to an enabled
                capability for the specific payment method.
              </p>
            )}
            <TextField
              label="Reason"
              value={reason}
              required
              hint="At least 10 characters. Stored on the currency record and in the audit trail."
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
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

interface CustomerRow {
  readonly id: string;
  readonly email: string | null;
  readonly name: string | null;
  readonly phone: string | null;
  readonly merchant: { readonly id: string; readonly legalName: string };
  readonly paymentCount: number;
  readonly lastTransactionAt: string | null;
}

export function Customers() {
  const [search, setSearch] = useState("");
  const [merchantId, setMerchantId] = useState("");

  const columns: readonly Column<CustomerRow>[] = [
    { key: "email", header: "Email", cell: (row) => row.email ?? <span className="ad-muted">—</span> },
    { key: "name", header: "Name", cell: (row) => row.name ?? <span className="ad-muted">—</span> },
    { key: "phone", header: "Phone", cell: (row) => row.phone ?? "—", hideOnMobile: true },
    {
      key: "merchant",
      header: "Merchant",
      cell: (row) => <Link href={`/merchants/${row.merchant.id}`}>{row.merchant.legalName}</Link>,
    },
    { key: "payments", header: "Payments", align: "end", cell: (row) => row.paymentCount },
    {
      key: "last",
      header: "Last transaction",
      cell: (row) => (row.lastTransactionAt ? new Date(row.lastTransactionAt).toLocaleString() : "—"),
      hideOnMobile: true,
    },
  ];

  return (
    <DataTable<CustomerRow>
      endpoint="/v1/admin/customers"
      caption="Customers"
      title="Customers"
      description="Payers, for support investigation. A customer row holds email, name and phone only — no address, no date of birth, no card data."
      columns={columns}
      rowKey={(row) => row.id}
      filters={{ q: search, merchantId }}
      emptyTitle="No customers match"
      controls={
        <>
          <FilterSearch label="Search" value={search} onChange={setSearch} placeholder="Email, name or phone" />
          <FilterSearch label="Merchant id" value={merchantId} onChange={setMerchantId} placeholder="biz_…" />
        </>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

interface StaffData {
  readonly staff: readonly {
    readonly id: string;
    readonly email: string;
    readonly fullName: string;
    readonly role: string;
    readonly status: string;
    readonly mfaEnrolled: boolean;
    readonly lastLoginAt: string | null;
    readonly failedLoginCount: number;
    readonly lockedUntil: string | null;
    readonly disabledReason: string | null;
  }[];
}

export function Staff() {
  const { state, reload } = useResource<StaffData>("/v1/admin/staff");

  return (
    <ResourceView state={state} reload={reload}>
      {(data) => (
        <section className="pp-card">
          <header className="pp-card__header">
            <h3 className="pp-card__title">Platform staff</h3>
            <p className="pp-card__description">
              Accounts that can reach this console. A staff member with no second factor holds no
              permissions at all until they enrol. New accounts are created with the{" "}
              <code>staff:create</code> command.
            </p>
          </header>
          <div className="pp-card__body">
            <table className="pp-table pp-table--compact">
              <caption className="pp-sr-only">Platform staff</caption>
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Name</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Second factor</th>
                  <th>Last sign-in</th>
                </tr>
              </thead>
              <tbody>
                {data.staff.map((member) => (
                  <tr key={member.id} className={member.status === "disabled" ? "pp-table__row--muted" : undefined}>
                    <td>{member.email}</td>
                    <td>{member.fullName}</td>
                    <td>
                      <Badge tone={member.role === "super_admin" ? "warning" : "neutral"}>{member.role}</Badge>
                    </td>
                    <td>
                      {member.status === "active" ? (
                        <Badge tone="success">active</Badge>
                      ) : (
                        <Badge tone="danger">{member.disabledReason ?? member.status}</Badge>
                      )}
                      {member.lockedUntil ? <Badge tone="warning">locked</Badge> : null}
                    </td>
                    <td>
                      {member.mfaEnrolled ? (
                        <Badge tone="success">enrolled</Badge>
                      ) : (
                        <Badge tone="warning">not enrolled</Badge>
                      )}
                    </td>
                    <td>{member.lastLoginAt ? new Date(member.lastLoginAt).toLocaleString() : "never"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </ResourceView>
  );
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

interface AuditRow {
  readonly at: string | null;
  readonly action: string;
  readonly actor: { readonly type: string; readonly id: string | null; readonly label: string | null };
  readonly target: { readonly type: string | null; readonly id: string | null };
  readonly merchant: { readonly id: string; readonly legalName: string } | null;
  readonly environment: string | null;
  readonly before: unknown;
  readonly after: unknown;
  readonly correlationId: string | null;
}

export function AuditLog() {
  const [action, setAction] = useState("");
  const [actorType, setActorType] = useState("");
  const [merchantId, setMerchantId] = useState("");

  const columns: readonly Column<AuditRow>[] = [
    {
      key: "at",
      header: "When",
      cell: (row) => (row.at ? new Date(row.at).toLocaleString() : "—"),
    },
    { key: "action", header: "Action", cell: (row) => <code>{row.action}</code> },
    {
      key: "actor",
      header: "Actor",
      cell: (row) => (
        <div className="ad-cell-stack">
          <Badge tone={row.actor.type === "platform_staff" ? "warning" : "neutral"}>{row.actor.type}</Badge>
          <span className="ad-muted ad-truncate">{row.actor.label ?? row.actor.id ?? "—"}</span>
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
          // A null merchant is a platform-wide action, not missing data — a staff login or
          // a currency change concerns no single merchant.
          <span className="ad-muted">platform</span>
        ),
    },
    {
      key: "target",
      header: "Target",
      cell: (row) => (
        <span className="ad-muted ad-truncate">
          {row.target.type ? `${row.target.type} ${row.target.id ?? ""}` : "—"}
        </span>
      ),
      hideOnMobile: true,
    },
    {
      key: "change",
      header: "Change",
      cell: (row) =>
        row.after ? (
          // Already redacted at write time: any value under a sensitive key was replaced
          // before the row was stored.
          <code className="ad-truncate">{JSON.stringify(row.after)}</code>
        ) : (
          "—"
        ),
      hideOnMobile: true,
    },
    {
      key: "correlation",
      header: "Correlation",
      cell: (row) => <code className="ad-truncate">{row.correlationId ?? "—"}</code>,
      hideOnMobile: true,
    },
  ];

  return (
    <DataTable<AuditRow>
      endpoint="/v1/admin/audit"
      caption="Audit log"
      title="Audit log"
      description="Every privileged action. UPDATE and DELETE are revoked from every application database role, so this history cannot be altered by application code."
      columns={columns}
      rowKey={(row, index) => `${row.at ?? ""}-${index}`}
      filters={{ action, actorType, merchantId }}
      emptyTitle="No audit entries match"
      controls={
        <>
          <FilterSearch label="Action" value={action} onChange={setAction} placeholder="e.g. business.suspended" />
          <FilterSearch label="Merchant id" value={merchantId} onChange={setMerchantId} placeholder="biz_…" />
          <FilterSelect
            label="Actor"
            value={actorType}
            onChange={setActorType}
            options={[
              { value: "platform_staff", label: "Platform staff" },
              { value: "business_user", label: "Merchant user" },
              { value: "api_key", label: "API key" },
              { value: "system", label: "System" },
            ]}
          />
        </>
      }
    />
  );
}
