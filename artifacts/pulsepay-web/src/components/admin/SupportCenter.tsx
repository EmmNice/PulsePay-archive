import { useState } from "react";
import { displayReferenceFromUuid } from "@/lib/displayReference";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatDate } from "@/lib/formatDate";
import {
  ArrowLeft,
  CheckCircle2,
  Inbox,
  Loader2,
  Lock,
  Plus,
  Search,
  Send,
  StickyNote,
  UserPlus,
  Users,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { formatNaira, humanise } from "@/lib/format";
import { PulseAssistMark } from "@/components/brand/AssistMark";
import { NewSupportCaseDialog } from "./NewSupportCaseDialog";


type QueueFilter =
  | "unassigned"
  | "mine"
  | "open"
  | "waiting_customer"
  | "awaiting_provider"
  | "escalated"
  | "resolved"
  | "rejected"
  | "all";

interface QueueCounts {
  open?: number;
  unassigned?: number;
  mine?: number;
  byStatus?: Record<string, number>;
}

/*
 * One list of views, like a helpdesk sidebar: the two work views first (nobody has it / I have
 * it), then the queue by state. Each shows its count, so there is no second set of summary cards.
 */
const VIEWS: { key: QueueFilter; label: string; count: (c: QueueCounts) => number | undefined }[] = [
  { key: "unassigned", label: "Unassigned", count: (c) => c.unassigned },
  { key: "mine", label: "My cases", count: (c) => c.mine },
  { key: "open", label: "All open", count: (c) => c.open },
  { key: "waiting_customer", label: "Awaiting customer", count: (c) => c.byStatus?.ACTION_REQUIRED ?? 0 },
  { key: "awaiting_provider", label: "Awaiting provider", count: (c) => c.byStatus?.AWAITING_PROVIDER ?? 0 },
  { key: "escalated", label: "Escalated", count: (c) => c.byStatus?.ESCALATED ?? 0 },
  { key: "resolved", label: "Resolved", count: (c) => (c.byStatus?.RESOLVED ?? 0) + (c.byStatus?.CLOSED ?? 0) },
  { key: "rejected", label: "Declined", count: (c) => c.byStatus?.REJECTED ?? 0 },
  { key: "all", label: "All cases", count: () => undefined },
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
  email: "Email",
  admin: "Opened by staff",
};

const PRIORITY_TONE: Record<string, "warning" | "destructive"> = { high: "warning", urgent: "destructive" };

/** Same list and labels as the server (api-server/src/support/departments.ts). */
const DEPARTMENT_OPTIONS = [
  { key: "CUSTOMER_SUPPORT", label: "Customer Support" },
  { key: "ENGINEERING", label: "Technical (Engineering)" },
  { key: "COMPLIANCE", label: "Compliance" },
  { key: "FINANCE", label: "Finance" },
  { key: "RISK", label: "Risk" },
  { key: "OPERATIONS", label: "Operations" },
  { key: "EXECUTIVE", label: "Executive" },
];

/** "5m", "3h", "2d": how long a case has waited, at a glance. */
function age(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${Math.max(m, 1)}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}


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
  assignedToName?: string | null;
  department?: string | null;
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
  onOpenTrace?: (txId: number) => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<QueueFilter>("unassigned");
  const [search, setSearch] = useState("");
  const [activeReference, setActiveReference] = useState<string | null>(null);
  const [caseNumber, setCaseNumber] = useState("");
  const [deptFilter, setDeptFilter] = useState("");
  const [creating, setCreating] = useState(false);

  const queueKey = ["/api/admin/support/tickets", filter, search, deptFilter];
  const { data: queue, isLoading } = useQuery<{
    tickets: QueueTicket[];
    counts: QueueCounts;
    agent?: { department: string | null; isSuperAdmin: boolean };
  }>({
    queryKey: queueKey,
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filter !== "all") params.set("filter", filter);
      if (search.trim()) params.set("search", search.trim());
      if (deptFilter) params.set("department", deptFilter);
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
  const counts: QueueCounts = queue?.counts ?? {};
  // Opens any case by its number. The server decides whether this agent may see it.
  const openByNumber = () => {
    const digits = caseNumber.replace(/\D/g, "");
    if (digits.length !== 6) return;
    setCaseNumber("");
    setActiveReference(`PP-${digits}`);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[16rem] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by reference, name, email, phone or transaction"
            className="h-10 pl-9"
            data-testid="input-support-search"
          />
        </div>
        <form
          className="flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            openByNumber();
          }}
        >
          <Input
            value={caseNumber}
            onChange={(e) => setCaseNumber(e.target.value)}
            placeholder="Case number, e.g. PP-519207"
            className="h-10 w-56 font-mono"
            aria-label="Open a case by its number"
            data-testid="input-open-case-number"
          />
          <Button type="submit" variant="outline" className="h-10" disabled={caseNumber.replace(/\D/g, "").length !== 6} data-testid="btn-open-case-number">
            Open
          </Button>
        </form>
        {queue?.agent?.isSuperAdmin && (
          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            className="h-10 rounded-md border border-border bg-background px-2 text-sm"
            aria-label="Department"
            data-testid="select-queue-department"
          >
            <option value="">All departments</option>
            {DEPARTMENT_OPTIONS.map((d) => (
              <option key={d.key} value={d.key}>
                {d.label}
              </option>
            ))}
          </select>
        )}
        <Button onClick={() => setCreating(true)} className="h-10 gap-1.5" data-testid="button-new-support-case">
          <Plus className="h-4 w-4" /> New case
        </Button>
      </div>

      <div className="-mx-1 flex gap-1 overflow-x-auto border-b border-border/60 px-1" role="tablist" aria-label="Case views">
        {VIEWS.map((v) => {
          const n = queue ? v.count(counts) : undefined;
          const active = filter === v.key;
          return (
            <button
              key={v.key}
              role="tab"
              aria-selected={active}
              onClick={() => setFilter(v.key)}
              className={`-mb-px flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-sm transition-colors ${
                active
                  ? "border-primary font-semibold text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
              data-testid={`support-filter-${v.key}`}
            >
              {v.label}
              {n !== undefined && (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-micro tabular-nums ${
                    active ? "bg-primary-fill text-primary-foreground" : "bg-muted text-muted-foreground"
                  }`}
                >
                  {n}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="overflow-hidden rounded-xl border border-border/60 bg-card">
        {isLoading ? (
          <div className="flex justify-center py-12">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : tickets.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-6 py-14 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-muted">
              <Inbox className="h-5 w-5 text-muted-foreground" />
            </div>
            <p className="text-sm font-semibold text-foreground">
              {search.trim()
                ? "No cases match your search"
                : filter === "unassigned"
                  ? "Every open case has someone on it"
                  : filter === "mine"
                    ? "You aren't holding any open cases"
                    : "No cases here"}
            </p>
            <p className="max-w-xs text-sm text-muted-foreground">
              {filter === "unassigned" && !search.trim()
                ? "New cases from customers land here until someone takes them."
                : "Try another view or search."}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {tickets.map((t) => (
              <button
                key={t.reference}
                onClick={() => setActiveReference(t.reference)}
                className="flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors hover:bg-muted/50"
                data-testid={`support-queue-row-${t.reference}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-3">
                    <p className="truncate text-sm font-semibold text-foreground">{t.subject}</p>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground" title={formatDate(t.createdAt, "d MMM yyyy, h:mm a")}>
                      {age(t.createdAt)}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    {t.customer.name || t.customer.email || "Unknown customer"}
                    {t.transactionReference ? ` · tx ${t.transactionReference}` : ""}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <Badge variant={STATUS_TONE[t.status] ?? "info"}>{humanise(t.status)}</Badge>
                    {PRIORITY_TONE[t.priority] && <Badge variant={PRIORITY_TONE[t.priority]}>{humanise(t.priority)}</Badge>}
                    <span className="font-mono text-micro text-muted-foreground">{t.reference}</span>
                    {t.department && t.department !== "CUSTOMER_SUPPORT" && (
                      <Badge variant="outline">{DEPARTMENT_OPTIONS.find((d) => d.key === t.department)?.label ?? t.department}</Badge>
                    )}
                    <span className="text-micro text-muted-foreground">· {SOURCE_LABEL[t.source] ?? t.source}</span>
                    {t.aiAssisted && (
                      <span className="inline-flex items-center gap-1 text-micro text-muted-foreground">
                        · <PulseAssistMark size={12} /> AI assisted
                      </span>
                    )}
                    {t.assignedToAdminId === adminUserId ? (
                      <Badge variant="muted">Mine</Badge>
                    ) : t.assignedToAdminId ? (
                      <span className="text-micro text-muted-foreground">· {t.assignedToName || "Another agent"}</span>
                    ) : (
                      <Badge variant="info">Unassigned</Badge>
                    )}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      <NewSupportCaseDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(reference) => {
          queryClient.invalidateQueries({ queryKey: ["/api/admin/support/tickets"] });
          setActiveReference(reference);
        }}
      />
    </div>
  );
}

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

  const [linkUserId, setLinkUserId] = useState("");
  const [askForInfo, setAskForInfo] = useState(false);
  const [allowUploads, setAllowUploads] = useState(true);
  const [transferTo, setTransferTo] = useState("");
  const [transferDept, setTransferDept] = useState("");
  const [transferNote, setTransferNote] = useState("");
  const [confirmTakeOver, setConfirmTakeOver] = useState(false);
  const [pickingTx, setPickingTx] = useState(false);
  const [txReferenceInput, setTxReferenceInput] = useState("");

  const { data: outcomeData } = useQuery<{ outcomes: ResolutionOutcome[] }>({
    queryKey: ["/api/admin/support/resolution-outcomes"],
    queryFn: async () =>
      (await apiRequest("GET", "/api/admin/support/resolution-outcomes")).json(),
    staleTime: 5 * 60_000,
  });
  const outcomes = outcomeData?.outcomes ?? [];
  const declineOutcomes = outcomes.filter((o) => !o.upheld && !o.refundIssued);
  const selectedResolveOutcome = outcomes.find((o) => o.code === resolutionCode);

  const key = ["/api/admin/support/tickets", reference];
  const { data, isLoading, error: loadError } = useQuery<any>({
    queryKey: key,
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/admin/support/tickets/${reference}`);
      return await res.json();
    },
    refetchInterval: 15_000,
    retry: false,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const fail = (e: unknown) =>
    toast({ title: "Action failed", description: (e as Error)?.message ?? "Try again", variant: "destructive" });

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

  const send = useMutation({
    mutationFn: async (internal: boolean) =>
      apiRequest("POST", `/api/admin/support/tickets/${reference}/messages`, {
        body: reply.trim(),
        internal,
        requestInformation: !internal && askForInfo,
        allowUploads: !internal && askForInfo && allowUploads,
      }),
    onSuccess: (_d, internal) => {
      const asked = !internal && askForInfo;
      setReply("");
      setAskForInfo(false);
      refresh();
      toast({
        title: internal ? "Note added" : asked ? "Request sent" : "Reply sent",
        description: internal
          ? "Visible to staff only."
          : asked
            ? `The customer has been emailed with the case number${allowUploads ? " and can now add files in the app" : ""}.`
            : "The customer has been notified in-app and by email.",
      });
    },
    onError: fail,
  });

  const setUploads = useMutation({
    mutationFn: async (open: boolean) =>
      apiRequest("POST", `/api/admin/support/tickets/${reference}/customer-uploads`, { open }),
    onSuccess: (_d, open) => {
      refresh();
      toast({ title: open ? "Customer can add files" : "Customer uploads closed" });
    },
    onError: fail,
  });

  const { data: agentData } = useQuery<{
    agents: { id: string; name: string; staffId: string; isYou: boolean; departments: string[] }[];
    departments: { key: string; label: string }[];
  }>({
    queryKey: ["/api/admin/support/agents"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/agents")).json(),
    staleTime: 60_000,
  });
  // People who work the department the case would land in.
  const landingDept = transferDept || data?.ticket?.department || "CUSTOMER_SUPPORT";
  const otherAgents = (agentData?.agents ?? []).filter((a) => !a.isYou && a.departments?.includes(landingDept));
  const departments = agentData?.departments ?? [];

  const transfer = useMutation({
    mutationFn: async () =>
      apiRequest("POST", `/api/admin/support/tickets/${reference}/transfer`, {
        ...(transferDept ? { department: transferDept } : {}),
        ...(transferTo ? { adminId: transferTo } : {}),
        note: transferNote.trim() || undefined,
      }),
    onSuccess: () => {
      const name = otherAgents.find((a) => a.id === transferTo)?.name;
      const dept = departments.find((d) => d.key === transferDept)?.label;
      setTransferTo("");
      setTransferDept("");
      setTransferNote("");
      toast({
        title: "Case passed on",
        description: name ? `${name} now holds this case.` : `It is waiting in the ${dept ?? "department"} queue.`,
      });
      onBack();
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
    mutationFn: async (takeOver: boolean) =>
      apiRequest("POST", `/api/admin/support/tickets/${reference}/assign`, takeOver ? { takeOver: true } : {}),
    onSuccess: (_d, takeOver) => {
      setConfirmTakeOver(false);
      refresh();
      queryClient.invalidateQueries({ queryKey: ["/api/admin/support/tickets"] });
      toast({ title: takeOver ? "You took over this case" : "This case is yours" });
    },
    onError: (e) => {
      setConfirmTakeOver(false);
      refresh();
      fail(e);
    },
  });

  if (loadError && !data) {
    return (
      <div className="space-y-4">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
          data-testid="btn-back-to-queue"
        >
          <ArrowLeft className="h-4 w-4" /> Back to queue
        </button>
        <div className="mx-auto max-w-xl rounded-xl border border-border/60 bg-card p-5 text-sm" data-testid="support-case-unavailable">
          <p className="font-semibold text-foreground">You can't open case {reference}</p>
          <p className="mt-1 text-muted-foreground">{(loadError as Error)?.message || "It may not exist."}</p>
        </div>
      </div>
    );
  }

  if (isLoading || !data) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  /*
   * A case is worked by the agent holding it. Until then the console shows the outline and the
   * Take / Take over choice, and the server sends nothing more.
   */
  if (data.locked) {
    const t = data.ticket;
    const heldBy: string | null = t.assignedToAdminId ? t.assignedToName || "Another agent" : null;
    return (
      <div className="space-y-4">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
          data-testid="btn-back-to-queue"
        >
          <ArrowLeft className="h-4 w-4" /> Back to queue
        </button>
        <div className="mx-auto max-w-xl rounded-xl border border-border/60 bg-card p-5" data-testid="support-case-locked">
          <p className="font-mono text-xs text-muted-foreground">{t.reference}</p>
          <h3 className="mt-0.5 text-base font-bold text-foreground">{t.subject}</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {t.category} / {t.issueType} · {SOURCE_LABEL[t.source] ?? t.source} · opened{" "}
            {formatDate(t.createdAt, "d MMM yyyy, h:mm a")}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <Badge variant={STATUS_TONE[t.status] ?? "info"}>{humanise(t.status)}</Badge>
            {PRIORITY_TONE[t.priority] && <Badge variant={PRIORITY_TONE[t.priority]}>{humanise(t.priority)}</Badge>}
          </div>

          <div className="mt-4 flex items-start gap-2 rounded-lg bg-muted/50 p-3 text-sm text-foreground">
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            <p>
              {heldBy
                ? `${heldBy} is handling this case${t.assignedAt ? ` (since ${formatDate(t.assignedAt, "d MMM, h:mm a")})` : ""}. Ask them to pass it to you if you need it.`
                : `This case is waiting in the ${t.departmentLabel ?? "support"} queue. Take it to read the details and reply.`}
            </p>
          </div>

          {!data.canHandleCases ? (
            <p className="mt-3 text-sm text-warning">
              Your account isn't set up to work support cases. Ask a super admin to add the Support role or a department.
            </p>
          ) : !heldBy ? (
            <Button className="mt-4 w-full" onClick={() => assign.mutate(false)} disabled={assign.isPending} data-testid="btn-assign-self">
              {assign.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <><UserPlus className="mr-1.5 h-4 w-4" /> Take this case</>}
            </Button>
          ) : !data.canTakeOver ? null : !confirmTakeOver ? (
            // Super admins only: reassigning a case from someone who is away.
            <Button variant="outline" className="mt-4 w-full" onClick={() => setConfirmTakeOver(true)} data-testid="btn-take-over">
              <UserPlus className="mr-1.5 h-4 w-4" /> Reassign to me
            </Button>
          ) : (
            <div className="mt-4 space-y-2 rounded-lg border border-warning/40 bg-warning-surface/40 p-3">
              <p className="text-sm text-foreground">
                {heldBy} will lose this case and it will move to you. This is recorded on the case and in the audit log.
              </p>
              <div className="flex gap-2">
                <Button size="sm" onClick={() => assign.mutate(true)} disabled={assign.isPending} data-testid="btn-confirm-take-over">
                  {assign.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Yes, reassign"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmTakeOver(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>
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
        {}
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

          {}
          {}
          {}
          {!ticket.transactionReference && (
            <div className="rounded-xl border border-border/60 bg-card p-4">
              <p className="text-sm font-semibold text-foreground">Related transaction</p>
              <p className="mt-1.5 text-xs text-muted-foreground">
                No transaction is attached, so there is nothing to check with the payment partner yet.
              </p>

              {!ticket.userId ? (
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
                  {}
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
                <Row label="Customer reference" value={displayReferenceFromUuid(ticket.transactionReference) ?? ticket.transactionReference} mono />
                <Row label="Internal reference" value={ticket.transactionReference} mono />
                <Row label="Type" value={ticket.transactionType ? humanise(ticket.transactionType) : null} />
                <Row
                  label="Amount"
                  value={ticket.transactionAmount ? formatNaira(Number(ticket.transactionAmount)) : null}
                />
                {}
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

              {}
              {linkedTransaction && (
                <div className="mt-3 border-t border-border/50 pt-2">
                  <p className="text-micro font-semibold text-muted-foreground">
                    Reconciliation for this transaction
                  </p>

                  {}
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
                      {}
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
                    {}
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

              {}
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
                      {}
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

            {}
            <div className="space-y-2 border-t border-border/60 p-4">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Send className="h-3.5 w-3.5" />
                Reply to the customer, or leave a note for staff
              </div>
              <Textarea
                value={reply}
                onChange={(e) => setReply(e.target.value)}
                rows={3}
                placeholder={askForInfo ? "What do you need from the customer? They'll get this by email." : "Type your message…"}
                data-testid="input-admin-reply"
              />
              {!["RESOLVED", "REJECTED", "CLOSED"].includes(ticket.status) && (
                <div className="space-y-1.5 rounded-lg bg-muted/40 p-2.5 text-xs">
                  <label className="flex items-center gap-2 text-foreground">
                    <input
                      type="checkbox"
                      checked={askForInfo}
                      onChange={(e) => setAskForInfo(e.target.checked)}
                      data-testid="check-request-information"
                    />
                    Ask the customer for information
                  </label>
                  {askForInfo && (
                    <label className="ml-5 flex items-center gap-2 text-foreground">
                      <input
                        type="checkbox"
                        checked={allowUploads}
                        onChange={(e) => setAllowUploads(e.target.checked)}
                        data-testid="check-allow-uploads"
                      />
                      Let them add photos or files to the case in the app
                    </label>
                  )}
                  {askForInfo && (
                    <p className="ml-5 text-micro text-muted-foreground">
                      The case moves to Awaiting Customer. They get one email with the case number and your message.
                    </p>
                  )}
                </div>
              )}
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
                      {askForInfo ? "Send request" : "Send to customer"}
                    </>
                  )}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => send.mutate(true)}
                  disabled={!reply.trim() || send.isPending || askForInfo}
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

        {}
        <div className="space-y-4">
          {/*
            Files the customer attached in the app. Downloaded, never rendered here: they are
            customer-supplied content. Served only to staff by the admin route.
          */}
          <div className="rounded-xl border border-border/60 bg-card p-4" data-testid="admin-ticket-customer-attachments">
            <p className="text-sm font-semibold text-foreground">Files from the customer</p>
            {Array.isArray(data.customerAttachments) && data.customerAttachments.length > 0 ? (
              <ul className="mt-2 space-y-1.5 text-xs">
                {data.customerAttachments.map((f: any) => (
                  <li key={f.id} className="flex items-center justify-between gap-2">
                    <a
                      className="truncate text-primary underline-offset-2 hover:underline"
                      href={`/api/admin/support/customer-attachments/${f.id}`}
                      download
                    >
                      {f.filename}
                    </a>
                    <span className="shrink-0 text-muted-foreground">
                      {Math.max(1, Math.round(Number(f.sizeBytes ?? 0) / 1024))} KB
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1.5 text-xs text-muted-foreground">No files yet.</p>
            )}
            {ticket.status !== "CLOSED" && (
              <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/60 pt-3 text-xs">
                <span className="text-muted-foreground">
                  Customer uploads: <span className="font-semibold text-foreground">{ticket.customerUploadsOpen ? "Open" : "Closed"}</span>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  onClick={() => setUploads.mutate(!ticket.customerUploadsOpen)}
                  disabled={setUploads.isPending}
                  data-testid="btn-toggle-customer-uploads"
                >
                  {ticket.customerUploadsOpen ? "Close uploads" : "Open uploads"}
                </Button>
              </div>
            )}
          </div>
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

            {}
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
              <div className="space-y-1.5 rounded-lg border border-border/60 p-2.5" data-testid="support-transfer">
                <p className="flex items-center gap-1.5 text-micro font-semibold text-foreground">
                  <Users className="h-3.5 w-3.5" /> You hold this case · {ticket.departmentLabel}
                </p>
                <select
                  value={transferDept}
                  onChange={(e) => {
                    setTransferDept(e.target.value);
                    setTransferTo("");
                  }}
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                  data-testid="select-transfer-department"
                >
                  <option value="">Keep in {ticket.departmentLabel}</option>
                  {departments
                    .filter((d) => d.key !== ticket.department)
                    .map((d) => (
                      <option key={d.key} value={d.key}>
                        Send to {d.label}
                      </option>
                    ))}
                </select>
                <select
                  value={transferTo}
                  onChange={(e) => setTransferTo(e.target.value)}
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground"
                  data-testid="select-transfer-agent"
                >
                  <option value="">{transferDept ? "Anyone in that department" : "Pass to a person…"}</option>
                  {otherAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.staffId})
                    </option>
                  ))}
                </select>
                {(transferTo || transferDept) && (
                  <>
                    <Textarea
                      value={transferNote}
                      onChange={(e) => setTransferNote(e.target.value)}
                      rows={2}
                      placeholder="Handover note for them (optional, staff only)"
                      data-testid="input-transfer-note"
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      className="w-full"
                      onClick={() => transfer.mutate()}
                      disabled={transfer.isPending}
                      data-testid="btn-transfer-case"
                    >
                      {transfer.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Pass the case"}
                    </Button>
                  </>
                )}
                {agentData && otherAgents.length === 0 && (
                  <p className="text-micro text-muted-foreground">
                    Nobody else works {transferDept ? "that department" : "this department"} right now.
                  </p>
                )}
                {transferDept && (
                  <p className="text-micro text-muted-foreground">
                    Once it moves, only that department can open the case.
                  </p>
                )}
              </div>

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

              {}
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
