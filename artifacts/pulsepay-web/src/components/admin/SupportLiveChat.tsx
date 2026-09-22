/**
 * The agent's side of a live support conversation.
 *
 * A customer asks for a person, their conversation appears here, an agent claims it and talks to them
 * IN THE SAME THREAD the customer is already looking at. No email, no case, no second surface —
 * which is what this replaces: an agent's reply used to be posted to a linked case and emailed, so a
 * customer in a live chat was told to go and reply to an email to continue talking.
 *
 * ## How it stays live
 *
 * A WebSocket delivers; every write is an ordinary authenticated POST. That split is deliberate and
 * matches the server — see `support/liveChat/wsServer.ts`. The socket can drop without anybody losing
 * the ability to send, and a reconnect replays from `seq` rather than from a buffer.
 *
 * The socket cannot carry the console's credentials: `new WebSocket()` cannot set headers, and this
 * console runs on a different origin from the API. So a short-lived single-use ticket is minted over
 * normal HTTP first and spent on the handshake.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, MessageSquare, Send, CheckCircle2, Hand, Circle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { formatDate } from "@/lib/formatDate";

type SessionStatus = "AI" | "WAITING_AGENT" | "WITH_AGENT" | "CLOSED";

interface LiveSession {
  id: number;
  status: SessionStatus;
  title: string | null;
  preview: string | null;
  agentName: string | null;
  agentStaffId?: string | null;
  agentRealName?: string | null;
  unreadFromCustomer?: number;
  waitingSince: string | null;
  closedAt: string | null;
  updatedAt: string;
}

interface LiveMessage {
  id: number;
  seq: number;
  author: "customer" | "assistant" | "agent" | "system";
  authorName: string | null;
  text: string;
  createdAt: string;
}

const STATUS_TONE: Record<SessionStatus, "warning" | "info" | "success" | "muted"> = {
  WAITING_AGENT: "warning",
  WITH_AGENT: "info",
  AI: "muted",
  CLOSED: "success",
};

const STATUS_LABEL: Record<SessionStatus, string> = {
  AI: "With the assistant",
  WAITING_AGENT: "Waiting for a person",
  WITH_AGENT: "With an agent",
  CLOSED: "Closed",
};

export function SupportLiveChat({ adminUserId }: { adminUserId: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [openId, setOpenId] = useState<number | null>(null);

  const { data: queue, isLoading } = useQuery<{
    sessions: LiveSession[];
    counts: Record<string, number>;
  }>({
    queryKey: ["/api/admin/support/live"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/live")).json(),
    /*
     * Faster while somebody is actually waiting.
     *
     * Twelve seconds was chosen for "a new customer appears in a list nobody watches to the second".
     * But once a customer HAS asked for a person they are sitting looking at a chat, and the
     * assistant has just told them somebody will join shortly — so the wait between that promise and
     * an agent seeing it is the wait that matters. Five seconds while the queue is non-empty, twelve
     * when it is idle, so an unattended console does not poll hard all day.
     */
    refetchInterval: (q) =>
      ((q.state.data as any)?.counts?.WAITING_AGENT ?? 0) > 0 ? 5_000 : 12_000,
    // Otherwise a console left open on another tab shows a stale queue when the agent returns.
    refetchOnWindowFocus: true,
  });

  /*
   * Keyed by the STATUS value, because `queueCounts` groups by `status` — so the key is
   * `WAITING_AGENT`, not `waiting`. Worth stating: a friendlier-looking `counts.waiting` reads
   * perfectly and is always undefined, which would leave the banner permanently hidden and the fast
   * poll permanently off, with nothing failing to show that it never worked.
   */
  const waitingCount = queue?.counts?.WAITING_AGENT ?? 0;

  const sessions = queue?.sessions ?? [];

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
      <div className="rounded-xl border border-border/60 bg-card overflow-hidden">
        <div className="border-b border-border/60 px-4 py-3">
          <p className="text-sm font-semibold">Live conversations</p>
          <p className="mt-0.5 text-caption text-muted-foreground">
            Longest wait first. Claiming one takes it off everybody else's list.
          </p>
        </div>

        {/*
          ── Somebody is waiting ──────────────────────────────────────────────
          The assistant tells the customer a person will join shortly, so from that moment there is
          somebody watching a chat and waiting. A status badge on a row three items down does not
          carry that; this does, and it names the action.

          Shown above the list rather than inside it so it is visible whichever conversation the
          agent currently has open.
        */}
        {waitingCount > 0 && (
          <div
            className="flex items-center gap-2 border-b border-warning/30 bg-warning-surface px-4 py-2"
            data-testid="live-chat-waiting-banner"
          >
            <Circle className="h-2 w-2 shrink-0 animate-pulse fill-warning text-warning" />
            <p className="text-caption font-semibold text-foreground">
              {waitingCount === 1
                ? "1 customer is waiting to be picked up"
                : `${waitingCount} customers are waiting to be picked up`}
            </p>
          </div>
        )}

        {isLoading ? (
          <div className="flex justify-center py-12">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : sessions.length === 0 ? (
          <div className="py-12 text-center">
            <CheckCircle2 className="mx-auto mb-2 h-7 w-7 text-success" />
            <p className="text-sm font-medium">Nobody is waiting</p>
            <p className="mt-1 px-6 text-xs text-muted-foreground">
              A conversation appears the moment a customer asks to speak to a person.
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-border/60">
            {sessions.map((s) => {
              const mine = s.agentStaffId && s.agentStaffId === adminUserId;
              return (
                <li key={s.id}>
                  <button
                    onClick={() => setOpenId(s.id)}
                    data-testid={`live-chat-session-${s.id}`}
                    className={`w-full px-4 py-3 text-left transition-colors hover:bg-muted/40 ${
                      openId === s.id ? "bg-muted/60" : ""
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <Badge variant={STATUS_TONE[s.status]}>{STATUS_LABEL[s.status]}</Badge>
                      {mine && <Badge variant="muted">Mine</Badge>}
                      {!!s.unreadFromCustomer && (
                        <span className="ml-auto flex items-center gap-1 text-micro font-semibold text-warning">
                          <Circle className="h-2 w-2 fill-current" />
                          {s.unreadFromCustomer}
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 truncate text-sm font-medium">
                      {s.title || <span className="text-muted-foreground">No subject yet</span>}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">{s.preview}</p>
                    <p className="mt-1 text-caption text-muted-foreground">
                      {s.waitingSince
                        ? `Waiting since ${formatDate(s.waitingSince, "h:mm a")}`
                        : formatDate(s.updatedAt, "d MMM, h:mm a")}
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
            <p className="text-sm font-medium">Pick a conversation</p>
            <p className="mt-1 text-xs text-muted-foreground">
              You will see the whole thread, including what the assistant already said.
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
  const [customer, setCustomer] = useState<{ name: string | null; email: string | null } | null>(null);
  const [draft, setDraft] = useState("");
  const [live, setLive] = useState(false);
  const bottom = useRef<HTMLDivElement | null>(null);

  /** Highest seq held. The resume cursor — see the note on the socket below. */
  const lastSeq = useRef(0);

  /**
   * Merge by `seq`, never append blindly.
   *
   * The same message can arrive twice — once from the initial read and once from the socket, or twice
   * across a reconnect — and a duplicate in a support thread reads as the customer repeating
   * themselves. `seq` is unique per conversation, so it is the identity to merge on.
   */
  const absorb = useCallback((incoming: LiveMessage[]) => {
    if (incoming.length === 0) return;
    setMessages((prev) => {
      const bySeq = new Map(prev.map((m) => [m.seq, m]));
      for (const m of incoming) bySeq.set(m.seq, m);
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      lastSeq.current = Math.max(lastSeq.current, ...merged.map((m) => m.seq));
      return merged;
    });
  }, []);

  /*
   * ── Why the callbacks are held in refs ────────────────────────────────────
   *
   * So that the effects below can depend on `sessionId` and NOTHING else.
   *
   * The socket effect used to list `absorb` and `onChanged` as dependencies. `onChanged` is created
   * inline by the parent, so it is a new function on every parent render — and the parent re-renders
   * every twelve seconds, because the queue beside it polls on that interval. The effect was
   * therefore torn down and re-run every twelve seconds.
   *
   * That is worse than it sounds. Connecting is asynchronous: it mints a ticket over HTTP first, so
   * the teardown frequently arrived BEFORE the socket had opened. Cleanup set `closing = true`, the
   * pending connect returned early, and `onopen` never ran — so `live` never became true, the
   * console sat on "Reconnecting…" permanently, and no message was ever delivered. The agent had to
   * reload the page to see what the customer had said.
   *
   * A ref gives the effect the latest function without making its identity part of the deps.
   */
  const absorbRef = useRef(absorb);
  absorbRef.current = absorb;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  /*
   * Initial read.
   *
   * Keyed on `sessionId` alone. `toast` was in here, and it is not a stable reference in every
   * version of the hook — a re-run resets `messages` and `lastSeq` to zero and re-reads the whole
   * thread, which flickers the conversation an agent is mid-reply in.
   */
  useEffect(() => {
    let cancelled = false;
    setMessages([]);
    lastSeq.current = 0;
    (async () => {
      const res = await apiRequest("GET", `/api/admin/support/live/${sessionId}`);
      const data = await res.json();
      if (cancelled) return;
      setSession(data.session);
      setCustomer(data.customer);
      absorbRef.current(data.messages ?? []);
    })().catch(() => {
      if (!cancelled) toastRef.current({ title: "Could not load that conversation", variant: "destructive" });
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  /*
   * ── Why the callbacks are held in refs ────────────────────────────────────
   *
   * The socket effect below must depend on `sessionId` and NOTHING else.
   *
   * It used to list `absorb` and `onChanged` as dependencies. `onChanged` is created inline by the
   * parent, so it is a new function on every parent render — and the parent re-renders every twelve
   * seconds because the queue beside it polls on that interval. So the effect was torn down and
   * re-run every twelve seconds.
   *
   * That is worse than it sounds. Connecting is asynchronous: it mints a ticket over HTTP first, so
   * a twelve-second teardown frequently arrived BEFORE the socket had opened. The cleanup set
   * `closing = true`, the pending connect returned early, and `onopen` never ran — so `live` never
   * became true, the console sat on "Reconnecting…" permanently, and no message was ever delivered.
   * The agent had to reload the page to see anything the customer had said.
   *
   * Refs give the effect a stable handle on the latest function without making its identity part of
   * the dependency list.
   */
  /*
   * ── THE SOCKET ────────────────────────────────────────────────────────────
   *
   * Reconnects with backoff, and every attempt mints a FRESH ticket: they are single-use and last
   * thirty seconds, so a stored one would be useless by the second attempt. `sinceSeq` means a
   * reconnect asks for what it missed rather than the whole thread.
   *
   * `closing` distinguishes a socket we deliberately closed (leaving the conversation) from one that
   * dropped, so navigating away does not schedule a reconnect to a thread nobody is looking at.
   */
  useEffect(() => {
    let socket: WebSocket | null = null;
    let closing = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const connect = async () => {
      if (closing) return;
      try {
        const res = await apiRequest("POST", `/api/admin/support/live/${sessionId}/ticket`);
        const { ticket } = await res.json();
        if (closing || !ticket) return;

        const base = API_BASE || window.location.origin;
        const url = new URL("/api/support/chat/socket", base);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        url.searchParams.set("ticket", ticket);
        url.searchParams.set("sinceSeq", String(lastSeq.current));

        socket = new WebSocket(url.toString());

        socket.onopen = () => {
          attempt = 0;
          setLive(true);
          // An application-level ping as well: a browser cannot send a protocol ping itself.
          heartbeat = setInterval(() => socket?.send(JSON.stringify({ t: "ping" })), 25_000);
        };

        socket.onmessage = (event) => {
          /*
           * A frame we cannot parse must not kill the stream. `onmessage` throwing does not close
           * the socket, so one malformed frame would silently drop that delivery and every
           * subsequent one would still arrive — but the thrown error is invisible, which makes a
           * missing message impossible to diagnose.
           */
          let frame: any;
          try {
            frame = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (frame.t === "message") absorbRef.current([frame.message]);
          if (frame.t === "status") {
            setSession((s) => (s ? { ...s, status: frame.status } : s));
            onChangedRef.current();
          }
        };

        socket.onclose = () => {
          setLive(false);
          if (heartbeat) clearInterval(heartbeat);
          if (closing) return;
          /*
           * Backoff, capped. A server that is down must not be hammered by every open console, and a
           * conversation still works over HTTP while this retries — the agent just does not see the
           * customer type until it reconnects.
           */
          const delay = Math.min(1_000 * 2 ** attempt++, 20_000);
          timer = setTimeout(connect, delay);
        };
      } catch {
        if (closing) return;
        const delay = Math.min(1_000 * 2 ** attempt++, 20_000);
        timer = setTimeout(connect, delay);
      }
    };

    void connect();
    return () => {
      closing = true;
      if (timer) clearTimeout(timer);
      if (heartbeat) clearInterval(heartbeat);
      socket?.close();
    };
    // `sessionId` ONLY — see the note on the refs above. A callback identity in here reconnects the
    // socket on every parent render, which is what made this permanently "Reconnecting…".
  }, [sessionId]);

  /*
   * ── The fallback that means the agent is never blind ──────────────────────
   *
   * Polls the conversation whenever the socket is NOT connected, and stops the moment it is.
   *
   * The socket is the fast path, not the only path. Without this, anything that prevents an upgrade
   * — a proxy that does not pass one through, a missing SESSION_SECRET making the ticket endpoint
   * fail closed, a corporate network — leaves the agent staring at a conversation that silently
   * stops updating while the customer is typing into it. That is the exact failure that was
   * reported, and a reconnect loop alone cannot fix it because the problem is that connecting does
   * not work at all.
   *
   * Four seconds because a person is actively waiting on the other side, and `sinceSeq` keeps each
   * poll to the messages that are new.
   */
  useEffect(() => {
    if (live) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await apiRequest(
          "GET",
          `/api/admin/support/live/${sessionId}?sinceSeq=${lastSeq.current}`,
        );
        const data = await res.json();
        if (cancelled) return;
        if (data.session) setSession(data.session);
        absorbRef.current(data.messages ?? []);
      } catch {
        /* The next tick tries again; a failed poll is not worth a toast on a background refresh. */
      }
    };
    const id = setInterval(tick, 4_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [sessionId, live]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  const claim = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", `/api/admin/support/live/${sessionId}/claim`)).json(),
    onSuccess: (d: any) => {
      setSession(d.session);
      onChanged();
      toast({ title: "Yours", description: "The customer has been told you have joined." });
    },
    onError: (e: any) =>
      toast({
        title: e?.code === "ALREADY_CLAIMED" ? "Someone got there first" : "Could not claim",
        description: e?.message,
        variant: e?.code === "ALREADY_CLAIMED" ? undefined : "destructive",
      }),
  });

  const send = useMutation({
    mutationFn: async (text: string) => {
      /*
       * A token per send, so a retry after a dropped connection cannot post the message twice. The
       * server returns the original row on a repeat rather than creating a second.
       */
      const clientToken = crypto.randomUUID();
      return (
        await apiRequest("POST", `/api/admin/support/live/${sessionId}/messages`, {
          text,
          clientToken,
        })
      ).json();
    },
    onSuccess: (d: any) => {
      setDraft("");
      // Echoed in immediately. The socket will deliver the same seq and `absorb` de-duplicates it.
      if (d?.message) absorb([d.message]);
      onChanged();
    },
    onError: (e: any) =>
      toast({ title: "Could not send", description: e?.message, variant: "destructive" }),
  });

  const close = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", `/api/admin/support/live/${sessionId}/close`)).json(),
    onSuccess: (d: any) => {
      setSession(d.session);
      onChanged();
      toast({
        title: "Chat closed",
        description: "The customer has been told, and starts a new chat if they need more.",
      });
    },
    onError: (e: any) =>
      toast({ title: "Could not close", description: e?.message, variant: "destructive" }),
  });

  const isClosed = session?.status === "CLOSED";
  const mine = session?.agentStaffId && session.agentStaffId === adminUserId;

  const header = useMemo(
    () => [customer?.name, customer?.email].filter(Boolean).join(" · ") || "Customer",
    [customer],
  );

  return (
    <div className="flex min-h-[520px] flex-col rounded-xl border border-border/60 bg-card">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-4 py-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">{header}</p>
          <p className="text-caption text-muted-foreground">
            {session ? STATUS_LABEL[session.status] : "…"}
            {session?.agentRealName ? ` · ${session.agentRealName}` : ""}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {/* Whether the customer's typing arrives instantly, stated rather than implied. */}
          <span
            className={`flex items-center gap-1 text-caption ${live ? "text-success" : "text-muted-foreground"}`}
            data-testid="live-chat-connection"
          >
            <Circle className={`h-2 w-2 ${live ? "fill-current" : ""}`} />
            {live ? "Live" : "Reconnecting…"}
          </span>
          {session?.status === "WAITING_AGENT" && (
            <Button
              size="sm"
              onClick={() => claim.mutate()}
              disabled={claim.isPending}
              data-testid="btn-live-chat-claim"
            >
              {claim.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Hand className="mr-1.5 h-3.5 w-3.5" />}
              Claim
            </Button>
          )}
          {!isClosed && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => close.mutate()}
              disabled={close.isPending}
              data-testid="btn-live-chat-close"
            >
              Close chat
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4" style={{ maxHeight: 460 }}>
        {messages.map((m) => (
          <Bubble key={m.seq} message={m} />
        ))}
        <div ref={bottom} />
      </div>

      {isClosed ? (
        <div className="border-t border-border/60 bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
          This chat is closed. It cannot be reopened — if the customer needs more, they start a new
          one and it arrives in the list.
        </div>
      ) : (
        <div className="space-y-2 border-t border-border/60 p-3">
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter for a new line — what a chat box is expected to do.
              if (e.key === "Enter" && !e.shiftKey && draft.trim()) {
                e.preventDefault();
                send.mutate(draft.trim());
              }
            }}
            rows={2}
            placeholder="Type your reply. The customer sees it immediately."
            data-testid="input-live-chat-reply"
          />
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => send.mutate(draft.trim())}
              disabled={!draft.trim() || send.isPending}
              data-testid="btn-live-chat-send"
            >
              {send.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <Send className="mr-1.5 h-3.5 w-3.5" />
                  Send
                </>
              )}
            </Button>
            <span className="text-caption text-muted-foreground">
              {mine
                ? "Sent as PulsePay Support, in this chat. No email."
                : "Replying takes this conversation — it will show as yours."}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

function Bubble({ message: m }: { message: LiveMessage }) {
  if (m.author === "system") {
    return (
      <p className="text-center text-caption text-muted-foreground" data-testid="live-chat-system">
        {m.text}
      </p>
    );
  }
  const fromUs = m.author === "agent" || m.author === "assistant";
  return (
    <div className={`flex ${fromUs ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[78%] rounded-2xl px-3.5 py-2 text-sm ${
          fromUs ? "bg-primary-fill text-primary-foreground" : "bg-muted text-foreground"
        }`}
      >
        {/*
          The assistant is labelled. An agent taking over needs to know which words were theirs and
          which the model's, because the customer will hold us to both.
        */}
        <p className="mb-0.5 text-micro uppercase tracking-wide opacity-70">
          {m.author === "agent" ? "You" : m.author === "assistant" ? "Assistant" : "Customer"}
        </p>
        <p className="whitespace-pre-wrap">{m.text}</p>
      </div>
    </div>
  );
}
