/**
 * The exception queues: discrepancies, unattributed money, compliance events.
 *
 * These are the screens the console exists for. Every row is real money that does not add
 * up, and each one is closed by an operator recording a conclusion — never by editing a
 * figure. The resolve dialog says so on its face, because an operator reaching for it under
 * pressure should not have to remember.
 *
 * DEFAULTING TO `open` IS THE WHOLE DESIGN
 *
 * A queue that defaulted to "everything" would bury the twelve things needing attention
 * under ten thousand resolved ones. The state filter exists, and starts at open.
 */
import { type ReactNode, useCallback, useState } from "react";
import {
  Badge,
  Button,
  type Column,
  ConfirmDialog,
  Money,
  TextField,
  useToast,
} from "@workspace/collect-ui";
import { Link } from "wouter";
import type { ApiMoney } from "../lib/api.js";
import { useSession } from "../lib/session.js";
import { useMutation } from "../lib/useResource.js";
import { ActionError } from "../components/PageState.js";
import { DataTable, FilterSearch, FilterSelect } from "../components/DataTable.js";

const STATE_OPTIONS = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
  { value: "returned", label: "Returned" },
  { value: "written_off", label: "Written off" },
];

/**
 * The shared resolution dialog.
 *
 * `open` is deliberately absent from the outcomes: reopening a resolved exception is not a
 * supported action, and offering it would invite an operator to erase a colleague's
 * conclusion.
 */
