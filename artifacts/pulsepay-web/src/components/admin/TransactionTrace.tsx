/**
 * Forensic transaction trace.
 * ─────────────────────────────────────────────────────────────────────────────
 * Everything this platform knows about one ledger row, on one screen, so that answering
 * "where is my money?" does not require an engineer with a psql prompt joining six tables from
 * memory while a customer waits.
 *
 * ── THE ACTIONS COME FROM THE SERVER ─────────────────────────────────────────
 *
 * This component does not decide which endpoint can settle a transaction. It renders
 * `availableActions` exactly as the trace API returns it, and each entry names an EXISTING
 * audited endpoint:
 *
 *   Requery provider → POST /api/admin/transfers/:id/requery
 *                      Reads the provider, then hands the outcome to the transfer state machine.
 *                      It never credits a wallet.
 *   Approve refund   → POST /api/admin/transfers/:id/approve-refund
 *                      The single path that returns a failed transfer's money, once.
 *   Force reconcile  → PATCH /api/admin/users/:userId/balance
 *                      The existing dual-controlled adjustment. Answers 202 and waits for a
 *                      second administrator.
 *
 * Nothing here posts to a money endpoint of its own, and the button labels are not free to
 * imply otherwise: "Force Reconcile" opens a dual-control request, so it says so.
 *
 * ── WHY A 202 IS RENDERED AS A 202 ───────────────────────────────────────────
 *
 * The balance adjustment is behind four-eyes. Telling an operator "customer credited" when the
 * request is actually queued is how the same correction gets submitted twice by two people who
 * each believed the first attempt failed. `onDualControl` is the console's single helper for
 * that response and is passed in rather than re-implemented, so there is exactly one place that
 * knows what 202 means.
 */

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

/** The bill leg. Null for anything that is not airtime, data, electricity or cable. */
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
  idempotency: any[];
  /**
   * Which provider's systems hold this movement, and how strongly that is established.
   *
   * Optional, so a response from a server that predates this field renders without the panel rather
   * than showing "Unknown" — "this build does not send it" and "the rail could not be established"
   * are different statements and only the second one is about the money.
   */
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

/** Human labels for the five lifecycle stages, so the timeline reads the same as the brief. */
export const STAGE_LABELS: Record<string, string> = {
  initiated: "User Initiated",
  ledger: "Local Ledger Debited",
  provider_called: "9PSB Dispatch Evidence",
  webhook: "Webhook Received",
  settled: "Final Status Settlement",
};

/**
 * Icon and colour per state.
 *
 * `unknown` is deliberately its own state with its own icon, not folded into `pending`. "We
 * cannot tell whether the provider was called" and "the provider has not answered yet" lead to
 * different decisions, and showing both as a grey clock is how somebody refunds a payment that
 * is still in flight.
 */
export function stateAppearance(state: string): { Icon: typeof Circle; className: string; word: string } {
  switch (state) {
    case "done":
      return { Icon: CheckCircle2, className: "text-emerald-600 dark:text-emerald-400", word: "Confirmed" };
    case "failed":
      return { Icon: XCircle, className: "text-red-600 dark:text-red-400", word: "Failed" };
    case "pending":
      return { Icon: Clock, className: "text-amber-600 dark:text-amber-400", word: "Awaiting" };
    default:
      return { Icon: HelpCircle, className: "text-muted-foreground", word: "Unknown" };
  }
}

/** Values worth showing on the ledger card, in the order an investigator reads them. */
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

