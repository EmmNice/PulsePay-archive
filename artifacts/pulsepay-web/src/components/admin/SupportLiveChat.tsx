import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Hand,
  Loader2,
  MessageSquare,
  RefreshCw,
  Send,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { formatDate } from "@/lib/formatDate";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import { staffDraftAfterEdit, tokenForStaffDraft, type PendingStaffDraft } from "./liveChatDraft";

type SessionStatus = "AI_ACTIVE" | "ESCALATION_PENDING" | "HUMAN_ACTIVE" | "RESOLVED";
type Priority = "LOW" | "NORMAL" | "HIGH" | "URGENT";
type ReferenceDisposition = "unknown" | "provided" | "unavailable" | "not_applicable";

interface EscalationDossier {
  id: number;
  sessionId: number;
  category: string;
  referenceDisposition: ReferenceDisposition;
  referenceDetails: Record<string, unknown> | null;
  referenceAvailable: boolean;
  issueDescription: string;
  troubleshootingContext: string | null;
  summary: string | null;
  missingInformation: string | null;
  reason: string;
  priority: Priority;
  createdAt: string;
  escalatedAt: string;
  assignedStaffId: string | null;
  assignedStaffName: string | null;
  assignedAt: string | null;
  resolvedAt: string | null;
  resolvedByStaffId: string | null;
  resolvedByStaffName: string | null;
  resolutionCode: string | null;
  resolutionNotes: string | null;
  updatedAt: string;
}

interface LiveSession {
  id: number;
  userId?: string;
  status: SessionStatus;
  title: string | null;
  preview: string | null;
  agentName: string | null;
  agentStaffId: string | null;
  department?: string | null;
  departmentLabel?: string | null;
  unreadFromCustomer?: number;
  waitingSince: string | null;
  claimedAt: string | null;
  closedAt: string | null;
  updatedAt: string;
  category?: string;
  priority?: Priority;
  summary?: string | null;
  escalatedAt?: string;
  escalation?: EscalationDossier;
}

interface LiveMessage {
  id: number;
  seq: number;
  author: "customer" | "assistant" | "agent" | "system";
  authorName: string | null;
  text: string;
  createdAt: string;
}

interface CustomerSummary {
  id: string;
  name: string | null;
  email: string | null;
  phone?: string | null;
  kycTier: string | number | null;
}

const STATUS_TONE: Record<SessionStatus, "warning" | "info" | "success" | "muted"> = {
  AI_ACTIVE: "muted",
  ESCALATION_PENDING: "warning",
  HUMAN_ACTIVE: "info",
  RESOLVED: "success",
};