function ResolveDialog({
  open,
  subject,
  onCancel,
  onConfirm,
  busy,
  error,
  extra,
}: {
  readonly open: boolean;
  readonly subject: string;
  readonly onCancel: () => void;
  readonly onConfirm: (state: string, note: string) => void;
  readonly busy: boolean;
  readonly error: { readonly message: string; readonly blocker: string | null } | null;
  readonly extra?: ReactNode;
}) {
  const [state, setState] = useState("resolved");
  const [note, setNote] = useState("");

  return (
    <ConfirmDialog
      open={open}
      onCancel={onCancel}
      onConfirm={() => onConfirm(state, note)}
      busy={busy}
      confirmLabel="Record this conclusion"
      title={`Resolve ${subject}`}
      body={
        <div className="pp-stack">
          <p>
            This records what you concluded. It does <strong>not</strong> change any amount,
            fee or balance — a correction to the ledger is a compensating entry, which is a
            finance workflow rather than a text box.
          </p>

          <label className="ad-filter">
            <span>Outcome</span>
            <select value={state} onChange={(event) => setState(event.target.value)}>
              <option value="resolved">Resolved — explained and closed</option>
              <option value="returned">Returned — money sent back</option>
              <option value="written_off">Written off — not recoverable</option>
            </select>
          </label>

          {extra}

          <TextField
            label="What did you find?"
            value={note}
            required
            hint="At least 10 characters. Stored on the record and in the audit trail."
            onChange={(event) => setNote(event.target.value)}
          />

          {error ? <ActionError message={error.message} blocker={error.blocker} /> : null}
        </div>
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Discrepancies
// ---------------------------------------------------------------------------

interface DiscrepancyRow {
  readonly id: string;
  readonly kind: string;
  readonly expected: ApiMoney | null;
  readonly actual: ApiMoney | null;
  readonly delta: ApiMoney | null;
  readonly detail: string;
  readonly state: string;
  readonly resolutionNote: string | null;
  readonly resolvedBy: string | null;
  readonly createdAt: string | null;
  readonly merchant: { readonly id: string; readonly legalName: string };
  readonly transaction: { readonly id: string; readonly status: string } | null;
}

export function Discrepancies() {
  const { canRender } = useSession();
  const toast = useToast();
  const mutation = useMutation();
  const [state, setState] = useState("open");
  const [merchantId, setMerchantId] = useState("");
  const [target, setTarget] = useState<DiscrepancyRow | null>(null);
  const [refresh, setRefresh] = useState(0);

  const canResolve = canRender("admin:reconciliation:write");

  const resolve = useCallback(
    async (outcome: string, note: string) => {
      if (!target) return;
      const result = await mutation.run<{ changed: boolean; detail?: string }>(
        `/v1/admin/reconciliation/discrepancies/${target.id}/resolve`,
        { state: outcome, note },
      );
      if (result) {
        toast.show(result.changed ? "success" : "info", result.detail ?? "Recorded.");
        setTarget(null);
        setRefresh((value) => value + 1);
      }
    },
    [target, mutation, toast],
  );

  const columns: readonly Column<DiscrepancyRow>[] = [
    { key: "kind", header: "Kind", cell: (row) => <Badge tone="warning">{row.kind.replace(/_/g, " ")}</Badge> },
    {
      key: "merchant",
      header: "Merchant",
      cell: (row) => <Link href={`/merchants/${row.merchant.id}`}>{row.merchant.legalName}</Link>,
    },
    {
      key: "expected",
      header: "Expected",
      align: "end",
      cell: (row) => (row.expected ? <Money minor={row.expected.minor} currency={row.expected.currency} /> : "—"),
    },
    {
      key: "actual",
      header: "Actual",
      align: "end",
      cell: (row) => (row.actual ? <Money minor={row.actual.minor} currency={row.actual.currency} /> : "—"),
    },
    {
      key: "delta",
      header: "Delta",
      align: "end",
      // The sign is the diagnostic: negative means the payer sent less than quoted.
      cell: (row) =>
        row.delta ? (
          <Money minor={row.delta.minor} currency={row.delta.currency} tone="directional" signed />
        ) : (
          "—"
        ),
    },
    { key: "detail", header: "Detail", cell: (row) => <span className="ad-truncate">{row.detail}</span>, hideOnMobile: true },
    {
      key: "transaction",
      header: "Transaction",
      cell: (row) =>
        row.transaction ? <Link href={`/transactions/${row.transaction.id}`}>trace</Link> : "—",
      hideOnMobile: true,
    },
    {
      key: "actions",
      header: "",
      cell: (row) =>
        canResolve && row.state === "open" ? (
          <Button size="sm" variant="secondary" onClick={() => setTarget(row)}>
            Resolve
          </Button>
        ) : row.state !== "open" ? (
          <span className="ad-muted">{row.state.replace(/_/g, " ")}</span>
        ) : null,
    },
  ];

  return (
    <>
      <DataTable<DiscrepancyRow>
        endpoint="/v1/admin/reconciliation/discrepancies"
        caption="Payment discrepancies"
        title="Discrepancies"
        description="Payments where our record and the provider's disagree. Resolving records a conclusion; it never edits an amount."
        columns={columns}
        rowKey={(row) => row.id}
        filters={{ state, merchantId }}
        refreshToken={refresh}
        emptyTitle={state === "open" ? "No open discrepancies" : "Nothing matches"}
        emptyDescription={
          state === "open" ? "Every payment reconciles. This is the state you want." : undefined
        }
        controls={
          <>
            <FilterSelect label="State" value={state} onChange={setState} options={STATE_OPTIONS} />
            <FilterSearch label="Merchant id" value={merchantId} onChange={setMerchantId} placeholder="biz_…" />
          </>
        }
      />
      <ResolveDialog
        open={target !== null}
        subject={target ? `${target.kind.replace(/_/g, " ")} for ${target.merchant.legalName}` : ""}
        onCancel={() => {
          setTarget(null);
          mutation.reset();
        }}
        onConfirm={(outcome, note) => void resolve(outcome, note)}
        busy={mutation.state.status === "running"}
        error={mutation.state.status === "failed" ? mutation.state : null}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Unattributed money
// ---------------------------------------------------------------------------

interface InflowRow {
  readonly id: string;
  readonly provider: string;
  readonly providerTransactionId: string | null;
  readonly destinationAccountNumber: string | null;
  readonly amount: ApiMoney | null;
  readonly reason: string;
  readonly state: string;
  readonly receivedAt: string | null;
  readonly resolvedMerchant: { readonly id: string; readonly legalName: string } | null;
}

export function Unattributed() {
  const { canRender } = useSession();
  const toast = useToast();
  const mutation = useMutation();
  const [state, setState] = useState("open");
  const [target, setTarget] = useState<InflowRow | null>(null);
  const [merchantId, setMerchantId] = useState("");
  const [refresh, setRefresh] = useState(0);

  const canResolve = canRender("admin:reconciliation:write");

  const resolve = useCallback(
    async (outcome: string, note: string) => {
      if (!target) return;
      const result = await mutation.run<{ changed: boolean; detail?: string }>(
        `/v1/admin/reconciliation/unattributed/${target.id}/resolve`,
        // The merchant is optional: recording who the money belonged to is a conclusion,
        // not a credit.
        { state: outcome, note, ...(merchantId ? { merchantId } : {}) },
      );
      if (result) {
        toast.show(result.changed ? "success" : "info", result.detail ?? "Recorded.");
        setTarget(null);
        setMerchantId("");
        setRefresh((value) => value + 1);
      }
    },
    [target, merchantId, mutation, toast],
  );

  const columns: readonly Column<InflowRow>[] = [
    {
      key: "amount",
      header: "Amount",
      align: "end",
      cell: (row) => (row.amount ? <Money minor={row.amount.minor} currency={row.amount.currency} /> : "—"),
    },
    {
      key: "destination",
      header: "Destination account",
      // The attribution key: a virtual account belongs to one merchant, so this is usually
      // how an inflow gets identified.
      cell: (row) => <code>{row.destinationAccountNumber ?? "—"}</code>,
    },
    { key: "reason", header: "Why unmatched", cell: (row) => <span className="ad-truncate">{row.reason}</span> },
    {
      key: "provider",
      header: "Provider ref",
      cell: (row) => <code className="ad-truncate">{row.providerTransactionId ?? "—"}</code>,
      hideOnMobile: true,
    },
    {
      key: "received",
      header: "Received",
      cell: (row) => (row.receivedAt ? new Date(row.receivedAt).toLocaleString() : "—"),
      hideOnMobile: true,
    },
    {
      key: "resolved",
      header: "Attributed to",
      cell: (row) =>
        row.resolvedMerchant ? (
          <Link href={`/merchants/${row.resolvedMerchant.id}`}>{row.resolvedMerchant.legalName}</Link>
        ) : (
          <span className="ad-muted">—</span>
        ),
      hideOnMobile: true,
    },
    {
      key: "actions",
      header: "",
      cell: (row) =>
        canResolve && row.state === "open" ? (
          <Button size="sm" variant="secondary" onClick={() => setTarget(row)}>
            Resolve
          </Button>
        ) : row.state !== "open" ? (
          <span className="ad-muted">{row.state.replace(/_/g, " ")}</span>
        ) : null,
    },
  ];

  return (
    <>
      <DataTable<InflowRow>
        endpoint="/v1/admin/reconciliation/unattributed"
        caption="Unattributed inflows"
        title="Unattributed money"
        description="Money that arrived and could not be matched to a payment. An open row here is real money awaiting an explanation."
        columns={columns}
        rowKey={(row) => row.id}
        filters={{ state }}
        refreshToken={refresh}
        emptyTitle={state === "open" ? "No unattributed money" : "Nothing matches"}
        emptyDescription={
          state === "open" ? "Every inflow was matched to a payment." : undefined
        }
        controls={<FilterSelect label="State" value={state} onChange={setState} options={STATE_OPTIONS} />}
      />
      <ResolveDialog
        open={target !== null}
        subject={target ? `this inflow` : ""}
        onCancel={() => {
          setTarget(null);
          setMerchantId("");
          mutation.reset();
        }}
        onConfirm={(outcome, note) => void resolve(outcome, note)}
        busy={mutation.state.status === "running"}
        error={mutation.state.status === "failed" ? mutation.state : null}
        extra={
          <TextField
            label="Merchant it belonged to (optional)"
            value={merchantId}
            placeholder="biz_…"
            hint="Recording this is attribution, not a credit. Crediting requires a verified provider transaction and a ledger posting."
            onChange={(event) => setMerchantId(event.target.value)}
          />
        }
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Compliance
// ---------------------------------------------------------------------------

interface ComplianceRow {
  readonly id: string;
  readonly eventType: string;
  readonly severity: string;
  readonly details: unknown;
  readonly resolvedAt: string | null;
  readonly createdAt: string | null;
  readonly merchant: { readonly id: string; readonly legalName: string } | null;
}

export function ComplianceEvents() {
  const [resolved, setResolved] = useState("");

  const columns: readonly Column<ComplianceRow>[] = [
    {
      key: "severity",
      header: "Severity",
      cell: (row) => (
        <Badge tone={row.severity === "critical" ? "danger" : row.severity === "warning" ? "warning" : "neutral"}>
          {row.severity}
        </Badge>
      ),
    },
    { key: "type", header: "Event", cell: (row) => <code>{row.eventType}</code> },
    {
      key: "merchant",
      header: "Merchant",
      cell: (row) =>
        row.merchant ? (
          <Link href={`/merchants/${row.merchant.id}`}>{row.merchant.legalName}</Link>
        ) : (
          <span className="ad-muted">platform</span>
        ),
    },
    {
      key: "details",
      header: "Details",
      cell: (row) => <code className="ad-truncate">{JSON.stringify(row.details)}</code>,
      hideOnMobile: true,
    },
    {
      key: "created",
      header: "Raised",
      cell: (row) => (row.createdAt ? new Date(row.createdAt).toLocaleString() : "—"),
      hideOnMobile: true,
    },
  ];

  return (
    <DataTable<ComplianceRow>
      endpoint="/v1/admin/compliance/events"
      caption="Compliance events"
      title="Compliance events"
      description="Risk and compliance signals. Unresolved by default."
      columns={columns}
      rowKey={(row) => row.id}
      filters={{ resolved }}
      emptyTitle="No unresolved compliance events"
      controls={
        <FilterSelect
          label="Show"
          value={resolved}
          onChange={setResolved}
          options={[{ value: "true", label: "Including resolved" }]}
        />
      }
    />
  );
}