/**
 * Whose system holds this money — named, with its provenance, right under the reference.
 *
 * ## What this replaces
 *
 * Nothing. That is the defect. "Provider reference" above renders a bare value with no provider
 * name for every kind of transaction, and the only field in this whole file that prints a provider
 * NAME reads `trace.billReconciliation.provider`, which is null unless the row is a bill.
 *
 * Meanwhile this screen sits inside a console whose tab is "9PSB Integration", whose inbound panel
 * prints the words "9PSB reference" in front of every row, and whose section copy says "checked
 * against 9PSB's own ledger". So an operator reading `ref_hdiVHC7gZAXNBBrWVihF` here concluded
 * 9PSB — and was being invited to. An unlabelled value inherits the label of the frame around it.
 *
 * ## Why the confidence is shown and not hidden
 *
 * It would look tidier to print "9PSB" and stop. But `proven` and `declared` are different facts:
 * one was read from a provider column on this row, the other is derived from how this build routes
 * that kind of movement — true today, silently wrong the day a second provider is added, with
 * nothing in the data to mark the old rows.
 *
 * On the one screen whose purpose is deciding whether to move money, that difference is the
 * difference between checking and assuming. So `declared` is rendered visibly weaker than `proven`,
 * `Unknown` is rendered as a real answer rather than a dash, and every case carries the sentence
 * explaining how it was reached.
 */
