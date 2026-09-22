import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDate } from "@/lib/formatDate";
import {
  ArrowLeft,
  CheckCircle2,
  Loader2,
  Lock,
  Search,
  Send,
  StickyNote,
  UserPlus,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { formatNaira, humanise } from "@/lib/format";
import { PulseAssistMark } from "@/components/brand/AssistMark";

/**
 * Admin Support Center — one queue for every case.
 *
 * Replaces four separate admin surfaces: the "Support" tab (public web-form
 * messages, plus a live-chat sub-tab), the "Live Chat" tab, "Landing Emails"
 * (read-only, replied to by mailto) and "Disputes". Staff had to check four
 * places, none of which shared a status vocabulary, and a complaint could not be
 * seen next to the conversation about it.
 *
 * Everything now lands here: app tickets, transaction complaints and public
 * contact submissions, with the source marked on each.
 */

type QueueFilter =
  | "open"
  | "under_review"
  | "waiting_customer"
  | "awaiting_provider"
  | "escalated"
  | "resolved"
  | "rejected"
  | "mine"
  | "all";

/**
 * The operational case buckets. Every key maps to a server-side `filter` (the
 * server owns which internal statuses each bucket contains — see
 * support/routes.ts), so the queue and the status model never drift.
 */
const FILTERS: { key: QueueFilter; label: string }[] = [
  { key: "open", label: "Open" },
  { key: "under_review", label: "Under Review" },
  { key: "waiting_customer", label: "Awaiting Customer" },
  { key: "awaiting_provider", label: "Awaiting Provider" },
  { key: "escalated", label: "Escalated" },
  { key: "resolved", label: "Resolved" },
  { key: "rejected", label: "Rejected" },
  { key: "mine", label: "Assigned to me" },
  { key: "all", label: "All" },
];

const STATUS_TONE: Record<string, "info" | "warning" | "success" | "muted" | "destructive"> = {
  SUBMITTED: "info",
  RECEIVED: "info",
  UNDER_REVIEW: "info",
  ACTION_REQUIRED: "warning",
  AWAITING_PROVIDER: "info",
  ESCALATED: "destructive",
  RESOLVED: "success",
  REJECTED: "warning",
  CLOSED: "muted",
};

const SOURCE_LABEL: Record<string, string> = {
  app: "In-app",
  transaction: "Transaction",
  public: "Public contact",
};

interface ResolutionOutcome {
  code: string;
  label: string;
  refundIssued: boolean;
  upheld: boolean;
  description: string;
}

interface QueueTicket {
  id: number;
  reference: string;
  subject: string;
  status: string;
  priority: string;
  source: string;
  category: string;
  issueType: string;
  aiAssisted: boolean;
  assignedToAdminId: string | null;
  transactionReference: string | null;
  createdAt: string;
  updatedAt: string;
  customer: { name: string | null; email: string | null; phone: string | null };
}

export function SupportCenter({
  adminUserId,
  onOpenTrace,
}: {
  adminUserId: string;
  /** Open the full forensic Transaction Trace for a case's linked transaction. */
  onOpenTrace?: (txId: number) => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<QueueFilter>("open");
  const [search, setSearch] = useState("");
  const [activeReference, setActiveReference] = useState<string | null>(null);

  const queueKey = ["/api/admin/support/tickets", filter, search];
  const { data: queue, isLoading } = useQuery<{ tickets: QueueTicket[]; counts: any }>({
    queryKey: queueKey,
    queryFn: async () => {
      const params = new URLSearchParams();
      // Every bucket is a server-side filter; "all" applies none.
      if (filter !== "all") params.set("filter", filter);
      if (search.trim()) params.set("search", search.trim());
      const res = await apiRequest("GET", `/api/admin/support/tickets?${params}`);
      return await res.json();
    },
    refetchInterval: activeReference ? false : 20_000,
  });

  if (activeReference) {
    return (
      <TicketWorkspace
        reference={activeReference}
        adminUserId={adminUserId}
        onOpenTrace={onOpenTrace}
        onBack={() => {
          setActiveReference(null);
          queryClient.invalidateQueries({ queryKey: ["/api/admin/support/tickets"] });
        }}
      />
    );
  }

  const tickets = queue?.tickets ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-foreground">Support Center</h2>
          <p className="text-sm text-muted-foreground">
            Every case — in-app, transaction and public — in one queue.
            {queue?.counts?.open != null && (
              <span className="ml-1 font-medium text-foreground">{queue.counts.open} open</span>
            )}
          </p>
        </div>
        <div className="relative w-full max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Reference, name, email, phone, transaction"
            className="h-10 pl-9"
            data-testid="input-support-search"
          />
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            onClick={() => setFilter(f.key)}
            className={`rounded-lg px-3 py-1.5 text-sm transition-colors ${
              filter === f.key
                ? "bg-primary-fill font-semibold text-primary-foreground"
                : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
            data-testid={`support-filter-${f.key}`}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="overflow-hidden rounded-xl border border-border/60 bg-card">
        {isLoading ? (
          <div className="flex justify-center py-12">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : tickets.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">No cases match this view.</p>
        ) : (
          <div className="divide-y divide-border/60">
            {tickets.map((t) => (
              <button
                key={t.reference}
                onClick={() => setActiveReference(t.reference)}
                className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50"
                data-testid={`support-queue-row-${t.reference}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground">{t.reference}</span>
                    <Badge variant={STATUS_TONE[t.status] ?? "info"}>{humanise(t.status)}</Badge>
                    <Badge variant="outline">{SOURCE_LABEL[t.source] ?? t.source}</Badge>
                    {t.priority === "high" && <Badge variant="warning">High</Badge>}
                    {t.aiAssisted && (
                      <span className="inline-flex items-center gap-1 text-micro text-muted-foreground">
                        <PulseAssistMark size={12} /> AI assisted
                      </span>
                    )}
                    {t.assignedToAdminId === adminUserId && <Badge variant="muted">Mine</Badge>}
                  </div>
                  <p className="mt-1 truncate text-sm font-semibold text-foreground">{t.subject}</p>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {t.customer.name || t.customer.email || "Unknown customer"}
                    {t.transactionReference ? ` · tx ${t.transactionReference}` : ""}
                    {" · "}
                    {formatDate(t.updatedAt, "d MMM, h:mm a")}
                  </p>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** One case: history, customer, transaction, and every action staff can take. */
function TicketWorkspace({
  reference,
  adminUserId,
  onOpenTrace,
  onBack,
}: {
  reference: string;
  adminUserId: string;
  onOpenTrace?: (txId: number) => void;
  onBack: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [reply, setReply] = useState("");
  const [resolution, setResolution] = useState("");
  const [resolutionCode, setResolutionCode] = useState("");
  const [refundAmount, setRefundAmount] = useState("");
  const [declineReason, setDeclineReason] = useState("");
  const [declineCode, setDeclineCode] = useState("");

  // Served from the server so the picker can never offer a code the route rejects.
  /** The customer id being typed to attach a public submission to an account. */
  const [linkUserId, setLinkUserId] = useState("");
  /** Whether the agent is currently choosing a transaction to attach. Closed by default. */
  const [pickingTx, setPickingTx] = useState(false);
  /** The reference the agent types. There is no list to pick from, by design. */
  const [txReferenceInput, setTxReferenceInput] = useState("");

  const { data: outcomeData } = useQuery<{ outcomes: ResolutionOutcome[] }>({
    queryKey: ["/api/admin/support/resolution-outcomes"],
    queryFn: async () =>
      (await apiRequest("GET", "/api/admin/support/resolution-outcomes")).json(),
    staleTime: 5 * 60_000,
  });
  const outcomes = outcomeData?.outcomes ?? [];
  // A decline must use an outcome that neither upholds the complaint nor refunds.
  const declineOutcomes = outcomes.filter((o) => !o.upheld && !o.refundIssued);
  const selectedResolveOutcome = outcomes.find((o) => o.code === resolutionCode);

  const key = ["/api/admin/support/tickets", reference];
  const { data, isLoading } = useQuery<any>({
    queryKey: key,
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/admin/support/tickets/${reference}`);
      return await res.json();
    },
    refetchInterval: 15_000,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const fail = (e: unknown) =>
    toast({ title: "Action failed", description: (e as Error)?.message ?? "Try again", variant: "destructive" });

  /*
   * ── NO CANDIDATE LIST. THE AGENT TYPES THE REFERENCE ────────────────────────
   *
   * This used to fetch `/api/admin/users/:userId/details` — the customer's whole account — and render
   * "This customer's recent transactions" for the agent to click through. That was corrected once
   * already (the first version showed the history on every case, unprompted) and gating it behind a
   * button was not enough:
   *
   *   "When a customer submits a ticket, please don't add other of the customer's transactions, only
   *    that ticket's details, because I went to reconciliation and I am seeing other transactions."
   *
   * A case is a record of one complaint about one payment. An account statement inside it is both
   * more than the agent needs and more than they should have: every unrelated row is a counterparty,
   * an amount and a spending habit belonging to somebody who complained about something else.
   *
   * So the query is gone — not hidden, gone — and the agent types the reference the customer gave
   * them. The server resolves it against that customer's own wallets only, so an unknown reference
   * and someone else's reference are the same answer. Nobody's history is rendered anywhere, which is
   * a stronger guarantee than a list that is usually closed.
   */
  const attachTransaction = useMutation({
    mutationFn: async (txReference: string) =>
      apiRequest("POST", `/api/admin/support/tickets/${reference}/attach-transaction`, {
        reference: txReference,
      }),
    onSuccess: () => {
      setPickingTx(false);
      setTxReferenceInput("");
      refresh();
      toast({ title: "Transaction attached to the case" });
    },
    onError: fail,
  });

  const linkCustomer = useMutation({
    mutationFn: async (userId: string) =>
      apiRequest("POST", `/api/admin/support/tickets/${reference}/link-customer`, { userId }),
    onSuccess: () => {
      setLinkUserId("");
      refresh();
      toast({ title: "Case linked to the customer" });
    },
    onError: fail,
  });

  /**
   * Two destinations, chosen at the moment of sending.
   *
   * This was pinned to `internal: true` for a good reason at the time: the customer's side of a case
   * was read-only, so a customer-facing reply created a thread where an agent could ask a question
   * nobody could answer. That reasoning has inverted. The customer can write to the thread again, and
   * staff can now reply from the handoff queue — so the pin had become the thing making cases silent:
   * every message an agent wrote here was invisible to the person waiting for it.
   *
   * Explicit rather than a checkbox with a default. The two acts have different audiences and one of
   * them is public to the customer, so it should not be reachable by not noticing a toggle.
   */
  const send = useMutation({
    mutationFn: async (internal: boolean) =>
      apiRequest("POST", `/api/admin/support/tickets/${reference}/messages`, {
        body: reply.trim(),
        internal,
        /*
         * `requestInformation` moves the case to ACTION_REQUIRED — "waiting on the customer". Safe to
         * send now that they can actually answer, but only ever on a customer-facing reply: parking a
         * case on a note nobody can read would strand it.
         */
        requestInformation: false,
      }),
    onSuccess: (_d, internal) => {
      setReply("");
      refresh();
      toast({
        title: internal ? "Note added" : "Reply sent",
        description: internal
          ? "Visible to staff only."
          : "The customer has been notified in-app and by email.",
      });
    },
    onError: fail,
  });

  const setStatus = useMutation({
    mutationFn: async (vars: {
      status: string;
      resolution?: string;
      resolutionCode?: string;
      refundAmount?: number;
    }) =>
      apiRequest("PATCH", `/api/admin/support/tickets/${reference}/status`, {
        status: vars.status,
        ...(vars.resolution ? { resolution: vars.resolution } : {}),
        ...(vars.resolutionCode ? { resolutionCode: vars.resolutionCode } : {}),
        ...(vars.refundAmount !== undefined ? { refundAmount: vars.refundAmount } : {}),
      }),
    onSuccess: () => {
      setResolution("");
      setResolutionCode("");
      setRefundAmount("");
      setDeclineReason("");
      setDeclineCode("");
      refresh();
      toast({ title: "Status updated" });
    },
    onError: fail,
  });

  const assign = useMutation({
    mutationFn: async () => apiRequest("POST", `/api/admin/support/tickets/${reference}/assign`, {}),
    onSuccess: () => {
      refresh();
      toast({ title: "Assigned to you" });
    },
    onError: fail,
  });

  if (isLoading || !data) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const { ticket, customer, messages, timeline, linkedTransaction } = data;
  const allowed: string[] = ticket.allowedTransitions ?? [];

  return (
    <div className="space-y-4">
      <button
        onClick={onBack}
        className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
        data-testid="btn-back-to-queue"
      >
        <ArrowLeft className="h-4 w-4" /> Back to queue
      </button>

      <div className="grid gap-4 lg:grid-cols-3">
        {/* ── Case + conversation ───────────────────────────────────────── */}
        <div className="space-y-4 lg:col-span-2">
          <div className="rounded-xl border border-border/60 bg-card p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-mono text-xs text-muted-foreground">{ticket.reference}</p>
                <h3 className="mt-0.5 text-base font-bold text-foreground">{ticket.subject}</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  {ticket.category} / {ticket.issueType} · {SOURCE_LABEL[ticket.source] ?? ticket.source} ·
                  opened {formatDate(ticket.createdAt, "d MMM yyyy, h:mm a")}
                </p>
              </div>
              <div className="flex flex-col items-end gap-1">
                <Badge variant={STATUS_TONE[ticket.status] ?? "info"}>
                  {humanise(ticket.status)}
                </Badge>
                <span className="text-micro text-muted-foreground">
                  Customer sees: {ticket.customerFacingStatus?.label}
                </span>
              </div>
            </div>
            <p className="mt-3 text-micro font-semibold uppercase tracking-wide text-muted-foreground">
              Reported issue
            </p>
            <p className="mt-1 whitespace-pre-wrap rounded-lg bg-muted/40 p-3 text-sm text-foreground">
              {ticket.description}
            </p>
          </div>

          {/*
            ── WHAT THE CUSTOMER ATTACHED, DIRECTLY UNDER WHAT THEY SAID ──────────
            Moved here from the right-hand column. It was always rendered, but that column stacks
            BELOW the conversation on a narrow screen — so on a phone an operator read the complaint,
            scrolled the whole thread, and only then reached the transaction the case is actually
            about. That is why it kept being reported as never showing.

            The customer already told us which payment this is: the report form attaches it and says
            "You don't need to retype these details — we've already got them". The case view has to
            honour that by putting it where the complaint is, not two screens away.
          */}
          {/* No transaction attached — say so, and explain why there is no provider check here. */}
          {/*
            ── AN EMPTY CASE CAN BE FILLED IN, NOT JUST APOLOGISED FOR ─────────────
            
            This used to be prose telling the agent to go and look somewhere else: ask the customer to
            re-report from the transaction, or open Customer 360. Neither helps on a case already being
            worked — the customer has moved on, and the agent is on this screen precisely because this
            is where the complaint is.
            
            Reported by comparing two real cases: one raised FROM a transaction carried the reference,
            amount, provider ref and reconciliation state and was "easier for admin to tackle"; this
            one showed "no details". So the agent can now attach it here.
            
            The picker is CLOSED until asked for. A case is not a place to browse somebody's account —
            that was the correction to my previous attempt at this — so the list appears only while an
            agent is doing this specific job, and disappears again once it is done.
          */}
          {!ticket.transactionReference && (
            <div className="rounded-xl border border-border/60 bg-card p-4">
              <p className="text-sm font-semibold text-foreground">Related transaction</p>
              <p className="mt-1.5 text-xs text-muted-foreground">
                No transaction is attached, so there is nothing to check with the payment partner yet.
              </p>

              {!ticket.userId ? (
                /*
                 * Ownership cannot be verified without an account, and the server refuses for the same
                 * reason. Says which order to do it in rather than offering a control that would fail.
                 */
                <p className="mt-2 text-micro text-warning">
                  Link this case to a customer account first — a transaction can only be attached once
                  there is an account to verify it against.
                </p>
              ) : !pickingTx ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-2.5 text-xs"
                  onClick={() => setPickingTx(true)}
                  data-testid="btn-find-transaction"
                >
                  <Search className="mr-1.5 h-3.5 w-3.5" />
                  Attach the transaction
                </Button>
              ) : (
                <form
                  className="mt-2.5 space-y-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const value = txReferenceInput.trim();
                    if (value) attachTransaction.mutate(value);
                  }}
                >
                  <label className="block text-micro font-medium text-muted-foreground">
                    Transaction reference, as the customer gave it
                  </label>
                  <Input
                    value={txReferenceInput}
                    onChange={(e) => setTxReferenceInput(e.target.value)}
                    placeholder="e.g. PP7QK3M2XA9V"
                    className="h-9 font-mono text-xs"
                    autoFocus
                    data-testid="input-attach-tx-reference"
                  />
                  {/*
                    The three references a customer can actually be holding, named so the agent knows
                    what to ask for instead of guessing which one is "the" reference. The server
                    accepts any of them, matched exactly and case-insensitively against this
                    customer's own transactions.
                  */}
                  <p className="text-micro text-muted-foreground">
                    The reference on their receipt, their bank statement, or the{" "}
                    <span className="font-mono">PP…</span> code from the app. Only this customer's own
                    transactions are searched.
                  </p>
                  <div className="flex items-center gap-2">
                    <Button
                      type="submit"
                      size="sm"
                      className="text-xs"
                      disabled={!txReferenceInput.trim() || attachTransaction.isPending}
                      data-testid="btn-attach-tx-by-reference"
                    >
                      {attachTransaction.isPending ? "Attaching…" : "Attach"}
                    </Button>
                    <button
                      type="button"
                      onClick={() => {
                        setPickingTx(false);
                        setTxReferenceInput("");
                      }}
                      className="text-micro text-muted-foreground hover:text-foreground"
                    >
                      Cancel
                    </button>
                  </div>
                  <p className="text-micro text-muted-foreground">
                    Attaching records which payment the case is about. It moves no money.
                  </p>
                </form>
              )}
            </div>
          )}

          {ticket.transactionReference && (
            <div className="rounded-xl border border-border/60 bg-card p-4">
              <p className="text-sm font-semibold text-foreground">Related transaction</p>
              <dl className="mt-2 space-y-1.5 text-xs">
                <Row label="Reference" value={ticket.transactionReference} mono />
                <Row label="Type" value={ticket.transactionType ? humanise(ticket.transactionType) : null} />
                <Row
                  label="Amount"
                  value={ticket.transactionAmount ? formatNaira(Number(ticket.transactionAmount)) : null}
                />
                {/* Live status where we have it, falling back to the snapshot taken at open. */}
                <Row
                  label="Status"
                  value={
                    linkedTransaction?.status
                      ? humanise(linkedTransaction.status)
                      : ticket.transactionStatus
                        ? humanise(ticket.transactionStatus)
                        : null
                  }
                />
                <Row label="Other party" value={ticket.transactionCounterparty} />
                <Row
                  label="Reference submitted to 9PSB"
                  value={linkedTransaction?.providerReference ?? ticket.transactionProviderRef}
                  mono
                />
              </dl>

              {/*
                ── RECONCILIATION, SCOPED TO THIS CASE ─────────────────────────
                
                The other half of the report: "if you can create separate reconciliation for support
                to be able to handle customer issues diligently."
                
                Every reconciliation surface in this console is platform-wide — six panels, and not
                one of them accepts a ticket or a customer. So an agent working a payment complaint
                had to open a global queue and find their customer's row among everybody else's,
                which is both the wrong tool and how unrelated transactions ended up in front of
                somebody handling one case.
                
                This is that view, scoped to exactly the one transaction the case is about. It reads
                the live `transactions` row rather than the snapshot taken when the case opened,
                because "has the requery landed yet" is the question being asked and the snapshot
                cannot answer it. Read-only: the money actions stay behind the finance-gated
                transaction trace, which the button below opens.
              */}
              {linkedTransaction && (
                <div className="mt-3 border-t border-border/50 pt-2">
                  <p className="text-micro font-semibold text-muted-foreground">
                    Reconciliation for this transaction
                  </p>

                  {/*
                    WHICH provider holds it — the same computation the transaction trace uses, from
                    the same module. An agent about to tell a customer "we're checking with the
                    provider" needs to know which one, and the reported confusion was reading a card
                    issuer's reference inside a 9PSB-branded screen and concluding 9PSB.
                    
                    The confidence is shown, not hidden: "from stored data" was read from a provider
                    column on this transaction's own rows, while "from this build's routing" is
                    derived from how this build routes that kind of movement — true today and not
                    evidence. On a screen where somebody is about to promise a customer something,
                    that difference is the difference between checking and assuming.
                  */}
                  {linkedTransaction.providerAttribution?.row && (
                    <div className="mt-1.5 rounded-lg bg-muted/40 px-2.5 py-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-micro text-muted-foreground">Held by</span>
                        <span
                          className="text-xs font-semibold text-foreground"
                          data-testid="text-support-attributed-rail"
                        >
                          {linkedTransaction.providerAttribution.row.rail}
                        </span>
                        <span
                          className={`text-micro px-1.5 py-0.5 rounded ${
                            linkedTransaction.providerAttribution.row.confidence === "proven"
                              ? "bg-success/15 text-success"
                              : linkedTransaction.providerAttribution.row.confidence === "declared"
                                ? "bg-warning/15 text-warning"
                                : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {linkedTransaction.providerAttribution.row.confidence === "proven"
                            ? "from stored data"
                            : linkedTransaction.providerAttribution.row.confidence === "declared"
                              ? "from this build's routing"
                              : "not established"}
                        </span>
                      </div>
                      <p className="mt-1 text-micro leading-relaxed text-muted-foreground">
                        {linkedTransaction.providerAttribution.row.basis}
                      </p>
                      {/*
                        Only when the row and its reference point at different providers. Silence is
                        the normal case; this speaking is the cue to read rather than promise.
                      */}
                      {linkedTransaction.providerAttribution.conflict && (
                        <p
                          className="mt-1.5 text-micro font-medium leading-relaxed text-destructive"
                          data-testid="warn-support-attribution-conflict"
                        >
                          {linkedTransaction.providerAttribution.conflict}
                        </p>
                      )}
                    </div>
                  )}

                  <dl className="mt-1.5 space-y-1.5 text-xs">
                    <Row
                      label="Provider status"
                      value={linkedTransaction.providerStatus ? humanise(linkedTransaction.providerStatus) : "—"}
                    />
                    <Row
                      label="Reconciliation"
                      value={
                        linkedTransaction.reconciliationStatus
                          ? humanise(linkedTransaction.reconciliationStatus)
                          : "—"
                      }
                    />
                    <Row
                      label="Last requery"
                      value={
                        linkedTransaction.lastRequeryAt
                          ? formatDate(linkedTransaction.lastRequeryAt, "d MMM, h:mm a")
                          : "Not yet requeried"
                      }
                    />
                    {/*
                      The attempt count, which was fetched and never shown. It is the difference
                      between "we have not asked" and "we have asked eleven times and it is still
                      unresolved" — and the second one is an escalation, not a wait.
                    */}
                    <Row
                      label="Requery attempts"
                      value={
                        linkedTransaction.requeryAttempts == null
                          ? "—"
                          : String(linkedTransaction.requeryAttempts)
                      }
                    />
                  </dl>
                </div>
              )}

              {/* ── Refund / reversal status (where applicable) ───────────── */}
              {(ticket.refundIssued || ticket.resolutionCode) && (
                <div className="mt-3 border-t border-border/50 pt-2">
                  <p className="text-micro font-semibold text-muted-foreground">Refund / reversal</p>
                  <dl className="mt-1.5 space-y-1.5 text-xs">
                    <Row
                      label="Refund"
                      value={
                        ticket.refundIssued
                          ? ticket.refundAmount
                            ? `Issued · ${formatNaira(Number(ticket.refundAmount))}`
                            : "Issued"
                          : "None recorded"
                      }
                    />
                    <Row label="Outcome" value={ticket.resolutionCode ?? null} />
                  </dl>
                </div>
              )}

              {onOpenTrace && linkedTransaction?.id != null && (
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-3 w-full"
                  onClick={() => onOpenTrace(Number(linkedTransaction.id))}
                  data-testid="btn-open-transaction-trace"
                >
                  <Search className="mr-1.5 h-3.5 w-3.5" /> Open transaction trace
                </Button>
              )}
            </div>
          )}

          <div className="overflow-hidden rounded-xl border border-border/60 bg-card">
            <p className="border-b border-border/60 px-4 py-2.5 text-sm font-semibold text-foreground">
              Conversation
            </p>
            <div className="max-h-[26rem] space-y-3 overflow-y-auto p-4">
              {messages.map((m: any) => (
                <div
                  key={m.id}
                  className={`rounded-lg p-3 text-sm ${
                    m.isInternalNote
                      ? "border border-warning/40 bg-warning-surface"
                      : m.authorType === "customer"
                        ? "bg-muted/50"
                        : "bg-primary-surface"
                  }`}
                  data-testid={`admin-ticket-msg-${m.id}`}
                >
                  <div className="mb-1 flex items-center gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      {/* Same byline the customer sees; the "AI assisted" badge above
                          is what tells an agent the message was machine-written. */}
                      {m.authorType === "ai" ? "PulsePay Support" : m.authorName}
                    </span>
                    {m.isInternalNote && (
                      <span className="inline-flex items-center gap-1 text-micro font-medium text-warning">
                        <Lock className="h-3 w-3" /> Internal
                      </span>
                    )}
                    <span className="ml-auto text-micro text-muted-foreground">
                      {formatDate(m.createdAt, "d MMM, h:mm a")}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap text-foreground">{m.body}</p>
                </div>
              ))}
            </div>

            {/*
              ── TWO DESTINATIONS, CHOSEN EXPLICITLY ───────────────────────────
              This composer was internal-only, because the customer's side of a case was
              read-only: a free-text reply created a thread where an agent could ask a question
              the customer had no way to answer, which looks like a conversation and behaves
              like a wall.

              The customer can write to the thread again, so that reasoning no longer holds —
              and the pin had become the reason cases were silent. Every message written here
              went nowhere near the person waiting for it, and the only thing they ever received
              was the resolution.

              Two buttons rather than a checkbox. Both acts are one click, neither is a default,
              and the audience is written on the button doing the sending.
            */}
            <div className="space-y-2 border-t border-border/60 p-4">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Send className="h-3.5 w-3.5" />
                Reply to the customer, or leave a note for staff
              </div>
              <Textarea
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                rows={3}
                placeholder="Type your message…"
                data-testid="input-admin-reply"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  onClick={() => send.mutate(false)}
                  disabled={!reply.trim() || send.isPending}
                  data-testid="btn-admin-send-reply"
                >
                  {send.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <>
                      <Send className="mr-1.5 h-3.5 w-3.5" />
                      Send to customer
                    </>
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => send.mutate(true)}
                  disabled={!reply.trim() || send.isPending}
                  data-testid="btn-admin-add-note"
                >
                  <StickyNote className="mr-1.5 h-3.5 w-3.5" />
                  Internal note
                </Button>
                <span className="text-caption text-muted-foreground">
                  A reply reaches them in-app and by email, as PulsePay Support. A note is staff
                  only.
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* ── Customer, transaction, actions, timeline ──────────────────── */}
        <div className="space-y-4">
          <div className="rounded-xl border border-border/60 bg-card p-4">
            <p className="text-sm font-semibold text-foreground">Customer</p>
            <dl className="mt-2 space-y-1.5 text-xs">
              <Row label="Name" value={customer?.name} />
              <Row label="Email" value={customer?.email} />
              <Row label="Phone" value={customer?.phone} />
              {customer?.kycTier != null && <Row label="KYC tier" value={String(customer.kycTier)} />}
              {!ticket.userId && (
                <p className="pt-1 text-micro text-warning">
                  Public submission — not linked to an account.
                </p>
              )}
            </dl>

            {/*
              ── LINKING A PUBLIC SUBMISSION TO AN ACCOUNT ──────────────────────
              
              The endpoint existed and nothing called it, so a case submitted from the public form
              could never be attached to the customer it was about. That left the whole right-hand
              column empty for exactly the cases that need it most — an agent could read the
              complaint and had no way to reach the account, the history, or the trace.
              
              Only offered when the case is genuinely unlinked; the server refuses a second link with
              a 409, so the button disappearing is not the only thing preventing it.
            */}
            {!ticket.userId && (
              <div className="mt-3 space-y-1.5 border-t border-border/60 pt-3">
                <label className="text-micro font-medium text-muted-foreground">
                  Link to a customer account
                </label>
                <div className="flex gap-1.5">
                  <Input
                    value={linkUserId}
                    onChange={(e) => setLinkUserId(e.target.value)}
                    placeholder="Customer ID"
                    className="h-8 text-xs"
                    data-testid="input-link-customer"
                  />
                  <Button
                    size="sm"
                    className="h-8 shrink-0 text-xs"
                    disabled={!linkUserId.trim() || linkCustomer.isPending}
                    onClick={() => linkCustomer.mutate(linkUserId.trim())}
                    data-testid="btn-link-customer"
                  >
                    {linkCustomer.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Link"}
                  </Button>
                </div>
                <p className="text-micro text-muted-foreground">
                  Find the ID in Customer 360, then paste it here. Linking does not move any money —
                  it only attaches the case so the history and trace become reachable.
                </p>
              </div>
            )}
          </div>


          <div className="rounded-xl border border-border/60 bg-card p-4">
            <p className="text-sm font-semibold text-foreground">Actions</p>
            <div className="mt-3 space-y-2">
              {ticket.assignedToAdminId !== adminUserId && (
                <Button
                  size="sm"
                  variant="outline"
                  className="w-full"
                  onClick={() => assign.mutate()}
                  disabled={assign.isPending}
                  data-testid="btn-assign-self"
                >
                  <UserPlus className="mr-1.5 h-3.5 w-3.5" /> Take this case
                </Button>
              )}

              {allowed.includes("RESOLVED") && (
                <div className="space-y-1.5 rounded-lg border border-success/40 bg-success-surface/40 p-2.5">
                  <p className="text-micro font-semibold text-foreground">Resolve this case</p>
                  <select
                    value={resolutionCode}
                    onChange={(e) => setResolutionCode(e.target.value)}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                    data-testid="select-resolution-outcome"
                  >
                    <option value="">How was it resolved?</option>
                    {outcomes.map((o) => (
                      <option key={o.code} value={o.code}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  {selectedResolveOutcome?.refundIssued && (
                    <Input
                      type="number"
                      min="0"
                      step="0.01"
                      value={refundAmount}
                      onChange={(e) => setRefundAmount(e.target.value)}
                      placeholder="Amount refunded (₦)"
                      data-testid="input-refund-amount"
                    />
                  )}
                  <Textarea
                    value={resolution}
                    onChange={(e) => setResolution(e.target.value)}
                    rows={2}
                    placeholder="What was the resolution? The customer will see this."
                    data-testid="input-resolution"
                  />
                  <Button
                    size="sm"
                    className="w-full"
                    onClick={() =>
                      setStatus.mutate({
                        status: "RESOLVED",
                        resolution: resolution.trim(),
                        resolutionCode,
                        ...(selectedResolveOutcome?.refundIssued
                          ? { refundAmount: Number(refundAmount) }
                          : {}),
                      })
                    }
                    disabled={
                      !resolution.trim() ||
                      !resolutionCode ||
                      (selectedResolveOutcome?.refundIssued && !(Number(refundAmount) > 0)) ||
                      setStatus.isPending
                    }
                    data-testid="btn-resolve-ticket"
                  >
                    <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" /> Mark resolved
                  </Button>
                </div>
              )}

              {allowed.includes("REJECTED") && (
                <div className="space-y-1.5 rounded-lg border border-warning/40 bg-warning-surface/40 p-2.5">
                  <p className="text-micro font-semibold text-foreground">
                    Decline the requested resolution
                  </p>
                  <select
                    value={declineCode}
                    onChange={(e) => setDeclineCode(e.target.value)}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                    data-testid="select-decline-outcome"
                  >
                    <option value="">Reason for the decision</option>
                    {declineOutcomes.map((o) => (
                      <option key={o.code} value={o.code}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <Textarea
                    value={declineReason}
                    onChange={(e) => setDeclineReason(e.target.value)}
                    rows={2}
                    placeholder="Explain the decision — the customer will see this. Keep it factual and clear."
                    data-testid="input-decline-reason"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-full border-warning text-warning hover:bg-warning-surface"
                    onClick={() =>
                      setStatus.mutate({
                        status: "REJECTED",
                        resolution: declineReason.trim(),
                        resolutionCode: declineCode,
                      })
                    }
                    disabled={!declineReason.trim() || !declineCode || setStatus.isPending}
                    data-testid="btn-decline-ticket"
                  >
                    Decline (customer sees "Declined")
                  </Button>
                </div>
              )}

              {/* The remaining lifecycle moves. RESOLVED and REJECTED have their own
                  boxes above because each needs an explanation and a structured outcome. */}
              <div className="flex flex-wrap gap-1.5">
                {allowed
                  .filter((s) => s !== "RESOLVED" && s !== "REJECTED")
                  .map((s) => (
                    <Button
                      key={s}
                      size="sm"
                      variant="outline"
                      onClick={() => setStatus.mutate({ status: s })}
                      disabled={setStatus.isPending}
                      data-testid={`btn-status-${s}`}
                    >
                      {humanise(s)}
                    </Button>
                  ))}
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-border/60 bg-card p-4">
            <p className="text-sm font-semibold text-foreground">Timeline</p>
            <ol className="mt-2 space-y-2">
              {timeline.map((e: any) => (
                <li key={e.id} className="text-xs">
                  <span className="font-medium text-foreground">{humanise(e.type)}</span>
                  {e.toStatus && <span className="text-muted-foreground"> → {humanise(e.toStatus)}</span>}
                  <span className="block text-micro text-muted-foreground">
                    {e.actorName ?? e.actorType} · {formatDate(e.createdAt, "d MMM, h:mm a")}
                  </span>
                  {e.detail && <span className="block text-micro text-muted-foreground">{e.detail}</span>}
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}

function Row({ label, value, mono }: { label: string; value?: string | null; mono?: boolean }) {
  if (!value) return null;
  return (
    <div className="flex justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={`text-right text-foreground ${mono ? "break-all font-mono" : ""}`}>{value}</dd>
    </div>
  );
}
