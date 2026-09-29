import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Circle,
  Clock,
  FileDown,
  HelpCircle,
  Loader2,
  RefreshCw,
  Scale,
  XCircle,
} from "lucide-react";

export interface TraceTimelineStep {
  stage: string;
  label: string;
  at: string | null;
  state: string;
  detail?: string;
}

export interface TraceAction {
  action: string;
  endpoint: string;
  method: string;
  note: string;
}

export interface BillExceptionRow {
  kind: string;
  transactionId: number;
  ledgerStatus: string;
  providerStatus: string | null;
  provider: string | null;
  providerReference: string | null;
  amount: string;
  createdAt: string | null;
  detail: string;
}

export interface BillReconciliationData {
  provider: string | null;
  providerReference: string | null;
  providerStatus: string | null;
  pulsepayStatus: string;
  meterToken: string | null;
  meterTokenAt: string | null;
  reconciliationStatus: string | null;
  reconciliationNote: string | null;
  lastRequeryAt: string | null;
  requeryAttempts: number;
  customerDebit: {
    amount: string;
    availableBalanceBefore: string | null;
    availableBalanceAfter: string | null;
  };
  providerCost: {
    totalCharged: string | null;
    netMargin: string | null;
    recordedAt: string | null;
    description: string | null;
  } | null;
  providerCostNote: string;
  refundLeg: {
    transactionId: number;
    amount: string;
    status: string;
    reference: string | null;
    createdAt: string | null;
  } | null;
  exceptions: BillExceptionRow[];
}

export interface TraceData {
  ledger: Record<string, any>;
  counterparties: { fromWallet: any; toWallet: any };
  /** The customer who owns the wallet this row moved. Sent by the server, never inferred here. */
  ownerUserId: string | null;
  idempotency: any[];
  providerAttribution?: {
    row: { rail: string; basis: string; confidence: string };
    reference: { rail: string; basis: string; confidence: string };
    conflict: string | null;
  };
  transfer: Record<string, any> | null;
  cardLeg: { withdrawal: any; cardTransaction: any } | null;
  billReconciliation: BillReconciliationData | null;
  webhooks: any[];
  queue: any[];
  cardWebhookEvents: any[];
  quarantine: any[];
  timeline: TraceTimelineStep[];
  availableActions: TraceAction[];
  evidenceGaps: Array<{ field: string; reason: string }>;
}

export const STAGE_LABELS: Record<string, string> = {
  initiated: "User Initiated",
  ledger: "Local Ledger Debited",
  provider_called: "9PSB Dispatch Evidence",
  webhook: "Webhook Received",
  settled: "Final Status Settlement",
};

export function stateAppearance(state: string): { Icon: typeof Circle; className: string; word: string } {
  switch (state) {
    case "done":
      return { Icon: CheckCircle2, className: "text-success", word: "Confirmed" };
    case "failed":
      return { Icon: XCircle, className: "text-destructive", word: "Failed" };
    case "pending":
      return { Icon: Clock, className: "text-warning", word: "Awaiting" };
    default:
      return { Icon: HelpCircle, className: "text-muted-foreground", word: "Unknown" };
  }
}

const LEDGER_FIELDS: Array<[label: string, key: string]> = [
  ["Internal status", "status"],
  ["Type", "type"],
  ["Direction", "direction"],
  ["Amount", "amount"],
  ["Fee", "fee"],
  ["Narration", "narration"],
  ["Internal reference", "walletTransactionReference"],
  ["Ledger correlation", "gatewayTransactionReference"],
  ["Created (UTC)", "createdAtUtc"],
  ["Created (WAT)", "createdAtWat"],
];

