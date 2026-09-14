/**
 * The customer's side of a live support conversation.
 *
 * One thread that survives leaving the screen, and that a human can take over IN PLACE. The
 * assistant's turns, the customer's, and an agent's all live in the same conversation, in the same
 * order — a takeover is a change of author, not a move to another surface. It used to be one: an
 * agent's reply went to a case thread and an email, so a customer sitting in a live chat was told to
 * go and reply to an email to carry on talking.
 *
 * ## Why the socket only delivers
 *
 * Sending is an ordinary authenticated POST; the WebSocket exists to receive. That means a dropped
 * socket costs the customer nothing but immediacy — they can still send, and the reply still arrives
 * on the next successful read — and every message is still authorised, rate-limited and idempotent on
 * the way in. The previous live chat on this platform was removed for relaying messages over a socket
 * with nothing checked per message.
 *
 * ## Ordering, duplicates and recovery
 *
 * Every message carries a gapless per-conversation `seq`. Messages are merged BY seq rather than
 * appended, because the same one legitimately arrives twice — once from the POST's own response and
 * once from the socket — and a duplicate in a support thread reads as somebody repeating themselves.
 * A reconnect asks for `seq > what I hold`, so recovery never depends on a buffer surviving.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { api, API_BASE } from '@/lib/api';

export type ChatSessionStatus = 'AI' | 'WAITING_AGENT' | 'WITH_AGENT' | 'CLOSED';
export type ChatAuthor = 'customer' | 'assistant' | 'agent' | 'system';

export interface LiveChatSession {
  id: number;
  status: ChatSessionStatus;
  title: string | null;
  preview: string | null;
  agentName: string | null;
  waitingSince: string | null;
  closedAt: string | null;
  updatedAt: string;
}

export interface LiveChatMessage {
  id: number;
  seq: number;
  author: ChatAuthor;
  authorName: string | null;
  text: string;
  createdAt: string;
}

/** A token per send, so a retry after a dropped connection cannot post the message twice. */
function newClientToken(): string {
  return `c-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface UseLiveChat {
  session: LiveChatSession | null;
  /**
   * Every conversation this customer has had, newest activity first.
   *
   * Support chats are kept and re-readable rather than being a transient window. A closed chat is
   * the record of what was agreed, and "what did they tell me last week" is the most common thing
   * a person wants from support history — losing it on close would make the customer re-explain,
   * which is the whole complaint about being handed around.
   */
  sessions: LiveChatSession[];
  messages: LiveChatMessage[];
  /** True while the socket is connected — surfaced so the screen can be honest about it. */
  live: boolean;
  loading: boolean;
  sending: boolean;
  /** The assistant is answering and no person is involved yet. */
  withAssistant: boolean;
  /** A person is handling it, or is about to. */
  withAgent: boolean;
  closed: boolean;
  send: (text: string) => Promise<{ handover: boolean; degraded: boolean } | null>;
  requestAgent: () => Promise<void>;
  startNew: () => Promise<void>;
  reload: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  /** Re-open a past conversation, including a closed one. */
  openSession: (id: number) => Promise<void>;
}

export function useLiveChat(): UseLiveChat {
  const [session, setSession] = useState<LiveChatSession | null>(null);
  const [sessions, setSessions] = useState<LiveChatSession[]>([]);
  const [messages, setMessages] = useState<LiveChatMessage[]>([]);
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);

  /** Highest seq held. The resume cursor. */
  const lastSeq = useRef(0);
  const sessionId = useRef<number | null>(null);

  const absorb = useCallback((incoming: LiveChatMessage[]) => {
    if (!incoming || incoming.length === 0) return;
    setMessages((prev) => {
      const bySeq = new Map(prev.map((m) => [m.seq, m]));
      for (const m of incoming) bySeq.set(m.seq, m);
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      for (const m of merged) lastSeq.current = Math.max(lastSeq.current, m.seq);
      return merged;
    });
  }, []);

  /** Read one conversation from the start, replacing whatever is on screen. */
  const load = useCallback(
    async (id: number) => {
      sessionId.current = id;
      lastSeq.current = 0;
      setMessages([]);
      const { session: s, messages: m } = await api.get<{
        session: LiveChatSession;
        messages: LiveChatMessage[];
      }>(`/api/support/chat/sessions/${id}`);
      setSession(s);
      absorb(m ?? []);
      return s;
    },
    [absorb],
  );

  /** Open the current conversation, or start one. A closed chat is never resumed. */
  const open = useCallback(async () => {
    const { session: s } = await api.post<{ session: LiveChatSession }>(
      '/api/support/chat/sessions',
      {},
    );
    return load(s.id);
  }, [load]);

  const refreshSessions = useCallback(async () => {
    try {
      const { sessions: list } = await api.get<{ sessions: LiveChatSession[] }>(
        '/api/support/chat/sessions',
      );
      setSessions(list ?? []);
    } catch {
      /* The history list is an extra. Failing to load it must not disturb the live conversation. */
    }
  }, []);

  const openSession = useCallback(
    async (id: number) => {
      setLoading(true);
      try {
        await load(id);
      } finally {
        setLoading(false);
      }
    },
    [load],
  );

  const reload = useCallback(async () => {
    const id = sessionId.current;
    if (!id) return;
    const { session: s, messages: m } = await api.get<{
      session: LiveChatSession;
      messages: LiveChatMessage[];
    }>(`/api/support/chat/sessions/${id}?sinceSeq=${lastSeq.current}`);
    setSession(s);
    absorb(m ?? []);
  }, [absorb]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    // Not awaited: the history list must never delay the conversation appearing.
    void refreshSessions();
    open()
      .catch(() => {
        /*
         * A chat that cannot be opened is not a dead end: the screen keeps its composer and the
         * first send tries again. Swallowed rather than surfaced because there is nothing the
         * customer can do about it and an error before they have typed anything reads as the
         * product being broken.
         */
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, refreshSessions]);

  /*
   * ── THE SOCKET ────────────────────────────────────────────────────────────
   *
   * Reconnects with capped backoff, mints a FRESH ticket per attempt (they are single-use and last
   * thirty seconds), and resumes from `seq`.
   *
   * Also reconnects when the app returns to the foreground. A phone backgrounds a socket within
   * seconds and the OS gives no reliable close event, so without this a customer who glances at
   * another app comes back to a chat that looks connected and receives nothing.
   */
  useEffect(() => {
    const id = session?.id;
    if (!id || session?.status === 'CLOSED') {
      setLive(false);
      return;
    }

    let socket: WebSocket | null = null;
    let closing = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ping: ReturnType<typeof setInterval> | null = null;

    const connect = async () => {
      if (closing) return;
      try {
        const { ticket } = await api.post<{ ticket: string }>(
          `/api/support/chat/sessions/${id}/ticket`,
          {},
        );
        if (closing || !ticket) return;

        const base = (API_BASE || '').replace(/^http/, 'ws') || 'wss://pulsepay.com.ng';
        const url = `${base}/api/support/chat/socket?ticket=${encodeURIComponent(ticket)}&sinceSeq=${lastSeq.current}`;
        socket = new WebSocket(url);

        socket.onopen = () => {
          attempt = 0;
          setLive(true);
          ping = setInterval(() => {
            try {
              socket?.send(JSON.stringify({ t: 'ping' }));
            } catch {
              /* the close handler will deal with it */
            }
          }, 25_000);
        };

        socket.onmessage = (event) => {
          try {
            const frame = JSON.parse(String((event as any).data));
            if (frame.t === 'message') absorb([frame.message]);
            if (frame.t === 'status') {
              setSession((s) => (s ? { ...s, status: frame.status, agentName: frame.agentName } : s));
            }
          } catch {
            /* a frame we cannot parse is not worth breaking the stream over */
          }
        };

        socket.onclose = () => {
          setLive(false);
          if (ping) clearInterval(ping);
          if (closing) return;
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

    const onAppState = (state: AppStateStatus) => {
      if (state !== 'active') return;
      /*
       * Read first, then reconnect. The read is what actually recovers the messages missed while
       * backgrounded; the socket only covers what arrives from now on.
       */
      void reload();
      if (socket?.readyState !== WebSocket.OPEN) {
        attempt = 0;
        void connect();
      }
    };
    const subscription = AppState.addEventListener('change', onAppState);

    return () => {
      closing = true;
      if (timer) clearTimeout(timer);
      if (ping) clearInterval(ping);
      subscription.remove();
      socket?.close();
    };
  }, [session?.id, session?.status, absorb, reload]);

  const send = useCallback(
    async (text: string) => {
      const body = text.trim();
      if (!body) return null;
      let id = sessionId.current;
      if (!id) {
        const s = await open();
        id = s.id;
      }
      setSending(true);
      try {
        const res = await api.post<{
          message: LiveChatMessage;
          reply?: string;
          handover?: boolean;
          degraded?: boolean;
          session: LiveChatSession;
        }>(`/api/support/chat/sessions/${id}/messages`, { text: body, clientToken: newClientToken() });

        // The customer's own message, echoed straight in. The socket will deliver the same seq and
        // `absorb` de-duplicates it.
        if (res.message) absorb([res.message]);
        if (res.session) setSession(res.session);
        /*
         * The assistant's reply is NOT appended from this response. It is stored server-side and
         * arrives over the socket with its own seq, so appending it here as well would be the one
         * duplicate `absorb` cannot catch — it has no seq of its own to merge on. A read covers the
         * case where the socket is down.
         */
        if (res.reply) await reload();
        return { handover: res.handover === true, degraded: res.degraded === true };
      } finally {
        setSending(false);
      }
    },
    [absorb, open, reload],
  );

  const requestAgent = useCallback(async () => {
    const id = sessionId.current;
    if (!id) return;
    const { session: s } = await api.post<{ session: LiveChatSession }>(
      `/api/support/chat/sessions/${id}/request-agent`,
      {},
    );
    setSession(s);
    // The system line announcing it is a stored message, so it comes back with the thread.
    await reload();
  }, [reload]);

  const startNew = useCallback(async () => {
    sessionId.current = null;
    lastSeq.current = 0;
    setMessages([]);
    setSession(null);
    setLoading(true);
    try {
      await open();
      /*
       * The list is refreshed AFTER the new chat exists, so the one just closed appears in the
       * history rather than vanishing. Closing is terminal — a customer cannot reopen a chat — so
       * the closed thread only remains reachable if it is on this list.
       */
      await refreshSessions();
    } finally {
      setLoading(false);
    }
  }, [open, refreshSessions]);

  return {
    session,
    sessions,
    messages,
    live,
    loading,
    sending,
    refreshSessions,
    openSession,
    withAssistant: session?.status === 'AI',
    withAgent: session?.status === 'WAITING_AGENT' || session?.status === 'WITH_AGENT',
    closed: session?.status === 'CLOSED',
    send,
    requestAgent,
    startNew,
    reload,
  };
}
