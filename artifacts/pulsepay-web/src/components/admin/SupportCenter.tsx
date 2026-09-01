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
import { formatNaira } from "@/lib/format";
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

type QueueFilter = "open" | "escalated" | "waiting_customer" | "mine" | "resolved" | "closed" | "all";

const FILTERS: { key: QueueFilter; label: string; status?: string }[] = [
  { key: "open", label: "Open" },
  { key: "escalated", label: "Escalated" },
  { key: "waiting_customer", label: "Waiting on customer" },
  { key: "mine", label: "Assigned to me" },
  { key: "resolved", label: "Resolved", status: "RESOLVED" },
  { key: "closed", label: "Closed", status: "CLOSED" },
  { key: "all", label: "All" },
];

const STATUS_TONE: Record<string, "info" | "warning" | "success" | "muted" | "destructive"> = {
  SUBMITTED: "info",
  RECEIVED: "info",
  UNDER_REVIEW: "info",
  ACTION_REQUIRED: "warning",
  ESCALATED: "destructive",
  RESOLVED: "success",
  CLOSED: "muted",
};

const SOURCE_LABEL: Record<string, string> = {
  app: "In-app",
  transaction: "Transaction",
  public: "Public contact",
};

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

export function SupportCenter({ adminUserId }: { adminUserId: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<QueueFilter>("open");
  const [search, setSearch] = useState("");
  const [activeReference, setActiveReference] = useState<string | null>(null);

  const queueKey = ["/api/admin/support/tickets", filter, search];
  const { data: queue, isLoading } = useQuery<{ tickets: QueueTicket[]; counts: any }>({
    queryKey: queueKey,
    queryFn: async () => {
      const f = FILTERS.find((x) => x.key === filter);
      const params = new URLSearchParams();
      if (f?.status) params.set("status", f.status);
      else if (filter !== "all") params.set("filter", filter);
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
                    <Badge variant={STATUS_TONE[t.status] ?? "info"}>{t.status.replace(/_/g, " ")}</Badge>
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
  onBack,
}: {
  reference: string;
  adminUserId: string;
  onBack: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [reply, setReply] = useState("");
  const [resolution, setResolution] = useState("");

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

  const send = useMutation({
    mutationFn: async () =>
      apiRequest("POST", `/api/admin/support/tickets/${reference}/messages`, {
        body: reply.trim(),
        /*
         * Pinned true, not defaulted true.
         *
         * The customer's side of a case is read-only, so a customer-facing reply created a
         * thread where an agent could ask a question nobody could answer. The one thing the
         * customer is told is the resolution. Hard-coding this means the composer cannot post
         * to them even if a future edit reintroduces a toggle.
         */
        internal: true,
        /*
         * Always false now: `requestInformation` moved the case to ACTION_REQUIRED, which is a
         * status meaning "waiting on the customer". Nothing can be waited for from somebody who
         * cannot reply, so setting it would strand the case in a state it can never leave.
         */
        requestInformation: false,
      }),
    onSuccess: () => {
      setReply("");
      refresh();
      toast({ title: "Note added" });
    },
    onError: fail,
  });

  const setStatus = useMutation({
    mutationFn: async (status: string) =>
      apiRequest("PATCH", `/api/admin/support/tickets/${reference}/status`, {
        status,
        ...(status === "RESOLVED" ? { resolution: resolution.trim() } : {}),
      }),
    onSuccess: () => {
      setResolution("");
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

  const { ticket, customer, messages, timeline } = data;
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
                  {ticket.status.replace(/_/g, " ")}
                </Badge>
                <span className="text-micro text-muted-foreground">
                  Customer sees: {ticket.customerFacingStatus?.label}
                </span>
              </div>
            </div>
            <p className="mt-3 whitespace-pre-wrap rounded-lg bg-muted/40 p-3 text-sm text-foreground">
              {ticket.description}
            </p>
          </div>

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
              ── The composer is INTERNAL ONLY ─────────────────────────────────
              The "Reply to the customer" mode and the "I'm asking the customer for
              information" option are gone, along with the checkbox that switched between
              them.

              A case is not a chat. The customer's side is read-only — they cannot type back —
              so a free-text reply created a thread where an agent could ask a question the
              customer had no way to answer. That is worse than not asking: it looks like a
              conversation and behaves like a wall.

              The single customer-facing message on a case is now the RESOLUTION, below. One
              statement, written when there is something definite to say.

              Internal notes stay, unchanged and unchangeable: agents need to annotate a case
              for each other, and `internal` is now pinned true rather than defaulted true, so
              nothing here can post to the customer even by mistake.
            */}
            <div className="space-y-2 border-t border-border/60 p-4">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <StickyNote className="h-3.5 w-3.5" />
                Internal note — the customer never sees this
              </div>
              <Textarea
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                rows={3}
                placeholder="Context for whoever picks this up next…"
                data-testid="input-admin-reply"
              />
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-[11px] text-muted-foreground">
                  To tell the customer something, use Mark resolved.
                </span>
                <Button
                  size="sm"
                  className="ml-auto"
                  onClick={() => send.mutate()}
                  disabled={!reply.trim() || send.isPending}
                  data-testid="btn-admin-send-reply"
                >
                  {send.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <>
                      <Send className="mr-1.5 h-3.5 w-3.5" />
                      Add note
                    </>
                  )}
                </Button>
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
          </div>

          {ticket.transactionReference && (
            <div className="rounded-xl border border-border/60 bg-card p-4">
              <p className="text-sm font-semibold text-foreground">Transaction</p>
              <dl className="mt-2 space-y-1.5 text-xs">
                <Row label="Reference" value={ticket.transactionReference} mono />
                <Row label="Type" value={ticket.transactionType} />
                <Row
                  label="Amount"
                  value={ticket.transactionAmount ? formatNaira(Number(ticket.transactionAmount)) : null}
                />
                <Row label="Status" value={ticket.transactionStatus} />
                <Row label="Other party" value={ticket.transactionCounterparty} />
                <Row label="Provider ref" value={ticket.transactionProviderRef} mono />
              </dl>
            </div>
          )}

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
                <div className="space-y-1.5 rounded-lg border border-border/60 p-2.5">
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
                    onClick={() => setStatus.mutate("RESOLVED")}
                    disabled={!resolution.trim() || setStatus.isPending}
                    data-testid="btn-resolve-ticket"
                  >
                    <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" /> Mark resolved
                  </Button>
                </div>
              )}

              <div className="flex flex-wrap gap-1.5">
                {allowed
                  .filter((s) => s !== "RESOLVED")
                  .map((s) => (
                    <Button
                      key={s}
                      size="sm"
                      variant="outline"
                      onClick={() => setStatus.mutate(s)}
                      disabled={setStatus.isPending}
                      data-testid={`btn-status-${s}`}
                    >
                      {s.replace(/_/g, " ")}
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
                  <span className="font-medium text-foreground">{e.type.replace(/_/g, " ")}</span>
                  {e.toStatus && <span className="text-muted-foreground"> → {e.toStatus.replace(/_/g, " ")}</span>}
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