const STATUS_LABEL: Record<SessionStatus, string> = {
  AI_ACTIVE: "AI active",
  ESCALATION_PENDING: "Waiting for takeover",
  HUMAN_ACTIVE: "Agent connected",
  RESOLVED: "Resolved",
};

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function socketUrl(ticket: string, sinceSeq?: number): string {
  const base = API_BASE || window.location.origin;
  const url = new URL("/api/support/chat/socket", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  if (sinceSeq !== undefined) url.searchParams.set("sinceSeq", String(sinceSeq));
  return url.toString();
}

/** "transactionReference" → "Transaction reference". */
function readableKey(key: string): string {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function SupportLiveChat({ adminUserId }: { adminUserId: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [openId, setOpenId] = useState<number | null>(null);

  const {
    data: queue,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery<{ sessions: LiveSession[]; counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/live"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/live")).json(),
    refetchInterval: (query) =>
      ((query.state.data as { counts?: Record<string, number> } | undefined)?.counts
        ?.ESCALATION_PENDING ?? 0) > 0
        ? 5_000
        : 12_000,
    refetchOnWindowFocus: true,
  });

  // Queue events are the fast path. Polling above remains the durable recovery path.
  useEffect(() => {
    let socket: WebSocket | null = null;
    let closing = false;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const connect = async () => {
      if (closing) return;
      try {
        const response = await apiRequest("POST", "/api/admin/support/live/ticket");
        const { ticket } = (await response.json()) as { ticket: string };
        if (closing || !ticket) return;
        socket = new WebSocket(socketUrl(ticket));
        socket.onopen = () => {
          attempt = 0;
          heartbeat = setInterval(() => {
            try {
              socket?.send(JSON.stringify({ t: "ping" }));
            } catch {
              // onclose retries; REST polling continues independently.
            }
          }, 25_000);
        };
        socket.onmessage = (event) => {
          try {
            const frame = JSON.parse(String(event.data));
            if (frame.t === "queue") {
              void queryClient.invalidateQueries({ queryKey: ["/api/admin/support/live"] });
            }
          } catch {
            // A malformed frame must not stop later queue events.
          }
        };
        socket.onclose = () => {
          if (heartbeat) clearInterval(heartbeat);
          if (!closing) retry = setTimeout(connect, Math.min(1_000 * 2 ** attempt++, 20_000));
        };
      } catch {
        if (!closing) retry = setTimeout(connect, Math.min(1_000 * 2 ** attempt++, 20_000));
      }
    };

    void connect();
    return () => {
      closing = true;
      if (retry) clearTimeout(retry);
      if (heartbeat) clearInterval(heartbeat);
      socket?.close();
    };
  }, [queryClient]);

  const waitingCount = queue?.counts?.ESCALATION_PENDING ?? 0;
  const sessions = queue?.sessions ?? [];

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
      <div className="overflow-hidden rounded-xl border border-border/60 bg-card">
        <div className="border-b border-border/60 px-4 py-3">
          <p className="text-sm font-semibold">Current live escalation queue</p>
          <p className="mt-0.5 text-caption text-muted-foreground">
            Waiting chats are ordered by priority, then escalation time. Takeover is explicit.
          </p>
        </div>

        {waitingCount > 0 && (
          <div
            className="flex items-center gap-2 border-b border-warning/30 bg-warning-surface px-4 py-2"
            data-testid="live-chat-waiting-banner"
          >
            <Circle className="h-2 w-2 shrink-0 animate-pulse fill-warning text-warning" />
            <p className="text-caption font-semibold text-foreground">
              {waitingCount === 1
                ? "1 customer is waiting for takeover"
                : `${waitingCount} customers are waiting for takeover`}
            </p>
          </div>
        )}

        {isLoading ? (
          <div className="flex justify-center py-12">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : isError ? (
          <div className="px-5 py-10 text-center" data-testid="live-chat-queue-error">
            <AlertCircle className="mx-auto mb-2 h-7 w-7 text-destructive" />
            <p className="text-sm font-medium">Could not load the live queue</p>
            <p className="mt-1 text-xs text-destructive">
              {errorText(error, "The live queue is temporarily unavailable.")}
            </p>
            <Button className="mt-3" size="sm" variant="outline" onClick={() => void refetch()}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> Retry
            </Button>
          </div>
        ) : sessions.length === 0 ? (
          <div className="py-12 text-center" data-testid="live-chat-empty">
            <CheckCircle2 className="mx-auto mb-2 h-7 w-7 text-success" />
            <p className="text-sm font-medium">No current live escalations</p>
            <p className="mt-1 px-6 text-xs text-muted-foreground">
              Conversations appear here only after the server places them in the escalation queue.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-border/60">
            {sessions.map((item) => {
              const mine = Boolean(item.agentStaffId && item.agentStaffId === adminUserId);
              return (
                <li key={item.id}>
                  <button
                    onClick={() => setOpenId(item.id)}
                    data-testid={`live-chat-session-${item.id}`}
                    className={`w-full px-4 py-3 text-left transition-colors hover:bg-muted/40 ${
                      openId === item.id ? "bg-muted/60" : ""
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <Badge variant={STATUS_TONE[item.status]}>{STATUS_LABEL[item.status]}</Badge>
                      {item.priority && (
                        <Badge variant={item.priority === "URGENT" ? "warning" : "outline"}>
                          {item.priority}
                        </Badge>
                      )}
                      {mine && <Badge variant="muted">Mine</Badge>}
                      {!!item.unreadFromCustomer && (
                        <span className="ml-auto flex items-center gap-1 text-micro font-semibold text-warning">
                          <Circle className="h-2 w-2 fill-current" />
                          {item.unreadFromCustomer}
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 truncate text-sm font-medium">
                      {item.category || "Support escalation"}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {item.summary || "No summary available"}
                    </p>
                    <p className="mt-1 text-caption text-muted-foreground">
                      {item.status === "ESCALATION_PENDING" && item.waitingSince
                        ? `Waiting since ${formatDate(item.waitingSince, "h:mm a")}`
                        : item.agentName
                          ? `Assigned to ${item.agentName}`
                          : formatDate(item.updatedAt, "d MMM, h:mm a")}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {openId === null ? (
        <div className="flex items-center justify-center rounded-xl border border-dashed border-border/60 p-12">
          <div className="text-center">
            <MessageSquare className="mx-auto mb-2 h-7 w-7 text-muted-foreground" />
            <p className="text-sm font-medium">Select a live escalation</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Review the persisted dossier and transcript before taking over.
            </p>
          </div>
        </div>
      ) : (
        <Conversation
          sessionId={openId}
          adminUserId={adminUserId}
          onChanged={() => queryClient.invalidateQueries({ queryKey: ["/api/admin/support/live"] })}
          toast={toast}
        />
      )}
    </div>
  );
}

function Conversation({
  sessionId,
  adminUserId,
  onChanged,
  toast,
}: {
  sessionId: number;
  adminUserId: string;
  onChanged: () => void;
  toast: ReturnType<typeof useToast>["toast"];
}) {
  const [messages, setMessages] = useState<LiveMessage[]>([]);
  const [session, setSession] = useState<LiveSession | null>(null);
  const [escalation, setEscalation] = useState<EscalationDossier | null>(null);
  const [customer, setCustomer] = useState<CustomerSummary | null>(null);
  const [draft, setDraft] = useState("");
  const [live, setLive] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(true);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement | null>(null);
  const lastSeq = useRef(0);
  const activeSessionId = useRef<number | null>(sessionId);
  const detailVersion = useRef(0);
  const pendingSend = useRef<PendingStaffDraft | null>(null);
  activeSessionId.current = sessionId;

  const absorb = useCallback((incoming: LiveMessage[]) => {
    if (!incoming?.length) return;
    setMessages((previous) => {
      const bySeq = new Map(previous.map((message) => [message.seq, message]));
      for (const message of incoming) bySeq.set(message.seq, message);
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      for (const message of merged) lastSeq.current = Math.max(lastSeq.current, message.seq);
      return merged;
    });
  }, []);

  const loadDetail = useCallback(
    async (sinceSeq = 0) => {
      const requestedSessionId = sessionId;
      const version = ++detailVersion.current;
      const response = await apiRequest(
        "GET",
        `/api/admin/support/live/${requestedSessionId}${sinceSeq ? `?sinceSeq=${sinceSeq}` : ""}`,
      );
      const data = (await response.json()) as {
        session: LiveSession;
        escalation: EscalationDossier | null;
        customer: CustomerSummary | null;
        messages: LiveMessage[];
      };
      if (activeSessionId.current !== requestedSessionId || detailVersion.current !== version) {
        return data;
      }
      setSession(data.session);
      setEscalation(data.escalation);
      setCustomer(data.customer);
      absorb(data.messages ?? []);
      setDetailError(null);
      return data;
    },
    [sessionId, absorb],
  );

  const loadDetailRef = useRef(loadDetail);
  loadDetailRef.current = loadDetail;
  const absorbRef = useRef(absorb);
  absorbRef.current = absorb;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  useEffect(() => {
    let cancelled = false;
    setMessages([]);
    setSession(null);
    setEscalation(null);
    setCustomer(null);
    setDetailError(null);
    setActionError(null);
    pendingSend.current = null;
    setLoadingDetail(true);
    lastSeq.current = 0;
    loadDetailRef
      .current()
      .catch((error) => {
        if (!cancelled) setDetailError(errorText(error, "Could not load that conversation."));
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
      if (activeSessionId.current === sessionId) activeSessionId.current = null;
      ++detailVersion.current;
    };
  }, [sessionId]);

  useEffect(() => {
    if (!session) return;
    let socket: WebSocket | null = null;
    let closing = false;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const connect = async () => {
      if (closing) return;
      try {
        const response = await apiRequest("POST", `/api/admin/support/live/${sessionId}/ticket`);
        const { ticket } = (await response.json()) as { ticket: string };
        if (closing || !ticket) return;
        socket = new WebSocket(socketUrl(ticket, lastSeq.current));
        socket.onopen = () => {
          if (activeSessionId.current !== sessionId) {
            socket?.close();
            return;
          }
          attempt = 0;
          heartbeat = setInterval(() => socket?.send(JSON.stringify({ t: "ping" })), 25_000);
        };
        socket.onmessage = (event) => {
          try {
            const frame = JSON.parse(String(event.data));
            const frameSessionId = frame.sessionId ?? frame.message?.sessionId;
            if (
              activeSessionId.current !== sessionId ||
              (frameSessionId != null && frameSessionId !== sessionId)
            ) return;
            if (frame.t === "hello") {
              ++detailVersion.current;
              setSession((current) =>
                current
                  ? { ...current, status: frame.status, agentName: frame.agentName }
                  : current,
              );
              setLive(true);
              void loadDetailRef.current(lastSeq.current).catch((error) => {
                if (activeSessionId.current === sessionId) {
                  setDetailError(errorText(error, "Could not refresh assignment details."));
                }
              });
            }
            if (frame.t === "message") {
              ++detailVersion.current;
              absorbRef.current([frame.message]);
            }
            if (frame.t === "status") {
              ++detailVersion.current;
              setSession((current) =>
                current
                  ? { ...current, status: frame.status, agentName: frame.agentName }
                  : current,
              );
              // Status frames are customer-safe. Refresh the staff detail to recover authoritative
              // assignment IDs and dossier timestamps before enabling owner-only controls.
              void loadDetailRef.current(lastSeq.current).catch((error) => {
                if (activeSessionId.current === sessionId) {
                  setDetailError(errorText(error, "Could not refresh assignment details."));
                }
              });
              onChangedRef.current();
            }
            if (frame.t === "queue") onChangedRef.current();
          } catch {
            // Ignore one malformed frame without interrupting delivery.
          }
        };
        socket.onclose = () => {
          if (activeSessionId.current === sessionId) setLive(false);
          if (heartbeat) clearInterval(heartbeat);
          if (!closing) retry = setTimeout(connect, Math.min(1_000 * 2 ** attempt++, 20_000));
        };
      } catch {
        setLive(false);
        if (!closing) retry = setTimeout(connect, Math.min(1_000 * 2 ** attempt++, 20_000));
      }
    };

    void connect();
    return () => {
      closing = true;
      if (retry) clearTimeout(retry);
      if (heartbeat) clearInterval(heartbeat);
      socket?.close();
    };
  }, [sessionId, Boolean(session)]);

  useEffect(() => {
    if (live || loadingDetail) return;
    let cancelled = false;
    const tick = async () => {
      try {
        await loadDetailRef.current(lastSeq.current);
      } catch (error) {
        if (!cancelled) setDetailError(errorText(error, "Could not refresh this conversation."));
      }
    };
    void tick();
    const timer = setInterval(() => {
      if (!cancelled) void tick();
    }, 4_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId, live, loadingDetail]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  const takeover = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", `/api/admin/support/live/${sessionId}/takeover`)).json(),
    onMutate: () => setActionError(null),
    onSuccess: (data: any) => {
      if (activeSessionId.current !== sessionId) return;
      ++detailVersion.current;
      setSession(data.session);
      setEscalation(data.escalation);
      onChanged();
      toast({ title: "You're in the chat", description: "The customer has been told you've joined." });
    },
    onError: (error: any) => {
      if (activeSessionId.current !== sessionId) return;
      ++detailVersion.current;
      const message = errorText(error, "Could not take over this chat.");
      setActionError(message);
      if (error?.data?.session) setSession(error.data.session);
      toast({
        title: error?.code === "TAKEOVER_CONFLICT" ? "Takeover was not available" : "Could not take over",
        description: message,
        variant: "destructive",
      });
      void loadDetailRef.current(lastSeq.current).catch(() => undefined);
      onChanged();
    },
  });

  const send = useMutation({
    mutationFn: async (text: string) => {
      const logicalSend = tokenForStaffDraft(
        pendingSend.current,
        text,
        () => globalThis.crypto?.randomUUID?.() ?? `a-${Date.now()}`,
      );
      pendingSend.current = logicalSend;
      return (
        await apiRequest("POST", `/api/admin/support/live/${sessionId}/messages`, {
          text,
          clientToken: logicalSend.token,
        })
      ).json();
    },
    onMutate: () => setActionError(null),
    onSuccess: (data: any) => {
      if (activeSessionId.current !== sessionId) return;
      pendingSend.current = null;
      setDraft("");
      if (data?.message) absorb(data.message ? [data.message] : []);
      onChanged();
    },
    onError: (error: any) => {
      if (activeSessionId.current !== sessionId) return;
      const message = errorText(error, "Could not send that reply.");
      setActionError(message);
      toast({ title: "Could not send", description: message, variant: "destructive" });
    },
  });

  const resolve = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", `/api/admin/support/live/${sessionId}/resolve`)).json(),
    onMutate: () => setActionError(null),
    onSuccess: (data: any) => {
      if (activeSessionId.current !== sessionId) return;
      ++detailVersion.current;
      setSession(data.session);
      setEscalation(data.escalation);
      onChanged();
      toast({ title: "Chat resolved" });
    },
    onError: (error: any) => {
      if (activeSessionId.current !== sessionId) return;
      const message = errorText(error, "Could not resolve this chat.");
      setActionError(message);
      toast({ title: "Could not resolve", description: message, variant: "destructive" });
    },
  });

  const [passing, setPassing] = useState(false);
  const [passDept, setPassDept] = useState("");
  const [passTo, setPassTo] = useState("");
  const { data: people } = useQuery<{
    agents: { id: string; name: string; staffId: string; departments: string[]; isYou: boolean }[];
    departments: { key: string; label: string }[];
  }>({
    queryKey: ["/api/admin/support/agents"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/agents")).json(),
    staleTime: 60_000,
    enabled: passing,
  });
  const chatDept = passDept || session?.department || "CUSTOMER_SUPPORT";
  const passPeople = (people?.agents ?? []).filter((a) => !a.isYou && a.departments.includes(chatDept));

  const transfer = useMutation({
    mutationFn: async () =>
      (
        await apiRequest("POST", `/api/admin/support/live/${sessionId}/transfer`, {
          ...(passDept ? { department: passDept } : {}),
          ...(passTo ? { adminId: passTo } : {}),
        })
      ).json(),
    onMutate: () => setActionError(null),
    onSuccess: (data: any) => {
      if (activeSessionId.current !== sessionId) return;
      ++detailVersion.current;
      setSession(data.session);
      setEscalation(data.escalation);
      setPassing(false);
      setPassDept("");
      setPassTo("");
      onChanged();
      toast({ title: "Chat passed on" });
    },
    onError: (error: any) => {
      if (activeSessionId.current !== sessionId) return;
      setActionError(errorText(error, "Could not pass this chat on."));
    },
  });

  const resolved = session?.status === "RESOLVED";
  const mine = Boolean(session?.agentStaffId && session.agentStaffId === adminUserId);
  const canControl = session?.status === "HUMAN_ACTIVE" && mine;
  const header = useMemo(() => customer?.name || "Customer", [customer?.name]);

  if (loadingDetail && !session) {
    return (
      <div className="flex min-h-[520px] items-center justify-center rounded-xl border border-border/60 bg-card">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (detailError && !session) {
    return (
      <div
        className="flex min-h-[520px] items-center justify-center rounded-xl border border-border/60 bg-card p-8 text-center"
        data-testid="live-chat-detail-error"
      >
        <div>
          <AlertCircle className="mx-auto mb-2 h-7 w-7 text-destructive" />
          <p className="text-sm font-medium">Could not load this conversation</p>
          <p className="mt-1 text-xs text-destructive">{detailError}</p>
          <Button
            className="mt-3"
            size="sm"
            variant="outline"
            onClick={() => {
              setLoadingDetail(true);
              void loadDetail()
                .catch((error) => setDetailError(errorText(error, "Could not load that conversation.")))
                .finally(() => setLoadingDetail(false));
            }}
          >
            Retry
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-[520px] flex-col rounded-xl border border-border/60 bg-card">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-4 py-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">{header}</p>
          <p className="text-caption text-muted-foreground">
            {session ? STATUS_LABEL[session.status] : "…"}
            {session?.agentName ? ` · ${session.agentName}` : ""}
            {session?.departmentLabel ? ` · ${session.departmentLabel}` : ""}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <span
            className={`flex items-center gap-1 text-caption ${live ? "text-success" : "text-muted-foreground"}`}
            data-testid="live-chat-connection"
          >
            <Circle className={`h-2 w-2 ${live ? "fill-current" : ""}`} />
            {live ? "Live" : "Reconnecting"}
          </span>
          {session?.status === "ESCALATION_PENDING" && (
            <Button
              size="sm"
              onClick={() => takeover.mutate()}
              disabled={takeover.isPending}
              data-testid="btn-live-chat-takeover"
            >
              {takeover.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Hand className="mr-1.5 h-3.5 w-3.5" />
              )}
              Take Over Chat
            </Button>
          )}
          {canControl && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setPassing((v) => !v)}
              data-testid="btn-live-chat-pass"
            >
              Pass on
            </Button>
          )}
          {!resolved && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => resolve.mutate()}
              disabled={!canControl || resolve.isPending}
              data-testid="btn-live-chat-resolve"
            >
              Resolve
            </Button>
          )}
        </div>
      </div>

      {(detailError || actionError) && (
        <div
          className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive-surface px-3 py-2 text-xs text-destructive"
          data-testid="live-chat-action-error"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{actionError || detailError}</span>
        </div>
      )}

      {passing && canControl && (
        <div className="mx-4 mt-3 space-y-2 rounded-lg border border-border/60 p-3" data-testid="live-chat-pass">
          <div className="grid gap-2 sm:grid-cols-2">
            <select
              value={passDept}
              onChange={(e) => {
                setPassDept(e.target.value);
                setPassTo("");
              }}
              className="rounded-md border border-border bg-background px-2 py-1.5 text-sm"
              data-testid="select-live-chat-department"
            >
              <option value="">Same department</option>
              {(people?.departments ?? []).map((d) => (
                <option key={d.key} value={d.key}>
                  {d.label}
                </option>
              ))}
            </select>
            <select
              value={passTo}
              onChange={(e) => setPassTo(e.target.value)}
              className="rounded-md border border-border bg-background px-2 py-1.5 text-sm"
              data-testid="select-live-chat-person"
            >
              <option value="">{passDept ? "Anyone in that department" : "Choose a person…"}</option>
              {passPeople.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.staffId})
                </option>
              ))}
            </select>
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={() => transfer.mutate()}
              disabled={(!passDept && !passTo) || transfer.isPending}
              data-testid="btn-live-chat-pass-confirm"
            >
              {transfer.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Pass chat"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setPassing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {escalation && <Dossier escalation={escalation} customer={customer} />}

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4" style={{ maxHeight: 460 }}>
        {messages.map((message) => (
          <Bubble key={message.seq} message={message} />
        ))}
        <div ref={bottom} />
      </div>

      {resolved ? (
        <div className="border-t border-border/60 bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
          This chat is resolved.
        </div>
      ) : (
        <div className="space-y-2 border-t border-border/60 p-3">
          <Textarea
            value={draft}
            onChange={(event) => {
              const next = event.target.value;
              setDraft(next);
              setActionError(null);
              pendingSend.current = staffDraftAfterEdit(pendingSend.current, next);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && draft.trim() && canControl) {
                event.preventDefault();
                send.mutate(draft.trim());
              }
            }}
            rows={2}
            placeholder={
              canControl
                ? "Type your reply"
                : session?.status === "ESCALATION_PENDING"
                  ? "Take over this chat to reply"
                  : `${session?.agentName || "Another agent"} is handling this chat`
            }
            disabled={!canControl || send.isPending}
            data-testid="input-live-chat-reply"
          />
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => send.mutate(draft.trim())}
              disabled={!canControl || !draft.trim() || send.isPending}
              data-testid="btn-live-chat-send"
            >
              {send.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <Send className="mr-1.5 h-3.5 w-3.5" /> Send
                </>
              )}
            </Button>
            {!canControl && session?.status === "HUMAN_ACTIVE" && (
              <span className="text-caption text-muted-foreground">
                {`Only ${session?.agentName || "the assigned agent"} can reply or resolve.`}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/*
 * What the agent needs before replying: who the customer is, what they gave us, and the
 * assistant's summary of the problem. Everything in full; the chat below is the full transcript.
 */
function Dossier({
  escalation,
  customer,
}: {
  escalation: EscalationDossier;
  customer: CustomerSummary | null;
}) {
  const details = Object.entries(escalation.referenceDetails ?? {}).filter(
    ([, v]) => v !== null && v !== undefined && String(v).trim() !== "",
  );

  return (
    <section className="m-4 mb-0 space-y-3 rounded-xl border border-border/60 bg-muted/20 p-4" data-testid="live-chat-dossier">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={escalation.priority === "URGENT" || escalation.priority === "HIGH" ? "warning" : "outline"}>
          {escalation.priority}
        </Badge>
        <Badge variant="muted">{escalation.category}</Badge>
        <span className="text-caption text-muted-foreground">
          Waiting since {formatDate(escalation.escalatedAt, "d MMM, h:mm a")}
        </span>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <DossierField label="Customer" value={customer?.name} />
        <DossierField label="Email" value={customer?.email} />
        <DossierField label="Phone" value={customer?.phone} />
        <DossierField label="KYC tier" value={customer?.kycTier == null ? null : String(customer.kycTier)} />
      </div>

      {details.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="live-chat-customer-details">
          {details.map(([key, value]) => (
            <DossierField
              key={key}
              label={readableKey(key)}
              value={typeof value === "object" ? JSON.stringify(value) : String(value)}
              mono
            />
          ))}
        </div>
      )}

      <div className="rounded-lg border border-border/60 bg-card p-3" data-testid="live-chat-ai-summary">
        <p className="text-overline font-semibold text-muted-foreground">AI summary</p>
        <p className="mt-1 whitespace-pre-wrap text-sm">
          {escalation.summary || escalation.issueDescription || "No summary yet."}
        </p>
        {escalation.summary && escalation.issueDescription && escalation.issueDescription !== escalation.summary && (
          <p className="mt-2 whitespace-pre-wrap text-xs text-muted-foreground">
            In their words: {escalation.issueDescription}
          </p>
        )}
      </div>
    </section>
  );
}

function DossierField({ label, value, mono = false }: { label: string; value: string | null | undefined; mono?: boolean }) {
  return (
    <div>
      <p className="text-overline font-semibold text-muted-foreground">{label}</p>
      <p className={`mt-0.5 whitespace-pre-wrap text-xs ${mono ? "font-mono" : ""}`}>
        {value || <span className="text-muted-foreground">—</span>}
      </p>
    </div>
  );
}

function Bubble({ message }: { message: LiveMessage }) {
  if (message.author === "system") {
    return (
      <p className="text-center text-caption text-muted-foreground" data-testid="live-chat-system">
        {message.text}
      </p>
    );
  }
  const fromSupport = message.author === "agent" || message.author === "assistant";
  return (
    <div className={`flex ${fromSupport ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[78%] rounded-2xl px-3.5 py-2 text-sm ${
          fromSupport ? "bg-primary-fill text-primary-foreground" : "bg-muted text-foreground"
        }`}
      >
        <p className="mb-0.5 text-micro uppercase tracking-wide opacity-70">
          {message.author === "agent"
            ? message.authorName || "Support agent"
            : message.author === "assistant"
              ? "Assistant"
              : "Customer"}
        </p>
        <p className="whitespace-pre-wrap">{message.text}</p>
      </div>
    </div>
  );
}