function ProviderAttributionPanel({
  attribution,
}: {
  attribution?: {
    row: { rail: string; basis: string; confidence: string };
    reference: { rail: string; basis: string; confidence: string };
    conflict: string | null;
  };
}) {
  if (!attribution) return null;

  const { row, reference, conflict } = attribution;

  const tone = (confidence: string) =>
    confidence === "proven"
      ? "text-foreground"
      : confidence === "declared"
        ? "text-warning"
        : "text-muted-foreground";

  const badge = (confidence: string) =>
    confidence === "proven"
      ? { label: "from stored data", cls: "bg-success/15 text-success" }
      : confidence === "declared"
        ? { label: "from this build's routing", cls: "bg-warning/15 text-warning" }
        : { label: "not established", cls: "bg-muted text-muted-foreground" };

  const rowBadge = badge(row.confidence);
  const refBadge = badge(reference.confidence);

  return (
    <div className="pt-3 border-t border-border/60 space-y-3" data-testid="panel-provider-attribution">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div>
          <p className="text-overline text-muted-foreground mb-1">
            Provider holding this movement
          </p>
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`text-sm font-semibold ${tone(row.confidence)}`}
              data-testid="text-attributed-rail"
            >
              {row.rail}
            </span>
            <span className={`text-micro px-1.5 py-0.5 rounded ${rowBadge.cls}`}>
              {rowBadge.label}
            </span>
          </div>
          <p className="text-caption text-muted-foreground mt-1 leading-relaxed">{row.basis}</p>
        </div>
        <div>
          <p className="text-overline text-muted-foreground mb-1">
            What the reference's format suggests
          </p>
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`text-sm font-semibold ${tone(reference.confidence)}`}>
              {reference.rail}
            </span>
            <span className={`text-micro px-1.5 py-0.5 rounded ${refBadge.cls}`}>
              {refBadge.label}
            </span>
          </div>
          <p className="text-caption text-muted-foreground mt-1 leading-relaxed">{reference.basis}</p>
        </div>
      </div>

      {}
      {conflict && (
        <div
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2"
          data-testid="warn-attribution-conflict"
        >
          <AlertTriangle className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
          <p className="text-xs text-destructive leading-relaxed">{conflict}</p>
        </div>
      )}
    </div>
  );
}

function Field({ label, value }: { label: string; value: unknown }) {
  const text =
    value === null || value === undefined || value === ""
      ? "—"
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  return (
    <div className="min-w-0">
      <p className="text-overline text-muted-foreground">{label}</p>
      <p className="text-sm font-medium break-words">{text}</p>
    </div>
  );
}

function Panel({
  title,
  subtitle,
  children,
  testId,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <section className="rounded-xl border border-border/60 bg-card p-4 space-y-3" data-testid={testId}>
      <div>
        <h3 className="text-sm font-bold">{title}</h3>
        {subtitle && <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>}
      </div>
      {children}
    </section>
  );
}