function ProviderAttributionPanel({
  attribution,
}: {
  attribution?: {
    row: { rail: string; basis: string; confidence: string };
    reference: { rail: string; basis: string; confidence: string };
    conflict: string | null;
  };
}) {
  /*
   * Absent on a response from an older server. The panel disappears rather than rendering
   * "Unknown", because "this build does not send it" and "the rail could not be established" are
   * different things and only one of them is about the money.
   */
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
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">
            Provider holding this movement
          </p>
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`text-sm font-semibold ${tone(row.confidence)}`}
              data-testid="text-attributed-rail"
            >
              {row.rail}
            </span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded ${rowBadge.cls}`}>
              {rowBadge.label}
            </span>
          </div>
          <p className="text-[11px] text-muted-foreground mt-1 leading-relaxed">{row.basis}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">
            What the reference's format suggests
          </p>
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`text-sm font-semibold ${tone(reference.confidence)}`}>
              {reference.rail}
            </span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded ${refBadge.cls}`}>
              {refBadge.label}
            </span>
          </div>
          <p className="text-[11px] text-muted-foreground mt-1 leading-relaxed">{reference.basis}</p>
        </div>
      </div>

      {/*
        Shown only when the row and its reference disagree, and it is the reason this panel has two
        columns instead of one. A card row carrying `ref_…` agrees and this stays silent; a row
        attributed to a bank rail carrying an issuer-shaped reference does not — and that is exactly
        the moment to read rather than press a refund button.
      */}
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
      <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</p>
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
  /** The console's single 202 handler. Returns true when the request was queued for approval. */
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
      /*
       * The provider's own words, not a reassuring paraphrase. "Still pending" has to survive
       * to the screen intact — it is the answer that means DO NOT refund yet, because the money
       * may be in flight.
       */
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

  const reconcileMut = useMutation({
    mutationFn: async ({ endpoint, amount, note }: { endpoint: string; amount: number; note: string }) => {
      /*
       * `sourceTransactionId` is what lets the server refuse a SECOND refund.
       *
       * This adjustment creates money from a typed amount, and until now it referenced nothing — so a
       * reversal issued yesterday and a Force Reconcile today could not see each other, and the same
       * case was paid twice. Naming the transaction being acted on is the whole guard; the server
       * checks it against the existing reversal, the transfer's refund credit and any case already
       * resolved with a refund. See admin/refundOnce.ts.
       */
      const res = await apiRequest("PATCH", endpoint, { amount, note, sourceTransactionId: txId });
      const awaitingApproval = await onDualControl(res);
      if (!awaitingApproval && !res.ok) {
        throw new Error((await res.json().catch(() => ({}))).message || "Adjustment failed");
      }
      return { awaitingApproval };
    },
    onSuccess: ({ awaitingApproval }) => {
      // Clear either way: the figure is now on the draft, and leaving it in the box invites a
      // second, duplicate submission by the same admin.
      setReconcileAmount("");
      setReconcileNote("");
      setShowReconcile(false);
      if (awaitingApproval) return;
      queryClient.invalidateQueries({ queryKey: [traceKey] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/transactions"] });
      toast({ title: "Balance adjusted", description: "The correction is on the customer's ledger." });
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

      {/* ── Lifecycle timeline ─────────────────────────────────────────────── */}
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
                  <p className={`text-[11px] font-medium ${className}`}>{word}</p>
                  <p className="text-[11px] text-muted-foreground break-words">
                    {step.at ? new Date(step.at).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) : "—"}
                  </p>
                  {step.detail && (
                    <p className="text-[11px] text-muted-foreground break-words mt-0.5">{step.detail}</p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
        <p className="text-[11px] text-muted-foreground">
          Timestamps are West Africa Time. The ledger stores UTC; both are shown on the ledger card
          below so a customer's screenshot and this page can be compared without arithmetic.
        </p>
      </Panel>

      {/* ── Internal ledger ────────────────────────────────────────────────── */}
      <Panel title="PulsePay ledger event" subtitle="What we recorded, in our own books." testId="trace-ledger">
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          {LEDGER_FIELDS.map(([label, key]) => (
            <Field key={key} label={label} value={trace.ledger[key]} />
          ))}
        </div>

        <ProviderAttributionPanel attribution={trace.providerAttribution} />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-3 border-t border-border/60">
          <div>
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">Source wallet</p>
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
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">Destination</p>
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
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">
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
          <p className="text-[11px] text-muted-foreground mt-1">
            Matched by customer and a text search of the stored response, because there is no foreign
            key from an idempotency key to a transaction. Corroborating evidence, not proof of link.
          </p>
        </div>
      </Panel>

      {/* ── Bill leg ───────────────────────────────────────────────────────── */}
      {trace.billReconciliation && (
        <Panel
          title="Bill vend and reconciliation"
          subtitle="What we charged the customer, what the provider charged us, and whether the two agree."
          testId="trace-bill"
        >
          {/*
            Our status and the provider's, adjacent and labelled as different things. They are
            produced by different parties and disagreeing is the whole point of this panel, so
            putting them in one row is the layout doing the explaining.
          */}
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
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3"
              data-testid="trace-bill-note"
            >
              <p className="text-[11px] uppercase tracking-wide text-amber-700 dark:text-amber-400 mb-1">
                Awaiting reconciliation
              </p>
              <p className="text-sm break-words">{trace.billReconciliation.reconciliationNote}</p>
              {/*
                Said explicitly, because the instinct on seeing a held payment is to release it. The
                row is not stuck by accident — it is held BECAUSE the outcome is unknown, and a vend
                that may have been delivered must not be refunded on a guess.
              */}
              <p className="text-[11px] text-muted-foreground mt-1.5">
                Confirm with the provider before refunding. This transaction was not settled
                automatically because the provider never gave a definitive result, so the service may
                still have been delivered.
              </p>
            </div>
          )}

          {/*
            ── The electricity token ────────────────────────────────────────────
            "Did the customer receive what they paid for" is the first question in an electricity
            dispute, and the ledger status does not answer it: a row can be `completed` with no token,
            which is a customer debited for nothing they can use. So the absence is stated rather than
            being an empty space somebody has to interpret.
          */}
          {trace.billReconciliation.pulsepayStatus !== "refunded" &&
            (trace.billReconciliation.meterToken ? (
              <div
                className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3"
                data-testid="trace-bill-token"
              >
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">
                  Meter token delivered
                </p>
                <p className="text-sm font-mono font-semibold break-all">
                  {trace.billReconciliation.meterToken}
                </p>
                <p className="text-[11px] text-muted-foreground mt-1">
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
                  <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1">
                    No meter token recorded
                  </p>
                  {/*
                    The distinction that decides what to do next. 9PSB's status endpoint returns no
                    token at all, so a token for a vend that settled asynchronously can only ever
                    arrive by their meterToken webhook — there is no requery that would recover it.
                  */}
                  <p className="text-xs text-muted-foreground">
                    For a prepaid meter this means the customer has nothing to enter. 9PSB's status
                    endpoint never returns a token, so it can only arrive on their meterToken webhook —
                    a requery will not recover it. If this vend succeeded, ask 9PSB to resend the token
                    notification for this reference.
                  </p>
                </div>
              )
            ))}

          {/* The two numbers a bill dispute turns on, side by side. */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-3 border-t border-border/60">
            <div>
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1.5">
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
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1.5">
                Provider charged our float
              </p>
              {trace.billReconciliation.providerCost ? (
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Charged" value={trace.billReconciliation.providerCost.totalCharged} />
                  <Field label="Margin" value={trace.billReconciliation.providerCost.netMargin} />
                </div>
              ) : (
                /*
                  Never a bare dash. An empty cost is not evidence our float was untouched — 9PSB
                  simply never reports what a vend cost — and an operator who reads the blank as zero
                  concludes nothing was spent and closes a real loss.
                */
                <p className="text-sm text-muted-foreground break-words" data-testid="trace-bill-no-cost">
                  Not recorded. {trace.billReconciliation.providerCostNote}
                </p>
              )}
            </div>
          </div>

          <div className="pt-3 border-t border-border/60">
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1.5">Refund</p>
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
              <p className="text-[11px] uppercase tracking-wide text-red-600 dark:text-red-400 mb-1.5">
                Our records and the provider's disagree
              </p>
              <ul className="space-y-2">
                {trace.billReconciliation.exceptions.map((e, i) => (
                  <li
                    key={`${e.kind}-${i}`}
                    className="rounded-lg border border-red-500/40 bg-red-500/5 p-2.5"
                  >
                    <p className="text-xs font-semibold">{e.kind.replace(/_/g, " ").toLowerCase()}</p>
                    <p className="text-xs text-muted-foreground break-words mt-0.5">{e.detail}</p>
                  </li>
                ))}
              </ul>
              {/*
                Stated on the screen that shows the discrepancy, not buried in a runbook. Every
                remediation goes through the dual-controlled balance adjustment below; nothing on
                this page moves money.
              */}
              <p className="text-[11px] text-muted-foreground mt-2">
                This page reports only. Correcting a discrepancy goes through the dual-controlled
                balance adjustment, which needs a second approver.
              </p>
            </div>
          )}
        </Panel>
      )}

      {/* ── Provider side ──────────────────────────────────────────────────── */}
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
          <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1.5">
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
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground mb-1.5">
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
                  <pre className="mt-1.5 p-2 rounded-lg bg-muted overflow-x-auto text-[11px]">
                    {JSON.stringify(e.raw_payload, null, 2)}
                  </pre>
                </details>
              ))}
            </div>
          </div>
        )}

        {trace.quarantine.length > 0 && (
          <div className="pt-3 border-t border-border/60">
            <p className="text-[11px] uppercase tracking-wide text-amber-600 mb-1.5">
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

      {/* ── What we do not hold ────────────────────────────────────────────── */}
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

      {/* ── Actions ────────────────────────────────────────────────────────── */}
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

        {/*
          Requery is offered only while the transfer is still pending, because that is the only
          state the endpoint will act on — it returns "already <status>" otherwise. Disabled with
          the reason shown, rather than hidden: a missing button looks like a broken page.
        */}
        {!requery && (
          <p className="text-[11px] text-muted-foreground">
            Requery is unavailable — it applies only to a bank transfer still marked pending.
          </p>
        )}

        {refund && (
          <div className="rounded-lg border border-emerald-300/60 bg-emerald-50 dark:bg-emerald-950/20 p-3 space-y-2">
            <p className="text-xs text-emerald-800 dark:text-emerald-300">
              This transfer is flagged for refund. Approving is the only action that returns the
              money, and it can be approved once.
            </p>
            <Button
              size="sm"
              className="text-xs bg-emerald-600 hover:bg-emerald-700 text-white"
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
          <div className="rounded-lg border border-amber-300/60 bg-amber-50 dark:bg-amber-950/20 p-3 space-y-2">
            <p className="text-xs text-amber-800 dark:text-amber-300">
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
                reconcileNote.trim().length < 4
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
            {/*
              A reason is required, not optional. This string becomes the narration on the
              customer's statement, and "System Adjustment" on a disputed correction is how a
              second investigation starts from nothing.
            */}
            <p className="text-[11px] text-amber-700/80 dark:text-amber-300/70">
              A reason of at least four characters is required — it becomes the narration the
              customer sees.
            </p>
          </div>
        )}

        <ul className="space-y-1 pt-2 border-t border-border/60">
          {trace.availableActions.map((a) => (
            <li key={a.action} className="text-[11px] text-muted-foreground break-all">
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
