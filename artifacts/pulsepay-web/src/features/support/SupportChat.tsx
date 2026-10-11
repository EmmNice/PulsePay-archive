import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2, Send, UserRound } from "lucide-react";

import { PulseAssistMark } from "@/components/brand/AssistMark";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import {
  normaliseLiveChatSession as normaliseSession,
  parseLiveChatState as parseState,
  type SessionStatus,
} from "./liveChatContract";

type ChatAuthor = "customer" | "assistant" | "agent" | "system";

interface LiveSession {
  id: number;
  status: SessionStatus;
  title: string | null;
  preview: string | null;
  agentName: string | null;
  waitingSince: string | null;
  claimedAt: string | null;
  closedAt: string | null;
  updatedAt: string;
}

interface LiveMessage {
  id: number;
  seq: number;
  author: ChatAuthor;
  authorName: string | null;
  text: string;
  createdAt: string;
}

const GREETING =
  "Hi! You're chatting with PulsePay Support. Ask me anything and I'll do my best to help. " +
  "If it's something the team needs to handle, I'll bring one of them in.";

function newClientToken(): string {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `c-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function sessionSubtitle(session: LiveSession | null): string {
  if (session?.status === "ESCALATION_PENDING") return "Waiting for a support agent";
  if (session?.status === "HUMAN_ACTIVE") {
    return `${session.agentName || "A support agent"} is on this chat`;
  }
  if (session?.status === "RESOLVED") return "This chat has been resolved";
  return "AI Assistant Active";
}

export function SupportChat() {
  const [session, setSession] = useState<LiveSession | null>(null);
  const [messages, setMessages] = useState<LiveMessage[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [live, setLive] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sessionId = useRef<number | null>(null);
  const lastSeq = useRef(0);
  const syncVersion = useRef(0);
  const pendingSend = useRef<{ text: string; token: string } | null>(null);
  const draftVersion = useRef(0);

  const absorb = useCallback((incoming: LiveMessage[]) => {
    if (!incoming?.length) return;
    setMessages((previous) => {
      const bySeq = new Map(previous.map((message) => [message.seq, message]));
      for (const message of incoming) {
        if (message && Number.isFinite(message.seq) && typeof message.text === "string") {
          bySeq.set(message.seq, message);
        }
      }
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      for (const message of merged) lastSeq.current = Math.max(lastSeq.current, message.seq);
      return merged;
    });
  }, []);

  const load = useCallback(
    async (id: number) => {
      sessionId.current = id;
      const version = ++syncVersion.current;
      lastSeq.current = 0;
      setMessages([]);
      const response = await apiRequest("GET", `/api/support/chat/sessions/${id}`);
      const data = (await response.json()) as { session: LiveSession; messages: LiveMessage[] };
      const normalised = normaliseSession(data.session);
      if (sessionId.current !== id || syncVersion.current !== version) return normalised;
      setSession(normalised);
      absorb(data.messages ?? []);
      setLoadError(null);
      return normalised;
    },
    [absorb],
  );

  const open = useCallback(async () => {
    const response = await apiRequest("POST", "/api/support/chat/sessions", {});
    const data = (await response.json()) as { session: LiveSession };
    return load(data.session.id);
  }, [load]);

  const reload = useCallback(async () => {
    const id = sessionId.current;
    if (!id) return;
    const version = ++syncVersion.current;
    try {
      const response = await apiRequest(
        "GET",
        `/api/support/chat/sessions/${id}?sinceSeq=${lastSeq.current}`,
      );
      const data = (await response.json()) as { session: LiveSession; messages: LiveMessage[] };
      if (sessionId.current !== id || syncVersion.current !== version) return;
      setSession(normaliseSession(data.session));
      absorb(data.messages ?? []);
      setLoadError(null);
    } catch (error) {
      if (sessionId.current !== id || syncVersion.current !== version) return;
      setLoadError(messageOf(error, "Live chat updates are temporarily unavailable."));
      throw error;
    }
  }, [absorb]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    open()
      .catch((error) => {
        if (!cancelled) setLoadError(messageOf(error, "Could not load support chat."));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    const id = session?.id;
    if (!id || session.status === "RESOLVED") {
      setLive(false);
      return;
    }

    let socket: WebSocket | null = null;
    let closing = false;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const connect = async () => {
      if (closing) return;
      try {
        const response = await apiRequest("POST", `/api/support/chat/sessions/${id}/ticket`, {});
        const { ticket } = (await response.json()) as { ticket: string };
        if (closing || !ticket) return;

        const base = API_BASE || window.location.origin;
        const url = new URL("/api/support/chat/socket", base);
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
        url.searchParams.set("ticket", ticket);
        url.searchParams.set("sinceSeq", String(lastSeq.current));
        socket = new WebSocket(url.toString());

        socket.onopen = () => {
          if (sessionId.current !== id) {
            socket?.close();
            return;
          }
          attempt = 0;
          heartbeat = setInterval(() => {
            try {
              socket?.send(JSON.stringify({ t: "ping" }));
            } catch {
              // onclose enables REST recovery and reconnect.
            }
          }, 25_000);
        };
        socket.onmessage = (event) => {
          try {
            const frame = JSON.parse(String(event.data));
            const frameSessionId = frame.sessionId ?? frame.message?.sessionId;
            if (sessionId.current !== id || (frameSessionId != null && frameSessionId !== id)) return;
            if (frame.t === "hello") {
              ++syncVersion.current;
              setSession((current) =>
                current
                  ? { ...current, status: parseState(frame.state, frame.status), agentName: frame.agentName }
                  : current,
              );
              setLive(true);
            }
            if (frame.t === "message") {
              ++syncVersion.current;
              absorb([frame.message]);
            }
            if (frame.t === "status") {
              ++syncVersion.current;
              setSession((current) =>
                current
                  ? { ...current, status: parseState(frame.state, frame.status), agentName: frame.agentName }
                  : current,
              );
            }
          } catch {
            // Ignore one malformed frame without stopping later messages.
          }
        };
        socket.onclose = () => {
          if (sessionId.current === id) setLive(false);
          if (heartbeat) clearInterval(heartbeat);
          if (closing) return;
          retry = setTimeout(connect, Math.min(1_000 * 2 ** attempt++, 20_000));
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
  }, [session?.id, session?.status, absorb]);

  // WebSocket is the fast path; persisted REST deltas keep the conversation honest when disconnected.
  useEffect(() => {
    if (live || !session?.id || session.status === "RESOLVED") return;
    let cancelled = false;
    const tick = async () => {
      try {
        await reload();
      } catch {
        // reload displays the error and the interval continues recovery.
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
  }, [live, session?.id, session?.status, reload]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [messages, sending]);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || sending || session?.status === "RESOLVED") return;
    const submittedVersion = draftVersion.current;

    setSending(true);
    setSendError(null);
    try {
      let id = sessionId.current;
      if (!id) id = (await open()).id;
      const logicalSend =
        pendingSend.current?.text === text
          ? pendingSend.current
          : { text, token: newClientToken() };
      pendingSend.current = logicalSend;
      const response = await apiRequest("POST", `/api/support/chat/sessions/${id}/messages`, {
        text,
        clientToken: logicalSend.token,
      });
      const data = (await response.json()) as {
        message: LiveMessage;
        session: LiveSession;
      };
      if (data.message) absorb([data.message]);
      if (data.session) setSession(normaliseSession(data.session));
      await reload().catch(() => undefined);
      pendingSend.current = null;
      if (draftVersion.current === submittedVersion) setInput("");
    } catch (error) {
      // Deliberately keep the draft so the customer can retry without retyping it.
      setSendError(messageOf(error, "Could not send your message."));
    } finally {
      setSending(false);
    }
  }, [input, sending, session?.status, open, absorb, reload]);

  const closed = session?.status === "RESOLVED";
  const waiting = session?.status === "ESCALATION_PENDING";
  const connected = session?.status === "HUMAN_ACTIVE";

  return (
    <Card className="flex flex-col overflow-hidden" data-testid="support-chat">
      <div className="flex items-center gap-2.5 border-b border-border/60 px-card py-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-surface">
          <PulseAssistMark size={16} className="text-primary" />
        </div>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">PulsePay Support</p>
          <p className="text-micro text-muted-foreground" data-testid="support-chat-subtitle">
            {sessionSubtitle(session)}
          </p>
        </div>
      </div>

      {!!session && !closed && (
        <div className="flex items-center gap-2 border-b border-border/60 px-card py-2 text-xs text-muted-foreground">
          <span
            className={cn(
              "h-2 w-2 rounded-full",
              live ? "bg-success" : waiting ? "bg-warning" : "bg-muted-foreground",
            )}
          />
          <span data-testid="support-chat-status">
            {waiting
              ? "Waiting for a support agent"
              : connected
                ? `${session.agentName || "A support agent"} is connected`
                : live
                  ? "Live"
                  : "Reconnecting…"}
          </span>
        </div>
      )}

      {(loadError || sendError) && (
        <div
          className="mx-card mt-3 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive-surface px-3 py-2 text-xs text-destructive"
          data-testid="support-chat-error"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{sendError || loadError}</span>
        </div>
      )}

      <div
        ref={scrollRef}
        className="flex max-h-[320px] min-h-[180px] flex-col gap-3 overflow-y-auto px-card py-3"
      >
        {loading && messages.length === 0 ? (
          <div className="flex flex-1 items-center justify-center">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        ) : messages.length === 0 ? (
          <Bubble
            message={{
              id: 0,
              seq: 0,
              author: "assistant",
              authorName: null,
              text: GREETING,
              createdAt: "",
            }}
          />
        ) : (
          messages.map((message) => <Bubble key={message.seq} message={message} />)
        )}
        {sending && (
          <div className="flex items-center gap-2">
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-surface">
              <PulseAssistMark size={12} className="text-primary" />
            </div>
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>

      {closed ? (
        <div className="border-t border-border/60 bg-muted/30 px-card py-3 text-xs text-muted-foreground" data-testid="support-chat-resolved">
          This chat has been resolved. Refreshing will start a new support conversation if you need more help.
        </div>
      ) : (
        <div className="flex items-center gap-2 border-t border-border/60 px-card py-3">
          <input
            type="text"
            value={input}
            onChange={(event) => {
              const next = event.target.value;
              ++draftVersion.current;
              setInput(next);
              setSendError(null);
              if (pendingSend.current && pendingSend.current.text !== next.trim()) {
                pendingSend.current = null;
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder={connected || waiting ? "Message our support team…" : "Ask PulsePay Support…"}
            className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            disabled={sending}
            data-testid="support-chat-input"
          />
          <Button
            size="icon"
            className="h-9 w-9 shrink-0"
            onClick={() => void send()}
            disabled={!input.trim() || sending}
            data-testid="support-chat-send"
          >
            <Send className="h-4 w-4" />
          </Button>
        </div>
      )}
    </Card>
  );
}

function Bubble({ message }: { message: LiveMessage }) {
  if (message.author === "system") {
    return (
      <p className="px-6 text-center text-caption text-muted-foreground" data-testid="support-chat-system">
        {message.text}
      </p>
    );
  }

  const customer = message.author === "customer";
  const agent = message.author === "agent";
  return (
    <div className={cn("flex gap-2", customer ? "justify-end" : "justify-start")}>
      {!customer && (
        <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-surface">
          {agent ? (
            <UserRound className="h-3 w-3 text-success" />
          ) : (
            <PulseAssistMark size={12} className="text-primary" />
          )}
        </div>
      )}
      <div className="max-w-[80%]">
        {agent && (
          <p className="mb-1 text-micro font-semibold text-muted-foreground">
            {message.authorName || "PulsePay Support"}
          </p>
        )}
        <div
          className={cn(
            "rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed",
            customer
              ? "rounded-br-md bg-primary-fill text-primary-foreground"
              : "rounded-bl-md border border-card-border bg-raised text-raised-foreground shadow-e1",
          )}
        >
          <p className="whitespace-pre-wrap">{message.text}</p>
        </div>
      </div>
    </div>
  );
}