export default function TransactionTrace({
  txId,
  onBack,
  onDualControl,
}: {
  txId: number;
  onBack: () => void;
  onDualControl: (res: Response) => Promise<boolean>;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [reconcileAmount, setReconcileAmount] = useState("");
  const [reconcileNote, setReconcileNote] = useState("");
  const [showReconcile, setShowReconcile] = useState(false);

  const traceKey = `/api/admin/transactions/${txId}/trace`;
  const { data: trace, isLoading, error } = useQuery<TraceData>({ queryKey: [traceKey] });

  const requeryMut = useMutation({
    mutationFn: async (endpoint: string) => {
      const res = await apiRequest("POST", endpoint, {});
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Requery failed");
      return res.json();
    },
    onSuccess: (data: any) => {
      toast({ title: `Provider says: ${data?.outcome ?? "unknown"}`, description: data?.message });
      queryClient.invalidateQueries({ queryKey: [traceKey] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transfers/pending"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/refunds/pending"] });
    },
    onError: (e: any) => toast({ title: "Requery failed", description: e.message, variant: "destructive" }),
  });

  const approveRefundMut = useMutation({
    mutationFn: async (endpoint: string) => {
      const res = await apiRequest("POST", endpoint, {});
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Refund failed");
      return res.json();
    },
    onSuccess: (data: any) => {
      toast({ title: "Refund approved", description: data?.message });
      queryClient.invalidateQueries({ queryKey: [traceKey] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/refunds/pending"] });
    },
    onError: (e: any) => toast({ title: "Refund failed", description: e.message, variant: "destructive" }),
  });

  /*
   * Raises an adjustment for approval; it never applies one.
   *
   * This used to PATCH the balance endpoint, which applied the change immediately. That endpoint is
   * retired — it answers 410 — because one administrator should not be able to move money alone. The
   * screen now does what its button has always said: sends it for approval.
   *
   * `evidence` is derived from the transaction being traced rather than typed. That is the strongest
   * evidence available here and the hardest to fabricate: the adjustment is pinned to a specific
   * ledger row, which is also what drives the duplicate-refund guard at approval time.
   */
  const reconcileMut = useMutation({
    mutationFn: async ({ endpoint, amount, note }: { endpoint: string; amount: number; note: string }) => {
      const ownerUserId = trace?.ownerUserId;
      if (!ownerUserId) throw new Error("This transaction has no owning customer to adjust.");
      const res = await apiRequest("POST", endpoint, {
        userId: ownerUserId,
        amount,
        reason: note,
        evidence: `Transaction trace #${txId}`,
        sourceTransactionId: txId,
      });
      if (!res.ok && res.status !== 202) {
        throw new Error((await res.json().catch(() => ({}))).message || "Could not raise the adjustment");
      }
      return { awaitingApproval: true };
    },
    onSuccess: () => {
      setReconcileAmount("");
      setReconcileNote("");
      setShowReconcile(false);
      queryClient.invalidateQueries({ queryKey: [traceKey] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/balance-adjustments"] });
      toast({
        title: "Sent for approval",
        description:
          "A different Finance or Super Admin must approve it. Nothing has moved on the customer's " +
          "balance yet.",
      });
    },
    onError: (e: any) => toast({ title: "Not adjusted", description: e.message, variant: "destructive" }),
  });

  const actionFor = (name: string) => trace?.availableActions.find((a) => a.action === name);
  const requery = actionFor("requery_provider");
  const refund = actionFor("approve_refund");
  const reconcile = actionFor("force_reconcile");

  if (isLoading) {
    return (
      <div className="space-y-4" data-testid="admin-trace-loading">
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-24" />
        <Skeleton className="h-40" />
      </div>
    );
  }

  if (error || !trace) {
    return (
      <div className="space-y-4">
        <Button variant="ghost" size="sm" onClick={onBack} className="gap-1.5" data-testid="btn-trace-back">
          <ArrowLeft className="w-4 h-4" /> Back to transactions
        </Button>
        <div className="rounded-xl border border-border/60 bg-card p-8 text-center text-muted-foreground">
          <AlertTriangle className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <p className="text-sm">No trace available for transaction {txId}.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="admin-transaction-trace">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onBack} className="gap-1.5" data-testid="btn-trace-back">
          <ArrowLeft className="w-4 h-4" /> Back
        </Button>
        <div className="flex-1 min-w-0">
          <h2 className="text-base font-bold">Transaction trace #{txId}</h2>
          <p className="text-xs text-muted-foreground">
            Stored evidence only. Nothing on this screen moves money by itself.
          </p>
        </div>
      </div>

      {}
      <Panel
        title="Audit trail"
        subtitle="Where this transaction reached, and where it stopped."
        testId="trace-timeline"
      >
        <ol className="space-y-3 md:space-y-0 md:flex md:items-start md:gap-2">
          {trace.timeline.map((step, i) => {
            const { Icon, className, word } = stateAppearance(step.state);
            return (
              <li
                key={step.stage}
                className="flex md:flex-col md:flex-1 md:min-w-0 gap-3 md:gap-1.5"
                data-testid={`trace-step-${step.stage}`}
              >
                <div className="flex md:w-full items-center gap-2 shrink-0">
                  <Icon className={`w-5 h-5 shrink-0 ${className}`} />
                  {i < trace.timeline.length - 1 && (
                    <span className="hidden md:block h-px flex-1 bg-border" aria-hidden />
                  )}
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-semibold">{STAGE_LABELS[step.stage] ?? step.label}</p>
                  <p className={`text-caption font-medium ${className}`}>{word}</p>
                  <p className="text-caption text-muted-foreground break-words">
                    {step.at ? new Date(step.at).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) : "—"}
                  </p>
                  {step.detail && (
                    <p className="text-caption text-muted-foreground break-words mt-0.5">{step.detail}</p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
        <p className="text-caption text-muted-foreground">
          Timestamps are West Africa Time. The ledger stores UTC; both are shown on the ledger card
          below so a customer's screenshot and this page can be compared without arithmetic.
        </p>
      </Panel>

      {}
      <Panel title="PulsePay ledger event" subtitle="What we recorded, in our own books." testId="trace-ledger">
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          {LEDGER_FIELDS.map(([label, key]) => (
            <Field key={key} label={label} value={trace.ledger[key]} />
          ))}
        </div>

        <ProviderAttributionPanel attribution={trace.providerAttribution} />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-3 border-t border-border/60">
          <div>
            <p className="text-overline text-muted-foreground mb-1">Source wallet</p>
            {trace.counterparties.fromWallet ? (
              <p className="text-sm break-words">
                #{trace.counterparties.fromWallet.id} ·{" "}
                {[trace.counterparties.fromWallet.firstName, trace.counterparties.fromWallet.lastName]
                  .filter(Boolean)
                  .join(" ") || trace.counterparties.fromWallet.email || trace.counterparties.fromWallet.userId}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">No source wallet (inbound credit)</p>
            )}
          </div>
          <div>
            <p className="text-overline text-muted-foreground mb-1">Destination</p>
            {trace.counterparties.toWallet ? (
              <p className="text-sm break-words">
                #{trace.counterparties.toWallet.id} ·{" "}
                {[trace.counterparties.toWallet.firstName, trace.counterparties.toWallet.lastName]
                  .filter(Boolean)
                  .join(" ") || trace.counterparties.toWallet.email || trace.counterparties.toWallet.userId}
              </p>
            ) : trace.transfer ? (
              <p className="text-sm break-words">
                {trace.transfer.recipientAccountName} · {trace.transfer.recipientAccountNumber} ·{" "}
                {trace.transfer.recipientBankName}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">No internal destination wallet</p>
            )}
          </div>
        </div>
        <div className="pt-3 border-t border-border/60">
          <p className="text-overline text-muted-foreground mb-1">
            Idempotency keys (probable)
          </p>
          {trace.idempotency.length === 0 ? (
            <p className="text-sm text-muted-foreground">None matched.</p>
          ) : (
            <ul className="space-y-1">
              {trace.idempotency.map((k) => (
                <li key={k.id} className="text-xs font-mono break-all">
                  {k.scope} · {k.requestKey} · {k.state} · HTTP {k.responseStatus ?? "—"}
                </li>
              ))}
            </ul>
          )}
          <p className="text-caption text-muted-foreground mt-1">
            Matched by customer and a text search of the stored response, because there is no foreign
            key from an idempotency key to a transaction. Corroborating evidence, not proof of link.
          </p>
        </div>
      </Panel>

      {}
      {trace.billReconciliation && (
        <Panel
          title="Bill vend and reconciliation"
          subtitle="What we charged the customer, what the provider charged us, and whether the two agree."
          testId="trace-bill"
        >
          {}
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <Field label="PulsePay status" value={trace.billReconciliation.pulsepayStatus} />
            <Field label="Provider status (verbatim)" value={trace.billReconciliation.providerStatus} />
            <Field label="Provider" value={trace.billReconciliation.provider} />
            <Field label="Provider reference" value={trace.billReconciliation.providerReference} />
            <Field label="Reconciliation" value={trace.billReconciliation.reconciliationStatus} />
            <Field label="Requeries" value={trace.billReconciliation.requeryAttempts} />
            <Field
              label="Last requeried"
              value={
                trace.billReconciliation.lastRequeryAt
                  ? new Date(trace.billReconciliation.lastRequeryAt).toLocaleString("en-NG", {
                      timeZone: "Africa/Lagos",
                    })
                  : null
              }
            />
          </div>

          {trace.billReconciliation.reconciliationNote && (
            <div
              className="rounded-lg border border-warning/40 bg-warning/10 p-3"
              data-testid="trace-bill-note"
            >
              <p className="text-overline text-warning mb-1">
                Awaiting reconciliation
              </p>
              <p className="text-sm break-words">{trace.billReconciliation.reconciliationNote}</p>
              {}
              <p className="text-caption text-muted-foreground mt-1.5">
                Confirm with the provider before refunding. This transaction was not settled
                automatically because the provider never gave a definitive result, so the service may
                still have been delivered.
              </p>
            </div>
          )}

          {}
          {trace.billReconciliation.pulsepayStatus !== "refunded" &&
            (trace.billReconciliation.meterToken ? (
              <div
                className="rounded-lg border border-success/40 bg-success/5 p-3"
                data-testid="trace-bill-token"
              >
                <p className="text-overline text-muted-foreground mb-1">
                  Meter token delivered
                </p>
                <p className="text-sm font-mono font-semibold break-all">
                  {trace.billReconciliation.meterToken}
                </p>
                <p className="text-caption text-muted-foreground mt-1">
                  Received{" "}
                  {trace.billReconciliation.meterTokenAt
                    ? new Date(trace.billReconciliation.meterTokenAt).toLocaleString("en-NG", {
                        timeZone: "Africa/Lagos",
                      })
                    : "—"}
                </p>
              </div>
            ) : (
              trace.billReconciliation.provider === "psb" && (
                <div
                  className="rounded-lg border border-border/60 bg-muted/40 p-3"
                  data-testid="trace-bill-no-token"
                >
                  <p className="text-overline text-muted-foreground mb-1">
                    No meter token recorded
                  </p>
                  {}
                  <p className="text-xs text-muted-foreground">
                    For a prepaid meter this means the customer has nothing to enter. 9PSB's status
                    endpoint never returns a token, so it can only arrive on their meterToken webhook —
                    a requery will not recover it. If this vend succeeded, ask 9PSB to resend the token
                    notification for this reference.
                  </p>
                </div>
              )
            ))}

          {}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-3 border-t border-border/60">
            <div>
              <p className="text-overline text-muted-foreground mb-1.5">
                Customer was debited
              </p>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Amount" value={trace.billReconciliation.customerDebit.amount} />
                <Field
                  label="Balance after"
                  value={trace.billReconciliation.customerDebit.availableBalanceAfter}
                />
              </div>
            </div>
            <div>
              <p className="text-overline text-muted-foreground mb-1.5">
                Provider charged our float
              </p>
              {trace.billReconciliation.providerCost ? (
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Charged" value={trace.billReconciliation.providerCost.totalCharged} />
                  <Field label="Margin" value={trace.billReconciliation.providerCost.netMargin} />
                </div>
              ) : (
                <p className="text-sm text-muted-foreground break-words" data-testid="trace-bill-no-cost">
                  Not recorded. {trace.billReconciliation.providerCostNote}
                </p>
              )}
            </div>
          </div>

          <div className="pt-3 border-t border-border/60">
            <p className="text-overline text-muted-foreground mb-1.5">Refund</p>
            {trace.billReconciliation.refundLeg ? (
              <p className="text-sm break-words">
                ₦{trace.billReconciliation.refundLeg.amount} ·{" "}
                {trace.billReconciliation.refundLeg.status} ·{" "}
                <span className="font-mono">{trace.billReconciliation.refundLeg.reference}</span> ·{" "}
                {trace.billReconciliation.refundLeg.createdAt
                  ? new Date(trace.billReconciliation.refundLeg.createdAt).toLocaleString("en-NG", {
                      timeZone: "Africa/Lagos",
                    })
                  : "—"}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                No refund has been issued for this transaction.
              </p>
            )}
          </div>

          {trace.billReconciliation.exceptions.length > 0 && (
            <div className="pt-3 border-t border-border/60" data-testid="trace-bill-exceptions">
              <p className="text-overline text-destructive mb-1.5">
                Our records and the provider's disagree
              </p>
              <ul className="space-y-2">
                {trace.billReconciliation.exceptions.map((e, i) => (
                  <li
                    key={`${e.kind}-${i}`}
                    className="rounded-lg border border-destructive/40 bg-destructive/5 p-2.5"
                  >
                    <p className="text-xs font-semibold">{e.kind.replace(/_/g, " ").toLowerCase()}</p>
                    <p className="text-xs text-muted-foreground break-words mt-0.5">{e.detail}</p>
                  </li>
                ))}
              </ul>
              {}
              <p className="text-caption text-muted-foreground mt-2">
                This page reports only. Correcting a discrepancy raises a balance adjustment for
                approval — a different Finance or Super Admin applies it.
              </p>
            </div>
          )}
        </Panel>
      )}

      {}
      <Panel
        title="Provider trace"
        subtitle="The payout leg, the receipts we logged, and anything held in suspense."
        testId="trace-provider"
      >
        {trace.transfer ? (
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <Field label="Transfer id" value={trace.transfer.id} />
            <Field label="Transfer status" value={trace.transfer.status} />
            <Field label="Reference sent to 9PSB" value={trace.transfer.gatewayReference} />
            <Field label="Refund status" value={trace.transfer.refundStatus} />
            <Field label="Refund reason" value={trace.transfer.refundReason} />
            <Field label="Correlated by" value={trace.transfer.matchedBy ?? "provider reference"} />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            No outbound transfer leg. This is an internal movement, a card transaction or an inbound
            credit.
          </p>
        )}

        <div className="pt-3 border-t border-border/60">
          <p className="text-overline text-muted-foreground mb-1.5">
            Webhook receipts
          </p>
          {trace.webhooks.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              None. Both the <code className="font-mono">receipt_</code> and{" "}
              <code className="font-mono">released:&lt;ts&gt;:</code> forms were searched.
            </p>
          ) : (
            <ul className="space-y-1.5">
              {trace.webhooks.map((w) => (
                <li key={w.id} className="text-xs break-all" data-testid={`trace-webhook-${w.id}`}>
                  <span className="font-mono">{w.eventRef}</span>
                  {w.normalisedRef !== w.eventRef && (
                    <span className="text-muted-foreground"> → {w.normalisedRef}</span>
                  )}
                  {" · "}
                  {w.provider} · {w.eventType ?? "—"} · {w.status} ·{" "}
                  {w.processedAt
                    ? new Date(w.processedAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })
                    : "—"}
                </li>
              ))}
            </ul>
          )}
        </div>

        {trace.cardWebhookEvents.length > 0 && (
          <div className="pt-3 border-t border-border/60">
            <p className="text-overline text-muted-foreground mb-1.5">
              Card webhook events — raw payload
            </p>
            <div className="space-y-2">
              {trace.cardWebhookEvents.map((e: any) => (
                <details key={e.id} className="text-xs" data-testid={`trace-card-webhook-${e.id}`}>
                  <summary className="cursor-pointer font-medium break-all">
                    {e.event_type ?? "event"} · {e.process_status} ·{" "}
                    {e.signature_verified ? "signature verified" : "UNVERIFIED"} ·{" "}
                    {e.received_at
                      ? new Date(e.received_at).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })
                      : "—"}
                  </summary>
                  <pre className="mt-1.5 p-2 rounded-lg bg-muted overflow-x-auto text-caption">
                    {JSON.stringify(e.raw_payload, null, 2)}
                  </pre>
                </details>
              ))}
            </div>
          </div>
        )}

        {trace.quarantine.length > 0 && (
          <div className="pt-3 border-t border-border/60">
            <p className="text-overline text-warning mb-1.5">
              Held in suspense — not credited to anyone
            </p>
            <ul className="space-y-1">
              {trace.quarantine.map((q: any) => (
                <li key={q.id} className="text-xs break-all">
                  {q.providerRef} · ₦{Number(q.amount).toLocaleString("en-NG")} · {q.status} ·{" "}
                  {q.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Panel>

      {}
      <Panel
        title="Not captured"
        subtitle="Stated so an absence here is not mistaken for an absence at the provider."
        testId="trace-gaps"
      >
        <ul className="space-y-2">
          {trace.evidenceGaps.map((g) => (
            <li key={g.field} className="text-xs">
              <span className="font-semibold">{g.field}</span>
              <span className="text-muted-foreground"> — {g.reason}</span>
            </li>
          ))}
        </ul>
      </Panel>

      {}
      <Panel
        title="Reconciliation"
        subtitle="Each action is an existing audited endpoint. This screen adds no new way to move money."
        testId="trace-actions"
      >
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5 text-xs"
            disabled={!requery || requeryMut.isPending}
            onClick={() => requery && requeryMut.mutate(requery.endpoint)}
            data-testid="btn-trace-requery"
          >
            {requeryMut.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            Requery Provider
          </Button>

          <Button
            size="sm"
            variant="outline"
            className="gap-1.5 text-xs"
            disabled={!reconcile}
            onClick={() => setShowReconcile((v) => !v)}
            data-testid="btn-trace-force-reconcile"
          >
            <Scale className="w-3.5 h-3.5" />
            Force Reconcile / Refund
          </Button>

          <Button
            size="sm"
            variant="outline"
            className="gap-1.5 text-xs"
            onClick={() => {
              const a = document.createElement("a");
              a.href = `${API_BASE}/api/admin/transactions/${txId}/trace.csv`;
              a.download = "";
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
            }}
            data-testid="btn-trace-export"
          >
            <FileDown className="w-3.5 h-3.5" /> Export Audit Log
          </Button>
        </div>

        {}
        {!requery && (
          <p className="text-caption text-muted-foreground">
            Requery is unavailable — it applies only to a bank transfer still marked pending.
          </p>
        )}

        {refund && (
          <div className="rounded-lg border border-success/60 bg-success-surface p-3 space-y-2">
            <p className="text-xs text-success">
              This transfer is flagged for refund. Approving is the only action that returns the
              money, and it can be approved once.
            </p>
            <Button
              size="sm"
              className="text-xs bg-success hover:bg-success text-white"
              disabled={approveRefundMut.isPending}
              onClick={() => approveRefundMut.mutate(refund.endpoint)}
              data-testid="btn-trace-approve-refund"
            >
              {approveRefundMut.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />}
              Approve refund
            </Button>
          </div>
        )}

        {showReconcile && reconcile && (
          <div className="rounded-lg border border-warning/60 bg-warning-surface p-3 space-y-2">
            <p className="text-xs text-warning">
              This opens a dual-control request against the customer's wallet. A second
              administrator must approve it before any money moves, and it is recorded in the audit
              trail either way. Use a negative amount to debit.
            </p>
            <div className="flex flex-wrap gap-2">
              <Input
                type="number"
                placeholder="Amount (₦), negative to debit"
                value={reconcileAmount}
                onChange={(e) => setReconcileAmount(e.target.value)}
                className="max-w-[220px] text-sm"
                data-testid="input-trace-reconcile-amount"
              />
              <Input
                placeholder="Reason — appears on the customer's statement"
                value={reconcileNote}
                onChange={(e) => setReconcileNote(e.target.value)}
                className="flex-1 min-w-[200px] text-sm"
                data-testid="input-trace-reconcile-note"
              />
            </div>
            <Button
              size="sm"
              className="text-xs"
              disabled={
                reconcileMut.isPending ||
                !Number.isFinite(Number(reconcileAmount)) ||
                Number(reconcileAmount) === 0 ||
                reconcileNote.trim().length < 10
              }
              onClick={() =>
                reconcileMut.mutate({
                  endpoint: reconcile.endpoint,
                  amount: Number(reconcileAmount),
                  note: reconcileNote.trim(),
                })
              }
              data-testid="btn-trace-reconcile-submit"
            >
              {reconcileMut.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />}
              Send for approval
            </Button>
            {}
            {/*
              * Ten, matching the server. Enforcing it here as well means the operator is told before
              * submitting rather than after — and the floor exists because "adjustment" is not a reason
              * a reviewer can act on.
              */}
            <p className="text-caption text-warning/80">
              A reason of at least ten characters is required — it becomes the narration the customer
              sees, and the justification the approver reads. This transaction is recorded as the
              supporting evidence.
            </p>
          </div>
        )}

        <ul className="space-y-1 pt-2 border-t border-border/60">
          {trace.availableActions.map((a) => (
            <li key={a.action} className="text-caption text-muted-foreground break-all">
              <span className="font-mono">
                {a.method} {a.endpoint}
              </span>{" "}
              — {a.note}
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}
